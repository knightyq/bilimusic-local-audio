use super::{PluginError, schema};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

type Values = BTreeMap<String, Value>;
const MAX_FIELDS: usize = 200;
const MAX_PARTITIONS: usize = 100;
const SAFE_INTEGER: i64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Scope {
    Device,
    Account,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Field {
    Boolean {
        key: String,
        label: String,
        scope: Scope,
        default: bool,
    },
    Enum {
        key: String,
        label: String,
        scope: Scope,
        values: Vec<String>,
        default: String,
    },
    Integer {
        key: String,
        label: String,
        scope: Scope,
        min: i64,
        max: i64,
        default: i64,
    },
    String {
        key: String,
        label: String,
        scope: Scope,
        #[serde(rename = "maxLength")]
        max_length: usize,
        default: String,
    },
}

impl Field {
    fn identity(&self) -> (&str, &str, Scope) {
        match self {
            Self::Boolean {
                key, label, scope, ..
            }
            | Self::Enum {
                key, label, scope, ..
            }
            | Self::Integer {
                key, label, scope, ..
            }
            | Self::String {
                key, label, scope, ..
            } => (key, label, *scope),
        }
    }

    fn default(&self) -> Value {
        match self {
            Self::Boolean { default, .. } => json!(default),
            Self::Integer { default, .. } => json!(default),
            Self::Enum { default, .. } | Self::String { default, .. } => json!(default),
        }
    }

    fn accepts(&self, value: &Value) -> bool {
        match self {
            Self::Boolean { .. } => value.is_boolean(),
            Self::Enum { values, .. } => value
                .as_str()
                .is_some_and(|value| values.iter().any(|option| option == value)),
            Self::Integer { min, max, .. } => value
                .as_i64()
                .is_some_and(|value| (*min..=*max).contains(&value)),
            Self::String { max_length, .. } => value
                .as_str()
                .is_some_and(|value| bounded_text(value, *max_length)),
        }
    }

    fn valid(&self) -> bool {
        let (key, label, _) = self.identity();
        let mut bytes = key.bytes();
        if key.len() > 64
            || matches!(key, "constructor" | "prototype")
            || !bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
            || !bytes.all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"-_".contains(&byte)
            })
            || label.is_empty()
            || !bounded_text(label, 160)
            || !self.accepts(&self.default())
        {
            return false;
        }
        match self {
            Self::Enum { values, .. } => {
                values.len() <= MAX_FIELDS
                    && values
                        .iter()
                        .all(|value| !value.is_empty() && bounded_text(value, 256))
                    && values.iter().collect::<BTreeSet<_>>().len() == values.len()
            }
            Self::Integer { min, max, .. } => {
                (-SAFE_INTEGER..=SAFE_INTEGER).contains(min)
                    && (-SAFE_INTEGER..=SAFE_INTEGER).contains(max)
            }
            Self::String { max_length, .. } => (1..=16_384).contains(max_length),
            Self::Boolean { .. } => true,
        }
    }
}

