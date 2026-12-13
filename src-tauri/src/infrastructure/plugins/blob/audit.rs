//! Local audit trail for Blob storage management.
//!
//! Rows record that the host user granted, cleared, purged or migrated data and
//! how much it touched. They never contain object keys, chunk hashes, bytes,
//! revisions, plugin content or filesystem paths, so the diagnostics export can
//! include them without a second redaction pass.
//!
//! `docs/PLUGIN_BLOB_STORAGE.md` (and Q-20) fix retention at seven days or the
//! most recent thousand rows, whichever keeps more. The prune runs in the same
//! transaction as the insert: a burst of grants cannot leave an unbounded table
//! behind, and a reader never sees a row that retention already dropped.

use super::{
    BlobError, BlobStorage, now_ms,
    params::{AUDIT_MAX_ROWS, AUDIT_RETENTION_MS},
};
use rusqlite::{Connection, params};
use serde::Serialize;

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobAuditEntry {
    /// Milliseconds since the Unix epoch.
    pub at_ms: u64,
    /// `grant`, `clear`, `purge`, `migrate`, `migrate-failed`,
    /// `delete-previous` or `reset-root`.
    pub action: String,
    pub plugin_id: Option<String>,
    pub old_limit_bytes: Option<u64>,
    pub new_limit_bytes: Option<u64>,
    /// Logical bytes removed by a cleanup, or copied by a migration.
    pub bytes: Option<u64>,
    pub object_count: Option<u64>,
    /// Stable failure code for `migrate-failed`; never an error message, which
    /// may contain a path.
    pub reason: Option<String>,
    /// `true` when a cleanup kept the quota grant, `false` when it removed it.
    pub retained: Option<bool>,
}

impl BlobAuditEntry {
    pub(super) fn grant(plugin: &str, old: Option<u64>, new: u64) -> Self {
        Self {
            at_ms: now_ms(),
            action: "grant".into(),
            plugin_id: Some(plugin.into()),
            old_limit_bytes: old,
            new_limit_bytes: Some(new),
            bytes: None,
            object_count: None,
            reason: None,
            retained: None,
        }
    }

    pub(super) fn cleanup(plugin: &str, bytes: u64, objects: u64, retained: bool) -> Self {
        Self {
            at_ms: now_ms(),
            action: if retained { "clear" } else { "purge" }.into(),
            plugin_id: Some(plugin.into()),
            old_limit_bytes: None,
            new_limit_bytes: None,
            bytes: Some(bytes),
            object_count: Some(objects),
            reason: None,
            retained: Some(retained),
        }
    }

    pub(super) fn migration(bytes: u64) -> Self {
        Self {
            at_ms: now_ms(),
            action: "migrate".into(),
            plugin_id: None,
            old_limit_bytes: None,
            new_limit_bytes: None,
            bytes: Some(bytes),
            object_count: None,
            reason: None,
            retained: None,
        }
    }

    pub(super) fn migration_failed(reason: &str) -> Self {
        Self {
            at_ms: now_ms(),
            action: "migrate-failed".into(),
            plugin_id: None,
            old_limit_bytes: None,
            new_limit_bytes: None,
            bytes: None,
            object_count: None,
            reason: Some(reason.into()),
            retained: None,
        }
    }

    pub(super) fn delete_previous() -> Self {
        Self {
            at_ms: now_ms(),
            action: "delete-previous".into(),
            ..Self::empty()
        }
    }

    pub(super) fn reset_root() -> Self {
        Self {
            at_ms: now_ms(),
            action: "reset-root".into(),
            ..Self::empty()
        }
    }

    fn empty() -> Self {
        Self {
            at_ms: 0,
            action: String::new(),
            plugin_id: None,
            old_limit_bytes: None,
            new_limit_bytes: None,
            bytes: None,
            object_count: None,
            reason: None,
            retained: None,
        }
    }
}

/// Maps an error to the stable code stored in `reason`. A message is never
/// stored: I/O and SQLite errors can embed a path or a filename.
pub(super) fn error_code(error: &BlobError) -> &'static str {
    match error {
        BlobError::Io(_) => "io",
        BlobError::Database(_) => "database",
        BlobError::Invalid => "invalid_argument",
        BlobError::TooLarge => "storage_too_large",
        BlobError::Full => "storage_full",
        BlobError::RevisionConflict => "blob_revision_conflict",
        BlobError::NotFound => "not_found",
        BlobError::Unavailable => "storage_unavailable",
        BlobError::Migrating => "storage_migrating",
        BlobError::InsufficientSpace { .. } => "storage_insufficient_space",
        BlobError::Unsupported => "storage_unsupported",
        BlobError::IdentityMismatch => "permission_denied",
    }
}

