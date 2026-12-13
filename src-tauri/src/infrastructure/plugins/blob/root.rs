//! Windows root management for plugin Blob storage.
//!
//! `index.sqlite3` and unfinished uploads stay in the application data
//! directory; only the content-addressed chunk tree moves. A migration copies
//! and verifies every chunk, atomically rewrites `blob-root.json`, and keeps
//! the old tree until the user deletes it. Interrupted migrations keep the old
//! root authoritative: the next initialization removes the partial target
//! copy, as `docs/PLUGIN_BLOB_STORAGE.md` §2 requires.

use super::{
    BlobError, BlobStorage,
    audit::{self, BlobAuditEntry},
    params::{MIGRATION_HEADROOM_BYTES, ROOT_MARKER},
    tree,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        RwLock,
        atomic::{AtomicBool, Ordering},
    },
};

const CONFIG_FILE: &str = "blob-root.json";
const JOURNAL_FILE: &str = "blob-migration.json";

#[derive(Debug)]
pub(super) struct RootState {
    data: RwLock<PathBuf>,
    migrating: AtomicBool,
    /// Held shared by one data-plane operation and exclusively by a
    /// migration, so a copy never starts on a tree that is still being
    /// written.
    activity: RwLock<()>,
}

impl RootState {
    pub(super) fn new(data: PathBuf) -> Self {
        Self {
            data: RwLock::new(data),
            migrating: AtomicBool::new(false),
            activity: RwLock::new(()),
        }
    }

    pub(super) fn data(&self) -> PathBuf {
        self.data
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub(super) fn set_data(&self, path: PathBuf) {
        *self.data.write().unwrap_or_else(|error| error.into_inner()) = path;
    }

    pub(super) fn migrating(&self) -> bool {
        self.migrating.load(Ordering::Acquire)
    }

    /// Marks the migration and waits until every operation that started
    /// before it has left the chunk tree.
    fn begin_migration(&self) -> Result<MigrationGuard<'_>, BlobError> {
        if self
            .migrating
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(BlobError::Migrating);
        }
        let activity = self
            .activity
            .write()
            .unwrap_or_else(|error| error.into_inner());
        Ok(MigrationGuard {
            migrating: &self.migrating,
            _activity: activity,
        })
    }

    /// Shared guard for one data-plane call. Refuses new work as soon as a
    /// migration owns the tree, including work that was still waiting for
    /// the lock.
    pub(super) fn activity(&self) -> Result<std::sync::RwLockReadGuard<'_, ()>, BlobError> {
        if self.migrating() {
            return Err(BlobError::Migrating);
        }
        // Wait for ordinary cleanup, but reject operations while a move
        // drains in-flight readers. Do not re-check the flag mid-write.
        let guard = self
            .activity
            .read()
            .unwrap_or_else(|error| error.into_inner());
        if self.migrating() {
            return Err(BlobError::Migrating);
        }
        Ok(guard)
    }

    pub(super) fn cleanup(&self) -> std::sync::RwLockWriteGuard<'_, ()> {
        self.activity
            .write()
            .unwrap_or_else(|error| error.into_inner())
    }
}

struct MigrationGuard<'a> {
    migrating: &'a AtomicBool,
    _activity: std::sync::RwLockWriteGuard<'a, ()>,
}

impl Drop for MigrationGuard<'_> {
    fn drop(&mut self) {
        self.migrating.store(false, Ordering::Release);
    }
}

/// Persisted root preference. A missing file means the default root; a file the
/// host cannot read or parse is reported as unavailable instead of being
/// silently ignored, so a half-corrupted preference never looks like data loss.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RootConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data_root: Option<PathBuf>,
    /// Source tree of the last successful migration. It is kept on disk until
    /// the user explicitly deletes it from the settings page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_root: Option<PathBuf>,
    // The live index may change after the switch. Never discover files to
    // delete by recursively walking the previous user-selected directory.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    previous_chunks: Vec<tree::Chunk>,
}

/// Interrupted-migration journal. It is written before the copy starts, while
/// the config still names the old root, and removed after the config switch.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MigrationJournal {
    source: PathBuf,
    target: PathBuf,
    #[serde(default)]
    chunks: Vec<tree::Chunk>,
}

/// Root state for the settings page. `root` and `previousRoot` are real host
/// paths: they stay in the app window and never reach a plugin session.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobLocation {
    pub supported: bool,
    pub root: String,
    pub default_root: String,
    pub previous_root: Option<String>,
    pub available: bool,
}

/// A folder the user picked, with the space check already applied. The token
/// is single-use and expires; the path is only shown in the host settings page.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMigrationTarget {
    pub token: String,
    pub path: String,
    pub copy_bytes: u64,
    pub required_bytes: u64,
    pub available_bytes: u64,
}

/// Result of a finished migration, for the settings page confirmation.
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMigrationReport {
    pub copied_bytes: u64,
    pub chunk_count: u64,
    pub root: String,
    pub previous_root: String,
}

