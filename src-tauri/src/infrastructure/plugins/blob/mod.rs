//! Plugin-private binary storage.
//!
//! ```text
//! <app_data>/plugin-blobs/
//!   data/<pluginId>/chunks/<sha256>   content-addressed chunks, one root per plugin
//!   uploads/<uploadId>                unfinished upload bodies
//!   index.sqlite3                     object, chunk, upload, quota and GC metadata
//! ```
//!
//! The host treats bytes as opaque and never hands a real path to a plugin.
//! This module owns the directory layout and the metadata database; the upload,
//! read-lease, dedup/GC, grant/quota and root-migration paths build on it.
//! Frozen limits live in `params`, and the root can move on Windows without
//! moving `index.sqlite3`, which is why both are addressed separately.

mod audit;
mod ops;
mod params;
mod root;
mod schema;
mod tree;

#[cfg(test)]
mod faults;

pub(crate) use audit::BlobAuditEntry;
pub(crate) use ops::now_ms;
pub(crate) use ops::{BlobOverview, BlobUploadRequest, BlobUsage, BlobWrite};
pub(crate) use params::TARGET_TOKEN_TTL_MS;
pub(crate) use root::{BlobLocation, BlobMigrationReport, BlobMigrationTarget};

use rusqlite::Connection;
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, RwLockReadGuard, RwLockWriteGuard},
};

#[derive(Debug, thiserror::Error)]
pub enum BlobError {
    #[error("Blob 存储目录不可用")]
    Io(#[source] std::io::Error),
    #[error("Blob 元数据库不可用")]
    Database(#[source] rusqlite::Error),
    #[error("Blob 参数无效")]
    Invalid,
    #[error("Blob 超出大小限制")]
    TooLarge,
    #[error("Blob 存储空间不足")]
    Full,
    #[error("Blob 版本冲突")]
    RevisionConflict,
    #[error("Blob 对象或上传不存在")]
    NotFound,
    /// The configured data root is missing or unusable. The host reports
    /// `storage_unavailable` and never silently falls back to the default.
    #[error("Blob 存储位置不可用")]
    Unavailable,
    /// A root migration owns the chunk tree; every data-plane call must fail
    /// with `storage_migrating` until it finishes.
    #[error("Blob 存储正在迁移")]
    Migrating,
    #[error("Blob 迁移目标空间不足")]
    InsufficientSpace { required: u64, available: u64 },
    /// Root management is Windows-only in v0; other platforms report it as
    /// unsupported instead of offering a switch that cannot work.
    #[error("当前平台不支持 Blob 根迁移")]
    Unsupported,
    /// Retained data belongs to another publisher. It stays on disk for the
    /// settings page to clear, but this instance must not read or overwrite it.
    #[error("Blob 数据属于其他发布者")]
    IdentityMismatch,
}

/// The publisher half of the installation identity. `key_id` is recorded with
/// each object for diagnostics but does not participate in the mount check:
/// the catalog signing key rotates as a whole, and treating rotation as a new
/// publisher would orphan every plugin's data at once.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlobIdentity {
    pub publisher: String,
    pub key_id: Option<String>,
}

/// Keep the support entry after cleanup without exposing empty quota rows
/// to the object management controls.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobSettingsOverview {
    pub rows: Vec<BlobOverview>,
    pub has_diagnostics: bool,
}

