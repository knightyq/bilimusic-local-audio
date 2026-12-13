//! Metadata database for plugin Blob storage.
//!
//! The schema is built here instead of a static `.sql` file because the frozen
//! limits in `params` are part of it: key and namespace lengths and the chunk
//! ceiling are `CHECK` constraints, and the default quota is the default value
//! of `blob_quota.limit_bytes`. Interpolating the constants keeps one source of
//! truth for values that must also match `docs/PLUGIN_BLOB_STORAGE.md`.

use super::params::{DEFAULT_QUOTA_BYTES, MAX_CHUNK_BYTES, MAX_KEY_BYTES, MAX_NAMESPACE_BYTES};
use rusqlite::{Connection, TransactionBehavior};
use std::time::Duration;

pub const VERSION: i64 = 4;
pub(super) const AUDIT_VERSION: i64 = 4;

pub(super) fn version(connection: &Connection) -> rusqlite::Result<i64> {
    connection.query_row("PRAGMA user_version", [], |row| row.get(0))
}

pub(super) fn migrate(connection: &mut Connection) -> rusqlite::Result<()> {
    connection.busy_timeout(Duration::from_secs(5))?;
    // WAL keeps readers off the writer's path; NORMAL then costs one fsync per
    // transaction instead of per commit. Integrity stays with the WAL, and the
    // upload path groups its chunk rows in one IMMEDIATE transaction.
    connection.execute_batch(
        "PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;",
    )?;
    let version = version(connection)?;
    if version > VERSION {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if version < 1 {
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute_batch(&schema_v1())?;
        transaction.execute_batch("PRAGMA user_version=1;")?;
        transaction.commit()?;
    }
    // Uploads distinguish "no expectation" from "the key must be absent", and
    // the nullable revision column alone cannot: both would read as NULL.
    if version < 2 {
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute_batch(
            "ALTER TABLE blob_upload ADD COLUMN expected_kind INTEGER NOT NULL DEFAULT 0 CHECK(expected_kind IN (0, 1, 2));",
        )?;
        transaction.execute_batch("PRAGMA user_version=2;")?;
        transaction.commit()?;
    }
    // Cache objects are evicted least-recently-used first, so every read
    // records when it last touched an object.
    if version < 3 {
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute_batch(
            "ALTER TABLE blob_object ADD COLUMN last_used_at INTEGER NOT NULL DEFAULT 0;",
        )?;
        transaction.execute_batch("PRAGMA user_version=3;")?;
        transaction.commit()?;
    }
    // Management events are audited separately from the diagnostics journal:
    // they must survive a restart and be exportable without content. The
    // retention pass in `audit::record` keeps the table bounded.
    if version < AUDIT_VERSION {
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute_batch(
            "CREATE TABLE IF NOT EXISTS blob_audit (
               id INTEGER PRIMARY KEY,
               at_ms INTEGER NOT NULL CHECK(at_ms >= 0),
               action TEXT NOT NULL,
               plugin_id TEXT,
               old_limit_bytes INTEGER,
               new_limit_bytes INTEGER,
               bytes INTEGER,
               object_count INTEGER,
               reason TEXT,
               retained INTEGER CHECK(retained IS NULL OR retained IN (0, 1))
             );
             CREATE INDEX IF NOT EXISTS blob_audit_at ON blob_audit(at_ms);",
        )?;
        transaction.execute_batch("PRAGMA user_version=4;")?;
        transaction.commit()?;
    }
    connection.execute_batch(
        "CREATE INDEX IF NOT EXISTS blob_cache_recency
        ON blob_object(plugin_id, namespace, cache, last_used_at, updated_at, key);",
    )?;
    Ok(())
}

fn schema_v1() -> String {
    format!(
        r#"
CREATE TABLE IF NOT EXISTS blob_object (
  plugin_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK(length(CAST(namespace AS BLOB)) BETWEEN 1 AND {namespace_limit}),
  key TEXT NOT NULL CHECK(length(CAST(key AS BLOB)) BETWEEN 1 AND {key_limit}),
  -- Ordered list of (hash, length) chunks; offsets are the running sum.
  manifest_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
  content_type TEXT,
  revision TEXT NOT NULL,
  publisher TEXT,
  key_id TEXT,
  cache INTEGER NOT NULL DEFAULT 0 CHECK(cache IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, namespace, key)
) WITHOUT ROWID;

-- Chunks are content-addressed inside one plugin only: every plugin has its
-- own data/<pluginId>/chunks tree and its own refcount, so identical bytes
-- stored by two plugins stay two rows and two files.
CREATE TABLE IF NOT EXISTS blob_chunk (
  plugin_id TEXT NOT NULL,
  hash TEXT NOT NULL CHECK(length(hash) = 64),
  length INTEGER NOT NULL CHECK(length BETWEEN 1 AND {chunk_limit}),
  refs INTEGER NOT NULL DEFAULT 0 CHECK(refs >= 0),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, hash)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS blob_object_chunk (
  plugin_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position >= 0),
  hash TEXT NOT NULL,
  PRIMARY KEY (plugin_id, namespace, key, position),
  FOREIGN KEY (plugin_id, namespace, key)
    REFERENCES blob_object (plugin_id, namespace, key) ON DELETE CASCADE,
  FOREIGN KEY (plugin_id, hash) REFERENCES blob_chunk (plugin_id, hash)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS blob_object_chunk_hash ON blob_object_chunk(plugin_id, hash);

CREATE TABLE IF NOT EXISTS blob_upload (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK(length(CAST(namespace AS BLOB)) BETWEEN 1 AND {namespace_limit}),
  key TEXT NOT NULL CHECK(length(CAST(key AS BLOB)) BETWEEN 1 AND {key_limit}),
  content_type TEXT,
  expected_revision TEXT,
  cache INTEGER NOT NULL DEFAULT 0 CHECK(cache IN (0, 1)),
  written_bytes INTEGER NOT NULL DEFAULT 0 CHECK(written_bytes >= 0),
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS blob_upload_created ON blob_upload(created_at);

CREATE TABLE IF NOT EXISTS blob_quota (
  plugin_id TEXT PRIMARY KEY,
  limit_bytes INTEGER NOT NULL DEFAULT {default_quota} CHECK(limit_bytes >= 0),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(used_bytes >= 0),
  object_count INTEGER NOT NULL DEFAULT 0 CHECK(object_count >= 0),
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS blob_gc (
  plugin_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  orphaned_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, hash),
  FOREIGN KEY (plugin_id, hash) REFERENCES blob_chunk (plugin_id, hash) ON DELETE CASCADE
) WITHOUT ROWID;
"#,
        namespace_limit = MAX_NAMESPACE_BYTES,
        key_limit = MAX_KEY_BYTES,
        chunk_limit = MAX_CHUNK_BYTES,
        default_quota = DEFAULT_QUOTA_BYTES,
    )
}