pub(super) fn record(connection: &Connection, entry: &BlobAuditEntry) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO blob_audit
           (at_ms, action, plugin_id, old_limit_bytes, new_limit_bytes, bytes,
            object_count, reason, retained)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            entry.at_ms,
            entry.action,
            entry.plugin_id,
            entry.old_limit_bytes,
            entry.new_limit_bytes,
            entry.bytes,
            entry.object_count,
            entry.reason,
            entry.retained,
        ],
    )?;
    prune(connection, entry.at_ms)
}

/// Drops rows older than the retention window unless they are still among the
/// newest `AUDIT_MAX_ROWS`. Keeping the newest rows even past seven days makes
/// a rarely used device retain the last grant/cleanup it actually performed.
fn prune(connection: &Connection, now: u64) -> rusqlite::Result<()> {
    connection.execute(
        "DELETE FROM blob_audit
          WHERE at_ms < ?1
            AND id NOT IN (SELECT id FROM blob_audit ORDER BY id DESC LIMIT ?2)",
        params![now.saturating_sub(AUDIT_RETENTION_MS), AUDIT_MAX_ROWS],
    )?;
    Ok(())
}

pub(super) fn entries(
    connection: &Connection,
    limit: u64,
) -> rusqlite::Result<Vec<BlobAuditEntry>> {
    let mut statement = connection.prepare(
        "SELECT at_ms, action, plugin_id, old_limit_bytes, new_limit_bytes, bytes,
                object_count, reason, retained
           FROM blob_audit
          ORDER BY id DESC
          LIMIT ?1",
    )?;
    let rows = statement.query_map([limit], |row| {
        Ok(BlobAuditEntry {
            at_ms: row.get(0)?,
            action: row.get(1)?,
            plugin_id: row.get(2)?,
            old_limit_bytes: row.get(3)?,
            new_limit_bytes: row.get(4)?,
            bytes: row.get(5)?,
            object_count: row.get(6)?,
            reason: row.get(7)?,
            retained: row.get(8)?,
        })
    })?;
    rows.collect()
}

impl BlobStorage {
    /// Appends one management event. Callers treat a failure as best effort:
    /// the audited action already happened, and losing its row must not turn a
    /// successful migration or uninstall into an error.
    pub(super) fn record_audit(&self, entry: BlobAuditEntry) -> Result<(), BlobError> {
        if !self.index_path().try_exists().map_err(BlobError::Io)? {
            return Ok(());
        }
        let mut connection = self.open_for_management()?;
        let tx = connection.transaction().map_err(BlobError::Database)?;
        record(&tx, &entry).map_err(BlobError::Database)?;
        tx.commit().map_err(BlobError::Database)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::plugins::blob::tests::TemporaryRoot;

    #[test]
    fn retention_keeps_the_newest_rows_and_drops_old_ones() {
        let root = TemporaryRoot::new();
        let _storage = root.storage();
        let connection = root.connection();
        let old = now_ms() - AUDIT_RETENTION_MS - 1;
        for _ in 0..(AUDIT_MAX_ROWS + 5) {
            connection
                .execute(
                    "INSERT INTO blob_audit (at_ms, action) VALUES (?1, 'grant')",
                    [old],
                )
                .unwrap();
        }
        prune(&connection, now_ms()).unwrap();
        let remaining: u64 = connection
            .query_row("SELECT count(*) FROM blob_audit", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining, AUDIT_MAX_ROWS);
    }

    #[test]
    fn the_newest_rows_survive_even_when_they_are_older_than_a_week() {
        let root = TemporaryRoot::new();
        let _storage = root.storage();
        let connection = root.connection();
        let old = now_ms() - AUDIT_RETENTION_MS - 1;
        for _ in 0..AUDIT_MAX_ROWS {
            connection
                .execute(
                    "INSERT INTO blob_audit (at_ms, action) VALUES (?1, 'grant')",
                    [old],
                )
                .unwrap();
        }
        record(&connection, &BlobAuditEntry::reset_root()).unwrap();
        let actions: Vec<String> = {
            let mut statement = connection
                .prepare("SELECT action FROM blob_audit ORDER BY id DESC LIMIT 2")
                .unwrap();
            statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap()
        };
        // The new row survives, and the prune keeps the table at the floor.
        assert_eq!(actions, ["reset-root", "grant"]);
        let count: u64 = connection
            .query_row("SELECT count(*) FROM blob_audit", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, AUDIT_MAX_ROWS);
    }
}