/// Sanitized snapshot for support diagnostics. It deliberately has no paths,
/// keys, hashes, revisions or content: only aggregate counters, the root kind
/// and the management audit trail are exported.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobDiagnostics {
    pub schema_version: u32,
    pub generated_at_ms: u64,
    pub root: BlobDiagnosticsRoot,
    pub totals: BlobDiagnosticsTotals,
    pub plugins: Vec<BlobOverview>,
    /// Newest first; at most [`DIAGNOSTIC_AUDIT_ROWS`].
    pub audit: Vec<BlobAuditEntry>,
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobDiagnosticsRoot {
    pub supported: bool,
    pub available: bool,
    /// The configured root differs from the default location. The path itself
    /// stays in the settings page and is never exported.
    pub custom: bool,
    /// An old copy is still on disk and can be deleted from the settings page.
    pub previous_present: bool,
    pub migrating: bool,
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobDiagnosticsTotals {
    pub plugins: u64,
    pub used_bytes: u64,
    pub physical_bytes: u64,
    pub object_count: u64,
}

/// Limit the export independently of how many events are retained.
pub const DIAGNOSTIC_AUDIT_ROWS: u64 = 200;

/// A device-scoped Blob root. One instance exists per installation, not per
/// account, and account switching never partitions stored objects.
#[derive(Clone, Debug)]
pub struct BlobStorage {
    /// Application data directory (`plugin-blobs/`). The metadata database
    /// and unfinished uploads always stay here; only `data/` can move.
    root: PathBuf,
    /// The movable chunk tree, shared by every clone so a migration is
    /// visible to plugin sessions, settings commands and uninstall at once.
    state: Arc<root::RootState>,
    /// Open reads, keyed by host-generated lease id. Leases live in the
    /// process that opened them: they pin chunk hashes for `sweep` and carry
    /// no on-disk row, so a restart drops them without cleanup.
    leases: ops::LeaseRegistry,
}

impl BlobStorage {
    /// Share the lease registry with uninstall without opening the database.
    pub fn at(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let state = root::RootState::new(root.join("data"));
        Self {
            root,
            state: Arc::new(state),
            leases: ops::LeaseRegistry::default(),
        }
    }

    /// Creates the directory layout and the metadata database, then drops
    /// every unfinished upload and its temporary file. An upload only lives in
    /// the process that created it: the SDK has no resume call, so rows and
    /// files left by a crash or a previous launch can never be finished and
    /// only occupy quota until the TTL task would expire them.
    ///
    /// Startup stays free of Blob I/O: nothing calls this until a plugin first
    /// uses Blob storage (BLOB-02), so installations without such plugins never
    /// create the directory or open SQLite. Callers treat a failure as "Blob
    /// unavailable" and keep the rest of the app running; no plugin content is
    /// touched.
    pub fn initialize(&self) -> Result<(), BlobError> {
        let exclusive = self.file_cleanup();
        self.load_root()?;
        fs::create_dir_all(self.upload_root()).map_err(BlobError::Io)?;
        let mut connection = self.open()?;
        schema::migrate(&mut connection).map_err(BlobError::Database)?;
        self.clean_uploads(&connection)?;
        drop(connection);
        drop(exclusive);
        self.sweep()?;
        Ok(())
    }

    /// Sanitized support snapshot. Like `overview`, this never creates
    /// `plugin-blobs/`: an installation that never used Blob reports an empty
    /// store, not a freshly initialized one.
    pub fn diagnostics(&self) -> Result<BlobDiagnostics, BlobError> {
        let location = self.location();
        // Read counters and management events from the same SQLite snapshot.
        // No migration, initialization or upload cleanup when exporting.
        let (schema_version, plugins, audit) =
            if self.index_path().try_exists().map_err(BlobError::Io)? {
                let mut db = self.open()?;
                let tx = db.transaction().map_err(BlobError::Database)?;
                let version = schema::version(&tx).map_err(BlobError::Database)?;
                let plugins = Self::overview_rows(&tx, true)?;
                let audit = if version >= schema::AUDIT_VERSION {
                    audit::entries(&tx, DIAGNOSTIC_AUDIT_ROWS).map_err(BlobError::Database)?
                } else {
                    Vec::new()
                };
                (version, plugins, audit)
            } else {
                (schema::VERSION, Vec::new(), Vec::new())
            };
        let totals = BlobDiagnosticsTotals {
            plugins: plugins.len() as u64,
            used_bytes: plugins.iter().map(|row| row.used_bytes).sum(),
            physical_bytes: plugins.iter().map(|row| row.physical_bytes).sum(),
            object_count: plugins.iter().map(|row| row.object_count).sum(),
        };
        Ok(BlobDiagnostics {
            schema_version: schema_version as u32,
            generated_at_ms: now_ms(),
            root: BlobDiagnosticsRoot {
                supported: location.supported,
                available: location.available,
                custom: location.root != location.default_root,
                previous_present: location.previous_root.is_some(),
                migrating: self.state.migrating(),
            },
            totals,
            plugins,
            audit,
        })
    }

    pub(super) fn purge_if_present(&self, id: &str) -> Result<(), BlobError> {
        if self.index_path().try_exists().map_err(BlobError::Io)? {
            self.purge(id)?;
        }
        Ok(())
    }

    /// Root of the movable chunk tree; `<root>/<pluginId>/chunks/<sha256>`.
    /// Defaults to `plugin-blobs/data` until a Windows migration switches it.
    fn data_root(&self) -> PathBuf {
        self.state.data()
    }

    pub(super) fn set_data_root(&self, path: PathBuf) {
        self.state.set_data(path);
    }

    /// Refuse every data-plane call while a migration owns the chunk tree.
    pub(super) fn gate(&self) -> Result<(), BlobError> {
        if self.state.migrating() {
            Err(BlobError::Migrating)
        } else {
            Ok(())
        }
    }

    /// SQLite serializes metadata, but file changes span both sides of a
    /// transaction. One shared guard per operation, including streamed writes.
    fn activity(&self) -> Result<RwLockReadGuard<'_, ()>, BlobError> {
        self.state.activity()
    }

    fn file_cleanup(&self) -> RwLockWriteGuard<'_, ()> {
        self.state.cleanup()
    }

    fn upload_root(&self) -> PathBuf {
        self.root.join("uploads")
    }

    /// Metadata stays in the app data directory and never follows a root
    /// migration.
    fn index_path(&self) -> PathBuf {
        self.root.join("index.sqlite3")
    }

    // Uninstall and root recovery can be the first action after upgrade.
    // Update the schema only, without reinitializing the store or sweeping
    // unrelated uploads while the caller holds the exclusive file lock.
    fn open_for_management(&self) -> Result<Connection, BlobError> {
        let mut db = self.open()?;
        if schema::version(&db).map_err(BlobError::Database)? != schema::VERSION {
            schema::migrate(&mut db).map_err(BlobError::Database)?;
        }
        Ok(db)
    }

    fn open(&self) -> Result<Connection, BlobError> {
        let connection = Connection::open(self.index_path()).map_err(BlobError::Database)?;
        // Reads update `last_used_at`, so even a read-only call can briefly
        // need the writer lock held by an upload transaction.
        connection
            .busy_timeout(std::time::Duration::from_secs(5))
            .map_err(BlobError::Database)?;
        Ok(connection)
    }

    fn clean_uploads(&self, connection: &Connection) -> Result<(), BlobError> {
        connection
            .execute("DELETE FROM blob_upload", [])
            .map_err(BlobError::Database)?;
        for entry in fs::read_dir(self.upload_root()).map_err(BlobError::Io)? {
            remove_leftover(&entry.map_err(BlobError::Io)?.path());
        }
        Ok(())
    }
}

