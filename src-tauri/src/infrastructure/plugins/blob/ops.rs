//! Put, read, list, delete and usage over the chunk tree and metadata database.
//!
//! One object is one row in `blob_object` plus an ordered `[{hash, length}]`
//! manifest. Chunks are written install-if-absent and referenced by the rows in
//! `blob_chunk`; an overwrite swaps the manifest in the same transaction that
//! updates every refcount, so a reader never observes half of a new object.
//! Physical deletion waits for the GC grace period: a chunk whose refcount
//! reaches zero is recorded in `blob_gc`, and `sweep` removes it once the grace
//! window has passed. That keeps a crashed writer or a slow reader from
//! observing a hole between the refcount update and the file removal.

#[cfg(test)]
use super::faults;
use super::params::{
    CHUNK_BYTES, DEFAULT_NAMESPACE, GC_GRACE_MS, LEASE_IDLE_MS, LIST_DEFAULT, LIST_MAX,
    MAX_KEY_BYTES, MAX_LEASES, MAX_OBJECTS, MAX_QUOTA_BYTES, MAX_READ_BYTES, MAX_WRITE_BYTES,
    UPLOAD_TTL_MS,
};
use super::{
    BlobError, BlobStorage,
    audit::{self, BlobAuditEntry},
    tree,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

static REVISION: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMeta {
    pub key: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    pub revision: String,
    pub updated_at: u64,
}

#[derive(Clone, Debug)]
pub struct BlobWrite<'a> {
    pub key: &'a str,
    pub bytes: &'a [u8],
    pub content_type: Option<&'a str>,
    /// `None` means last-writer-wins. `Some(None)` requires the key to be
    /// absent; `Some(Some(revision))` requires that exact current revision.
    pub expected: Option<Option<&'a str>>,
    pub cache: bool,
}

/// One in-flight upload. `offset` is the byte position the next `write` must
/// start at, which is also the number of bytes accepted so far.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobUpload {
    pub id: String,
    pub offset: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct BlobUploadRequest<'a> {
    pub key: &'a str,
    /// Advisory total size used to reject an upload that cannot fit before the
    /// plugin sends any body.
    pub size_hint: Option<u64>,
    pub content_type: Option<&'a str>,
    /// Same meaning as `BlobWrite::expected`, checked when the upload finishes.
    pub expected: Option<Option<&'a str>>,
    pub cache: bool,
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobUsage {
    pub limit_bytes: u64,
    pub used_bytes: u64,
    pub object_count: u64,
    pub physical_bytes: u64,
}

/// One plugin row in the settings page. Same numbers as `BlobUsage`, with the
/// plugin id the row belongs to.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobOverview {
    pub plugin_id: String,
    pub limit_bytes: u64,
    pub used_bytes: u64,
    pub object_count: u64,
    pub physical_bytes: u64,
}

/// One open read. `openRead` pins the manifest generation, so overwriting or
/// deleting the key cannot change what this lease reads until it is closed or
/// idle for `LEASE_IDLE_MS`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobLease {
    pub id: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
}

#[derive(Debug)]
struct LeaseEntry {
    plugin_id: String,
    size: u64,
    chunks: Vec<ManifestChunk>,
    touched_at: u64,
}

/// Read leases are process-local: they pin chunk hashes for `sweep` but have
/// no on-disk row, so a restart drops them without cleanup. Every
/// `BlobStorage` clone shares one registry, which is what lets `openRead`,
/// `read` and `sweep` see the same leases across Tauri calls.
#[derive(Clone, Debug, Default)]
pub(super) struct LeaseRegistry(Arc<Mutex<HashMap<String, LeaseEntry>>>);

