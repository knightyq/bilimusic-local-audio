//! Public CDN image bytes only. One bounded worker keeps SQLite off the UI
//! thread. Dropping or saturating this cache must not block image delivery.
use super::{CACHE_TTL, ImageKey, MIB, Partition, inspect};
use rusqlite::{Connection, OptionalExtension, params};
use std::{
    path::PathBuf,
    sync::{
        Arc, OnceLock,
        mpsc::{SyncSender, sync_channel},
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::oneshot;
const DISK_BYTES: usize = 64 * MIB;
const MAX_ENTRIES: usize = 2048;
enum Job {
    Read(ImageKey, oneshot::Sender<Option<Vec<u8>>>),
    Write(ImageKey, Vec<u8>, Arc<Partition>),
    Retire([u8; 32]),
}
#[derive(Default)]
pub(super) struct MediaDisk(OnceLock<SyncSender<Job>>);
impl MediaDisk {
    pub(super) fn configure(&self, dir: PathBuf) {
        self.0.get_or_init(|| {
            let (tx, rx) = sync_channel(12);
            let _ = std::thread::Builder::new()
                .name("artwork-cache".into())
                .spawn(move || {
                    if std::fs::create_dir_all(&dir).is_err() {
                        return;
                    }
                    let Ok(mut db) = Connection::open(dir.join("plugin-artwork-v1.sqlite")) else {
                        return;
                    };
                    if init(&db).is_err() {
                        return;
                    }
                    for job in rx {
                        match job {
                            Job::Read(key, response) => {
                                if !response.is_closed() {
                                    let _ = response.send(get(&db, key, now()).ok().flatten());
                                }
                            }
                            Job::Write(key, bytes, owner) => {
                                if !owner.fetching.is_closed() {
                                    let _ = put(&mut db, key, &bytes, now(), DISK_BYTES);
                                }
                            }
                            Job::Retire(owner) => {
                                let _ = db.execute("DELETE FROM media WHERE owner=?1", [owner]);
                            }
                        }
                    }
                });
            tx
        });
    }
    pub(super) async fn get(&self, key: ImageKey) -> Option<Vec<u8>> {
        let (tx, rx) = oneshot::channel();
        self.0.get()?.try_send(Job::Read(key, tx)).ok()?;
        rx.await.ok().flatten()
    }
    pub(super) fn put(&self, key: ImageKey, bytes: &[u8], partition: Arc<Partition>) {
        if let Some(queue) = self.0.get() {
            let _ = queue.try_send(Job::Write(key, bytes.to_vec(), partition));
        }
    }
    pub(super) fn retire(&self, owner: [u8; 32]) {
        if let Some(queue) = self.0.get() {
            let _ = queue.try_send(Job::Retire(owner));
        }
    }
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as i64
}
fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS media(
 owner BLOB NOT NULL, hash BLOB NOT NULL, variant TEXT NOT NULL,
 created INTEGER NOT NULL, touched INTEGER NOT NULL, body BLOB NOT NULL,
 PRIMARY KEY(owner,hash,variant));
 CREATE INDEX IF NOT EXISTS media_touched ON media(touched);",
    )
}
fn get(db: &Connection, key: ImageKey, time: i64) -> rusqlite::Result<Option<Vec<u8>>> {
    let floor = time - CACHE_TTL.as_micros() as i64;
    let bytes:Option<Vec<u8>>=db.query_row("UPDATE media SET touched=?4 WHERE owner=?1 AND hash=?2 AND variant=?3 AND created>?5 AND created<=?4 AND length(body)<=?6 RETURNING body",
 params![key.owner,key.hash,key.size.name(),time,floor,super::super::super::plugin_io::ARTWORK_BODY_LIMIT],|r|r.get(0)).optional()?;
    Ok(bytes.filter(|data| inspect(data, None, key.size).is_some()))
}
fn put(
    db: &mut Connection,
    key: ImageKey,
    bytes: &[u8],
    time: i64,
    budget: usize,
) -> rusqlite::Result<()> {
    let transaction = db.transaction()?;
    transaction.execute(
        "DELETE FROM media WHERE created<=?1 OR created>?2",
        params![time - CACHE_TTL.as_micros() as i64, time],
    )?;
    transaction.execute("INSERT OR REPLACE INTO media(owner,hash,variant,created,touched,body) VALUES(?1,?2,?3,?4,?4,?5)",params![key.owner,key.hash,key.size.name(),time,bytes])?;
    transaction.execute(
        "DELETE FROM media WHERE rowid IN (
 SELECT id FROM (SELECT rowid AS id,
 SUM(length(body)) OVER (ORDER BY touched DESC,rowid DESC) AS cost,
 ROW_NUMBER() OVER (ORDER BY touched DESC,rowid DESC) AS n FROM media)
 WHERE cost>?1 OR n>?2)",
        params![budget, MAX_ENTRIES],
    )?;
    transaction.commit()
}
#[cfg(test)]
mod tests {
    use super::super::{Size, image_key};
    use super::*;
    #[test]
    fn recency_ttl_and_owner_isolation() {
        let mut db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        let [a, b, c] = ["a", "b", "c"].map(|url| image_key([1; 32], url, None, Size::Thumbnail));
        let bytes = super::super::tests::png(3, 3);
        for (key, t) in [(a, 1), (b, 2)] {
            put(&mut db, key, &bytes, t, bytes.len() * 2).unwrap();
        }
        assert_eq!(get(&db, a, 3).unwrap().unwrap(), bytes);
        put(&mut db, c, &bytes, 4, bytes.len() * 2).unwrap();
        for key in [
            b,
            ImageKey {
                owner: [2; 32],
                ..a
            },
            ImageKey {
                size: Size::Preview,
                ..a
            },
        ] {
            assert!(get(&db, key, 5).unwrap().is_none());
        }
        assert!(get(&db, a, 6).unwrap().is_some());
        assert!(
            get(&db, a, 1 + CACHE_TTL.as_micros() as i64)
                .unwrap()
                .is_none()
        );
    }
}