impl BlobStorage {
    /// Whether this build offers root management. The switch is Windows-only:
    /// other platforms keep Blob in their application sandbox.
    pub fn root_supported() -> bool {
        cfg!(windows)
    }

    pub fn location(&self) -> BlobLocation {
        let default_root = self.root.join("data");
        let Ok(config) = self.read_config() else {
            return BlobLocation {
                supported: Self::root_supported(),
                root: default_root.display().to_string(),
                default_root: default_root.display().to_string(),
                previous_root: None,
                available: false,
            };
        };
        // Settings and uninstall can run before any plugin initializes the store.
        let root = config.data_root.as_ref().unwrap_or(&default_root);
        let available = if config.data_root.is_some() {
            tree::owned(root).is_ok()
        } else {
            tree::check_root(root).is_ok()
        };
        BlobLocation {
            supported: Self::root_supported(),
            available,
            root: root.display().to_string(),
            default_root: default_root.display().to_string(),
            previous_root: config
                .previous_root
                .filter(|path| path.is_dir())
                .map(|path| path.display().to_string()),
        }
    }

    /// Applies `blob-root.json` and rolls back an interrupted copy. Called by
    /// `initialize`, i.e. only once a plugin actually uses Blob storage.
    pub(super) fn load_root(&self) -> Result<(), BlobError> {
        let config = self.read_config()?;
        self.recover_interrupted(&config)?;
        self.set_data_root(self.configured_root()?);
        Ok(())
    }

    pub(super) fn configured_root(&self) -> Result<PathBuf, BlobError> {
        if let Some(root) = self.read_config()?.data_root {
            tree::owned(&root).map_err(|_| BlobError::Unavailable)?;
            return Ok(root);
        }
        let default_root = self.root.join("data");
        fs::create_dir_all(&default_root).map_err(BlobError::Io)?;
        tree::check_root(&default_root)?;
        // Existing installs predate root migration. Only the application's
        // own default directory can be adopted without an existing marker.
        if !default_root
            .join(ROOT_MARKER)
            .try_exists()
            .map_err(BlobError::Io)?
        {
            tree::mark(&default_root)?;
        }
        tree::owned(&default_root)?;
        Ok(default_root)
    }

    /// Validates a picked folder and computes the D-16 headroom requirement.
    /// The target must be an existing, empty, writable, local fixed-disk
    /// directory outside system, install, sync and Blob paths.
    pub fn validate_target(&self, target: &Path) -> Result<(PathBuf, u64, u64, u64), BlobError> {
        if !Self::root_supported() {
            return Err(BlobError::Unsupported);
        }
        let target = validate_location(target)?;
        let source = fs::canonicalize(self.data_root()).unwrap_or_else(|_| self.data_root());
        let app = fs::canonicalize(&self.root).map_err(BlobError::Io)?;
        if target.starts_with(&app)
            || target.starts_with(&source)
            || source.starts_with(&target)
            || self
                .read_config()?
                .previous_root
                .is_some_and(|old| target.starts_with(&old))
        {
            return Err(BlobError::Invalid);
        }
        if !is_empty_directory(&target)? {
            return Err(BlobError::Invalid);
        }
        probe_writable(&target)?;
        let copy_bytes = self.physical_bytes()?;
        let required = migration_required(copy_bytes);
        let available = available_bytes(&target)?;
        if available < required {
            return Err(BlobError::InsufficientSpace {
                required,
                available,
            });
        }
        Ok((target, copy_bytes, required, available))
    }

    /// Copies and verifies the chunk tree, then switches `blob-root.json`. The
    /// old tree is never removed here; `delete_previous_root` does that after
    /// the user confirms.
    pub fn migrate_to(&self, target: &Path) -> Result<BlobMigrationReport, BlobError> {
        let _guard = self.state.begin_migration()?;
        let result = self
            .validate_target(target)
            .and_then(|(target, _, _, _)| self.copy_and_switch(&target));
        // The journal is best effort: the root switch already happened (or
        // failed), and a missing audit row must not change that outcome. Only
        // a stable code is stored; I/O and SQLite messages may contain paths.
        let audit = match &result {
            Ok(report) => BlobAuditEntry::migration(report.copied_bytes),
            Err(error) => BlobAuditEntry::migration_failed(audit::error_code(error)),
        };
        let _ = self.record_audit(audit);
        result
    }