impl LeaseRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, LeaseEntry>> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// Opens a lease for one manifest and returns its host-generated id. An
    /// idle lease of the same plugin is dropped first; at `MAX_LEASES` the
    /// oldest one is evicted so a plugin that forgets `closeRead` cannot pin
    /// chunks forever.
    fn insert(&self, now: u64, plugin_id: &str, size: u64, chunks: Vec<ManifestChunk>) -> String {
        let mut leases = self.lock();
        leases.retain(|_, lease| {
            lease.plugin_id != plugin_id || lease.touched_at.saturating_add(LEASE_IDLE_MS) > now
        });
        let open = leases
            .values()
            .filter(|lease| lease.plugin_id == plugin_id)
            .count();
        if open >= MAX_LEASES
            && let Some(oldest) = leases
                .iter()
                .filter(|(_, lease)| lease.plugin_id == plugin_id)
                .min_by_key(|(_, lease)| lease.touched_at)
                .map(|(id, _)| id.clone())
        {
            leases.remove(&oldest);
        }
        let id = uuid::Uuid::new_v4().to_string();
        leases.insert(
            id.clone(),
            LeaseEntry {
                plugin_id: plugin_id.to_owned(),
                size,
                chunks,
                touched_at: now,
            },
        );
        id
    }

    /// Returns the pinned manifest for one `read` and refreshes its idle
    /// timer. A missing, idle or foreign lease is indistinguishable: none of
    /// them may reveal whether another plugin owns the id.
    fn read(&self, now: u64, plugin_id: &str, id: &str) -> Option<(u64, Vec<ManifestChunk>)> {
        let mut leases = self.lock();
        let lease = leases.get_mut(id)?;
        // A foreign caller must not be able to close or reset another plugin's
        // lease, so a plugin mismatch is reported without touching it.
        if lease.plugin_id != plugin_id {
            return None;
        }
        if lease.touched_at.saturating_add(LEASE_IDLE_MS) <= now {
            leases.remove(id);
            return None;
        }
        lease.touched_at = now;
        Some((lease.size, lease.chunks.clone()))
    }

    fn remove(&self, plugin_id: &str, id: &str) -> bool {
        let mut leases = self.lock();
        match leases.get(id) {
            Some(lease) if lease.plugin_id == plugin_id => leases.remove(id).is_some(),
            Some(_) => false,
            None => false,
        }
    }

    /// Drops every lease this plugin holds without revealing anything about
    /// other plugins' leases.
    fn purge_plugin(&self, plugin_id: &str) {
        self.lock().retain(|_, lease| lease.plugin_id != plugin_id);
    }

    /// Drops idle leases and returns every `(plugin, chunk hash)` pair that is
    /// still pinned, so the sweep can leave those chunks on disk.
    pub(super) fn expire(&self, now: u64) -> HashSet<(String, String)> {
        let mut leases = self.lock();
        leases.retain(|_, lease| lease.touched_at.saturating_add(LEASE_IDLE_MS) > now);
        leases
            .values()
            .flat_map(|lease| {
                lease
                    .chunks
                    .iter()
                    .map(|chunk| (lease.plugin_id.clone(), chunk.hash.clone()))
            })
            .collect()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobPage {
    pub items: Vec<BlobMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ManifestChunk {
    hash: String,
    length: u64,
}

/// One object waiting to become visible: `put` installs its chunks from memory,
/// `finish_upload` streams them from the staged upload file. Both then commit
/// the same metadata shape.
struct CommitObject<'a> {
    key: &'a str,
    content_type: Option<&'a str>,
    cache: bool,
    expected: Option<Option<&'a str>>,
    size: u64,
    chunks: &'a [ManifestChunk],
}

impl BlobStorage {
    /// Refuses to expose retained objects to a different publisher. Rows
    /// written before publisher isolation existed have no publisher yet; a
    /// mutating call claims them under the current identity so a later
    /// takeover cannot read them. A missing metadata database has no data to
    /// protect and is left uncreated.
    pub fn mount(
        &self,
        plugin_id: &str,
        identity: Option<&super::BlobIdentity>,
    ) -> Result<(), BlobError> {
        self.mount_identity(plugin_id, identity, false)
    }

    /// Mount for a mutating call: also claims unclaimed legacy rows.
    pub fn mount_for_write(
        &self,
        plugin_id: &str,
        identity: Option<&super::BlobIdentity>,
    ) -> Result<(), BlobError> {
        self.mount_identity(plugin_id, identity, true)
    }

    fn mount_identity(
        &self,
        plugin_id: &str,
        identity: Option<&super::BlobIdentity>,
        claim: bool,
    ) -> Result<(), BlobError> {
        let _activity = self.activity()?;
        if !self.index_path().try_exists().map_err(BlobError::Io)? {
            return Ok(());
        }
        let connection = self.open()?;
        let recorded: Option<String> = connection
            .query_row(
                "SELECT publisher FROM blob_object
                 WHERE plugin_id = ?1 AND publisher IS NOT NULL LIMIT 1",
                [plugin_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(BlobError::Database)?;
        let current = identity.map(|identity| identity.publisher.as_str());
        if recorded.is_some() && recorded.as_deref() != current {
            return Err(BlobError::IdentityMismatch);
        }
        if claim && recorded.is_none() && identity.is_some() {
            connection
                .execute(
                    "UPDATE blob_object SET publisher = ?2, key_id = ?3
                     WHERE plugin_id = ?1 AND publisher IS NULL",
                    params![
                        plugin_id,
                        current,
                        identity.and_then(|identity| identity.key_id.as_deref())
                    ],
                )
                .map_err(BlobError::Database)?;
        }
        Ok(())
    }

    pub fn put(
        &self,
        plugin_id: &str,
        publisher: Option<&str>,
        key_id: Option<&str>,
        write: BlobWrite<'_>,
    ) -> Result<BlobMeta, BlobError> {
        let _activity = self.activity()?;
        valid_key(write.key)?;
        if write.bytes.len() as u64 > MAX_WRITE_BYTES {
            return Err(BlobError::TooLarge);
        }
        valid_content_type(write.content_type)?;
        let chunks = chunk_manifest(write.bytes);
        let root = self.data_root();
        tree::owned(&root).map_err(|_| BlobError::Unavailable)?;
        let chunks_root = tree::directory(&root, plugin_id, true)?;
        write_chunks(&chunks_root, write.bytes, &chunks)?;
        self.commit_object(
            plugin_id,
            publisher,
            key_id,
            CommitObject {
                key: write.key,
                content_type: write.content_type,
                cache: write.cache,
                expected: write.expected,
                size: write.bytes.len() as u64,
                chunks: &chunks,
            },
        )
    }

    /// Writes the metadata for already installed chunks. Revision, quota and
    /// object-count checks share one immediate transaction with the manifest
    /// swap, so two concurrent writers of the same key cannot both win and a
    /// reader never sees half of an object.
    fn commit_object(
        &self,
        plugin_id: &str,
        publisher: Option<&str>,
        key_id: Option<&str>,
        object: CommitObject<'_>,
    ) -> Result<BlobMeta, BlobError> {
        let mut connection = self.open()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(BlobError::Database)?;

        let current: Option<(u64, String)> = transaction
            .query_row(
                "SELECT size_bytes, revision FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, object.key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(BlobError::Database)?;
        match (object.expected, &current) {
            (None, _) => {}
            (Some(None), Some(_)) => return Err(BlobError::RevisionConflict),
            (Some(Some(expected)), Some((_, revision))) if expected != revision => {
                return Err(BlobError::RevisionConflict);
            }
            (Some(Some(_)), None) => return Err(BlobError::RevisionConflict),
            _ => {}
        }

        let limit = quota_limit(&transaction, plugin_id)?;
        // A single object never exceeds the quota; the rest may be made room
        // for by dropping cache objects, least recently used first.
        if object.size > limit {
            return Err(BlobError::Full);
        }
        let previous = current.as_ref().map_or(0, |(size, _)| *size);
        evict_cache(
            &transaction,
            plugin_id,
            limit,
            Some(object.key),
            object.size.saturating_sub(previous),
            u64::from(current.is_none()),
            now_ms(),
        )?;
        let used = used_bytes(&transaction, plugin_id)?;
        let next_used = used - previous + object.size;
        if next_used > limit {
            return Err(BlobError::Full);
        }
        if current.is_none() && object_count(&transaction, plugin_id)? >= MAX_OBJECTS {
            return Err(BlobError::TooLarge);
        }

        let previous_chunks: Vec<ManifestChunk> = transaction
            .query_row(
                "SELECT manifest_json FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, object.key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(BlobError::Database)?
            .map(|json| parse_manifest(&json))
            .transpose()?
            .unwrap_or_default();

        for chunk in object.chunks {
            transaction
                .execute(
                    "INSERT INTO blob_chunk (plugin_id, hash, length, refs, created_at)
                     VALUES (?1, ?2, ?3, 0, ?4)
                     ON CONFLICT (plugin_id, hash) DO NOTHING",
                    params![plugin_id, chunk.hash, chunk.length, now_ms()],
                )
                .map_err(BlobError::Database)?;
        }

        let revision = next_revision();
        let now = now_ms();
        transaction
            .execute(
                "INSERT INTO blob_object
                   (plugin_id, namespace, key, manifest_json, size_bytes, content_type,
                    revision, publisher, key_id, cache, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)
                 ON CONFLICT (plugin_id, namespace, key) DO UPDATE SET
                   manifest_json = excluded.manifest_json,
                   size_bytes = excluded.size_bytes,
                   content_type = excluded.content_type,
                   revision = excluded.revision,
                   publisher = excluded.publisher,
                   key_id = excluded.key_id,
                   cache = excluded.cache,
                   updated_at = excluded.updated_at",
                params![
                    plugin_id,
                    DEFAULT_NAMESPACE,
                    object.key,
                    serde_json::to_string(object.chunks).map_err(|_| BlobError::Invalid)?,
                    object.size,
                    object.content_type,
                    revision,
                    publisher,
                    key_id,
                    i64::from(object.cache),
                    now,
                ],
            )
            .map_err(BlobError::Database)?;

        if object.cache {
            touch_object(&transaction, plugin_id, object.key)?;
        }
        transaction
            .execute(
                "DELETE FROM blob_object_chunk
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, object.key],
            )
            .map_err(BlobError::Database)?;
        for (position, chunk) in object.chunks.iter().enumerate() {
            transaction
                .execute(
                    "INSERT INTO blob_object_chunk
                       (plugin_id, namespace, key, position, hash)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        plugin_id,
                        DEFAULT_NAMESPACE,
                        object.key,
                        position as u64,
                        chunk.hash
                    ],
                )
                .map_err(BlobError::Database)?;
        }

        adjust_refs(
            &transaction,
            plugin_id,
            &previous_chunks,
            object.chunks,
            now,
        )?;
        let used = transaction
            .query_row(
                "SELECT coalesce(sum(size_bytes), 0) FROM blob_object WHERE plugin_id = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        sync_quota(&transaction, plugin_id, limit, used, now)?;
        transaction.commit().map_err(BlobError::Database)?;

        Ok(BlobMeta {
            key: object.key.to_owned(),
            size_bytes: object.size,
            content_type: object.content_type.map(str::to_owned),
            revision,
            updated_at: now,
        })
    }

    /// Starts a streamed upload. The body is staged in `uploads/<id>` and only
    /// becomes an object when `finish_upload` commits it, so an interrupted
    /// upload never leaves a half-written object behind.
    pub fn create_upload(
        &self,
        plugin_id: &str,
        request: BlobUploadRequest<'_>,
    ) -> Result<BlobUpload, BlobError> {
        let _activity = self.activity()?;
        valid_key(request.key)?;
        valid_content_type(request.content_type)?;
        let connection = self.open()?;
        if let Some(hint) = request.size_hint
            && hint > quota_limit(&connection, plugin_id)?
        {
            return Err(BlobError::Full);
        }
        fs::create_dir_all(self.upload_root()).map_err(BlobError::Io)?;
        let id = uuid::Uuid::new_v4().to_string();
        let (kind, revision) = match request.expected {
            None => (0i64, None),
            Some(None) => (1i64, None),
            Some(Some(revision)) => (2i64, Some(revision)),
        };
        connection
            .execute(
                "INSERT INTO blob_upload
                   (id, plugin_id, namespace, key, content_type, expected_kind,
                    expected_revision, cache, written_bytes, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9)",
                params![
                    id,
                    plugin_id,
                    DEFAULT_NAMESPACE,
                    request.key,
                    request.content_type,
                    kind,
                    revision,
                    i64::from(request.cache),
                    now_ms(),
                ],
            )
            .map_err(BlobError::Database)?;
        fs::write(self.upload_path(&id), b"").map_err(BlobError::Io)?;
        Ok(BlobUpload { id, offset: 0 })
    }

    /// Appends one block. `offset` must equal the number of bytes already
    /// accepted, which makes a retried call with the same offset fail instead
    /// of duplicating the block. Returns the next offset.
    pub fn write_upload(
        &self,
        plugin_id: &str,
        upload_id: &str,
        offset: u64,
        bytes: &[u8],
    ) -> Result<u64, BlobError> {
        let _activity = self.activity()?;
        if bytes.len() as u64 > MAX_WRITE_BYTES {
            return Err(BlobError::TooLarge);
        }
        let mut connection = self.open()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(BlobError::Database)?;
        let written: Option<u64> = transaction
            .query_row(
                "SELECT written_bytes FROM blob_upload WHERE id = ?1 AND plugin_id = ?2",
                params![upload_id, plugin_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(BlobError::Database)?;
        let written = written.ok_or(BlobError::NotFound)?;
        let path = self.upload_path(upload_id);
        if offset != written {
            return Err(BlobError::Invalid);
        }
        let next = written + bytes.len() as u64;
        // A plugin can have several uploads in flight. Bound their combined
        // temporary footprint separately from committed objects.
        let staged: u64 = transaction
            .query_row(
                "SELECT coalesce(sum(written_bytes), 0) FROM blob_upload WHERE plugin_id=?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        if staged.saturating_add(bytes.len() as u64) > quota_limit(&transaction, plugin_id)? {
            return Err(BlobError::Full);
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .map_err(BlobError::Io)?;
        // SQLite owns the accepted offset. A failed commit can leave a tail
        // after releasing the write lock. Only repair it under the next
        // immediate transaction, never truncate bytes after commit returns.
        match file.metadata().map_err(BlobError::Io)?.len().cmp(&written) {
            std::cmp::Ordering::Less => return Err(BlobError::Invalid),
            std::cmp::Ordering::Greater => file.set_len(written).map_err(BlobError::Io)?,
            std::cmp::Ordering::Equal => {}
        }
        file.seek(SeekFrom::Start(written)).map_err(BlobError::Io)?;
        let append = (|| {
            #[cfg(test)]
            faults::short_write(faults::Point::UploadWrite, &mut file, bytes)
                .map_err(BlobError::Io)?;
            file.write_all(bytes).map_err(BlobError::Io)?;
            file.sync_data().map_err(BlobError::Io)?;
            transaction
                .execute(
                    "UPDATE blob_upload SET written_bytes = ?3 WHERE id = ?1 AND plugin_id = ?2",
                    params![upload_id, plugin_id, next],
                )
                .map_err(BlobError::Database)?;
            Ok(())
        })();
        if let Err(error) = append {
            // Roll back while we still hold the writer lock. If the filesystem
            // refuses truncation, the next retry will reconcile the length.
            let _ = file.set_len(written);
            return Err(error);
        }
        transaction.commit().map_err(BlobError::Database)?;
        Ok(next)
    }

    /// Commits a finished upload. Chunks are hashed and installed block by
    /// block, so the body is never held in memory at once; the metadata write
    /// then re-checks the revision and quota under one immediate transaction.
    pub fn finish_upload(
        &self,
        plugin_id: &str,
        publisher: Option<&str>,
        key_id: Option<&str>,
        upload_id: &str,
    ) -> Result<BlobMeta, BlobError> {
        let _activity = self.activity()?;
        let connection = self.open()?;
        let upload = connection
            .query_row(
                "SELECT key, content_type, expected_kind, expected_revision, cache, written_bytes
                 FROM blob_upload WHERE id = ?1 AND plugin_id = ?2",
                params![upload_id, plugin_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, u64>(5)?,
                    ))
                },
            )
            .optional()
            .map_err(BlobError::Database)?
            .ok_or(BlobError::NotFound)?;
        let (key, content_type, expected_kind, expected_revision, cache, written) = upload;
        let path = self.upload_path(upload_id);
        if fs::metadata(&path).map_err(BlobError::Io)?.len() != written {
            return Err(BlobError::Invalid);
        }
        let root = self.data_root();
        tree::owned(&root).map_err(|_| BlobError::Unavailable)?;
        let chunks_root = tree::directory(&root, plugin_id, true)?;
        let chunks = stream_chunks(&path, written, &chunks_root)?;
        let expected = match expected_kind {
            1 => Some(None),
            2 => Some(expected_revision.as_deref()),
            _ => None,
        };
        let meta = self.commit_object(
            plugin_id,
            publisher,
            key_id,
            CommitObject {
                key: &key,
                content_type: content_type.as_deref(),
                cache: cache != 0,
                expected,
                size: written,
                chunks: &chunks,
            },
        )?;
        connection
            .execute(
                "DELETE FROM blob_upload WHERE id = ?1 AND plugin_id = ?2",
                params![upload_id, plugin_id],
            )
            .map_err(BlobError::Database)?;
        let _ = fs::remove_file(&path);
        Ok(meta)
    }

    pub fn stat(&self, plugin_id: &str, key: &str) -> Result<Option<BlobMeta>, BlobError> {
        let _activity = self.activity()?;
        valid_key(key)?;
        let connection = self.open()?;
        connection
            .query_row(
                "SELECT size_bytes, content_type, revision, updated_at FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
                |row| {
                    Ok(BlobMeta {
                        key: key.to_owned(),
                        size_bytes: row.get(0)?,
                        content_type: row.get(1)?,
                        revision: row.get(2)?,
                        updated_at: row.get(3)?,
                    })
                },
            )
            .optional()
            .map_err(BlobError::Database)
    }

    pub fn get(
        &self,
        plugin_id: &str,
        key: &str,
        offset: u64,
        length: Option<u64>,
    ) -> Result<Option<Vec<u8>>, BlobError> {
        let _activity = self.activity()?;
        valid_key(key)?;
        let connection = self.open()?;
        let row: Option<(String, u64)> = connection
            .query_row(
                "SELECT manifest_json, size_bytes FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(BlobError::Database)?;
        let Some((manifest, size)) = row else {
            return Ok(None);
        };
        if offset > size {
            return Err(BlobError::Invalid);
        }
        let end = length.map_or(size, |length| offset.saturating_add(length).min(size));
        // Keep large uploads out of a single base64 IPC response. Fail
        // explicitly rather than handing callers an apparently complete prefix.
        if end - offset > MAX_READ_BYTES {
            return Err(BlobError::TooLarge);
        }
        let chunks = parse_manifest(&manifest)?;
        let bytes = self.read_range(plugin_id, &chunks, offset, end)?;
        touch_object(&connection, plugin_id, key)?;
        Ok(Some(bytes))
    }

    /// Pins the current manifest generation and returns a lease. `None` means
    /// the key does not exist; an empty object still opens a lease so a caller
    /// can tell "absent" from "zero bytes".
    pub fn open_read(&self, plugin_id: &str, key: &str) -> Result<Option<BlobLease>, BlobError> {
        let _activity = self.activity()?;
        valid_key(key)?;
        let connection = self.open()?;
        let row: Option<(String, u64, Option<String>)> = connection
            .query_row(
                "SELECT manifest_json, size_bytes, content_type FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(BlobError::Database)?;
        let Some((manifest, size, content_type)) = row else {
            return Ok(None);
        };
        let chunks = parse_manifest(&manifest)?;
        touch_object(&connection, plugin_id, key)?;
        let id = self.leases.insert(now_ms(), plugin_id, size, chunks);
        Ok(Some(BlobLease {
            id,
            size_bytes: size,
            content_type,
        }))
    }

    /// Reads from a pinned manifest at any offset. One call returns at most
    /// `MAX_READ_BYTES`; omitting `length` asks for the next block, not for the
    /// whole rest of the object.
    pub fn read_lease(
        &self,
        plugin_id: &str,
        read_id: &str,
        offset: u64,
        length: Option<u64>,
    ) -> Result<Vec<u8>, BlobError> {
        let _activity = self.activity()?;
        if length.is_some_and(|length| length > MAX_READ_BYTES) {
            return Err(BlobError::TooLarge);
        }
        let Some((size, chunks)) = self.leases.read(now_ms(), plugin_id, read_id) else {
            return Err(BlobError::NotFound);
        };
        if offset > size {
            return Err(BlobError::Invalid);
        }
        let length = length.unwrap_or(MAX_READ_BYTES);
        let end = offset.saturating_add(length).min(size);
        self.read_range(plugin_id, &chunks, offset, end)
    }

    pub fn close_read(&self, plugin_id: &str, read_id: &str) -> Result<(), BlobError> {
        let _activity = self.activity()?;
        if self.leases.remove(plugin_id, read_id) {
            Ok(())
        } else {
            Err(BlobError::NotFound)
        }
    }

    /// Copies `[offset, end)` out of one manifest. The caller has already
    /// validated the bounds; a short read means the chunk tree and metadata
    /// disagree, which is reported as an invalid Blob state.
    fn read_range(
        &self,
        plugin_id: &str,
        chunks: &[ManifestChunk],
        offset: u64,
        end: u64,
    ) -> Result<Vec<u8>, BlobError> {
        if end <= offset {
            return Ok(Vec::new());
        }
        let root = self.plugin_chunks(plugin_id)?;
        let mut output = Vec::with_capacity((end - offset) as usize);
        let mut position = 0u64;
        for chunk in chunks {
            let chunk_end = position + chunk.length;
            if chunk_end > offset && position < end {
                let bytes = tree::read(&root, &chunk.hash, chunk.length)?;
                let start = offset.saturating_sub(position) as usize;
                let stop = (end - position).min(chunk.length) as usize;
                output.extend_from_slice(&bytes[start..stop]);
            }
            position = chunk_end;
            if position >= end {
                break;
            }
        }
        if output.len() as u64 != end - offset {
            return Err(BlobError::Invalid);
        }
        Ok(output)
    }

    pub fn list(
        &self,
        plugin_id: &str,
        prefix: &str,
        cursor: Option<&str>,
        limit: Option<u32>,
    ) -> Result<BlobPage, BlobError> {
        let _activity = self.activity()?;
        if prefix.len() > MAX_KEY_BYTES || prefix.contains('\0') {
            return Err(BlobError::Invalid);
        }
        if let Some(cursor) = cursor {
            valid_key(cursor)?;
        }
        let limit = limit.unwrap_or(LIST_DEFAULT).clamp(1, LIST_MAX) as u64;
        let connection = self.open()?;
        let mut statement = connection
            .prepare(
                "SELECT key, size_bytes, content_type, revision, updated_at FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2
                   AND key > ?3 AND substr(key, 1, length(?4)) = ?4
                 ORDER BY key LIMIT ?5",
            )
            .map_err(BlobError::Database)?;
        let items = statement
            .query_map(
                params![
                    plugin_id,
                    DEFAULT_NAMESPACE,
                    cursor.unwrap_or(""),
                    prefix,
                    limit + 1
                ],
                |row| {
                    Ok(BlobMeta {
                        key: row.get(0)?,
                        size_bytes: row.get(1)?,
                        content_type: row.get(2)?,
                        revision: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                },
            )
            .map_err(BlobError::Database)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(BlobError::Database)?;
        let more = items.len() as u64 > limit;
        let items = items.into_iter().take(limit as usize).collect::<Vec<_>>();
        let next = if more {
            items.last().map(|item| item.key.clone())
        } else {
            None
        };
        Ok(BlobPage { items, next })
    }

    /// Idempotent: a missing key is a successful delete. An `expected`
    /// revision that does not match the current object is a conflict.
    pub fn delete(
        &self,
        plugin_id: &str,
        key: &str,
        expected: Option<Option<&str>>,
    ) -> Result<bool, BlobError> {
        let _activity = self.activity()?;
        valid_key(key)?;
        let mut connection = self.open()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(BlobError::Database)?;
        let current: Option<String> = transaction
            .query_row(
                "SELECT revision FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
                |row| row.get(0),
            )
            .optional()
            .map_err(BlobError::Database)?;
        match (expected, &current) {
            (None, _) => {}
            (Some(None), Some(_)) => return Err(BlobError::RevisionConflict),
            (Some(Some(expected)), Some(revision)) if expected != revision => {
                return Err(BlobError::RevisionConflict);
            }
            (Some(Some(_)), None) => return Err(BlobError::RevisionConflict),
            _ => {}
        }
        let Some(_) = current else {
            return Ok(false);
        };
        let manifest: Vec<ManifestChunk> = transaction
            .query_row(
                "SELECT manifest_json FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
                |row| row.get::<_, String>(0),
            )
            .map_err(BlobError::Database)
            .and_then(|json| parse_manifest(&json))?;
        transaction
            .execute(
                "DELETE FROM blob_object_chunk
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
            )
            .map_err(BlobError::Database)?;
        transaction
            .execute(
                "DELETE FROM blob_object WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
            )
            .map_err(BlobError::Database)?;
        adjust_refs(&transaction, plugin_id, &manifest, &[], now_ms())?;
        let limit = quota_limit(&transaction, plugin_id)?;
        let used: u64 = transaction
            .query_row(
                "SELECT coalesce(sum(size_bytes), 0) FROM blob_object WHERE plugin_id = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)?;
        sync_quota(&transaction, plugin_id, limit, used, now_ms())?;
        transaction.commit().map_err(BlobError::Database)?;
        Ok(true)
    }

    /// Lists every plugin that currently stores objects, for the settings
    /// page. A store that was never created stays untouched: reading the
    /// overview must not create `plugin-blobs/` or initialize a database, so
    /// an installation that never used Blob renders no entry at all.
    pub fn overview(&self) -> Result<Vec<BlobOverview>, BlobError> {
        Ok(self.settings_overview()?.rows)
    }

    pub fn settings_overview(&self) -> Result<super::BlobSettingsOverview, BlobError> {
        let _activity = self.activity()?;
        if !self.index_path().try_exists().map_err(BlobError::Io)? {
            return Ok(super::BlobSettingsOverview::default());
        }
        let db = self.open()?;
        let rows = Self::overview_rows(&db, false)?;
        let has_diagnostics = !rows.is_empty()
            || db
                .query_row("SELECT EXISTS(SELECT 1 FROM blob_chunk)", [], |row| {
                    row.get::<_, bool>(0)
                })
                .map_err(BlobError::Database)?
            || (super::schema::version(&db).map_err(BlobError::Database)?
                >= super::schema::AUDIT_VERSION
                && db
                    .query_row("SELECT EXISTS(SELECT 1 FROM blob_audit)", [], |row| {
                        row.get::<_, bool>(0)
                    })
                    .map_err(BlobError::Database)?);
        Ok(super::BlobSettingsOverview {
            rows,
            has_diagnostics,
        })
    }

    // A deleted plugin object can leave physical chunks until GC. Count
    // these in diagnostics but never offer management actions on a ghost row.
    pub(super) fn overview_rows(
        connection: &Connection,
        include_pending: bool,
    ) -> Result<Vec<BlobOverview>, BlobError> {
        let mut statement = connection
            .prepare(
                "WITH ids AS (
                    SELECT plugin_id FROM blob_object
                    UNION SELECT plugin_id FROM blob_chunk WHERE ?2
                 )
                 SELECT ids.plugin_id,
                        coalesce(q.limit_bytes, ?1),
                        coalesce(sum(o.size_bytes), 0),
                        count(o.key),
                        coalesce((
                          SELECT sum(c.length) FROM blob_chunk c
                          WHERE c.plugin_id = ids.plugin_id
                        ), 0)
                   FROM ids
                   LEFT JOIN blob_object o ON o.plugin_id = ids.plugin_id
                   LEFT JOIN blob_quota q ON q.plugin_id = ids.plugin_id
                  GROUP BY ids.plugin_id
                  ORDER BY ids.plugin_id",
            )
            .map_err(BlobError::Database)?;
        let rows = statement
            .query_map(
                params![super::params::DEFAULT_QUOTA_BYTES, include_pending],
                |row| {
                    Ok(BlobOverview {
                        plugin_id: row.get(0)?,
                        limit_bytes: row.get(1)?,
                        used_bytes: row.get(2)?,
                        object_count: row.get(3)?,
                        physical_bytes: row.get(4)?,
                    })
                },
            )
            .map_err(BlobError::Database)?;
        rows.collect::<rusqlite::Result<Vec<BlobOverview>>>()
            .map_err(BlobError::Database)
    }

    pub fn usage(&self, plugin_id: &str) -> Result<BlobUsage, BlobError> {
        let _activity = self.activity()?;
        self.current_usage(plugin_id)
    }

    fn current_usage(&self, plugin_id: &str) -> Result<BlobUsage, BlobError> {
        // Read all counters from one SQLite snapshot, even during concurrent writes.
        self.open()?
            .query_row(
                "SELECT coalesce((SELECT limit_bytes FROM blob_quota WHERE plugin_id = ?1), ?2),
                        coalesce(sum(size_bytes), 0), count(*),
                        (SELECT coalesce(sum(length), 0) FROM blob_chunk WHERE plugin_id = ?1)
                 FROM blob_object WHERE plugin_id = ?1",
                params![plugin_id, super::params::DEFAULT_QUOTA_BYTES],
                |row| {
                    Ok(BlobUsage {
                        limit_bytes: row.get(0)?,
                        used_bytes: row.get(1)?,
                        object_count: row.get(2)?,
                        physical_bytes: row.get(3)?,
                    })
                },
            )
            .map_err(BlobError::Database)
    }

    /// Sets the quota a user granted this plugin and immediately drops cache
    /// objects until the remaining objects fit. Non-cache objects are never
    /// evicted: if they alone exceed the new limit, `usage` reports the
    /// overflow and the next write fails with `storage_full`.
    pub fn set_quota(&self, plugin_id: &str, limit: u64) -> Result<BlobUsage, BlobError> {
        let _activity = self.activity()?;
        if limit > MAX_QUOTA_BYTES {
            return Err(BlobError::Invalid);
        }
        let mut connection = self.open()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(BlobError::Database)?;
        let now = now_ms();
        let previous: Option<u64> = transaction
            .query_row(
                "SELECT limit_bytes FROM blob_quota WHERE plugin_id = ?1",
                [plugin_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(BlobError::Database)?;
        transaction
            .execute(
                "INSERT INTO blob_quota (plugin_id, limit_bytes, used_bytes, object_count, updated_at)
                 VALUES (?1, ?2, 0, 0, ?3)
                 ON CONFLICT (plugin_id) DO UPDATE SET
                   limit_bytes = excluded.limit_bytes,
                   updated_at = excluded.updated_at",
                params![plugin_id, limit, now],
            )
            .map_err(BlobError::Database)?;
        evict_cache(&transaction, plugin_id, limit, None, 0, 0, now)?;
        let used = used_bytes(&transaction, plugin_id)?;
        sync_quota(&transaction, plugin_id, limit, used, now)?;
        if previous != Some(limit) {
            audit::record(
                &transaction,
                &BlobAuditEntry::grant(plugin_id, previous, limit),
            )
            .map_err(BlobError::Database)?;
        }
        transaction.commit().map_err(BlobError::Database)?;
        self.current_usage(plugin_id)
    }

    /// Removes everything one plugin stored: objects, chunks, uploads, GC
    /// records and its quota grant, then the chunk tree on disk. Called when
    /// the user uninstalls a plugin and chooses to delete its private data; an
    /// uninstall that keeps private data leaves the store untouched.
    ///
    /// Metadata goes first, so a chunk file that cannot be removed (a locked
    /// handle on Windows, a read-only directory) is left orphaned rather than
    /// becoming addressable again. Purge is idempotent and leaves no quota row:
    /// a reinstall starts at the default limit.
    pub fn purge(&self, plugin_id: &str) -> Result<(), BlobError> {
        self.erase(plugin_id, false)
    }

    /// Removes the objects, chunks, unfinished uploads and GC records of one
    /// plugin but keeps the quota grant the user made, then reports the
    /// remaining usage. This is what "清理插件" in the settings page does: the
    /// plugin rebuilds what it still needs under the same grant, and live
    /// reads of the deleted generation end because their leases are revoked.
    pub fn clear(&self, plugin_id: &str) -> Result<BlobUsage, BlobError> {
        self.erase(plugin_id, true)?;
        self.current_usage(plugin_id)
    }

    fn erase(&self, plugin_id: &str, keep_quota: bool) -> Result<(), BlobError> {
        if keep_quota {
            self.gate()?;
        }
        let _files = self.file_cleanup();
        // Uninstall can run before the first plugin request after launch.
        let root = self.configured_root()?;
        tree::owned(&root).map_err(|_| BlobError::Unavailable)?;
        let mut connection = self.open_for_management()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(BlobError::Database)?;
        let chunks = tree::index(&transaction, Some(plugin_id))?;
        let removed_bytes = used_bytes(&transaction, plugin_id)?;
        let removed_objects = object_count(&transaction, plugin_id)?;
        let uploads: Vec<String> = {
            let mut statement = transaction
                .prepare("SELECT id FROM blob_upload WHERE plugin_id = ?1")
                .map_err(BlobError::Database)?;
            let rows = statement
                .query_map([plugin_id], |row| row.get(0))
                .map_err(BlobError::Database)?;
            rows.collect::<rusqlite::Result<Vec<String>>>()
                .map_err(BlobError::Database)?
        };
        let mut statements = vec![
            "DELETE FROM blob_object_chunk WHERE plugin_id = ?1",
            "DELETE FROM blob_object WHERE plugin_id = ?1",
            "DELETE FROM blob_chunk WHERE plugin_id = ?1",
            "DELETE FROM blob_gc WHERE plugin_id = ?1",
            "DELETE FROM blob_upload WHERE plugin_id = ?1",
        ];
        if !keep_quota {
            statements.push("DELETE FROM blob_quota WHERE plugin_id = ?1");
        }
        let mut removed = 0;
        for statement in statements {
            removed += transaction
                .execute(statement, [plugin_id])
                .map_err(BlobError::Database)?;
        }
        if keep_quota {
            let limit = quota_limit(&transaction, plugin_id)?;
            sync_quota(&transaction, plugin_id, limit, 0, now_ms())?;
        }
        if removed > 0 {
            audit::record(
                &transaction,
                &BlobAuditEntry::cleanup(plugin_id, removed_bytes, removed_objects, keep_quota),
            )
            .map_err(BlobError::Database)?;
        }
        transaction.commit().map_err(BlobError::Database)?;
        for id in uploads {
            let _ = fs::remove_file(self.upload_path(&id));
        }
        let _ = tree::remove_chunks(&root, &chunks);
        self.leases.purge_plugin(plugin_id);
        Ok(())
    }

    /// Drops expired uploads and reclaims chunks whose grace window has
    /// passed. Startup and the hourly background task both call this; nothing
    /// here touches an object a plugin can still address.
    /// Returns the plugins whose physical chunk set changed, so the host can
    /// push `storage.changed` with kind `gc` after reclaiming files.
    pub fn sweep(&self) -> Result<Vec<String>, BlobError> {
        self.sweep_at(now_ms())
    }

    fn sweep_at(&self, now: u64) -> Result<Vec<String>, BlobError> {
        let _files = self.file_cleanup();
        let mut changed = std::collections::BTreeSet::new();
        let connection = self.open()?;
        // A reader pinned this manifest generation before the object was
        // overwritten or deleted. Its chunks stay until the lease closes or
        // idles out, even when the grace window has already passed.
        let pinned = self.leases.expire(now);
        let upload_cutoff = now.saturating_sub(UPLOAD_TTL_MS);
        let stale_uploads: Vec<String> = {
            let mut statement = connection
                .prepare("SELECT id FROM blob_upload WHERE created_at <= ?1")
                .map_err(BlobError::Database)?;
            let rows = statement
                .query_map([upload_cutoff], |row| row.get(0))
                .map_err(BlobError::Database)?;
            rows.collect::<rusqlite::Result<Vec<String>>>()
                .map_err(BlobError::Database)?
        };
        if !stale_uploads.is_empty() {
            connection
                .execute(
                    "DELETE FROM blob_upload WHERE created_at <= ?1",
                    [upload_cutoff],
                )
                .map_err(BlobError::Database)?;
            for id in stale_uploads {
                let _ = fs::remove_file(self.upload_path(&id));
            }
        }

        let chunk_cutoff = now.saturating_sub(GC_GRACE_MS);
        let stale_chunks: Vec<(String, String, u64)> = {
            let mut statement = connection
                .prepare(
                    "SELECT g.plugin_id, g.hash, c.length FROM blob_gc g
                     JOIN blob_chunk c ON c.plugin_id = g.plugin_id AND c.hash = g.hash
                     WHERE c.refs = 0 AND g.orphaned_at <= ?1",
                )
                .map_err(BlobError::Database)?;
            let rows = statement
                .query_map([chunk_cutoff], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .map_err(BlobError::Database)?;
            rows.collect::<rusqlite::Result<Vec<(String, String, u64)>>>()
                .map_err(BlobError::Database)?
        };
        for (plugin_id, hash, length) in stale_chunks {
            if pinned.contains(&(plugin_id.clone(), hash.clone())) {
                continue;
            }
            if let Ok(root) = self.plugin_chunks(&plugin_id)
                && let Ok(path) = tree::file(&root, &hash)
                && tree::read(&root, &hash, length).is_ok()
            {
                let _ = fs::remove_file(path);
            }
            changed.insert(plugin_id.clone());
            connection
                .execute(
                    "DELETE FROM blob_gc WHERE plugin_id = ?1 AND hash = ?2",
                    params![plugin_id, hash],
                )
                .map_err(BlobError::Database)?;
            connection
                .execute(
                    "DELETE FROM blob_chunk WHERE plugin_id = ?1 AND hash = ?2",
                    params![plugin_id, hash],
                )
                .map_err(BlobError::Database)?;
        }

        // A writer can crash after installing chunk files but before the
        // metadata transaction commits. Those rows are unreferenced and were
        // never marked in `blob_gc`, so age them out by their creation time.
        let orphan_chunks: Vec<(String, String, u64)> = {
            let mut statement = connection
                .prepare(
                    "SELECT c.plugin_id, c.hash, c.length FROM blob_chunk c
                     WHERE c.refs = 0 AND c.created_at <= ?1
                       AND NOT EXISTS (
                         SELECT 1 FROM blob_gc g
                         WHERE g.plugin_id = c.plugin_id AND g.hash = c.hash
                       )",
                )
                .map_err(BlobError::Database)?;
            let rows = statement
                .query_map([chunk_cutoff], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .map_err(BlobError::Database)?;
            rows.collect::<rusqlite::Result<Vec<(String, String, u64)>>>()
                .map_err(BlobError::Database)?
        };
        for (plugin_id, hash, length) in orphan_chunks {
            if pinned.contains(&(plugin_id.clone(), hash.clone())) {
                continue;
            }
            if let Ok(root) = self.plugin_chunks(&plugin_id)
                && let Ok(path) = tree::file(&root, &hash)
                && tree::read(&root, &hash, length).is_ok()
            {
                let _ = fs::remove_file(path);
            }
            changed.insert(plugin_id.clone());
            connection
                .execute(
                    "DELETE FROM blob_chunk WHERE plugin_id = ?1 AND hash = ?2",
                    params![plugin_id, hash],
                )
                .map_err(BlobError::Database)?;
        }
        Ok(changed.into_iter().collect())
    }

    /// Body of one unfinished upload. The id is host-generated, so a plugin
    /// never contributes a path segment here.
    fn upload_path(&self, upload_id: &str) -> PathBuf {
        self.upload_root().join(format!("{upload_id}.part"))
    }

    fn plugin_chunks(&self, plugin_id: &str) -> Result<PathBuf, BlobError> {
        let root = self.data_root();
        tree::owned(&root).map_err(|_| BlobError::Unavailable)?;
        tree::directory(&root, plugin_id, false)
    }
}

fn valid_key(value: &str) -> Result<(), BlobError> {
    let bytes = value.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_KEY_BYTES
        || bytes.contains(&0)
        || value.contains("..")
        || value.starts_with('/')
        || value.starts_with('\\')
        || value.contains('\\')
        || value.contains(':')
    {
        return Err(BlobError::Invalid);
    }
    Ok(())
}

fn valid_content_type(value: Option<&str>) -> Result<(), BlobError> {
    if let Some(content_type) = value
        && (content_type.is_empty() || content_type.len() > 255 || content_type.contains('\0'))
    {
        return Err(BlobError::Invalid);
    }
    Ok(())
}

/// Hashes a staged upload block by block and installs each chunk as it is
/// read, so peak memory stays at one chunk no matter how large the object is.
fn stream_chunks(
    path: &Path,
    size: u64,
    chunks_root: &Path,
) -> Result<Vec<ManifestChunk>, BlobError> {
    let mut file = fs::File::open(path).map_err(BlobError::Io)?;
    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut remaining = size;
    let mut chunks = Vec::new();
    while remaining > 0 {
        let take = remaining.min(CHUNK_BYTES as u64) as usize;
        file.read_exact(&mut buffer[..take])
            .map_err(BlobError::Io)?;
        let hash = crate::sync::causal::hash(&buffer[..take]);
        install_chunk(chunks_root, &hash, &buffer[..take])?;
        chunks.push(ManifestChunk {
            hash,
            length: take as u64,
        });
        remaining -= take as u64;
    }
    Ok(chunks)
}

fn chunk_manifest(bytes: &[u8]) -> Vec<ManifestChunk> {
    if bytes.is_empty() {
        return Vec::new();
    }
    bytes
        .chunks(CHUNK_BYTES)
        .map(|chunk| ManifestChunk {
            hash: crate::sync::causal::hash(chunk),
            length: chunk.len() as u64,
        })
        .collect()
}

fn parse_manifest(json: &str) -> Result<Vec<ManifestChunk>, BlobError> {
    serde_json::from_str(json).map_err(|_| BlobError::Invalid)
}

fn write_chunks(root: &Path, bytes: &[u8], chunks: &[ManifestChunk]) -> Result<(), BlobError> {
    let mut offset = 0usize;
    for chunk in chunks {
        let start = offset;
        let end = offset + chunk.length as usize;
        offset = end;
        install_chunk(root, &chunk.hash, &bytes[start..end])?;
    }
    Ok(())
}

/// Installs one chunk without ever overwriting an existing file: a concurrent
/// writer may have installed the same content-addressed chunk first, and that
/// is a dedup hit rather than an error.
fn install_chunk(root: &Path, hash: &str, bytes: &[u8]) -> Result<(), BlobError> {
    let path = tree::file(root, hash)?;
    if fs::symlink_metadata(&path).is_ok() {
        return tree::read(root, hash, bytes.len() as u64).map(drop);
    }
    let temporary = root.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
    let mut file = fs::File::create_new(&temporary).map_err(BlobError::Io)?;
    #[cfg(test)]
    let write = faults::short_write(faults::Point::ChunkWrite, &mut file, bytes)
        .and_then(|()| file.write_all(bytes));
    #[cfg(not(test))]
    let write = file.write_all(bytes);
    drop(file);
    if let Err(error) = write {
        let _ = fs::remove_file(&temporary);
        return Err(BlobError::Io(error));
    }
    #[cfg(test)]
    let renamed =
        faults::fail_point(faults::Point::ChunkRename).and_then(|()| fs::rename(&temporary, &path));
    #[cfg(not(test))]
    let renamed = fs::rename(&temporary, &path);
    match renamed {
        Ok(()) => Ok(()),
        Err(_) if path.exists() => {
            let _ = fs::remove_file(&temporary);
            tree::read(root, hash, bytes.len() as u64).map(drop)
        }
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            Err(BlobError::Io(error))
        }
    }
}

/// Applies the refcount delta between the old and new manifest of one object.
/// A chunk that reaches zero references becomes a GC candidate instead of being
/// deleted here: the sweep removes it after the grace window, so a reader that
/// already opened the old revision never finds a missing file.
fn adjust_refs(
    transaction: &rusqlite::Transaction<'_>,
    plugin_id: &str,
    previous: &[ManifestChunk],
    next: &[ManifestChunk],
    now: u64,
) -> Result<(), BlobError> {
    let mut delta: BTreeMap<&str, i64> = BTreeMap::new();
    for chunk in previous {
        *delta.entry(chunk.hash.as_str()).or_default() -= 1;
    }
    for chunk in next {
        *delta.entry(chunk.hash.as_str()).or_default() += 1;
    }
    for (hash, change) in delta {
        if change == 0 {
            continue;
        }
        transaction
            .execute(
                "UPDATE blob_chunk SET refs = max(0, refs + ?3)
                 WHERE plugin_id = ?1 AND hash = ?2",
                params![plugin_id, hash, change],
            )
            .map_err(BlobError::Database)?;
        let refs: Option<i64> = transaction
            .query_row(
                "SELECT refs FROM blob_chunk WHERE plugin_id = ?1 AND hash = ?2",
                params![plugin_id, hash],
                |row| row.get(0),
            )
            .optional()
            .map_err(BlobError::Database)?;
        if refs == Some(0) {
            transaction
                .execute(
                    "INSERT INTO blob_gc (plugin_id, hash, orphaned_at) VALUES (?1, ?2, ?3)
                     ON CONFLICT (plugin_id, hash) DO UPDATE SET orphaned_at = excluded.orphaned_at",
                    params![plugin_id, hash, now],
                )
                .map_err(BlobError::Database)?;
        } else if change > 0 {
            transaction
                .execute(
                    "DELETE FROM blob_gc WHERE plugin_id = ?1 AND hash = ?2",
                    params![plugin_id, hash],
                )
                .map_err(BlobError::Database)?;
        }
    }
    Ok(())
}

/// Records that a plugin just read an object. Cache eviction orders by this
/// value, so an object read recently outlives one that was only written long
/// ago.
fn touch_object(connection: &Connection, plugin_id: &str, key: &str) -> Result<(), BlobError> {
    connection
        .execute(
            // Reads and replacements in the same millisecond still have an order.
            "UPDATE blob_object SET last_used_at = max(?4, coalesce((
                SELECT max(last_used_at) + 1 FROM blob_object
                WHERE plugin_id = ?1 AND namespace = ?2 AND cache = 1
             ), 0)) WHERE plugin_id = ?1 AND namespace = ?2 AND cache = 1 AND key = ?3",
            params![plugin_id, DEFAULT_NAMESPACE, key, now_ms()],
        )
        .map_err(BlobError::Database)?;
    Ok(())
}

fn used_bytes(connection: &Connection, plugin_id: &str) -> Result<u64, BlobError> {
    connection
        .query_row(
            "SELECT coalesce(sum(size_bytes), 0) FROM blob_object WHERE plugin_id = ?1",
            [plugin_id],
            |row| row.get(0),
        )
        .map_err(BlobError::Database)
}

fn object_count(connection: &Connection, plugin_id: &str) -> Result<u64, BlobError> {
    connection
        .query_row(
            "SELECT count(*) FROM blob_object WHERE plugin_id = ?1",
            [plugin_id],
            |row| row.get(0),
        )
        .map_err(BlobError::Database)
}

/// Deletes cache objects until `used + reserved_bytes` and the object count fit
/// the quota. The object being written is never a candidate, because its
/// manifest and refcounts are adjusted separately by the caller. A plugin
/// without cache objects keeps its data and gets `storage_full` from the
/// caller instead.
fn evict_cache(
    transaction: &rusqlite::Transaction<'_>,
    plugin_id: &str,
    limit: u64,
    incoming_key: Option<&str>,
    reserved_bytes: u64,
    reserve_slots: u64,
    now: u64,
) -> Result<(), BlobError> {
    let mut used = used_bytes(transaction, plugin_id)?;
    let mut count = object_count(transaction, plugin_id)?;
    loop {
        if used.saturating_add(reserved_bytes) <= limit
            && count.saturating_add(reserve_slots) <= MAX_OBJECTS
        {
            return Ok(());
        }
        let victim: Option<(String, String, u64)> = transaction
            .query_row(
                "SELECT key, manifest_json, size_bytes FROM blob_object
                 WHERE plugin_id = ?1 AND namespace = ?2 AND cache = 1 AND key != ?3
                 ORDER BY last_used_at ASC, updated_at ASC, key ASC
                 LIMIT 1",
                params![plugin_id, DEFAULT_NAMESPACE, incoming_key.unwrap_or("")],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(BlobError::Database)?;
        let Some((key, manifest, size)) = victim else {
            return Ok(());
        };
        let chunks = parse_manifest(&manifest)?;
        transaction
            .execute(
                "DELETE FROM blob_object_chunk
                 WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
            )
            .map_err(BlobError::Database)?;
        transaction
            .execute(
                "DELETE FROM blob_object WHERE plugin_id = ?1 AND namespace = ?2 AND key = ?3",
                params![plugin_id, DEFAULT_NAMESPACE, key],
            )
            .map_err(BlobError::Database)?;
        adjust_refs(transaction, plugin_id, &chunks, &[], now)?;
        used -= size;
        count -= 1;
    }
}

fn quota_limit(connection: &Connection, plugin_id: &str) -> Result<u64, BlobError> {
    let limit: Option<u64> = connection
        .query_row(
            "SELECT limit_bytes FROM blob_quota WHERE plugin_id = ?1",
            [plugin_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(BlobError::Database)?;
    Ok(limit.unwrap_or(super::params::DEFAULT_QUOTA_BYTES))
}

fn sync_quota(
    transaction: &rusqlite::Transaction<'_>,
    plugin_id: &str,
    limit: u64,
    used: u64,
    now: u64,
) -> Result<(), BlobError> {
    let count: u64 = transaction
        .query_row(
            "SELECT count(*) FROM blob_object WHERE plugin_id = ?1",
            [plugin_id],
            |row| row.get(0),
        )
        .map_err(BlobError::Database)?;
    transaction
        .execute(
            "INSERT INTO blob_quota (plugin_id, limit_bytes, used_bytes, object_count, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (plugin_id) DO UPDATE SET
               limit_bytes = excluded.limit_bytes,
               used_bytes = excluded.used_bytes,
               object_count = excluded.object_count,
               updated_at = excluded.updated_at",
            params![plugin_id, limit, used, count, now],
        )
        .map_err(BlobError::Database)?;
    Ok(())
}

fn next_revision() -> String {
    let now = now_ms();
    loop {
        let last = REVISION.load(Ordering::Relaxed);
        let next = now.max(last + 1);
        if REVISION
            .compare_exchange(last, next, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            return format!("{next:016x}");
        }
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::blob::BlobIdentity;
    use crate::infrastructure::plugins::blob::params::DEFAULT_QUOTA_BYTES;
    use crate::infrastructure::plugins::blob::tests::TemporaryRoot;

    fn write<'a>(key: &'a str, bytes: &'a [u8]) -> BlobWrite<'a> {
        BlobWrite {
            key,
            bytes,
            content_type: None,
            expected: None,
            cache: false,
        }
    }

    #[test]
    fn put_roundtrips_bytes_without_parsing_them() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let payload = [0, 1, 2, 255, 254, 0, 128];
        let meta = storage
            .put(
                "demo.plugin",
                Some("publisher"),
                Some("key"),
                write("body", &payload),
            )
            .unwrap();
        assert_eq!(meta.size_bytes, payload.len() as u64);
        assert_eq!(
            storage.get("demo.plugin", "body", 0, None).unwrap(),
            Some(payload.to_vec())
        );
        assert_eq!(storage.stat("demo.plugin", "body").unwrap(), Some(meta));
    }

    #[test]
    fn mount_refuses_objects_recorded_under_another_publisher() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let alice = BlobIdentity {
            publisher: "alice".into(),
            key_id: Some("catalog-key".into()),
        };
        let bob = BlobIdentity {
            publisher: "bob".into(),
            key_id: Some("catalog-key".into()),
        };
        storage
            .put(
                "demo.plugin",
                Some("alice"),
                Some("catalog-key"),
                write("body", b"private"),
            )
            .unwrap();
        storage.mount("demo.plugin", Some(&alice)).unwrap();
        assert!(matches!(
            storage.mount("demo.plugin", Some(&bob)),
            Err(BlobError::IdentityMismatch)
        ));
        assert!(matches!(
            storage.mount("demo.plugin", None),
            Err(BlobError::IdentityMismatch)
        ));
        assert!(matches!(
            storage.mount_for_write("demo.plugin", Some(&bob)),
            Err(BlobError::IdentityMismatch)
        ));
        // The settings page reads counters without an identity and keeps
        // offering cleanup; only plugin data-plane calls are refused.
        assert_eq!(
            storage.get("demo.plugin", "body", 0, None).unwrap(),
            Some(b"private".to_vec())
        );
        assert_eq!(storage.usage("demo.plugin").unwrap().used_bytes, 7);
    }

    #[test]
    fn mount_for_write_claims_legacy_rows_for_the_current_publisher() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let alice = BlobIdentity {
            publisher: "alice".into(),
            key_id: Some("catalog-key".into()),
        };
        let bob = BlobIdentity {
            publisher: "bob".into(),
            key_id: Some("catalog-key".into()),
        };
        storage
            .put("demo.plugin", None, None, write("old", b"legacy"))
            .unwrap();
        // Reads leave legacy rows unclaimed, so either identity can still
        // mount them once; the first write decides who owns them.
        storage.mount("demo.plugin", Some(&alice)).unwrap();
        storage.mount("demo.plugin", Some(&bob)).unwrap();
        storage
            .mount_for_write("demo.plugin", Some(&alice))
            .unwrap();
        let (publisher, key_id): (Option<String>, Option<String>) = root
            .connection()
            .query_row(
                "SELECT publisher, key_id FROM blob_object
                 WHERE plugin_id = 'demo.plugin' AND key = 'old'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(publisher.as_deref(), Some("alice"));
        assert_eq!(key_id.as_deref(), Some("catalog-key"));
        assert!(matches!(
            storage.mount("demo.plugin", Some(&bob)),
            Err(BlobError::IdentityMismatch)
        ));
        assert!(matches!(
            storage.mount("demo.plugin", None),
            Err(BlobError::IdentityMismatch)
        ));
    }

    #[test]
    fn mount_does_not_create_the_metadata_database() {
        let root = TemporaryRoot::new();
        let storage = BlobStorage::at(&root.0);
        let alice = BlobIdentity {
            publisher: "alice".into(),
            key_id: None,
        };
        storage.mount("demo.plugin", Some(&alice)).unwrap();
        storage
            .mount_for_write("demo.plugin", Some(&alice))
            .unwrap();
        assert!(!root.0.join("index.sqlite3").exists());
    }

    #[test]
    fn get_reads_any_window() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let payload: Vec<u8> = (0..MAX_WRITE_BYTES as usize)
            .map(|index| index as u8)
            .collect();
        storage
            .put("demo.plugin", None, None, write("big", &payload))
            .unwrap();
        assert_eq!(
            storage.get("demo.plugin", "big", 0, Some(16)).unwrap(),
            Some(payload[..16].to_vec())
        );
        let start = payload.len() - 8;
        assert_eq!(
            storage
                .get("demo.plugin", "big", start as u64, Some(32))
                .unwrap(),
            Some(payload[start..].to_vec())
        );
        assert_eq!(
            storage
                .get("demo.plugin", "big", payload.len() as u64, Some(4))
                .unwrap(),
            Some(Vec::new())
        );
        assert!(
            storage
                .get("demo.plugin", "big", payload.len() as u64 + 1, None)
                .is_err()
        );
    }

    #[test]
    fn overwrite_swaps_the_revision_and_keeps_referenced_chunks() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let first = storage
            .put("demo.plugin", None, None, write("body", b"first"))
            .unwrap();
        let shared = storage
            .put("demo.plugin", None, None, write("other", b"first"))
            .unwrap();
        let second = storage
            .put("demo.plugin", None, None, write("body", b"second"))
            .unwrap();
        assert_ne!(first.revision, second.revision);
        assert_eq!(
            storage.get("demo.plugin", "body", 0, None).unwrap(),
            Some(b"second".to_vec())
        );
        // The chunk still referenced by `other` survives the overwrite.
        assert_eq!(
            storage.get("demo.plugin", "other", 0, None).unwrap(),
            Some(b"first".to_vec())
        );
        assert_eq!(shared.size_bytes, 5);
        let usage = storage.usage("demo.plugin").unwrap();
        assert_eq!(usage.used_bytes, 11);
        assert_eq!(usage.object_count, 2);
        assert!(usage.physical_bytes <= 11);
    }

    #[test]
    fn expected_revision_guards_overwrite_and_delete() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let mut guarded = write("body", b"one");
        guarded.expected = Some(None);
        let first = storage.put("demo.plugin", None, None, guarded).unwrap();
        let mut again = write("body", b"two");
        again.expected = Some(None);
        assert!(matches!(
            storage.put("demo.plugin", None, None, again),
            Err(BlobError::RevisionConflict)
        ));
        let mut stale = write("body", b"two");
        stale.expected = Some(Some("stale"));
        assert!(matches!(
            storage.put("demo.plugin", None, None, stale),
            Err(BlobError::RevisionConflict)
        ));
        let mut replaced = write("body", b"two");
        replaced.expected = Some(Some(first.revision.as_str()));
        assert!(storage.put("demo.plugin", None, None, replaced).is_ok());
        assert!(matches!(
            storage.delete("demo.plugin", "body", Some(Some("stale"))),
            Err(BlobError::RevisionConflict)
        ));
    }

    #[test]
    fn delete_is_idempotent_and_reclaims_usage() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("body", b"content"))
            .unwrap();
        assert!(storage.delete("demo.plugin", "body", None).unwrap());
        assert!(!storage.delete("demo.plugin", "body", None).unwrap());
        let usage = storage.usage("demo.plugin").unwrap();
        assert_eq!(usage.used_bytes, 0);
        // The chunk file survives until the grace window ends, so a reader that
        // already opened the old revision never hits a missing file.
        assert_eq!(usage.physical_bytes, 7);
        storage.sweep_at(now_ms() + GC_GRACE_MS + 1).unwrap();
        assert_eq!(storage.usage("demo.plugin").unwrap().physical_bytes, 0);
    }

    #[test]
    fn list_pages_in_key_order_and_hides_content() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        for key in ["a", "b", "c", "d"] {
            storage
                .put("demo.plugin", None, None, write(key, b"x"))
                .unwrap();
        }
        let page = storage.list("demo.plugin", "", None, Some(2)).unwrap();
        assert_eq!(
            page.items
                .iter()
                .map(|item| item.key.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        let cursor = page.next.unwrap();
        let page = storage
            .list("demo.plugin", "", Some(&cursor), Some(2))
            .unwrap();
        assert_eq!(
            page.items
                .iter()
                .map(|item| item.key.as_str())
                .collect::<Vec<_>>(),
            ["c", "d"]
        );
        assert!(page.next.is_none());
        let page = storage.list("demo.plugin", "b", None, None).unwrap();
        assert_eq!(
            page.items
                .iter()
                .map(|item| item.key.as_str())
                .collect::<Vec<_>>(),
            ["b"]
        );
        assert!(page.next.is_none());
    }

    #[test]
    fn audit_upgrade_purges_before_first_plugin_call() {
        let root = TemporaryRoot::new();
        let s = root.storage();
        s.put("demo.plugin", None, None, write("old", b"private"))
            .unwrap();
        s.put("other.plugin", None, None, write("keep", b"retained"))
            .unwrap();
        // The only schema change between v3 and v4 was the audit table.
        root.connection()
            .execute_batch("DROP TABLE blob_audit; PRAGMA user_version=3;")
            .unwrap();
        drop(s);
        let cold = BlobStorage::at(&root.0);
        assert_eq!(cold.diagnostics().unwrap().schema_version, 3);
        assert!(cold.diagnostics().unwrap().audit.is_empty());
        cold.purge_if_present("demo.plugin").unwrap();
        let report = cold.diagnostics().unwrap();
        assert_eq!(report.schema_version, 4);
        assert_eq!(report.audit[0].action, "purge");

        cold.initialize().unwrap();
        assert!(cold.get("demo.plugin", "old", 0, None).unwrap().is_none());
        assert_eq!(
            cold.get("other.plugin", "keep", 0, None).unwrap().unwrap(),
            b"retained"
        );
    }

    #[test]
    fn audit_snapshot_counts_pending_chunks_until_gc() {
        let root = TemporaryRoot::new();
        let s = root.storage();
        s.put("demo.plugin", None, None, write("last", b"123456789"))
            .unwrap();
        s.delete("demo.plugin", "last", None).unwrap();
        assert!(s.overview().unwrap().is_empty());
        assert!(s.settings_overview().unwrap().has_diagnostics);
        let report = s.diagnostics().unwrap();
        assert_eq!(report.totals.used_bytes, 0);
        assert_eq!(report.totals.physical_bytes, 9);
        assert_eq!(report.plugins[0].physical_bytes, 9);
        s.sweep_at(now_ms() + GC_GRACE_MS + 1).unwrap();
        assert_eq!(s.diagnostics().unwrap().totals.physical_bytes, 0);
        assert!(!s.settings_overview().unwrap().has_diagnostics);
    }

    #[test]
    fn grants_and_cleanup_are_audited_without_content_or_paths() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put(
                "demo.plugin",
                None,
                None,
                write("secret/art", b"hidden payload"),
            )
            .unwrap();
        let granted = 50 * 1024 * 1024;
        storage.set_quota("demo.plugin", granted).unwrap();
        storage.clear("demo.plugin").unwrap();

        let diagnostics = storage.diagnostics().unwrap();
        assert_eq!(diagnostics.audit.len(), 2);
        let clear = &diagnostics.audit[0];
        assert_eq!(clear.action, "clear");
        assert_eq!(clear.plugin_id.as_deref(), Some("demo.plugin"));
        assert_eq!(clear.bytes, Some(14));
        assert_eq!(clear.object_count, Some(1));
        assert_eq!(clear.retained, Some(true));
        let grant = &diagnostics.audit[1];
        assert_eq!(grant.action, "grant");
        // The row already existed with the default limit because the object
        // was stored before the user granted a larger tier.
        assert_eq!(grant.old_limit_bytes, Some(DEFAULT_QUOTA_BYTES));
        assert_eq!(grant.new_limit_bytes, Some(granted));
        assert_eq!(diagnostics.totals.used_bytes, 0);

        let exported = serde_json::to_string(&diagnostics).unwrap();
        // The allow-listed export never carries content, keys, hashes or the
        // filesystem path of the store.
        assert!(!exported.contains("secret/art"));
        assert!(!exported.contains("hidden payload"));
        assert!(!exported.contains(&root.0.display().to_string()));
    }

    #[test]
    fn an_uninstall_purge_records_that_the_grant_was_not_retained() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("art", b"payload"))
            .unwrap();
        storage.set_quota("demo.plugin", 50 * 1024 * 1024).unwrap();
        storage.purge("demo.plugin").unwrap();
        let diagnostics = storage.diagnostics().unwrap();
        let purge = &diagnostics.audit[0];
        assert_eq!(purge.action, "purge");
        assert_eq!(purge.retained, Some(false));
        assert_eq!(purge.bytes, Some(7));
        assert!(diagnostics.plugins.is_empty());
        assert!(storage.settings_overview().unwrap().has_diagnostics);
    }

    #[test]
    fn diagnostics_do_not_create_a_store_that_was_never_used() {
        let root = TemporaryRoot::new();
        let storage = BlobStorage::at(&root.0);
        let diagnostics = storage.diagnostics().unwrap();
        assert!(diagnostics.plugins.is_empty());
        assert!(diagnostics.audit.is_empty());
        assert!(!storage.settings_overview().unwrap().has_diagnostics);
        assert!(!root.0.exists());
    }

    #[test]
    fn quota_and_limits_are_enforced_before_writing() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let big = vec![7u8; MAX_WRITE_BYTES as usize + 1];
        assert!(matches!(
            storage.put("demo.plugin", None, None, write("big", &big)),
            Err(BlobError::TooLarge)
        ));
        let connection = root.connection();
        connection
            .execute(
                "INSERT INTO blob_quota (plugin_id, limit_bytes, updated_at)
                 VALUES ('demo.plugin', 8, 0)",
                [],
            )
            .unwrap();
        drop(connection);
        assert!(matches!(
            storage.put("demo.plugin", None, None, write("body", b"123456789")),
            Err(BlobError::Full)
        ));
        assert!(
            storage
                .put("demo.plugin", None, None, write("body", b"12345678"))
                .is_ok()
        );
    }

    #[test]
    fn keys_cannot_escape_their_namespace() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        for key in ["../x", "/etc/passwd", "a\\b", "a\0b", "a:b", ""] {
            assert!(
                storage
                    .put("demo.plugin", None, None, write(key, b"x"))
                    .is_err(),
                "{key:?}"
            );
        }
        assert!(
            storage
                .put("../plugin", None, None, write("body", b"x"))
                .is_err()
        );
    }

    #[test]
    fn plugins_do_not_share_chunks_or_usage() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("body", b"same"))
            .unwrap();
        storage
            .put("other.plugin", None, None, write("body", b"same"))
            .unwrap();
        assert_eq!(storage.usage("demo.plugin").unwrap().physical_bytes, 4);
        assert_eq!(storage.usage("other.plugin").unwrap().physical_bytes, 4);
    }

    fn upload<'a>(key: &'a str) -> BlobUploadRequest<'a> {
        BlobUploadRequest {
            key,
            size_hint: None,
            content_type: None,
            expected: None,
            cache: false,
        }
    }

    #[test]
    fn upload_streams_chunks_in_order_and_reads_back() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let first = vec![7u8; MAX_WRITE_BYTES as usize];
        let second = vec![9u8; 1_000];
        let created = storage
            .create_upload("demo.plugin", upload("streamed"))
            .unwrap();
        assert_eq!(created.offset, 0);
        let offset = storage
            .write_upload("demo.plugin", &created.id, 0, &first)
            .unwrap();
        assert_eq!(offset, MAX_WRITE_BYTES);
        let offset = storage
            .write_upload("demo.plugin", &created.id, offset, &second)
            .unwrap();
        assert_eq!(offset, MAX_WRITE_BYTES + 1_000);
        let meta = storage
            .finish_upload("demo.plugin", None, None, &created.id)
            .unwrap();
        assert_eq!(meta.size_bytes, MAX_WRITE_BYTES + 1_000);
        assert!(matches!(
            storage.get("demo.plugin", "streamed", 0, None),
            Err(BlobError::TooLarge)
        ));
        assert_eq!(
            storage
                .get("demo.plugin", "streamed", 0, Some(MAX_READ_BYTES))
                .unwrap()
                .unwrap(),
            first
        );
        assert_eq!(
            storage
                .get("demo.plugin", "streamed", MAX_READ_BYTES, None)
                .unwrap()
                .unwrap(),
            second
        );
        assert_eq!(
            storage
                .get("demo.plugin", "streamed", MAX_READ_BYTES - 1, Some(2))
                .unwrap()
                .unwrap(),
            [7, 9]
        );
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 0, b"x"),
            Err(BlobError::NotFound)
        ));
    }

    #[test]
    fn concurrent_uploads_share_a_staging_budget_per_plugin() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let a = storage.create_upload("demo.plugin", upload("a")).unwrap();
        let b = storage.create_upload("demo.plugin", upload("b")).unwrap();
        let c = storage.create_upload("other.plugin", upload("a")).unwrap();
        storage.open().unwrap().execute("INSERT INTO blob_quota (plugin_id, limit_bytes, updated_at) VALUES ('demo.plugin', 4, 0)", []).unwrap();
        storage
            .write_upload("demo.plugin", &a.id, 0, b"123")
            .unwrap();
        assert!(matches!(
            storage.write_upload("demo.plugin", &b.id, 0, b"45"),
            Err(BlobError::Full)
        ));
        storage
            .write_upload("other.plugin", &c.id, 0, b"45")
            .unwrap();
        storage
            .finish_upload("demo.plugin", None, None, &a.id)
            .unwrap();
        storage
            .write_upload("demo.plugin", &b.id, 0, b"45")
            .unwrap();
    }

    #[test]
    fn upload_rejects_gaps_replays_and_oversized_blocks() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let created = storage
            .create_upload("demo.plugin", upload("body"))
            .unwrap();
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 5, b"abc"),
            Err(BlobError::Invalid)
        ));
        assert_eq!(
            storage
                .write_upload("demo.plugin", &created.id, 0, b"abc")
                .unwrap(),
            3
        );
        // A retried block with the old offset must not duplicate bytes.
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 0, b"abc"),
            Err(BlobError::Invalid)
        ));
        let oversized = vec![0u8; MAX_WRITE_BYTES as usize + 1];
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 3, &oversized),
            Err(BlobError::TooLarge)
        ));
        assert!(matches!(
            storage.write_upload("demo.plugin", "missing", 0, b"x"),
            Err(BlobError::NotFound)
        ));
        assert!(matches!(
            storage.finish_upload("demo.plugin", None, None, "missing"),
            Err(BlobError::NotFound)
        ));
    }

    #[test]
    fn finish_honours_revision_expectations_and_size_hints() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("exists", b"one"))
            .unwrap();
        let revision = storage
            .stat("demo.plugin", "exists")
            .unwrap()
            .unwrap()
            .revision;
        let if_absent = storage
            .create_upload(
                "demo.plugin",
                BlobUploadRequest {
                    expected: Some(None),
                    ..upload("exists")
                },
            )
            .unwrap();
        storage
            .write_upload("demo.plugin", &if_absent.id, 0, b"two")
            .unwrap();
        assert!(matches!(
            storage.finish_upload("demo.plugin", None, None, &if_absent.id),
            Err(BlobError::RevisionConflict)
        ));
        let stale = storage
            .create_upload(
                "demo.plugin",
                BlobUploadRequest {
                    expected: Some(Some("0000000000000000")),
                    ..upload("exists")
                },
            )
            .unwrap();
        storage
            .write_upload("demo.plugin", &stale.id, 0, b"two")
            .unwrap();
        assert!(matches!(
            storage.finish_upload("demo.plugin", None, None, &stale.id),
            Err(BlobError::RevisionConflict)
        ));
        let matching = storage
            .create_upload(
                "demo.plugin",
                BlobUploadRequest {
                    expected: Some(Some(revision.as_str())),
                    ..upload("exists")
                },
            )
            .unwrap();
        storage
            .write_upload("demo.plugin", &matching.id, 0, b"two")
            .unwrap();
        assert_eq!(
            storage
                .finish_upload("demo.plugin", None, None, &matching.id)
                .unwrap()
                .size_bytes,
            3
        );
        assert!(matches!(
            storage.create_upload(
                "demo.plugin",
                BlobUploadRequest {
                    size_hint: Some(MAX_WRITE_BYTES * 64),
                    ..upload("huge")
                },
            ),
            Err(BlobError::Full)
        ));
    }

    #[test]
    fn sweep_drops_expired_uploads_and_reclaims_orphan_chunks_after_grace() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("gone", b"payload"))
            .unwrap();
        let created = storage
            .create_upload("demo.plugin", upload("pending"))
            .unwrap();
        storage
            .write_upload("demo.plugin", &created.id, 0, b"partial")
            .unwrap();
        let connection = root.connection();
        connection
            .execute(
                "UPDATE blob_upload SET created_at = 1 WHERE id = ?1",
                [&created.id],
            )
            .unwrap();
        storage.delete("demo.plugin", "gone", None).unwrap();
        let chunks = storage.plugin_chunks("demo.plugin").unwrap();
        assert_eq!(fs::read_dir(&chunks).unwrap().count(), 1);

        assert!(storage.sweep_at(now_ms()).unwrap().is_empty());
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 7, b"x"),
            Err(BlobError::NotFound)
        ));
        assert_eq!(fs::read_dir(&chunks).unwrap().count(), 1);

        assert_eq!(
            storage.sweep_at(now_ms() + GC_GRACE_MS + 1).unwrap(),
            vec!["demo.plugin".to_string()]
        );
        assert_eq!(fs::read_dir(&chunks).unwrap().count(), 0);
        assert_eq!(storage.usage("demo.plugin").unwrap().physical_bytes, 0);
    }

    #[test]
    fn sweep_reclaims_chunks_left_by_a_crashed_writer() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let chunks = tree::directory(&storage.data_root(), "demo.plugin", true).unwrap();
        let hash = crate::sync::causal::hash(b"partial");
        fs::write(chunks.join(&hash), b"partial").unwrap();
        let connection = root.connection();
        connection
            .execute(
                "INSERT INTO blob_chunk (plugin_id, hash, length, refs, created_at)
                 VALUES ('demo.plugin', ?1, 7, 0, ?2)",
                params![hash, now_ms()],
            )
            .unwrap();
        assert!(storage.sweep_at(now_ms()).unwrap().is_empty());
        assert!(chunks.join(&hash).exists());
        assert_eq!(
            storage.sweep_at(now_ms() + GC_GRACE_MS + 1).unwrap(),
            vec!["demo.plugin".to_string()]
        );
        assert!(!chunks.join(&hash).exists());
        let remaining: u64 = connection
            .query_row("SELECT count(*) FROM blob_chunk", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining, 0);
    }

    fn streamed(storage: &BlobStorage, key: &str, bytes: &[u8]) {
        let created = storage.create_upload("demo.plugin", upload(key)).unwrap();
        let mut offset = 0;
        for block in bytes.chunks(MAX_WRITE_BYTES as usize) {
            offset = storage
                .write_upload("demo.plugin", &created.id, offset, block)
                .unwrap();
        }
        storage
            .finish_upload("demo.plugin", None, None, &created.id)
            .unwrap();
    }

    #[test]
    fn read_lease_keeps_the_pinned_generation_after_an_overwrite() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let original = vec![1u8; 4_000];
        streamed(&storage, "body", &original);
        let lease = storage.open_read("demo.plugin", "body").unwrap().unwrap();
        assert_eq!(lease.size_bytes, 4_000);
        // Overwriting the key swaps the manifest, but the open lease keeps the
        // generation it was opened on.
        storage
            .put("demo.plugin", None, None, write("body", &[2u8; 16]))
            .unwrap();
        assert_eq!(
            storage
                .read_lease("demo.plugin", &lease.id, 0, None)
                .unwrap(),
            original
        );
        assert_eq!(
            storage
                .get("demo.plugin", "body", 0, None)
                .unwrap()
                .unwrap(),
            vec![2u8; 16]
        );
        storage.close_read("demo.plugin", &lease.id).unwrap();
        assert!(matches!(
            storage.read_lease("demo.plugin", &lease.id, 0, None),
            Err(BlobError::NotFound)
        ));
        assert!(matches!(
            storage.close_read("demo.plugin", &lease.id),
            Err(BlobError::NotFound)
        ));
        assert!(
            storage
                .open_read("demo.plugin", "missing")
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn lease_reads_are_bounded_and_scoped_to_the_owning_plugin() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let bytes: Vec<u8> = (0..MAX_WRITE_BYTES as usize + 1_000)
            .map(|index| index as u8)
            .collect();
        streamed(&storage, "body", &bytes);
        let lease = storage.open_read("demo.plugin", "body").unwrap().unwrap();
        // Omitting `length` returns the next block, not the whole object.
        assert_eq!(
            storage
                .read_lease("demo.plugin", &lease.id, 0, None)
                .unwrap(),
            bytes[..MAX_WRITE_BYTES as usize]
        );
        assert_eq!(
            storage
                .read_lease("demo.plugin", &lease.id, MAX_WRITE_BYTES, None)
                .unwrap(),
            bytes[MAX_WRITE_BYTES as usize..]
        );
        assert!(matches!(
            storage.read_lease("demo.plugin", &lease.id, 0, Some(MAX_READ_BYTES + 1)),
            Err(BlobError::TooLarge)
        ));
        assert!(matches!(
            storage.read_lease("demo.plugin", &lease.id, bytes.len() as u64 + 1, Some(1)),
            Err(BlobError::Invalid)
        ));
        // A lease id from another plugin is indistinguishable from one that
        // does not exist.
        assert!(matches!(
            storage.read_lease("other.plugin", &lease.id, 0, None),
            Err(BlobError::NotFound)
        ));
        assert!(matches!(
            storage.close_read("other.plugin", &lease.id),
            Err(BlobError::NotFound)
        ));
        storage.close_read("demo.plugin", &lease.id).unwrap();
    }

    #[test]
    fn sweep_keeps_chunks_pinned_by_a_lease_until_it_is_released() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        streamed(&storage, "body", &[5u8; 3_000]);
        let lease = storage.open_read("demo.plugin", "body").unwrap().unwrap();
        storage.delete("demo.plugin", "body", None).unwrap();
        // The sweep advances the clock past the grace window; a real reader
        // would have refreshed the lease by then, so pin it to the same instant
        // instead of letting the idle timeout release it first.
        let sweep_at = now_ms() + GC_GRACE_MS + 1;
        storage.leases.lock().get_mut(&lease.id).unwrap().touched_at = sweep_at;
        assert!(storage.sweep_at(sweep_at).unwrap().is_empty());
        assert_eq!(
            storage
                .read_lease("demo.plugin", &lease.id, 0, None)
                .unwrap(),
            vec![5u8; 3_000]
        );
        storage.close_read("demo.plugin", &lease.id).unwrap();
        assert_eq!(
            storage.sweep_at(sweep_at).unwrap(),
            vec!["demo.plugin".to_string()]
        );
        assert!(matches!(
            storage.read_lease("demo.plugin", &lease.id, 0, None),
            Err(BlobError::NotFound)
        ));
        assert_eq!(storage.usage("demo.plugin").unwrap().physical_bytes, 0);
    }

    #[test]
    fn the_lease_ceiling_evicts_the_oldest_and_an_idle_lease_expires() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("body", b"hello"))
            .unwrap();
        let mut leases = Vec::new();
        for _ in 0..MAX_LEASES {
            leases.push(storage.open_read("demo.plugin", "body").unwrap().unwrap());
        }
        let newest = storage.open_read("demo.plugin", "body").unwrap().unwrap();
        let active = leases
            .iter()
            .filter(|lease| {
                storage
                    .read_lease("demo.plugin", &lease.id, 0, None)
                    .is_ok()
            })
            .count();
        assert_eq!(active, MAX_LEASES - 1);
        assert_eq!(
            storage
                .read_lease("demo.plugin", &newest.id, 0, None)
                .unwrap(),
            b"hello"
        );
        storage.leases.expire(now_ms() + LEASE_IDLE_MS + 1);
        assert!(matches!(
            storage.read_lease("demo.plugin", &newest.id, 0, None),
            Err(BlobError::NotFound)
        ));
    }

    fn cached<'a>(key: &'a str, bytes: &'a [u8]) -> BlobWrite<'a> {
        BlobWrite {
            cache: true,
            ..write(key, bytes)
        }
    }

    #[test]
    fn cache_objects_are_evicted_least_recently_used_first() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage.set_quota("demo.plugin", 3_000).unwrap();
        for key in ["a", "b", "c"] {
            storage
                .put("demo.plugin", None, None, cached(key, &[1u8; 1_000]))
                .unwrap();
        }
        // Reading `a` makes `b` the least recently used object.
        assert_eq!(
            storage.get("demo.plugin", "a", 0, None).unwrap().unwrap(),
            vec![1u8; 1_000]
        );
        storage
            .put("demo.plugin", None, None, cached("d", &[2u8; 1_000]))
            .unwrap();
        assert!(storage.stat("demo.plugin", "b").unwrap().is_none());
        for key in ["a", "c", "d"] {
            assert!(storage.stat("demo.plugin", key).unwrap().is_some(), "{key}");
        }
        assert_eq!(storage.usage("demo.plugin").unwrap().used_bytes, 3_000);
    }

    #[test]
    fn replacing_a_cache_object_updates_recency_even_when_the_clock_stalls() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage.set_quota("demo.plugin", 2).unwrap();
        for key in ["a", "b"] {
            storage
                .put("demo.plugin", None, None, cached(key, b"x"))
                .unwrap();
        }
        storage
            .open()
            .unwrap()
            .execute("UPDATE blob_object SET last_used_at=4000000000000", [])
            .unwrap();
        for key in ["a", "c"] {
            storage
                .put("demo.plugin", None, None, cached(key, b"y"))
                .unwrap();
        }
        assert!(storage.stat("demo.plugin", "a").unwrap().is_some());
        assert!(storage.stat("demo.plugin", "b").unwrap().is_none());
    }

    #[test]
    fn non_cache_objects_are_never_evicted_for_a_write() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage.set_quota("demo.plugin", 3_000).unwrap();
        storage
            .put("demo.plugin", None, None, write("keep", &[1u8; 2_000]))
            .unwrap();
        storage
            .put("demo.plugin", None, None, cached("cache", &[2u8; 1_000]))
            .unwrap();
        // The second cache object fits only if the first cache object goes.
        storage
            .put("demo.plugin", None, None, cached("cache2", &[3u8; 1_000]))
            .unwrap();
        assert!(storage.stat("demo.plugin", "cache").unwrap().is_none());
        assert!(storage.stat("demo.plugin", "cache2").unwrap().is_some());
        assert!(matches!(
            storage.put("demo.plugin", None, None, write("big", &[4u8; 1_500])),
            Err(BlobError::Full)
        ));
        assert!(storage.stat("demo.plugin", "keep").unwrap().is_some());
    }

    #[test]
    fn lowering_the_quota_evicts_cache_objects_until_the_rest_fits() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, cached("a", &[1u8; 1_000]))
            .unwrap();
        storage
            .put("demo.plugin", None, None, cached("b", &[2u8; 1_000]))
            .unwrap();
        storage
            .put("demo.plugin", None, None, write("keep", &[3u8; 1_000]))
            .unwrap();
        let usage = storage.set_quota("demo.plugin", 1_500).unwrap();
        assert_eq!(usage.limit_bytes, 1_500);
        assert_eq!(usage.used_bytes, 1_000);
        assert_eq!(usage.object_count, 1);
        assert!(storage.stat("demo.plugin", "a").unwrap().is_none());
        assert!(storage.stat("demo.plugin", "b").unwrap().is_none());
        assert!(storage.stat("demo.plugin", "keep").unwrap().is_some());
        // Non-cache data survives even when the new grant is below its size;
        // only the next write reports the overflow.
        let usage = storage.set_quota("demo.plugin", 500).unwrap();
        assert_eq!(usage.used_bytes, 1_000);
        assert!(usage.used_bytes > usage.limit_bytes);
        assert!(storage.stat("demo.plugin", "keep").unwrap().is_some());
    }

    #[test]
    fn quota_grants_stay_within_the_tier_ceiling_and_bound_single_objects() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        assert!(matches!(
            storage.set_quota("demo.plugin", MAX_QUOTA_BYTES + 1),
            Err(BlobError::Invalid)
        ));
        assert_eq!(
            storage
                .set_quota("demo.plugin", MAX_QUOTA_BYTES)
                .unwrap()
                .limit_bytes,
            MAX_QUOTA_BYTES
        );
        storage.set_quota("demo.plugin", 2_000).unwrap();
        assert!(matches!(
            storage.put("demo.plugin", None, None, write("body", &[7u8; 2_001])),
            Err(BlobError::Full)
        ));
        assert!(
            storage
                .put("demo.plugin", None, None, write("body", &[7u8; 2_000]))
                .is_ok()
        );
    }

    #[test]
    fn overview_stays_empty_without_a_store_and_lists_plugins_with_objects() {
        let root = TemporaryRoot::new();
        // Reading the settings page must not create plugin-blobs/.
        let untouched = BlobStorage::at(&root.0);
        assert!(untouched.overview().unwrap().is_empty());
        assert!(!root.0.join("index.sqlite3").exists());

        let storage = root.storage();
        assert!(storage.overview().unwrap().is_empty());
        storage
            .put("other.plugin", None, None, write("body", b"four"))
            .unwrap();
        storage
            .put("demo.plugin", None, None, write("body", b"payload"))
            .unwrap();
        storage.set_quota("demo.plugin", 100 * 1024 * 1024).unwrap();

        let rows = storage.overview().unwrap();
        assert_eq!(
            rows.iter()
                .map(|row| row.plugin_id.as_str())
                .collect::<Vec<_>>(),
            ["demo.plugin", "other.plugin"]
        );
        assert_eq!(rows[0].used_bytes, 7);
        assert_eq!(rows[0].physical_bytes, 7);
        assert_eq!(rows[0].object_count, 1);
        assert_eq!(rows[0].limit_bytes, 100 * 1024 * 1024);
        assert_eq!(rows[1].limit_bytes, DEFAULT_QUOTA_BYTES);
    }

    #[test]
    fn clearing_during_put_or_finish_never_leaves_an_unreadable_object() {
        use std::sync::Barrier;

        let root = TemporaryRoot::new();
        let storage = root.storage();
        let plugin = "demo.plugin";
        for streamed in [false, true] {
            for round in 0..8 {
                let body = format!("new content {round}");
                let upload = streamed.then(|| {
                    let upload = storage.create_upload(plugin, upload("key")).unwrap();
                    storage
                        .write_upload(plugin, &upload.id, 0, body.as_bytes())
                        .unwrap();
                    upload
                });
                let barrier = Barrier::new(2);
                let writer = storage.clone();
                let result = std::thread::scope(|scope| {
                    let pending = scope.spawn(|| {
                        barrier.wait();
                        match &upload {
                            Some(upload) => writer.finish_upload(plugin, None, None, &upload.id),
                            None => writer.put(plugin, None, None, write("key", body.as_bytes())),
                        }
                    });
                    barrier.wait();
                    storage.clear(plugin).unwrap();
                    pending.join().unwrap()
                });
                // A clear may win before a streamed upload finishes. A direct
                // put may also win after clear, but its bytes must then exist.
                if streamed {
                    assert!(result.is_ok() || matches!(result, Err(BlobError::NotFound)));
                } else {
                    result.unwrap();
                }
                let meta = storage.stat(plugin, "key").unwrap();
                let data = storage.get(plugin, "key", 0, None).unwrap();
                assert_eq!(data.as_deref(), meta.map(|_| body.as_bytes()));
                if streamed {
                    assert!(data.is_none());
                }
            }
        }
    }

    #[test]
    fn clear_drops_objects_and_live_reads_but_keeps_the_grant() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("body", b"payload"))
            .unwrap();
        storage
            .put("other.plugin", None, None, write("body", b"other"))
            .unwrap();
        let pending = storage
            .create_upload("demo.plugin", upload("half"))
            .unwrap();
        storage
            .write_upload("demo.plugin", &pending.id, 0, b"partial")
            .unwrap();
        storage.set_quota("demo.plugin", 100 * 1024 * 1024).unwrap();
        let lease = storage.open_read("demo.plugin", "body").unwrap().unwrap();

        let usage = storage.clear("demo.plugin").unwrap();
        assert_eq!(usage.object_count, 0);
        assert_eq!(usage.used_bytes, 0);
        assert_eq!(usage.physical_bytes, 0);
        assert_eq!(usage.limit_bytes, 100 * 1024 * 1024);
        assert!(
            storage
                .overview()
                .unwrap()
                .iter()
                .all(|row| row.plugin_id != "demo.plugin")
        );
        assert!(matches!(
            storage.read_lease("demo.plugin", &lease.id, 0, None),
            Err(BlobError::NotFound)
        ));
        assert!(matches!(
            storage.write_upload("demo.plugin", &pending.id, 7, b"x"),
            Err(BlobError::NotFound)
        ));
        assert!(!root.0.join("data").join("demo.plugin").exists());

        // Another plugin keeps its objects, and the grant still applies.
        assert_eq!(
            storage
                .get("other.plugin", "body", 0, None)
                .unwrap()
                .unwrap(),
            b"other".to_vec()
        );
        storage
            .put("demo.plugin", None, None, write("again", b"ok"))
            .unwrap();
        assert_eq!(
            storage.usage("demo.plugin").unwrap().limit_bytes,
            100 * 1024 * 1024
        );
    }

    #[test]
    fn purge_removes_only_that_plugins_objects_uploads_and_grant() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage
            .put("demo.plugin", None, None, write("keep", b"payload"))
            .unwrap();
        storage
            .put("other.plugin", None, None, write("survivor", b"other"))
            .unwrap();
        let pending = storage
            .create_upload("demo.plugin", upload("half"))
            .unwrap();
        storage
            .write_upload("demo.plugin", &pending.id, 0, b"partial")
            .unwrap();
        storage.set_quota("demo.plugin", 100 * 1024 * 1024).unwrap();

        storage.purge("demo.plugin").unwrap();

        let usage = storage.usage("demo.plugin").unwrap();
        assert_eq!(usage.object_count, 0);
        assert_eq!(usage.used_bytes, 0);
        assert_eq!(usage.physical_bytes, 0);
        // The grant goes with the data, so a reinstall starts at the default.
        assert_eq!(usage.limit_bytes, DEFAULT_QUOTA_BYTES);
        assert!(
            storage
                .list("demo.plugin", "", None, None)
                .unwrap()
                .items
                .is_empty()
        );
        assert!(!root.0.join("data").join("demo.plugin").exists());
        assert!(!storage.upload_path(&pending.id).exists());
        assert!(matches!(
            storage.write_upload("demo.plugin", &pending.id, 7, b"x"),
            Err(BlobError::NotFound)
        ));

        // Another plugin's objects and the store itself keep working.
        assert_eq!(
            storage
                .get("other.plugin", "survivor", 0, None)
                .unwrap()
                .unwrap(),
            b"other".to_vec()
        );
        storage
            .put("demo.plugin", None, None, write("again", b"ok"))
            .unwrap();
        assert_eq!(
            storage
                .get("demo.plugin", "again", 0, None)
                .unwrap()
                .unwrap(),
            b"ok".to_vec()
        );
    }

    #[test]
    fn a_failed_chunk_write_keeps_the_last_committed_object() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let first = storage
            .put("demo.plugin", None, None, write("body", b"first"))
            .unwrap();

        faults::fail_next(faults::Point::ChunkWrite, std::io::ErrorKind::StorageFull);
        let error = storage
            .put("demo.plugin", None, None, write("body", b"second"))
            .unwrap_err();
        assert!(matches!(
            error,
            BlobError::Io(ref error) if error.kind() == std::io::ErrorKind::StorageFull
        ));

        assert_eq!(storage.stat("demo.plugin", "body").unwrap().unwrap(), first);
        assert_eq!(
            storage
                .get("demo.plugin", "body", 0, None)
                .unwrap()
                .unwrap(),
            b"first".to_vec()
        );
        assert_eq!(
            (
                storage.usage("demo.plugin").unwrap().used_bytes,
                storage.usage("demo.plugin").unwrap().object_count,
            ),
            (5, 1)
        );
        // Only the committed chunk exists; the failed write left no file.
        let chunks = root.0.join("data/demo.plugin/chunks");
        assert_eq!(fs::read_dir(chunks).unwrap().count(), 1);
        faults::verify_sample(&storage, "demo.plugin");

        storage
            .put("demo.plugin", None, None, write("body", b"second"))
            .unwrap();
        assert_eq!(
            storage
                .get("demo.plugin", "body", 0, None)
                .unwrap()
                .unwrap(),
            b"second".to_vec()
        );
        faults::verify_sample(&storage, "demo.plugin");
    }

    #[test]
    fn a_chunk_rename_failure_removes_the_temporary_file() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        faults::fail_next(faults::Point::ChunkRename, std::io::ErrorKind::Other);
        assert!(matches!(
            storage.put("demo.plugin", None, None, write("body", b"body")),
            Err(BlobError::Io(_))
        ));
        assert!(storage.stat("demo.plugin", "body").unwrap().is_none());
        assert!(
            storage
                .list("demo.plugin", "", None, None)
                .unwrap()
                .items
                .is_empty()
        );
        // The temporary file is gone and no chunk row was recorded, so a retry
        // starts from a clean tree.
        assert_eq!(
            fs::read_dir(root.0.join("data/demo.plugin/chunks"))
                .unwrap()
                .count(),
            0
        );
        assert_eq!(
            root.connection()
                .query_row("SELECT count(*) FROM blob_chunk", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        storage
            .put("demo.plugin", None, None, write("body", b"body"))
            .unwrap();
        assert_eq!(
            storage
                .get("demo.plugin", "body", 0, None)
                .unwrap()
                .unwrap(),
            b"body".to_vec()
        );
    }

    #[test]
    fn an_upload_append_failure_keeps_the_accepted_offset() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let created = storage
            .create_upload("demo.plugin", upload("streamed"))
            .unwrap();
        faults::fail_next(faults::Point::UploadWrite, std::io::ErrorKind::StorageFull);
        assert!(matches!(
            storage.write_upload("demo.plugin", &created.id, 0, b"first"),
            Err(BlobError::Io(ref error)) if error.kind() == std::io::ErrorKind::StorageFull
        ));
        assert!(storage.stat("demo.plugin", "streamed").unwrap().is_none());
        assert_eq!(storage.usage("demo.plugin").unwrap().used_bytes, 0);

        // The accepted offset did not move, so the same block can be retried.
        assert_eq!(
            storage
                .write_upload("demo.plugin", &created.id, 0, b"first")
                .unwrap(),
            5
        );
        storage
            .finish_upload("demo.plugin", None, None, &created.id)
            .unwrap();
        assert_eq!(
            storage
                .get("demo.plugin", "streamed", 0, None)
                .unwrap()
                .unwrap(),
            b"first".to_vec()
        );
        faults::verify_sample(&storage, "demo.plugin");
    }

    #[test]
    fn upload_retry_replaces_only_an_uncommitted_tail() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let id = storage
            .create_upload("demo.plugin", upload("body"))
            .unwrap()
            .id;
        let path = storage.upload_path(&id);
        storage.write_upload("demo.plugin", &id, 0, b"abc").unwrap();
        // A short append, or a commit failure, can leave bytes beyond the
        // last acknowledged offset. A stale retry must not touch this file.
        fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"x")
            .unwrap();
        assert!(matches!(
            storage.write_upload("demo.plugin", &id, 0, b"bad"),
            Err(BlobError::Invalid)
        ));
        assert_eq!(fs::read(&path).unwrap(), b"abcx");
        assert_eq!(
            storage.write_upload("demo.plugin", &id, 3, b"def").unwrap(),
            6
        );
        assert_eq!(fs::read(&path).unwrap(), b"abcdef");
        fs::write(&path, b"abc").unwrap();
        assert!(matches!(
            storage.write_upload("demo.plugin", &id, 6, b"bad"),
            Err(BlobError::Invalid)
        ));
        assert_eq!(fs::read(&path).unwrap(), b"abc");
    }

    #[test]
    fn upload_retries_after_short_write_and_metadata_failure() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let id = storage
            .create_upload("demo.plugin", upload("body"))
            .unwrap()
            .id;
        storage.write_upload("demo.plugin", &id, 0, b"abc").unwrap();
        let db = root.connection();
        db.execute_batch(
            "CREATE TRIGGER fail_append BEFORE UPDATE ON blob_upload
             BEGIN SELECT RAISE(ABORT,'rejected upload update'); END;",
        )
        .unwrap();
        assert!(matches!(
            storage.write_upload("demo.plugin", &id, 3, b"bad"),
            Err(BlobError::Database(_))
        ));
        db.execute_batch("DROP TRIGGER fail_append").unwrap();
        assert_eq!(fs::read(storage.upload_path(&id)).unwrap(), b"abc");
        faults::fail_next(faults::Point::UploadWrite, std::io::ErrorKind::StorageFull);
        assert!(matches!(
            storage.write_upload("demo.plugin", &id, 3, b"bad"),
            Err(BlobError::Io(_))
        ));
        assert_eq!(fs::read(storage.upload_path(&id)).unwrap(), b"abc");
        assert_eq!(
            storage.write_upload("demo.plugin", &id, 3, b"def").unwrap(),
            6
        );
        storage
            .finish_upload("demo.plugin", None, None, &id)
            .unwrap();
        assert_eq!(
            storage
                .get("demo.plugin", "body", 0, None)
                .unwrap()
                .unwrap(),
            b"abcdef"
        );
    }

    #[test]
    fn a_failed_finish_survives_a_restart_and_keeps_the_old_revision() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let old = storage
            .put("demo.plugin", None, None, write("body", b"old"))
            .unwrap();
        let created = storage
            .create_upload("demo.plugin", upload("body"))
            .unwrap();
        storage
            .write_upload("demo.plugin", &created.id, 0, b"new!")
            .unwrap();

        faults::fail_next(faults::Point::ChunkWrite, std::io::ErrorKind::StorageFull);
        assert!(matches!(
            storage.finish_upload("demo.plugin", None, None, &created.id),
            Err(BlobError::Io(_))
        ));
        assert_eq!(storage.stat("demo.plugin", "body").unwrap().unwrap(), old);
        assert_eq!(
            storage
                .get("demo.plugin", "body", 0, None)
                .unwrap()
                .unwrap(),
            b"old".to_vec()
        );

        // A restart drops an upload that was never committed, exactly like a
        // crash between staging and finish.
        drop(storage);
        let cold = BlobStorage::at(&root.0);
        cold.initialize().unwrap();
        assert_eq!(
            cold.get("demo.plugin", "body", 0, None).unwrap().unwrap(),
            b"old".to_vec()
        );
        assert!(matches!(
            cold.finish_upload("demo.plugin", None, None, &created.id),
            Err(BlobError::NotFound)
        ));
        faults::verify_sample(&cold, "demo.plugin");
    }

    #[test]
    fn a_corrupted_chunk_is_never_served() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let payload = b"trusted bytes";
        storage
            .put("demo.plugin", None, None, write("body", payload))
            .unwrap();
        let path = root
            .0
            .join("data/demo.plugin/chunks")
            .join(crate::sync::causal::hash(payload));
        let mut corrupted = payload.to_vec();
        corrupted[0] ^= 0xff;
        fs::write(&path, &corrupted).unwrap();

        // A same-length replacement must fail the digest check instead of
        // leaking the modified bytes back to the plugin.
        assert!(matches!(
            storage.get("demo.plugin", "body", 0, None),
            Err(BlobError::Invalid)
        ));
        let lease = storage.open_read("demo.plugin", "body").unwrap().unwrap();
        assert!(matches!(
            storage.read_lease("demo.plugin", &lease.id, 0, None),
            Err(BlobError::Invalid)
        ));
        storage.close_read("demo.plugin", &lease.id).unwrap();

        // Other content still works; a full integrity pass refuses the sample.
        storage
            .put("demo.plugin", None, None, write("other", b"healthy"))
            .unwrap();
        let chunks = tree::index(&storage.open().unwrap(), Some("demo.plugin")).unwrap();
        assert!(tree::verify(&storage.data_root(), &chunks).is_err());
    }

    #[test]
    fn concurrent_writers_with_one_expected_revision_commit_once() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let revision = storage
            .put("demo.plugin", None, None, write("race", b"base"))
            .unwrap()
            .revision;
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(5));
        let mut writers = Vec::new();
        for index in 0..4u8 {
            let storage = storage.clone();
            let expected = revision.clone();
            let barrier = std::sync::Arc::clone(&barrier);
            writers.push(std::thread::spawn(move || {
                let bytes = [b'0' + index];
                barrier.wait();
                storage
                    .put(
                        "demo.plugin",
                        None,
                        None,
                        BlobWrite {
                            key: "race",
                            bytes: &bytes,
                            content_type: None,
                            expected: Some(Some(&expected)),
                            cache: false,
                        },
                    )
                    .map(|_| bytes[0])
                    .map_err(|error| matches!(error, BlobError::RevisionConflict))
            }));
        }
        barrier.wait();
        let results: Vec<_> = writers
            .into_iter()
            .map(|writer| writer.join().unwrap())
            .collect();
        let winners: Vec<u8> = results
            .iter()
            .filter_map(|result| result.as_ref().ok().copied())
            .collect();
        assert_eq!(winners.len(), 1);
        assert_eq!(
            results
                .iter()
                .filter(|result| matches!(result, Err(true)))
                .count(),
            3
        );
        let meta = storage.stat("demo.plugin", "race").unwrap().unwrap();
        assert_ne!(meta.revision, revision);
        assert_eq!(
            storage
                .get("demo.plugin", "race", 0, None)
                .unwrap()
                .unwrap(),
            vec![winners[0]]
        );
        faults::verify_sample(&storage, "demo.plugin");
    }

    /// BLOB-15 performance spike. Run manually on a quiet machine with
    /// `cargo test --lib blob_performance_spike -- --ignored --nocapture`.
    /// Results are recorded in the PR and the Blob storage document; this
    /// test is a repeatable measurement, not a CI threshold.
    #[test]
    #[ignore = "performance spike; run explicitly with --ignored --nocapture"]
    fn blob_performance_spike() {
        use std::time::Instant;

        let root = TemporaryRoot::new();
        let storage = root.storage();
        storage.set_quota("demo.plugin", MAX_QUOTA_BYTES).unwrap();
        let payload: Vec<u8> = (0..20 * 1024 * 1024).map(|i| (i % 251) as u8).collect();

        let started = Instant::now();
        let created = storage
            .create_upload(
                "demo.plugin",
                BlobUploadRequest {
                    size_hint: Some(payload.len() as u64),
                    ..upload("big")
                },
            )
            .unwrap();
        let mut offset = 0u64;
        for block in payload.chunks(MAX_WRITE_BYTES as usize) {
            offset = storage
                .write_upload("demo.plugin", &created.id, offset, block)
                .unwrap();
        }
        let meta = storage
            .finish_upload("demo.plugin", None, None, &created.id)
            .unwrap();
        let sequential_write = started.elapsed();
        assert_eq!(meta.size_bytes, payload.len() as u64);

        let started = Instant::now();
        let lease = storage.open_read("demo.plugin", "big").unwrap().unwrap();
        let mut offset = 0u64;
        let mut read_back = Vec::with_capacity(payload.len());
        while offset < payload.len() as u64 {
            let block = storage
                .read_lease("demo.plugin", &lease.id, offset, Some(MAX_READ_BYTES))
                .unwrap();
            offset += block.len() as u64;
            read_back.extend_from_slice(&block);
        }
        storage.close_read("demo.plugin", &lease.id).unwrap();
        let sequential_read = started.elapsed();
        assert_eq!(read_back, payload);

        let chunks = payload.len().div_ceil(MAX_WRITE_BYTES as usize);
        let lease = storage.open_read("demo.plugin", "big").unwrap().unwrap();
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut random = Vec::with_capacity(200);
        for _ in 0..200 {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            let chunk = (state >> 33) as usize % chunks;
            let started = Instant::now();
            let block = storage
                .read_lease(
                    "demo.plugin",
                    &lease.id,
                    (chunk * MAX_WRITE_BYTES as usize) as u64,
                    Some(MAX_READ_BYTES),
                )
                .unwrap();
            random.push(started.elapsed());
            assert_eq!(block.len(), MAX_WRITE_BYTES as usize);
        }
        storage.close_read("demo.plugin", &lease.id).unwrap();
        random.sort();
        let median = random[random.len() / 2];
        let p95 = random[random.len() * 95 / 100];

        let started = Instant::now();
        for index in 0..MAX_OBJECTS {
            let key = format!("k{index:05}");
            storage
                .put("bulk.plugin", None, None, write(&key, b"x"))
                .unwrap();
        }
        let insert_many = started.elapsed();
        assert_eq!(
            storage.usage("bulk.plugin").unwrap().object_count,
            MAX_OBJECTS
        );

        let started = Instant::now();
        let mut cursor = None;
        let mut listed = 0usize;
        loop {
            let page = storage
                .list("bulk.plugin", "k", cursor.as_deref(), Some(LIST_MAX))
                .unwrap();
            listed += page.items.len();
            cursor = page.next;
            if cursor.is_none() {
                break;
            }
        }
        let list_all = started.elapsed();
        assert_eq!(listed, MAX_OBJECTS as usize);

        let started = Instant::now();
        let writers: Vec<_> = (0..4u8)
            .map(|index| {
                let storage = storage.clone();
                std::thread::spawn(move || {
                    let body = vec![index; MAX_WRITE_BYTES as usize];
                    let key = format!("concurrent-{index}");
                    let created = storage
                        .create_upload(
                            "demo.plugin",
                            BlobUploadRequest {
                                size_hint: Some(body.len() as u64),
                                ..upload(&key)
                            },
                        )
                        .unwrap();
                    assert_eq!(
                        storage
                            .write_upload("demo.plugin", &created.id, 0, &body)
                            .unwrap(),
                        MAX_WRITE_BYTES
                    );
                    storage
                        .finish_upload("demo.plugin", None, None, &created.id)
                        .unwrap();
                    let lease = storage.open_read("demo.plugin", &key).unwrap().unwrap();
                    let bytes = storage
                        .read_lease("demo.plugin", &lease.id, 0, None)
                        .unwrap();
                    storage.close_read("demo.plugin", &lease.id).unwrap();
                    assert_eq!(bytes, body);
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }
        let concurrent = started.elapsed();

        let usage = storage.usage("demo.plugin").unwrap();
        println!("Blob performance spike (debug build, single machine):");
        println!(
            "  sequential write 20 MiB: {:.1} MiB/s in {sequential_write:?}",
            20.0 / sequential_write.as_secs_f64()
        );
        println!(
            "  sequential read 20 MiB:  {:.1} MiB/s in {sequential_read:?}",
            20.0 / sequential_read.as_secs_f64()
        );
        println!("  1 MiB random read: median {median:?}, p95 {p95:?}");
        println!("  insert 10,000 objects: {insert_many:?}");
        println!("  list 10,000 objects:   {list_all:?}");
        println!("  4 concurrent upload+read: {concurrent:?}");
        println!(
            "  logical {} bytes, physical {} bytes",
            usage.used_bytes, usage.physical_bytes
        );
    }
}
