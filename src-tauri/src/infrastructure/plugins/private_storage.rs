use super::{PluginError, PluginRegistry, read_limited, schema, write_atomic};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::PathBuf,
};

const LIMIT: usize = 2 * 1024 * 1024;
const MAX_PARTITIONS: usize = 100;
const MAX_KEYS: usize = 4096;
const PATCH_LIMIT: usize = 200;

pub type StorageRows = BTreeMap<String, StorageRow>;
pub type LegacyStorage = BTreeMap<String, StorageRows>;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct StorageRow {
    pub value: Value,
    pub revision: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StorageEntry {
    pub key: String,
    #[serde(flatten)]
    pub row: StorageRow,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct StoragePatch {
    #[serde(default)]
    pub set: BTreeMap<String, Value>,
    #[serde(default)]
    pub delete: Vec<String>,
    #[serde(default)]
    pub expected: BTreeMap<String, Option<String>>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PrivateStorage {
    partitions: LegacyStorage,
    imported: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "super::settings::Settings::is_empty")]
    pub settings: super::settings::Settings,
}

impl PrivateStorage {
    pub fn get(&self, partition: &str, keys: &[String]) -> Result<Vec<StorageEntry>, PluginError> {
        if keys.len() > PATCH_LIMIT || !keys.iter().all(|key| valid_key(key)) {
            return Err(PluginError::StorageInput);
        }
        let Some(rows) = self.partitions.get(partition) else {
            return Ok(Vec::new());
        };
        Ok(keys
            .iter()
            .filter_map(|key| {
                rows.get(key).map(|row| StorageEntry {
                    key: key.clone(),
                    row: row.clone(),
                })
            })
            .collect())
    }

    pub fn scan(&self, partition: &str, prefix: &str) -> Result<Vec<StorageEntry>, PluginError> {
        if !prefix.is_empty() && !valid_key(prefix) {
            return Err(PluginError::StorageInput);
        }
        let Some(rows) = self.partitions.get(partition) else {
            return Ok(Vec::new());
        };
        Ok(rows
            .range(prefix.to_owned()..)
            .take_while(|(key, _)| key.starts_with(prefix))
            .map(|(key, row)| StorageEntry {
                key: key.clone(),
                row: row.clone(),
            })
            .collect())
    }

    pub fn apply(&mut self, partition: &str, patch: StoragePatch) -> Result<String, PluginError> {
        let StoragePatch {
            set,
            delete,
            expected,
        } = patch;
        if !valid_partition(partition)
            || set.len() > PATCH_LIMIT
            || delete.len() > PATCH_LIMIT
            || expected.len() > PATCH_LIMIT
            || !set
                .keys()
                .chain(&delete)
                .chain(expected.keys())
                .all(|key| valid_key(key))
            || !expected
                .values()
                .flatten()
                .all(|revision| valid_revision(revision))
        {
            return Err(PluginError::StorageInput);
        }
        let mut rows = self.partitions.get(partition).cloned().unwrap_or_default();
        for (key, revision) in expected {
            if rows.get(&key).map(|row| &row.revision) != revision.as_ref() {
                return Err(PluginError::StorageConflict);
            }
        }
        let revision = uuid::Uuid::new_v4().to_string();
        for (key, value) in set {
            rows.insert(
                key,
                StorageRow {
                    value,
                    revision: revision.clone(),
                },
            );
        }
        for key in delete {
            rows.remove(&key);
        }
        let mut candidate = self.clone();
        candidate.partitions.insert(partition.to_owned(), rows);
        candidate.encode()?;
        *self = candidate;
        Ok(revision)
    }

    // Every old partition is merged at most once. An absent key in a migrated partition remains
    // absent after a deletion, even if the old client still retains its localStorage copy.
    pub(crate) fn import(&mut self, imports: LegacyStorage) -> Result<(), PluginError> {
        let mut candidate = self.clone();
        for (partition, rows) in imports {
            if !valid_partition(&partition) {
                return Err(PluginError::StorageInput);
            }
            if !candidate.imported.insert(partition.clone()) {
                continue;
            }
            let current = candidate.partitions.entry(partition).or_default();
            for (key, row) in rows {
                if !valid_key(&key) || !valid_revision(&row.revision) {
                    return Err(PluginError::StorageInput);
                }
                current.entry(key).or_insert(row);
            }
        }
        candidate.encode()?;
        *self = candidate;
        Ok(())
    }

    fn encode(&self) -> Result<Vec<u8>, PluginError> {
        if self.partitions.len() > MAX_PARTITIONS
            || !self.settings.within_quota()
            || self.imported.len() > MAX_PARTITIONS
            || self.partitions.values().map(BTreeMap::len).sum::<usize>() > MAX_KEYS
        {
            return Err(PluginError::StorageQuota);
        }
        let bytes = serde_json::to_vec(self).map_err(|_| PluginError::Storage)?;
        (bytes.len() <= LIMIT)
            .then_some(bytes)
            .ok_or(PluginError::StorageQuota)
    }
}

pub(super) fn valid_partition(name: &str) -> bool {
    if name == "device" {
        return true;
    }
    if let Some(id) = name.strip_prefix("account:") {
        return id == "guest"
            || (!id.is_empty() && id.len() <= 20 && id.bytes().all(|byte| byte.is_ascii_digit()));
    }
    let Some((service, reference)) = name
        .strip_prefix("connection:")
        .and_then(|value| value.split_once(':'))
    else {
        return false;
    };
    !service.is_empty()
        && service.len() <= 80
        && service
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".-".contains(&byte))
        && !reference.is_empty()
        && reference.len() <= 160
        && reference
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".-_".contains(&byte))
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.chars().count() <= 256 && !key.chars().any(char::is_control)
}