    fn copy_and_switch(&self, target: &Path) -> Result<BlobMigrationReport, BlobError> {
        let source = self.data_root();
        let current = self.read_config()?;
        self.recover_interrupted(&current)?;
        if self
            .root
            .join(JOURNAL_FILE)
            .try_exists()
            .map_err(BlobError::Io)?
        {
            return Err(BlobError::Unavailable);
        }
        if !is_empty_directory(target)? {
            return Err(BlobError::Invalid);
        }
        let chunks = self.indexed_chunks()?;
        let journal_path = self.root.join(JOURNAL_FILE);
        let journal = MigrationJournal {
            source: source.clone(),
            target: target.to_owned(),
            chunks,
        };
        write_json(&journal_path, &journal)?;
        let pinned = self.leases.expire(super::now_ms());
        let result = tree::copy(&source, target, &journal.chunks, &pinned).and_then(
            |(bytes, chunk_count)| {
                // Opening SQLite alone can create a new file. Check the actual
                // table as well before publishing the new location.
                self.physical_bytes()?;
                let config = RootConfig {
                    data_root: Some(target.to_owned()),
                    previous_root: Some(source.clone()),
                    previous_chunks: journal.chunks.clone(),
                };
                self.write_config(&config)?;
                self.set_data_root(target.to_owned());
                Ok((bytes, chunk_count))
            },
        );
        match result {
            Ok((copied_bytes, chunk_count)) => {
                let _ = fs::remove_file(&journal_path);
                Ok(BlobMigrationReport {
                    copied_bytes,
                    chunk_count,
                    root: target.display().to_string(),
                    previous_root: source.display().to_string(),
                })
            }
            Err(error) => {
                // Keep the journal if the target disconnected mid-copy.
                let _ = self.recover_interrupted(&current);
                Err(error)
            }
        }
    }

    pub fn delete_previous_root(&self) -> Result<(), BlobError> {
        let _guard = self.state.begin_migration()?;
        let mut config = self.read_config()?;
        let Some(previous) = config.previous_root.as_deref() else {
            return Err(BlobError::NotFound);
        };
        let current = config.data_root.as_deref().ok_or(BlobError::Invalid)?;
        tree::owned(current).map_err(|_| BlobError::Unavailable)?;
        if same_tree(previous, current)? {
            return Err(BlobError::Invalid);
        }
        tree::verify(current, &self.required_chunks()?).map_err(|_| BlobError::Unavailable)?;
        tree::remove_copy(previous, &config.previous_chunks)?;
        config.previous_root = None;
        config.previous_chunks.clear();
        self.write_config(&config)?;
        let _ = self.record_audit(BlobAuditEntry::delete_previous());
        Ok(())
    }

    /// Recovery is only safe when the default copy still satisfies the
    /// current index. Never point a healthy index at an empty directory.
    pub fn reset_root(&self) -> Result<BlobLocation, BlobError> {
        let _guard = self.state.begin_migration()?;
        let config = self.read_config()?;
        let current = config.data_root.as_ref().ok_or(BlobError::Invalid)?;
        if tree::owned(current).is_ok() {
            return Err(BlobError::Invalid);
        }
        let default = self.root.join("data");
        let chunks = self.required_chunks()?;
        if chunks.is_empty()
            && !default
                .join(ROOT_MARKER)
                .try_exists()
                .map_err(BlobError::Io)?
        {
            fs::create_dir_all(&default).map_err(BlobError::Io)?;
            tree::mark(&default)?;
        }
        tree::verify(&default, &chunks).map_err(|_| BlobError::Unavailable)?;
        self.recover_interrupted(&config)?;
        if self
            .root
            .join(JOURNAL_FILE)
            .try_exists()
            .map_err(BlobError::Io)?
        {
            return Err(BlobError::Unavailable);
        }
        self.write_config(&RootConfig::default())?;
        self.set_data_root(default);
        let _ = self.record_audit(BlobAuditEntry::reset_root());
        Ok(self.location())
    }

    fn recover_interrupted(&self, config: &RootConfig) -> Result<(), BlobError> {
        let journal_path = self.root.join(JOURNAL_FILE);
        let text = match fs::read_to_string(&journal_path) {
            Ok(value) => value,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(BlobError::Io(error)),
        };
        let journal: MigrationJournal =
            serde_json::from_str(&text).map_err(|_| BlobError::Invalid)?;
        let default = self.root.join("data");
        let current = config.data_root.as_ref().unwrap_or(&default);
        if current == &journal.source && current != &journal.target {
            // Only a copy started from the currently configured source may
            // be rolled back. Never follow a link or remove unrelated files.
            let target = &journal.target;
            match fs::symlink_metadata(target) {
                Ok(_) => {
                    if tree::owned(target).is_ok()
                        && matches!(same_tree(current, target), Ok(false))
                        && tree::remove_copy(target, &journal.chunks).is_err()
                    {
                        return Ok(());
                    }
                }
                Err(error)
                    if error.kind() == std::io::ErrorKind::NotFound
                        && target.parent().is_some_and(Path::is_dir) => {}
                Err(_) => return Ok(()),
            }
        }
        // After a successful switch this may just be a stale journal.
        let _ = fs::remove_file(&journal_path);
        Ok(())
    }

