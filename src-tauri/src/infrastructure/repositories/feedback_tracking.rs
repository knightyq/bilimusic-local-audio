use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct TrackedFeedback {
    pub local_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub created_at: String,
}

pub struct PendingFeedback {
    pub local_id: String,
    pub tracking_key: String,
    pub is_new: bool,
}

pub struct ConfirmedFeedbackKey {
    pub local_id: String,
    pub receipt_id: String,
    pub tracking_key: String,
}

// This table lives in the active profile database and is never read by sync or export.
fn initialize(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS feedback_tracking (
            local_id TEXT PRIMARY KEY NOT NULL,
            tracking_key TEXT NOT NULL UNIQUE,
            pending_fingerprint TEXT UNIQUE,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            receipt_id TEXT,
            description TEXT
        );",
    )?;
    let has_description: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('feedback_tracking') WHERE name = 'description')",
        [],
        |row| row.get(0),
    )?;
    if !has_description {
        connection.execute(
            "ALTER TABLE feedback_tracking ADD COLUMN description TEXT",
            [],
        )?;
    }
    Ok(())
}

pub fn pending(
    connection: &Connection,
    fingerprint: &str,
) -> rusqlite::Result<Option<PendingFeedback>> {
    initialize(connection)?;
    connection
        .query_row(
            "SELECT local_id, tracking_key FROM feedback_tracking WHERE pending_fingerprint = ?1",
            [fingerprint],
            |row| {
                Ok(PendingFeedback {
                    local_id: row.get(0)?,
                    tracking_key: row.get(1)?,
                    is_new: false,
                })
            },
        )
        .optional()
}

pub fn insert_pending(
    connection: &Connection,
    pending: &PendingFeedback,
    fingerprint: &str,
    title: &str,
    description: &str,
) -> rusqlite::Result<()> {
    initialize(connection)?;
    connection.execute(
        "INSERT INTO feedback_tracking(local_id, tracking_key, pending_fingerprint, title, description)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![pending.local_id, pending.tracking_key, fingerprint, title, description],
    )?;
    Ok(())
}

pub fn list(connection: &Connection) -> rusqlite::Result<Vec<TrackedFeedback>> {
    initialize(connection)?;
    let mut query = connection.prepare(
        "SELECT local_id, receipt_id, title, created_at, description FROM feedback_tracking ORDER BY created_at DESC, rowid DESC",
    )?;
    query
        .query_map([], |row| {
            Ok(TrackedFeedback {
                local_id: row.get(0)?,
                id: row.get(1)?,
                title: row.get(2)?,
                created_at: row.get(3)?,
                description: row.get(4)?,
            })
        })?
        .collect()
}

pub fn key(connection: &Connection, local_id: &str) -> rusqlite::Result<Option<String>> {
    initialize(connection)?;
    connection
        .query_row(
            "SELECT tracking_key FROM feedback_tracking WHERE local_id = ?1",
            [local_id],
            |row| row.get(0),
        )
        .optional()
}

pub fn confirmed_keys(connection: &Connection) -> rusqlite::Result<Vec<ConfirmedFeedbackKey>> {
    initialize(connection)?;
    let mut query = connection.prepare(
        "SELECT local_id, receipt_id, tracking_key FROM feedback_tracking
         WHERE receipt_id IS NOT NULL ORDER BY created_at DESC, rowid DESC",
    )?;
    query
        .query_map([], |row| {
            Ok(ConfirmedFeedbackKey {
                local_id: row.get(0)?,
                receipt_id: row.get(1)?,
                tracking_key: row.get(2)?,
            })
        })?
        .collect()
}

pub fn confirm(connection: &Connection, local_id: &str, id: &str) -> rusqlite::Result<bool> {
    let updated = connection.execute(
        "UPDATE feedback_tracking SET receipt_id = ?2, pending_fingerprint = NULL
         WHERE local_id = ?1 AND receipt_id IS NULL",
        params![local_id, id],
    )?;
    if updated == 1 {
        return Ok(true);
    }
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM feedback_tracking WHERE local_id = ?1 AND receipt_id = ?2)",
        params![local_id, id],
        |row| row.get(0),
    )
}

pub fn forget_pending(connection: &Connection, local_id: &str) -> rusqlite::Result<()> {
    connection.execute(
        "DELETE FROM feedback_tracking WHERE local_id = ?1 AND receipt_id IS NULL",
        [local_id],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_tracking_records_keep_their_receipt_and_allow_a_missing_description() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE feedback_tracking (
                    local_id TEXT PRIMARY KEY,
                    tracking_key TEXT NOT NULL,
                    pending_fingerprint TEXT,
                    title TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    receipt_id TEXT
                );
                INSERT INTO feedback_tracking VALUES
                    ('local-id', 'key', NULL, 'title', '2026-11-28T00:00:00Z', 'receipt');",
            )
            .unwrap();

        assert_eq!(
            key(&connection, "local-id").unwrap().as_deref(),
            Some("key")
        );
        let row = list(&connection).unwrap().pop().unwrap();
        assert_eq!(row.id.as_deref(), Some("receipt"));
        assert_eq!(row.title, "title");
        assert_eq!(row.description, None);
        assert!(
            serde_json::to_value(row)
                .unwrap()
                .get("description")
                .is_none()
        );
    }
}