fn valid_revision(revision: &str) -> bool {
    !revision.is_empty()
        && revision.len() <= 128
        && revision
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".-_".contains(&byte))
}

impl PluginRegistry {
    pub(super) fn read_private(&self, digest: Option<&str>) -> Result<PrivateStorage, PluginError> {
        let Some(digest) = digest else {
            return Ok(PrivateStorage::default());
        };
        let bytes = read_limited(&self.private_path(digest)?, LIMIT).ok_or(PluginError::Storage)?;
        if schema::sha256(&bytes) != digest {
            return Err(PluginError::Storage);
        }
        serde_json::from_slice(&bytes).map_err(|_| PluginError::Storage)
    }

    pub(super) fn persist_private(
        &self,
        data: &PrivateStorage,
    ) -> Result<Option<String>, PluginError> {
        if data == &PrivateStorage::default() {
            return Ok(None);
        }
        let bytes = data.encode()?;
        let digest = schema::sha256(&bytes);
        let path = self.private_path(&digest)?;
        if !read_limited(&path, LIMIT).is_some_and(|existing| existing == bytes) {
            write_atomic(&path, &bytes).map_err(|_| PluginError::Storage)?;
        }
        Ok(Some(digest))
    }

    pub(super) fn remove_private(&self, digest: &str) {
        if let Ok(path) = self.private_path(digest) {
            let _ = fs::remove_file(path);
        }
    }

    fn private_path(&self, digest: &str) -> Result<PathBuf, PluginError> {
        if !schema::lower_hex(digest, 64) {
            return Err(PluginError::Storage);
        }
        Ok(self.private_root().join(format!("{digest}.json")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn imports_once_and_revisions_are_checked_before_committing() {
        let mut state = PrivateStorage::default();
        let legacy = BTreeMap::from([(
            "device".into(),
            BTreeMap::from([(
                "old".into(),
                StorageRow {
                    value: json!(1),
                    revision: "old-revision".into(),
                },
            )]),
        )]);
        state.import(legacy.clone()).unwrap();
        let previous = state.clone();
        assert!(matches!(
            state.apply(
                "device",
                StoragePatch {
                    expected: BTreeMap::from([("old".into(), Some("wrong".into()))]),
                    set: BTreeMap::from([("next".into(), json!(2))]),
                    ..Default::default()
                }
            ),
            Err(PluginError::StorageConflict)
        ));
        assert_eq!(state, previous);
        let rev = state
            .apply(
                "device",
                StoragePatch {
                    expected: BTreeMap::from([("old".into(), Some("old-revision".into()))]),
                    delete: vec!["old".into()],
                    set: BTreeMap::from([("next".into(), json!(2))]),
                },
            )
            .unwrap();
        state.import(legacy).unwrap();
        let rows = state.scan("device", "").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].key, "next");
        assert_eq!(rows[0].row.revision, rev);
        assert!(state.scan("account:123", "").unwrap().is_empty());
    }

    #[test]
    fn over_quota_update_keeps_all_prior_values() {
        let mut state = PrivateStorage::default();
        let next = StoragePatch {
            set: BTreeMap::from([("large".into(), json!("a".repeat(LIMIT)))]),
            ..Default::default()
        };
        assert!(matches!(
            state.apply("device", next),
            Err(PluginError::StorageQuota)
        ));
        assert_eq!(state, PrivateStorage::default());
    }
}
