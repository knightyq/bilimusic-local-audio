//! Local player state only. Never participates in library exports or WebDAV.
use super::database::account_session;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const SCHEMA: &str = include_str!("../../migrations/local_queue.sql");

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Commit {
    pub expected: Option<String>,
    pub checkpoint: Value,
    pub document: Option<Value>,
    pub legacy: Option<Value>,
}

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}
fn parse(text: String) -> rusqlite::Result<Value> {
    serde_json::from_str(&text).map_err(|_| invalid())
}
fn key<'a>(value: &'a Value, field: &str) -> rusqlite::Result<&'a str> {
    value[field]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 2048)
        .ok_or_else(invalid)
}

pub fn read(c: &Connection, backup: bool) -> rusqlite::Result<Value> {
    c.execute_batch(SCHEMA)?;
    let session = account_session(c)?;
    if backup {
        let row: Option<String> = c
            .query_row(
                "SELECT saved FROM local_queue_legacy WHERE singleton=1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        return Ok(json!({"session":session,"legacy":row.map(parse).transpose()?}));
    }
    let Some((stamp, head, checkpoint)) = c
        .query_row(
            "SELECT stamp, head, checkpoint FROM local_queue_head WHERE singleton=1",
            [],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?
    else {
        return Ok(json!({"session":session}));
    };
    let mut document = parse(head)?;
    let mut sources = serde_json::Map::new();
    let mut stmt = c.prepare("SELECT source_id,snapshot FROM local_queue_sources")?;
    for pair in stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (id, body) = pair?;
        sources.insert(id, parse(body)?);
    }
    let mut stmt = c.prepare("SELECT row_json FROM local_queue_entries ORDER BY position")?;
    let rows = stmt
        .query_map([], |row| row.get(0))?
        .map(|row| parse(row?))
        .collect::<rusqlite::Result<Vec<_>>>()?;
    document["entries"] = Value::Array(rows);
    document["sources"] = Value::Object(sources);
    Ok(json!({"session":session,"stamp":stamp,"document":document,"checkpoint":parse(checkpoint)?}))
}

// A stale queue document can miss intermediate native transitions. Keep
// only bindings for the same source occurrence that it still marks unbound.
fn preserve_resolved(c: &Connection, id: &str, rows: &mut Value) -> rusqlite::Result<()> {
    let mut query=c.prepare("SELECT e.entry_id,e.row_json FROM local_queue_entries e JOIN local_queue_head h ON h.singleton=1 WHERE h.queue_id=?1 AND e.binding_status='ready'")?;
    let mut saved = query
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<std::collections::HashMap<_, _>>>()?;
    for row in rows.as_array_mut().ok_or_else(invalid)? {
        if row["status"] == "ready" {
            continue;
        }
        let Some(raw) = saved.remove(key(row, "queueEntryId")?) else {
            continue;
        };
        let existing = parse(raw)?;
        if existing["sourceEntryId"] == row["sourceEntryId"]
            && existing["sourceId"] == row["sourceId"]
            && existing["bindingVersion"].as_i64() > row["bindingVersion"].as_i64()
        {
            for field in ["status", "track", "bindingVersion", "manual"] {
                if let Some(value) = existing.get(field) {
                    row[field] = value.clone();
                }
            }
        }
    }
    Ok(())
}

fn replace(
    c: &Connection,
    mut doc: Value,
    checkpoint: String,
    stamp: &str,
) -> rusqlite::Result<()> {
    let mut rows = doc
        .get_mut("entries")
        .map(Value::take)
        .ok_or_else(invalid)?;
    let sources = doc
        .get_mut("sources")
        .map(Value::take)
        .ok_or_else(invalid)?;
    let id = key(&doc, "queueId")?;
    let revision = doc["revision"]
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or_else(invalid)?;
    if doc["managed"] == true {
        preserve_resolved(c, id, &mut rows)?;
    }
    c.execute_batch("DELETE FROM local_queue_entries; DELETE FROM local_queue_sources;")?;
    let mut insert =
        c.prepare("INSERT INTO local_queue_sources(source_id,snapshot) VALUES(?1,?2)")?;
    for (name, source) in sources.as_object().ok_or_else(invalid)? {
        insert.execute(params![name, source.to_string()])?;
    }
    let mut insert=c.prepare("INSERT INTO local_queue_entries(position,entry_id,source_id,source_entry,binding_version,binding_status,row_json) VALUES(?1,?2,?3,?4,?5,?6,?7)")?;
    for (i, row) in rows.as_array().ok_or_else(invalid)?.iter().enumerate() {
        let version = row["bindingVersion"]
            .as_i64()
            .filter(|n| *n >= 0)
            .ok_or_else(invalid)?;
        let status = key(row, "status")?;
        if !matches!(status, "ready" | "pending" | "unavailable")
            || (status == "ready") != row["track"].is_object()
        {
            return Err(invalid());
        }
        insert.execute(params![
            i,
            key(row, "queueEntryId")?,
            row["sourceId"].as_str(),
            key(row, "sourceEntryId")?,
            version,
            status,
            row.to_string()
        ])?;
    }
    c.execute("INSERT OR REPLACE INTO local_queue_head(singleton,stamp,queue_id,revision,head,checkpoint) VALUES(1,?1,?2,?3,?4,?5)",params![stamp,id,revision,doc.to_string(),checkpoint])?;
    Ok(())
}

// The account check, compare-and-swap and all writes share the database lock.
// A position tick never encodes the list or touches individual bindings.
pub fn commit(
    c: &mut Connection,
    session: &str,
    change: Commit,
) -> rusqlite::Result<Option<String>> {
    if account_session(c)? != session {
        return Ok(None);
    }
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch(SCHEMA)?;
    let previous: Option<String> = tx
        .query_row(
            "SELECT stamp FROM local_queue_head WHERE singleton=1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if previous != change.expected {
        return Ok(None);
    }
    let stamp = uuid::Uuid::new_v4().to_string();
    let checkpoint = change.checkpoint.to_string();
    if let Some(doc) = change.document {
        if previous.is_none()
            && let Some(old) = change.legacy
        {
            tx.execute(
                "INSERT OR IGNORE INTO local_queue_legacy(singleton,saved) VALUES(1,?1)",
                [old.to_string()],
            )?;
        }
        replace(&tx, doc, checkpoint, &stamp)?;
    } else if tx.execute(
        "UPDATE local_queue_head SET stamp=?1,checkpoint=?2 WHERE singleton=1",
        params![stamp, checkpoint],
    )? != 1
    {
        return Err(invalid());
    }
    tx.commit()?;
    Ok(Some(stamp))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn migration() -> Commit {
        let entries=(0..3000).map(|i|json!({"queueEntryId":format!("q-{i}"),"sourceEntryId":format!("s-{i}"),"sourceId":"a","bindingVersion":0,"status":"ready","track":{"id":"same"}})).collect::<Vec<_>>();
        Commit {
            expected: None,
            checkpoint: json!({"progressSeconds":13.5,"current":"q-36"}),
            document: Some(
                json!({"queueId":"q","revision":1,"sources":{"a":{"listRevision":"v"}},"entries":entries}),
            ),
            legacy: Some(json!({"currentIndex":36,"progressSeconds":13.5})),
        }
    }
    #[test]
    fn repeated_sources_restart_conflict_rollback_and_session_switch() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        let session = account_session(&c).unwrap();
        let stamp = commit(&mut c, &session, migration()).unwrap().unwrap();
        assert!(commit(&mut c, &session, migration()).unwrap().is_none());
        let before = read(&c, false).unwrap();
        assert_eq!(
            before["document"]["entries"].as_array().unwrap().len(),
            3000
        );
        assert_eq!(before["document"]["entries"][36]["queueEntryId"], "q-36");
        assert_eq!(before["checkpoint"]["current"], "q-36");
        assert_eq!(
            read(&c, true).unwrap()["legacy"],
            migration().legacy.unwrap()
        );
        let mut invalid = migration();
        invalid.expected = Some(stamp.clone());
        invalid.document.as_mut().unwrap()["entries"][1800]["queueEntryId"] = json!("q-0");
        assert!(commit(&mut c, &session, invalid).is_err());
        assert_eq!(read(&c, false).unwrap(), before);
        let tick = || Commit {
            expected: Some(stamp.clone()),
            checkpoint: json!({"current":"q-36","progressSeconds":22}),
            document: None,
            legacy: None,
        };
        assert!(commit(&mut c, "expired", tick()).unwrap().is_none());
        assert!(commit(&mut c, &session, tick()).unwrap().is_some());
        assert!(commit(&mut c, &session, tick()).unwrap().is_none());
        let after = read(&c, false).unwrap();
        assert_eq!(after["document"], before["document"]);
        assert_eq!(after["checkpoint"]["progressSeconds"], 22);
    }
}