/// How often the host drains expired uploads and grace-period chunks while the
/// app is open. Startup also sweeps once.
pub fn sweep_interval() -> std::time::Duration {
    std::time::Duration::from_secs(params::GC_INTERVAL_SECS)
}

/// Upload bodies are host-chosen names, so anything left in `uploads/` after a
/// crash, including a stray directory, is garbage.
fn remove_leftover(path: &Path) {
    if path.is_dir() {
        let _ = fs::remove_dir_all(path);
    } else {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::blob::params::{DEFAULT_QUOTA_BYTES, MAX_CHUNK_BYTES};
    use rusqlite::params;

    pub(super) struct TemporaryRoot(pub(super) PathBuf);

    impl TemporaryRoot {
        pub(super) fn new() -> Self {
            let root = std::env::temp_dir()
                .join(format!("bilimusic-blob-{}", uuid::Uuid::new_v4()))
                .join("plugin-blobs");
            Self(root)
        }

        pub(super) fn storage(&self) -> BlobStorage {
            let storage = BlobStorage::at(&self.0);
            storage.initialize().unwrap();
            storage
        }

        pub(super) fn connection(&self) -> Connection {
            Connection::open(self.0.join("index.sqlite3")).unwrap()
        }
    }

    impl Drop for TemporaryRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.0.parent().unwrap());
        }
    }

    fn tables(connection: &Connection) -> Vec<String> {
        let mut statement = connection
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .unwrap();
        statement
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    #[test]
    fn initialize_creates_the_layout_and_the_metadata_database() {
        let root = TemporaryRoot::new();
        let storage = root.storage();
        let connection = root.connection();
        assert_eq!(storage.data_root(), root.0.join("data"));
        assert_eq!(storage.upload_root(), root.0.join("uploads"));
        assert!(storage.data_root().is_dir());
        assert!(storage.upload_root().is_dir());
        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, schema::VERSION);
        assert_eq!(
            tables(&connection),
            [
                "blob_audit",
                "blob_chunk",
                "blob_gc",
                "blob_object",
                "blob_object_chunk",
                "blob_quota",
                "blob_upload",
            ]
        );
    }

    #[test]
    fn initialize_is_idempotent() {
        let root = TemporaryRoot::new();
        drop(root.storage());
        root.storage();
    }

    #[test]
    fn schema_enforces_the_frozen_key_and_namespace_limits() {
        let root = TemporaryRoot::new();
        root.storage();
        let connection = root.connection();
        let insert = |namespace: &str, key: &str| {
            connection.execute(
                "INSERT INTO blob_object
                   (plugin_id, namespace, key, manifest_json, size_bytes, revision, created_at, updated_at)
                 VALUES ('demo.plugin', ?1, ?2, '[]', 0, 'r1', 0, 0)",
                params![namespace, key],
            )
        };
        assert!(insert("notes", &"k".repeat(256)).is_ok());
        assert!(insert("notes", &"k".repeat(257)).is_err());
        assert!(insert(&"n".repeat(64), "second").is_ok());
        assert!(insert(&"n".repeat(65), "third").is_err());
        assert!(insert("notes", "").is_err());
    }

    #[test]
    fn schema_accepts_a_short_final_chunk_and_rejects_oversized_chunks() {
        let root = TemporaryRoot::new();
        root.storage();
        let connection = root.connection();
        let insert = |plugin: &str, length: u64| {
            connection.execute(
                "INSERT INTO blob_chunk (plugin_id, hash, length, created_at)
                 VALUES (?1, ?2, ?3, 0)",
                params![plugin, format!("{length:064x}"), length],
            )
        };
        assert!(insert("demo.plugin", 1).is_ok());
        assert!(insert("demo.plugin", MAX_CHUNK_BYTES).is_ok());
        assert!(insert("demo.plugin", MAX_CHUNK_BYTES + 1).is_err());
    }

    #[test]
    fn chunks_are_content_addressed_per_plugin() {
        let root = TemporaryRoot::new();
        root.storage();
        let connection = root.connection();
        let insert = |plugin: &str| {
            connection.execute(
                "INSERT INTO blob_chunk (plugin_id, hash, length, created_at)
                 VALUES (?1, ?2, 4, 0)",
                params![plugin, "a".repeat(64)],
            )
        };
        assert!(insert("demo.plugin").is_ok());
        assert!(insert("demo.plugin").is_err());
        assert!(insert("another.plugin").is_ok());
    }

    #[test]
    fn quota_rows_default_to_the_ungranted_quota() {
        let root = TemporaryRoot::new();
        root.storage();
        let connection = root.connection();
        connection
            .execute(
                "INSERT INTO blob_quota (plugin_id, updated_at) VALUES ('demo.plugin', 0)",
                [],
            )
            .unwrap();
        let limit: u64 = connection
            .query_row(
                "SELECT limit_bytes FROM blob_quota WHERE plugin_id = 'demo.plugin'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(limit, DEFAULT_QUOTA_BYTES);
    }

    #[test]
    fn initialize_drops_unfinished_uploads_and_their_files() {
        let root = TemporaryRoot::new();
        root.storage();
        let connection = root.connection();
        connection
            .execute(
                "INSERT INTO blob_upload (id, plugin_id, namespace, key, created_at)
                 VALUES ('abandoned', 'demo.plugin', 'notes', 'body', 0)",
                [],
            )
            .unwrap();
        let abandoned = root.0.join("uploads").join("abandoned");
        fs::write(&abandoned, b"partial").unwrap();
        let orphan = root.0.join("uploads").join("orphan");
        fs::write(&orphan, b"partial").unwrap();
        drop(connection);

        root.storage();

        let connection = root.connection();
        let uploads: i64 = connection
            .query_row("SELECT count(*) FROM blob_upload", [], |row| row.get(0))
            .unwrap();
        assert_eq!(uploads, 0);
        assert!(!abandoned.exists());
        assert!(!orphan.exists());
    }
}