    fn existing_index(&self) -> Result<rusqlite::Connection, BlobError> {
        rusqlite::Connection::open_with_flags(
            self.index_path(),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .map_err(BlobError::Database)
    }

    fn indexed_chunks(&self) -> Result<Vec<tree::Chunk>, BlobError> {
        tree::index(&self.existing_index()?, None)
    }

    fn required_chunks(&self) -> Result<Vec<tree::Chunk>, BlobError> {
        let pinned = self.leases.expire(super::now_ms());
        let mut chunks = self.indexed_chunks()?;
        chunks.retain(|chunk| chunk.required(&pinned));
        Ok(chunks)
    }

    fn physical_bytes(&self) -> Result<u64, BlobError> {
        self.existing_index()?
            .query_row(
                "SELECT coalesce(sum(length), 0) FROM blob_chunk",
                [],
                |row| row.get(0),
            )
            .map_err(BlobError::Database)
    }

    fn read_config(&self) -> Result<RootConfig, BlobError> {
        let path = self.root.join(CONFIG_FILE);
        match fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).map_err(|_| BlobError::Unavailable),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(RootConfig::default()),
            Err(_) => Err(BlobError::Unavailable),
        }
    }

    fn write_config(&self, config: &RootConfig) -> Result<(), BlobError> {
        write_json(&self.root.join(CONFIG_FILE), config)
    }
}

fn migration_required(copy_bytes: u64) -> u64 {
    // ceil(copyBytes × 1.1) without floating point: add 10% rounded up.
    copy_bytes
        .saturating_add(copy_bytes.div_ceil(10))
        .saturating_add(MIGRATION_HEADROOM_BYTES)
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), BlobError> {
    let temporary = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec(value).map_err(|_| BlobError::Invalid)?;
    {
        let mut file = fs::File::create(&temporary).map_err(BlobError::Io)?;
        file.write_all(&bytes).map_err(BlobError::Io)?;
        file.sync_all().map_err(BlobError::Io)?;
    }
    fs::rename(&temporary, path).map_err(BlobError::Io)
}

fn is_empty_directory(path: &Path) -> Result<bool, BlobError> {
    let mut entries = fs::read_dir(path).map_err(BlobError::Io)?;
    Ok(entries.next().is_none())
}

fn probe_writable(path: &Path) -> Result<(), BlobError> {
    let probe = path.join(format!(".bilimusic-blob-probe-{}", uuid::Uuid::new_v4()));
    let result = fs::write(&probe, b"probe").and_then(|()| fs::remove_file(&probe));
    match result {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            Err(BlobError::Unavailable)
        }
        Err(error) => Err(BlobError::Io(error)),
    }
}

fn same_tree(first: &Path, second: &Path) -> Result<bool, BlobError> {
    let first = fs::canonicalize(first).map_err(BlobError::Io)?;
    let second = fs::canonicalize(second).map_err(BlobError::Io)?;
    Ok(first.starts_with(&second) || second.starts_with(&first))
}

#[cfg(windows)]
fn validate_location(path: &Path) -> Result<PathBuf, BlobError> {
    tree::check_root(path)?;
    let canonical = fs::canonicalize(path).map_err(|_| BlobError::Unavailable)?;
    if is_system_path(&canonical) || is_sync_path(&canonical) {
        return Err(BlobError::Invalid);
    }
    if !is_fixed_drive(&canonical) {
        return Err(BlobError::Invalid);
    }
    Ok(canonical)
}

#[cfg(not(windows))]
fn validate_location(_path: &Path) -> Result<PathBuf, BlobError> {
    Err(BlobError::Unsupported)
}

#[cfg(windows)]
fn is_fixed_drive(path: &Path) -> bool {
    use std::{ffi::OsString, os::windows::ffi::OsStrExt, path::Prefix};
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    use windows::Win32::System::WindowsProgramming::DRIVE_FIXED;
    use windows::core::PCWSTR;

    // Canonical paths use the `\\?\` prefix, so read the drive letter from
    // the path prefix instead of from `ancestors()`, which keeps the verbatim
    // form that `GetDriveTypeW` does not accept.
    let Some(std::path::Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let letter = match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => letter,
        _ => return false,
    };
    let volume = OsString::from(format!("{}:\\", letter as char));
    let mut wide: Vec<u16> = volume.encode_wide().collect();
    wide.push(0);
    // SAFETY: `wide` is NUL-terminated and lives for the duration of the call.
    unsafe { GetDriveTypeW(PCWSTR(wide.as_ptr())) == DRIVE_FIXED }
}

#[cfg(windows)]
fn available_bytes(path: &Path) -> Result<u64, BlobError> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    use windows::core::PCWSTR;

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut free = 0u64;
    // SAFETY: `wide` is NUL-terminated; `free` is a valid out pointer.
    unsafe {
        GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut free), None, None)
            .map_err(|_| BlobError::Unavailable)?
    };
    Ok(free)
}

#[cfg(not(windows))]
fn available_bytes(_path: &Path) -> Result<u64, BlobError> {
    Err(BlobError::Unsupported)
}