fn bounded_text(value: &str, limit: usize) -> bool {
    !value.contains('\0') && value.encode_utf16().count() <= limit
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Configuration {
    settings_version: u32,
    fields: Vec<Field>,
}

impl Configuration {
    pub fn parse(value: &Value) -> Result<Self, PluginError> {
        let config: Self =
            serde_json::from_value(value.clone()).map_err(|_| PluginError::StorageInput)?;
        if config.settings_version == 0
            || config.fields.is_empty()
            || config.fields.len() > MAX_FIELDS
            || !config.fields.iter().all(Field::valid)
            || config
                .fields
                .iter()
                .map(|field| field.identity().0)
                .collect::<BTreeSet<_>>()
                .len()
                != config.fields.len()
        {
            return Err(PluginError::StorageInput);
        }
        Ok(config)
    }

    fn validate(&self, partition: &str, values: &Values) -> Result<(), PluginError> {
        let scope = if partition == "device" {
            Scope::Device
        } else {
            Scope::Account
        };
        if values.iter().all(|(key, value)| {
            self.fields.iter().any(|field| {
                let (field_key, _, field_scope) = field.identity();
                field_key == key && field_scope == scope && field.accepts(value)
            })
        }) {
            Ok(())
        } else {
            Err(PluginError::StorageInput)
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredSettings {
    version: u32,
    revision: String,
    values: Values,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(transparent)]
pub struct Settings(BTreeMap<String, StoredSettings>);

#[derive(Debug, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsUpdate {
    expected_revision: String,
    patch: Values,
}

#[derive(Debug, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct SettingsSnapshot {
    pub version: u32,
    pub revision: String,
    pub values: Values,
}

impl Settings {
    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn within_quota(&self) -> bool {
        self.0.len() <= MAX_PARTITIONS
    }

    pub fn read(
        &self,
        config: &Configuration,
        account: &str,
        session: &str,
        digest: &str,
    ) -> SettingsSnapshot {
        let device = self.0.get("device");
        let scoped = self.0.get(account);
        let mut values: Values = config
            .fields
            .iter()
            .map(|field| (field.identity().0.to_owned(), field.default()))
            .collect();
        for record in [device, scoped].into_iter().flatten() {
            values.extend(record.values.clone());
        }
        let revision = schema::sha256(
            &serde_json::to_vec(&(
                digest,
                session,
                config.settings_version,
                device.map(|record| &record.revision),
                scoped.map(|record| &record.revision),
            ))
            .expect("serializing settings revision strings cannot fail"),
        );
        SettingsSnapshot {
            version: config.settings_version,
            revision,
            values,
        }
    }

    pub fn update(
        &mut self,
        config: &Configuration,
        account: &str,
        session: &str,
        digest: &str,
        update: SettingsUpdate,
    ) -> Result<SettingsSnapshot, PluginError> {
        if self.read(config, account, session, digest).revision != update.expected_revision {
            return Err(PluginError::StorageConflict);
        }
        let mut device_values = Values::new();
        let mut account_values = Values::new();
        for (key, value) in update.patch {
            let field = config
                .fields
                .iter()
                .find(|field| field.identity().0 == key)
                .ok_or(PluginError::StorageInput)?;
            if !field.accepts(&value) {
                return Err(PluginError::StorageInput);
            }
            let target = match field.identity().2 {
                Scope::Device => &mut device_values,
                Scope::Account => &mut account_values,
            };
            target.insert(key, value);
        }
        for (partition, patch) in [("device", device_values), (account, account_values)] {
            if !patch.is_empty() {
                let mut values = self
                    .0
                    .remove(partition)
                    .map_or_else(Values::new, |record| record.values);
                values.extend(patch);
                self.replace(config, partition, values)?;
            }
        }
        Ok(self.read(config, account, session, digest))
    }

    pub(super) fn rollback_changes(&self, older: &Self, account: &str) -> (Vec<String>, usize) {
        let mut keys = BTreeSet::new();
        for partition in ["device", account] {
            let current = self.0.get(partition).map(|record| &record.values);
            let previous = older.0.get(partition).map(|record| &record.values);
            for key in current
                .into_iter()
                .chain(previous)
                .flat_map(|record| record.keys())
            {
                if current.and_then(|values| values.get(key))
                    != previous.and_then(|values| values.get(key))
                {
                    keys.insert(key.clone());
                }
            }
        }
        let partitions: BTreeSet<_> = self.0.keys().chain(older.0.keys()).collect();
        let other_accounts = partitions
            .into_iter()
            .filter(|partition| {
                partition.as_str() != "device"
                    && partition.as_str() != account
                    && self.0.get(*partition).map(|record| &record.values)
                        != older.0.get(*partition).map(|record| &record.values)
            })
            .count();
        (keys.into_iter().collect(), other_accounts)
    }

    pub(crate) fn migration_inputs(
        &self,
        config: &Configuration,
    ) -> Result<Vec<(String, Value)>, PluginError> {
        let mut jobs = Vec::new();
        for (partition, record) in &self.0 {
            match record.version.cmp(&config.settings_version) {
                std::cmp::Ordering::Less => jobs.push((partition.clone(), json!({
                    "from": record.version, "to": config.settings_version, "values": record.values,
                }))),
                std::cmp::Ordering::Equal => config.validate(partition, &record.values)?,
                std::cmp::Ordering::Greater => return Err(PluginError::StorageInput),
            }
        }
        Ok(jobs)
    }

    pub(crate) fn replace(
        &mut self,
        config: &Configuration,
        partition: &str,
        values: Values,
    ) -> Result<(), PluginError> {
        if !super::private_storage::valid_partition(partition)
            || !(partition == "device" || partition.starts_with("account:"))
        {
            return Err(PluginError::StorageInput);
        }
        config.validate(partition, &values)?;
        self.0.insert(
            partition.to_owned(),
            StoredSettings {
                version: config.settings_version,
                revision: uuid::Uuid::new_v4().to_string(),
                values,
            },
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn configuration() -> Value {
        json!({"settingsVersion":1,"fields":[
            {"key":"enabled","label":"启用","scope":"device","type":"boolean","default":false},
            {"key":"volume","label":"音量","scope":"account","type":"integer","min":0,"max":100,"default":30},
            {"key":"layout","label":"布局","scope":"account","type":"enum","values":["compact","wide"],"default":"compact"},
            {"key":"title","label":"标题","scope":"device","type":"string","maxLength":5,"default":"默认"}
        ]})
    }

    #[test]
    fn validates_fields_defaults_and_scope_of_migration_results() {
        let config = Configuration::parse(&configuration()).unwrap();
        let mut defaults = configuration();
        defaults["fields"][2]["default"] = json!(false);
        assert!(matches!(
            Configuration::parse(&defaults),
            Err(PluginError::StorageInput)
        ));
        let mut defaults = configuration();
        defaults["fields"][3]["default"] = json!("🎵🎵🎵");
        assert!(matches!(
            Configuration::parse(&defaults),
            Err(PluginError::StorageInput)
        ));
        assert!(matches!(
            config.validate("device", &[("volume".into(), json!(10))].into()),
            Err(PluginError::StorageInput)
        ));
        assert!(matches!(
            config.validate("account:123", &[("volume".into(), json!(10.5))].into()),
            Err(PluginError::StorageInput)
        ));
    }

    #[test]
    fn compare_and_swap_partitions_and_session_generation() {
        let config = Configuration::parse(&configuration()).unwrap();
        let mut store = Settings::default();
        let first = store.read(&config, "account:1", "session-a", "digest");
        let second = store.read(&config, "account:2", "session-b", "digest");
        assert_eq!(first.values, second.values);
        let first_update = SettingsUpdate {
            expected_revision: first.revision.clone(),
            patch: [
                ("enabled".into(), json!(true)),
                ("volume".into(), json!(85)),
            ]
            .into(),
        };
        let saved = store
            .update(&config, "account:1", "session-a", "digest", first_update)
            .unwrap();
        assert_eq!(saved.values["volume"], 85);
        assert!(matches!(
            store.update(
                &config,
                "account:1",
                "session-a",
                "digest",
                SettingsUpdate {
                    expected_revision: first.revision,
                    patch: Default::default()
                }
            ),
            Err(PluginError::StorageConflict)
        ));
        let other = store.read(&config, "account:2", "session-b", "digest");
        assert_eq!(other.values["volume"], 30);
        assert_eq!(other.values["enabled"], true);
        assert_ne!(other.revision, second.revision);
        let same_account_after_login = store.read(&config, "account:1", "session-c", "digest");
        assert_eq!(same_account_after_login.values["volume"], 85);
        assert_ne!(same_account_after_login.revision, saved.revision);
        let mut updated = configuration();
        updated["settingsVersion"] = json!(2);
        let updated = Configuration::parse(&updated).unwrap();
        let jobs = store.migration_inputs(&updated).unwrap();
        assert_eq!(
            jobs,
            [
                (
                    "account:1".to_owned(),
                    json!({"from":1,"to":2,"values":{"volume":85}})
                ),
                (
                    "device".to_owned(),
                    json!({"from":1,"to":2,"values":{"enabled":true}})
                )
            ]
        );
        let (keys, other_accounts) = store.rollback_changes(&Settings::default(), "account:2");
        assert_eq!(keys, ["enabled"]);
        assert_eq!(other_accounts, 1);
    }
}