#[cfg(windows)]
fn is_system_path(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;

    let normalized = |value: &std::ffi::OsStr| -> PathBuf {
        let wide: Vec<u16> = value.encode_wide().collect();
        // Only used for prefix checks; canonicalize is not needed because the
        // source is the process environment.
        PathBuf::from(String::from_utf16_lossy(&wide))
    };
    let mut roots: Vec<PathBuf> = [
        "SystemRoot",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
    ]
    .iter()
    .filter_map(std::env::var_os)
    .map(|value| normalized(&value))
    .filter_map(|path| fs::canonicalize(path).ok())
    .collect();
    if let Some(executable) = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .and_then(|path| fs::canonicalize(path).ok())
    {
        roots.push(executable);
    }
    if path.ancestors().count() <= 1 {
        // Drive root, e.g. `D:\`.
        return true;
    }
    roots.iter().any(|root| path.starts_with(root))
}

#[cfg(windows)]
fn is_sync_path(path: &Path) -> bool {
    ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]
        .iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .filter_map(|path| fs::canonicalize(path).ok())
        .any(|root| path.starts_with(root))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::blob::BlobWrite;

    fn temporary() -> (PathBuf, std::path::PathBuf) {
        let base =
            std::env::temp_dir().join(format!("bilimusic-blob-root-{}", uuid::Uuid::new_v4()));
        let root = base.join("plugin-blobs");
        fs::create_dir_all(&root).unwrap();
        (base, root)
    }

    fn storage(root: &Path) -> BlobStorage {
        let storage = BlobStorage::at(root);
        storage.initialize().unwrap();
        storage
    }

    fn note(bytes: &[u8]) -> BlobWrite<'_> {
        BlobWrite {
            key: "note",
            bytes,
            content_type: None,
            expected: None,
            cache: false,
        }
    }

    // Only volume validation and the system picker are Windows-specific.
    // Exercise the same migration and recovery paths on every CI platform.
    fn moved() -> (PathBuf, PathBuf, PathBuf, BlobStorage) {
        let (base, root) = temporary();
        let storage = storage(&root);
        storage
            .put("demo.plugin", None, None, note(b"hello"))
            .unwrap();
        let target = base.join("moved");
        fs::create_dir(&target).unwrap();
        let report = storage.copy_and_switch(&target).unwrap();
        assert_eq!((report.copied_bytes, report.chunk_count), (5, 1));
        (base, root, target, storage)
    }

    fn chunk(root: &Path, body: &[u8]) -> PathBuf {
        root.join("demo.plugin/chunks")
            .join(crate::sync::causal::hash(body))
    }

    #[test]
    fn cold_start_settings_and_delete_use_the_persisted_root() {
        let (base, root, target, _) = moved();
        let cold = BlobStorage::at(&root);
        assert_eq!(cold.location().root, target.display().to_string());
        cold.delete_previous_root().unwrap();
        assert!(!root.join("data").exists());
        assert!(cold.location().previous_root.is_none());
        cold.initialize().unwrap();
        assert_eq!(
            cold.get("demo.plugin", "note", 0, None).unwrap().unwrap(),
            b"hello"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn cold_uninstall_and_clear_only_remove_indexed_files_from_the_active_root() {
        for uninstall in [true, false] {
            let (base, root, target, _) = moved();
            let personal = target.join("demo.plugin/chunks/keep.txt");
            fs::write(&personal, b"mine").unwrap();
            let cold = BlobStorage::at(&root);
            if uninstall {
                cold.purge_if_present("demo.plugin").unwrap();
            } else {
                cold.initialize().unwrap();
                cold.clear("demo.plugin").unwrap();
            }
            assert!(chunk(&root.join("data"), b"hello").is_file());
            assert!(!chunk(&target, b"hello").exists());
            assert_eq!(fs::read(personal).unwrap(), b"mine");
            fs::remove_dir_all(base).unwrap();
        }
    }

    #[test]
    fn incomplete_default_copy_cannot_be_activated_even_after_restart() {
        let (base, root, target, storage) = moved();
        storage
            .put("demo.plugin", None, None, note(b"later"))
            .unwrap();
        let offline = base.join("offline");
        fs::rename(&target, &offline).unwrap();
        let config = fs::read(root.join(CONFIG_FILE)).unwrap();
        assert!(matches!(
            storage.put("demo.plugin", None, None, note(b"lost")),
            Err(BlobError::Unavailable)
        ));
        assert!(!target.exists());
        let cold = BlobStorage::at(&root);
        assert!(!cold.location().available);
        assert!(matches!(cold.initialize(), Err(BlobError::Unavailable)));
        assert!(matches!(cold.reset_root(), Err(BlobError::Unavailable)));
        assert_eq!(fs::read(root.join(CONFIG_FILE)).unwrap(), config);
        fs::rename(&offline, &target).unwrap();
        cold.initialize().unwrap();
        assert_eq!(
            cold.get("demo.plugin", "note", 0, None).unwrap().unwrap(),
            b"later"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_complete_default_copy_can_be_restored_without_touching_the_offline_drive() {
        let (base, _, target, storage) = moved();
        let offline = base.join("offline");
        fs::rename(target, &offline).unwrap();
        let restored = storage.reset_root().unwrap();
        assert!(restored.available);
        assert_eq!(restored.root, restored.default_root);
        assert_eq!(
            storage
                .get("demo.plugin", "note", 0, None)
                .unwrap()
                .unwrap(),
            b"hello"
        );
        assert!(chunk(&offline, b"hello").exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn previous_cleanup_preserves_unmanaged_files_and_changed_chunks() {
        let (base, root, target, storage) = moved();
        let old = root.join("data");
        let extra = old.join("keep.txt");
        fs::write(&extra, b"keep").unwrap();
        fs::write(chunk(&old, b"hello"), b"mine!").unwrap();
        storage.delete_previous_root().unwrap();
        assert_eq!(fs::read(extra).unwrap(), b"keep");
        assert_eq!(fs::read(chunk(&old, b"hello")).unwrap(), b"mine!");
        assert_eq!(fs::read(chunk(&target, b"hello")).unwrap(), b"hello");
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_missing_chunk_aborts_migration_and_keeps_the_last_good_copy() {
        let (base, root, target, storage) = moved();
        fs::remove_file(chunk(&target, b"hello")).unwrap();
        let second = base.join("second");
        fs::create_dir(&second).unwrap();
        assert!(storage.copy_and_switch(&second).is_err());
        assert_eq!(storage.data_root(), target);
        assert!(!root.join(JOURNAL_FILE).exists());
        assert!(storage.delete_previous_root().is_err());
        assert_eq!(
            fs::read(chunk(&root.join("data"), b"hello")).unwrap(),
            b"hello"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn migration_rejects_new_operations_and_only_copies_indexed_files() {
        let (base, root, target, storage) = moved();
        let personal = target.join("keep.txt");
        fs::write(&personal, b"mine").unwrap();
        let second = base.join("second");
        fs::create_dir(&second).unwrap();
        {
            let _moving = storage.state.begin_migration().unwrap();
            assert!(matches!(
                storage.put("demo.plugin", None, None, note(b"race")),
                Err(BlobError::Migrating)
            ));
            assert!(matches!(
                storage.clear("demo.plugin"),
                Err(BlobError::Migrating)
            ));
            assert!(matches!(
                storage.delete_previous_root(),
                Err(BlobError::Migrating)
            ));
        }
        storage.copy_and_switch(&second).unwrap();
        assert!(!second.join("keep.txt").exists());
        BlobStorage::at(&root).delete_previous_root().unwrap();
        assert_eq!(fs::read(personal).unwrap(), b"mine");
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_replaced_directory_or_chunk_link_never_reads_or_deletes_its_destination() {
        use std::os::unix::fs::symlink;
        let (base, root, target, storage) = moved();
        let old = root.join("data");
        let external = base.join("external");
        fs::rename(&old, &external).unwrap();
        symlink(&external, &old).unwrap();
        assert!(storage.delete_previous_root().is_err());
        let active_chunk = chunk(&target, b"hello");
        let outside_chunk = chunk(&external, b"hello");
        fs::remove_file(&active_chunk).unwrap();
        symlink(&outside_chunk, &active_chunk).unwrap();
        assert!(storage.get("demo.plugin", "note", 0, None).is_err());
        storage.clear("demo.plugin").unwrap();
        assert_eq!(fs::read(&outside_chunk).unwrap(), b"hello");
        assert!(active_chunk.is_symlink());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn replaced_content_is_not_read_or_reused_after_cleanup() {
        let (base, _, target, storage) = moved();
        let path = chunk(&target, b"hello");
        fs::write(&path, b"mine!").unwrap();
        assert!(storage.get("demo.plugin", "note", 0, None).is_err());
        storage.clear("demo.plugin").unwrap();
        assert!(
            storage
                .put("demo.plugin", None, None, note(b"hello"))
                .is_err()
        );
        assert!(storage.stat("demo.plugin", "note").unwrap().is_none());
        assert_eq!(fs::read(path).unwrap(), b"mine!");
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn sweep_skips_replaced_chunks_even_when_their_length_matches() {
        for orphan in [false, true] {
            let (base, root, target, storage) = moved();
            let path = chunk(&target, b"hello");
            storage.delete("demo.plugin", "note", None).unwrap();
            fs::write(&path, b"mine!").unwrap();
            let connection = rusqlite::Connection::open(root.join("index.sqlite3")).unwrap();
            if orphan {
                connection
                    .execute_batch("DELETE FROM blob_gc; UPDATE blob_chunk SET created_at=0;")
                    .unwrap();
            } else {
                connection
                    .execute("UPDATE blob_gc SET orphaned_at=0", [])
                    .unwrap();
            }
            drop(connection);
            storage.sweep().unwrap();
            assert_eq!(fs::read(path).unwrap(), b"mine!");
            fs::remove_dir_all(base).unwrap();
        }
    }

    #[test]
    fn empty_moved_store_can_recover_after_the_default_copy_was_deleted() {
        let (base, root, target, storage) = moved();
        storage.delete_previous_root().unwrap();
        storage.clear("demo.plugin").unwrap();
        fs::rename(target, base.join("offline")).unwrap();
        let cold = BlobStorage::at(&root);
        assert!(cold.overview().unwrap().is_empty());
        assert!(!cold.location().available);
        assert!(cold.reset_root().unwrap().available);
        cold.initialize().unwrap();
        cold.put("demo.plugin", None, None, note(b"new")).unwrap();
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn restore_respects_open_leases_but_does_not_require_garbage_after_restart() {
        let (base, root, target, storage) = moved();
        storage
            .put(
                "demo.plugin",
                None,
                None,
                BlobWrite {
                    key: "tmp",
                    ..note(b"tmp")
                },
            )
            .unwrap();
        let _lease = storage.open_read("demo.plugin", "tmp").unwrap().unwrap();
        storage.delete("demo.plugin", "tmp", None).unwrap();
        fs::rename(target, base.join("offline")).unwrap();
        assert!(matches!(storage.reset_root(), Err(BlobError::Unavailable)));
        let cold = BlobStorage::at(&root);
        assert!(cold.reset_root().unwrap().available);
        cold.initialize().unwrap();
        assert_eq!(
            cold.get("demo.plugin", "note", 0, None).unwrap().unwrap(),
            b"hello"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn default_root_is_marked_and_reported() {
        let (base, root) = temporary();
        let storage = storage(&root);
        assert_eq!(
            storage.location().root,
            root.join("data").display().to_string()
        );
        assert!(root.join("data").join(ROOT_MARKER).is_file());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn migration_required_rounds_the_copy_size_up_to_ten_percent() {
        assert_eq!(migration_required(0), MIGRATION_HEADROOM_BYTES);
        assert_eq!(migration_required(1), MIGRATION_HEADROOM_BYTES + 2);
        assert_eq!(
            migration_required(10 * 1024 * 1024),
            MIGRATION_HEADROOM_BYTES + 11 * 1024 * 1024
        );
    }

    #[test]
    fn interrupted_copy_keeps_the_old_root_and_removes_the_partial_target() {
        let (base, root) = temporary();
        let storage = storage(&root);
        storage
            .put(
                "demo.plugin",
                None,
                None,
                BlobWrite {
                    key: "note",
                    bytes: b"hello",
                    content_type: None,
                    expected: None,
                    cache: false,
                },
            )
            .unwrap();
        let old_root = storage.data_root();
        let target = base.join("moved");
        fs::create_dir_all(&target).unwrap();
        tree::mark(&target).unwrap();
        write_json(
            &root.join(JOURNAL_FILE),
            &MigrationJournal {
                source: old_root.clone(),
                target: target.clone(),
                chunks: vec![],
            },
        )
        .unwrap();
        // Simulate the next launch after a crash mid-copy.
        let restarted = BlobStorage::at(&root);
        restarted.initialize().unwrap();
        assert_eq!(restarted.data_root(), old_root);
        assert!(!target.exists());
        assert!(!root.join(JOURNAL_FILE).exists());
        assert!(
            restarted
                .get("demo.plugin", "note", 0, None)
                .unwrap()
                .is_some()
        );
        drop(restarted);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn interrupted_copy_before_the_marker_still_rolls_back() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let old_root = storage.data_root();
        let target = base.join("reserved");
        fs::create_dir_all(&target).unwrap();
        write_json(
            &root.join(JOURNAL_FILE),
            &MigrationJournal {
                source: old_root.clone(),
                target: target.clone(),
                chunks: vec![],
            },
        )
        .unwrap();
        let restarted = BlobStorage::at(&root);
        restarted.initialize().unwrap();
        assert_eq!(restarted.data_root(), old_root);
        assert!(target.is_dir()); // User-selected, never marked.
        assert!(!root.join(JOURNAL_FILE).exists());
        drop(restarted);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_non_empty_target_without_the_marker_is_not_deleted_on_rollback() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let old_root = storage.data_root();
        let target = base.join("user-folder");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("keep.txt"), b"keep").unwrap();
        write_json(
            &root.join(JOURNAL_FILE),
            &MigrationJournal {
                source: old_root.clone(),
                target: target.clone(),
                chunks: vec![],
            },
        )
        .unwrap();
        let restarted = BlobStorage::at(&root);
        restarted.initialize().unwrap();
        assert!(target.join("keep.txt").is_file());
        drop(restarted);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn interrupted_copy_after_the_switch_finalizes_the_new_root() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let old_root = storage.data_root();
        let target = base.join("moved");
        fs::create_dir_all(&target).unwrap();
        tree::mark(&target).unwrap();
        write_json(
            &root.join(JOURNAL_FILE),
            &MigrationJournal {
                source: old_root.clone(),
                target: target.clone(),
                chunks: vec![],
            },
        )
        .unwrap();
        // The config switch happened before the crash.
        let config = RootConfig {
            data_root: Some(target.clone()),
            previous_root: Some(old_root.clone()),
            ..Default::default()
        };
        write_json(&root.join(CONFIG_FILE), &config).unwrap();
        let restarted = BlobStorage::at(&root);
        restarted.initialize().unwrap();
        assert_eq!(restarted.data_root(), target);
        assert!(!root.join(JOURNAL_FILE).exists());
        assert!(old_root.is_dir());
        drop(restarted);
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn migration_copies_and_switches_then_the_old_tree_can_be_deleted() {
        let (base, root) = temporary();
        let storage = storage(&root);
        storage
            .put(
                "demo.plugin",
                None,
                None,
                BlobWrite {
                    key: "note",
                    bytes: b"migrated bytes",
                    content_type: Some("text/plain"),
                    expected: None,
                    cache: false,
                },
            )
            .unwrap();
        let old_root = storage.data_root();
        let target = base.join("moved");
        fs::create_dir_all(&target).unwrap();
        let report = storage.migrate_to(&target).unwrap();
        assert_eq!(report.copied_bytes, 14);
        assert_eq!(report.chunk_count, 1);
        let moved = fs::canonicalize(&target).unwrap();
        assert_eq!(storage.data_root(), moved);
        assert_eq!(
            storage.location().previous_root,
            Some(old_root.display().to_string())
        );
        assert!(old_root.join("demo.plugin").join("chunks").is_dir());
        assert_eq!(
            storage
                .get("demo.plugin", "note", 0, None)
                .unwrap()
                .unwrap(),
            b"migrated bytes"
        );
        storage.delete_previous_root().unwrap();
        assert!(!old_root.exists());
        assert!(storage.location().previous_root.is_none());
        let audit = storage.diagnostics().unwrap().audit;
        assert_eq!(audit[0].action, "delete-previous");
        assert_eq!(audit[1].action, "migrate");
        assert_eq!(audit[1].bytes, Some(14));
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_non_empty_target_is_rejected_without_touching_the_data() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let target = base.join("occupied");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("mine.txt"), b"keep").unwrap();
        assert!(matches!(
            storage.migrate_to(&target),
            Err(BlobError::Invalid)
        ));
        assert!(target.join("mine.txt").is_file());
        assert!(root.join("data").is_dir());
        assert!(!root.join(JOURNAL_FILE).exists());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_migration_waits_for_an_in_flight_operation_and_refuses_new_ones() {
        let (base, root) = temporary();
        let storage = storage(&root);
        storage
            .put(
                "demo.plugin",
                None,
                None,
                BlobWrite {
                    key: "note",
                    bytes: b"drain me",
                    content_type: None,
                    expected: None,
                    cache: false,
                },
            )
            .unwrap();
        let target = base.join("moved");
        fs::create_dir_all(&target).unwrap();
        let guard = storage.activity().unwrap();
        let worker = storage.clone();
        let moved = target.clone();
        let migration = std::thread::spawn(move || worker.migrate_to(&moved));
        // The migration marks itself before waiting for the shared guard, so
        // new calls fail instead of queueing up on the old tree.
        let mut attempts = 0;
        while !matches!(storage.gate(), Err(BlobError::Migrating)) {
            attempts += 1;
            assert!(attempts < 1_000);
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        drop(guard);
        migration.join().unwrap().unwrap();
        assert_eq!(storage.data_root(), fs::canonicalize(&target).unwrap());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn deleting_a_previous_root_requires_the_host_marker() {
        let (base, root) = temporary();
        let storage = storage(&root);
        let old = base.join("old");
        fs::create_dir_all(&old).unwrap();
        let config = RootConfig {
            data_root: Some(storage.data_root()),
            previous_root: Some(old.clone()),
            ..Default::default()
        };
        storage.write_config(&config).unwrap();
        assert!(matches!(
            storage.delete_previous_root(),
            Err(BlobError::Invalid)
        ));
        assert!(old.exists());
        tree::mark(&old).unwrap();
        storage.delete_previous_root().unwrap();
        assert!(!old.exists());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_corrupted_source_chunk_aborts_migration_before_the_switch() {
        let (base, root) = temporary();
        let storage = storage(&root);
        storage
            .put("demo.plugin", None, None, note(b"hello"))
            .unwrap();
        let source = root.join("data");
        let path = chunk(&source, b"hello");
        let mut corrupted = fs::read(&path).unwrap();
        corrupted[0] ^= 0xff;
        fs::write(&path, &corrupted).unwrap();

        let target = base.join("moved");
        fs::create_dir(&target).unwrap();
        assert!(matches!(
            storage.copy_and_switch(&target),
            Err(BlobError::Invalid)
        ));
        // The digest check fails before the root config is rewritten, so the
        // old tree stays authoritative and the partial target is removed.
        assert_eq!(storage.location().root, source.display().to_string());
        assert!(!root.join(CONFIG_FILE).exists());
        assert!(matches!(
            storage.get("demo.plugin", "note", 0, None),
            Err(BlobError::Invalid)
        ));
        assert!(!target.exists());
        drop(storage);
        fs::remove_dir_all(base).unwrap();
    }
}
