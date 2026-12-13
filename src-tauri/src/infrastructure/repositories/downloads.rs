use super::library::{LibraryRepository, TrackRecord};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DownloadRecord {
    pub id: String,
    pub track_id: String,
    pub target_path: String,
    pub status: String,
    pub received_bytes: i64,
    pub total_bytes: Option<i64>,
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<TrackRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<DownloadOptions>,
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadOptions {
    pub directory: String,
    pub audio_id: u32,
    pub export_format: String,
    pub skip_existing: bool,
}

pub fn download_file_available(path: impl AsRef<Path>) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
}

impl DownloadRecord {
    pub fn check_file(&mut self) {
        if self.status == "completed" && !download_file_available(&self.target_path) {
            self.status = "missing".into();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_17_keeps_local_resume_options_through_pause_and_removes_them_with_the_task() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute_batch(
            "DROP TABLE download_options;
             DELETE FROM schema_migrations WHERE version=17;
             PRAGMA user_version=16;
             INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVoffline',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','Title');
             INSERT INTO downloads(id,track_id,target_path,status)
               VALUES ('legacy','track','/tmp/existing.m4a','completed');",
        ).unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let directory =
            std::env::temp_dir().join(format!("bilimusic-download-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let options = DownloadOptions {
            directory: directory.to_string_lossy().into_owned(),
            audio_id: 30280,
            export_format: "original".into(),
            skip_existing: false,
        };
        DownloadRepository::start(&c, &id, "track", &options).unwrap();
        DownloadRepository::progress(&c, &id, 600, Some(1000)).unwrap();
        assert!(DownloadRepository::pause(&c, &id).unwrap());
        assert!(!DownloadRepository::pause(&c, &id).unwrap());
        c.execute_batch(include_str!(
            "../../../migrations/0017_download_options.sql"
        ))
        .unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let records = DownloadRepository::list_with_tracks(&c).unwrap();
        assert_eq!(records.len(), 2);
        let paused = records.iter().find(|record| record.id == id).unwrap();
        assert_eq!(paused.status, "paused");
        let saved = paused.options.as_ref().unwrap();
        assert_eq!(saved.audio_id, 30280);
        assert_eq!(saved.export_format, "original");
        DownloadRepository::start(&c, &id, "track", saved).unwrap();
        assert_eq!(
            DownloadRepository::status(&c, &id).unwrap().as_deref(),
            Some("downloading")
        );
        assert!(matches!(
            DownloadRepository::remove(&c, &id),
            Err(RemoveDownloadError::InProgress)
        ));
        DownloadRepository::pause(&c, &id).unwrap();
        let partial = part_path(&directory, &id, false);
        std::fs::write(&partial, b"partial").unwrap();
        DownloadRepository::remove(&c, &id).unwrap();
        assert!(!partial.exists());
        assert!(DownloadRepository::status(&c, &id).unwrap().is_none());
        assert_eq!(
            c.query_row("SELECT COUNT(*) FROM download_options", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        std::fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn downloaded_tracks_resolve_even_outside_the_library_preview() {
        use super::super::library::TrackInput;
        let mut connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        for cid in 1..=501 {
            LibraryRepository::upsert(
                &mut connection,
                &TrackInput {
                    id: format!("bilibili:BVTEST00001:{cid}"),
                    bvid: "BVTEST00001".into(),
                    aid: None,
                    cid,
                    page: 1,
                    source_title: "视频标题".into(),
                    source_title_context: None,
                    title: format!("歌曲 {cid}"),
                    artist: Some("歌手".into()),
                    album: None,
                    cover_url: Some("https://example.test/cover.jpg".into()),
                    duration_seconds: 120,
                    uploader_id: None,
                    uploader_name: None,
                },
            )
            .unwrap();
        }
        let id = "bilibili:BVTEST00001:1";
        connection
            .execute(
                "UPDATE tracks SET updated_at='2000-01-01' WHERE id=?1",
                [id],
            )
            .unwrap();
        assert!(
            LibraryRepository::list(&connection, false, 500)
                .unwrap()
                .iter()
                .all(|t| t.id != id)
        );
        DownloadRepository::create(&connection, "download", id, "/tmp/song.m4a").unwrap();
        DownloadRepository::complete(&connection, "download", 123).unwrap();
        let records = DownloadRepository::list_with_tracks(&connection).unwrap();
        let record = records.iter().find(|r| r.id == "download").unwrap();
        let track = record.track.as_ref().unwrap();
        assert_eq!(track.title, "歌曲 1");
        assert_eq!(track.artist.as_deref(), Some("歌手"));
        assert_eq!(
            track.cover_url.as_deref(),
            Some("https://example.test/cover.jpg")
        );
        assert_eq!(record.status, "completed");
    }

    #[test]
    fn records_progress_and_completion() {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch("CREATE TABLE downloads(id TEXT PRIMARY KEY,track_id TEXT,target_path TEXT,status TEXT,received_bytes INTEGER DEFAULT 0,total_bytes INTEGER,error_message TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);").unwrap();
        connection
            .execute_batch("CREATE TABLE download_options(download_id TEXT);")
            .unwrap();
        DownloadRepository::create(&connection, "d1", "t1", "/tmp/a.m4a").unwrap();
        DownloadRepository::progress(&connection, "d1", 512, Some(1024)).unwrap();
        DownloadRepository::complete(&connection, "d1", 1024).unwrap();
        let rows = DownloadRepository::list(&connection).unwrap();
        assert_eq!(rows[0].status, "completed");
        assert_eq!(rows[0].received_bytes, 1024);
        assert_eq!(rows[0].total_bytes, Some(1024));
    }

    #[test]
    fn deleted_download_is_unavailable_and_does_not_block_a_new_download() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('t1','source','歌曲');").unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-test-{}.m4a", uuid::Uuid::new_v4()));
        let target = path.to_str().unwrap();
        DownloadRepository::create(&connection, "d1", "t1", target).unwrap();
        DownloadRepository::complete(&connection, "d1", 7).unwrap();
        std::fs::write(&path, b"fixture").unwrap();

        let mut record = DownloadRepository::list(&connection).unwrap().remove(0);
        record.check_file();
        assert_eq!(record.status, "completed");
        assert_eq!(
            DownloadRepository::existing_file(&connection, "t1")
                .unwrap()
                .as_deref(),
            Some(target)
        );

        std::fs::remove_file(&path).unwrap();
        record.check_file();
        assert_eq!(record.status, "missing");
        assert_eq!(
            DownloadRepository::existing_file(&connection, "t1").unwrap(),
            None
        );
        DownloadRepository::create(&connection, "retry", "t1", target).unwrap();
        std::fs::write(&path, b"fixture").unwrap();
        DownloadRepository::complete(&connection, "retry", 7).unwrap();
        let records = DownloadRepository::list(&connection).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, "retry");
        DownloadRepository::remove(&connection, "retry").unwrap();
        assert!(DownloadRepository::list(&connection).unwrap().is_empty());
    }

    #[test]
    fn list_keeps_all_downloads_in_creation_order() {
        use super::super::library::TrackInput;
        let mut connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        let track = LibraryRepository::upsert(
            &mut connection,
            &TrackInput {
                id: "bilibili:BVTEST00001:1".into(),
                bvid: "BVTEST00001".into(),
                aid: None,
                cid: 1,
                page: 1,
                source_title: "视频标题".into(),
                source_title_context: None,
                title: "歌曲".into(),
                artist: None,
                album: None,
                cover_url: None,
                duration_seconds: 120,
                uploader_id: None,
                uploader_name: None,
            },
        )
        .unwrap();
        for index in 1..=267 {
            let id = index.to_string();
            DownloadRepository::create(&connection, &id, &track.id, "/tmp/song.m4a").unwrap();
        }
        DownloadRepository::complete(&connection, "1", 123).unwrap();
        DownloadRepository::fail(&connection, "2", "fixture").unwrap();

        let rows = DownloadRepository::list_with_tracks(&connection).unwrap();
        assert_eq!(rows.len(), 267);
        assert_eq!(rows[0].id, "267");
        assert_eq!(rows[0].status, "queued");
        assert_eq!(rows[265].status, "failed");
        assert_eq!(rows[266].id, "1");
        assert_eq!(rows[266].status, "completed");
        assert_eq!(rows[266].track.as_ref().unwrap().id, track.id);
    }

    #[test]
    fn deletion_preserves_active_download_and_removes_duplicate_completed_rows() {
        let connection = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-test-{}.m4a", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"fixture").unwrap();
        let target = path.to_str().unwrap();
        for id in ["completed", "duplicate", "active", "failed"] {
            DownloadRepository::create(&connection, id, "track", target).unwrap();
        }
        DownloadRepository::complete(&connection, "completed", 7).unwrap();
        connection
            .execute(
                "UPDATE downloads SET status='completed' WHERE id='duplicate'",
                [],
            )
            .unwrap();
        DownloadRepository::fail(&connection, "failed", "fixture").unwrap();
        DownloadRepository::progress(&connection, "active", 0, None).unwrap();
        DownloadRepository::remove(&connection, "failed").unwrap();
        assert!(DownloadRepository::remove(&connection, "completed").is_err());
        assert!(path.is_file());
        connection
            .execute(
                "UPDATE downloads SET status='completed' WHERE id='active'",
                [],
            )
            .unwrap();
        DownloadRepository::remove(&connection, "completed").unwrap();
        assert!(!path.exists());
        assert!(DownloadRepository::list(&connection).unwrap().is_empty());
        DownloadRepository::remove(&connection, "completed").unwrap();
    }
}

pub struct DownloadRepository;

#[derive(Debug)]
pub enum RemoveDownloadError {
    Database(rusqlite::Error),
    InProgress,
    FileUnavailable,
}

impl From<rusqlite::Error> for RemoveDownloadError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl DownloadRepository {
    pub fn existing_file(
        connection: &Connection,
        track_id: &str,
    ) -> rusqlite::Result<Option<String>> {
        let mut statement = connection.prepare(
            "SELECT target_path FROM downloads WHERE track_id=?1 AND status='completed' ORDER BY rowid DESC",
        )?;
        let paths = statement.query_map([track_id], |row| row.get::<_, String>(0))?;
        for path in paths {
            let path = path?;
            if download_file_available(&path) {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }

    pub(crate) fn has_subtitle_source(
        c: &Connection,
        bvid: &str,
        cid: i64,
    ) -> rusqlite::Result<bool> {
        let mut query = c.prepare_cached(
            "SELECT d.target_path FROM downloads d JOIN tracks t ON t.id=d.track_id
             JOIN source_items s ON s.id=t.source_item_id
             WHERE d.status='completed' AND s.provider='bilibili' AND s.bvid=?1 AND s.cid=?2",
        )?;
        for path in query.query_map(params![bvid, cid], |row| row.get::<_, String>(0))? {
            if download_file_available(path?) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(crate) fn subtitle_sources(
        c: &Connection,
    ) -> rusqlite::Result<super::offline_subtitle::SubtitleSources> {
        c.prepare_cached(
            "SELECT s.bvid,s.cid,d.target_path FROM downloads d
             JOIN tracks t ON t.id=d.track_id JOIN source_items s ON s.id=t.source_item_id
             WHERE d.status='completed' AND s.provider='bilibili'",
        )?
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get::<_, String>(2)?))
        })?
        .filter_map(|row| match row {
            Ok((bvid, cid, path)) => download_file_available(path).then_some(Ok((bvid, cid))),
            Err(error) => Some(Err(error)),
        })
        .collect()
    }

    // Resolve by download identity, not the 500 most recently updated library tracks.
    pub fn list_with_tracks(connection: &Connection) -> rusqlite::Result<Vec<DownloadRecord>> {
        let mut records = Self::list(connection)?;
        let mut options = connection.prepare(
            "SELECT download_id,directory,audio_id,export_format,skip_existing
             FROM download_options JOIN downloads ON downloads.id=download_id
             WHERE status='paused'",
        )?;
        let mut options = options
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    DownloadOptions {
                        directory: row.get(1)?,
                        audio_id: row.get(2)?,
                        export_format: row.get(3)?,
                        skip_existing: row.get(4)?,
                    },
                ))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        let tracks: HashMap<_, _> = LibraryRepository::downloaded_tracks(connection)?
            .into_iter()
            .map(|track| (track.id.clone(), track))
            .collect();
        for record in &mut records {
            record.options = options.remove(&record.id);
            record.track = tracks.get(&record.track_id).cloned();
        }
        Ok(records)
    }
    pub fn create(
        connection: &Connection,
        id: &str,
        track_id: &str,
        path: &str,
    ) -> rusqlite::Result<()> {
        connection.execute(
            "INSERT INTO downloads(id,track_id,target_path,status) VALUES (?1,?2,?3,'queued')",
            params![id, track_id, path],
        )?;
        Ok(())
    }

    pub fn start(
        connection: &Connection,
        id: &str,
        track_id: &str,
        options: &DownloadOptions,
    ) -> rusqlite::Result<()> {
        let tx = connection.unchecked_transaction()?;
        let resumed = tx.execute(
            "UPDATE downloads SET status='downloading',received_bytes=0,total_bytes=NULL,error_message=NULL
             WHERE id=?1 AND track_id=?2 AND status='paused'",
            params![id, track_id],
        )?;
        if resumed == 0 {
            let path = part_path(Path::new(&options.directory), id, false);
            Self::create(&tx, id, track_id, &path.to_string_lossy())?;
            Self::progress(&tx, id, 0, None)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO download_options(download_id,directory,audio_id,export_format,skip_existing)
             VALUES (?1,?2,?3,?4,?5)",
            params![id, options.directory, options.audio_id, options.export_format, options.skip_existing],
        )?;
        tx.commit()
    }

    pub fn status(connection: &Connection, id: &str) -> rusqlite::Result<Option<String>> {
        connection
            .query_row("SELECT status FROM downloads WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .optional()
    }

    pub fn set_target(connection: &Connection, id: &str, path: &str) -> rusqlite::Result<()> {
        connection.execute(
            "UPDATE downloads SET target_path=?2 WHERE id=?1",
            params![id, path],
        )?;
        Ok(())
    }

    pub fn pause(connection: &Connection, id: &str) -> rusqlite::Result<bool> {
        Ok(connection.execute(
            "UPDATE downloads SET status='paused',updated_at=CURRENT_TIMESTAMP
             WHERE id=?1 AND status IN ('queued','downloading')",
            [id],
        )? > 0)
    }

    pub fn progress(
        connection: &Connection,
        id: &str,
        received: i64,
        total: Option<i64>,
    ) -> rusqlite::Result<()> {
        connection.execute("UPDATE downloads SET status='downloading',received_bytes=?2,total_bytes=?3,updated_at=CURRENT_TIMESTAMP WHERE id=?1", params![id, received, total])?;
        Ok(())
    }

    pub fn complete(connection: &Connection, id: &str, received: i64) -> rusqlite::Result<()> {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute("UPDATE downloads SET status='completed',received_bytes=?2,total_bytes=?2,error_message=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?1", params![id, received])?;
        transaction.execute(
            "DELETE FROM downloads WHERE id<>?1 AND status IN ('completed','failed')
             AND (track_id,target_path)=(SELECT track_id,target_path FROM downloads WHERE id=?1)",
            [id],
        )?;
        transaction.execute("DELETE FROM download_options WHERE download_id=?1", [id])?;
        transaction.commit()
    }

    pub fn fail(connection: &Connection, id: &str, message: &str) -> rusqlite::Result<()> {
        connection.execute("UPDATE downloads SET status='failed',error_message=?2,updated_at=CURRENT_TIMESTAMP WHERE id=?1", params![id, message])?;
        Ok(())
    }

    pub fn remove(connection: &Connection, id: &str) -> Result<(), RemoveDownloadError> {
        let tx = connection.unchecked_transaction()?;
        let Some((path, status, track_id)) = tx
            .query_row(
                "SELECT target_path,status,track_id FROM downloads WHERE id=?1",
                [id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(());
        };
        if matches!(status.as_str(), "failed" | "queued" | "paused") {
            if let Some(directory) = Path::new(&path).parent()
                && uuid::Uuid::parse_str(id).is_ok()
            {
                for converted in [false, true] {
                    match std::fs::remove_file(part_path(directory, id, converted)) {
                        Ok(()) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(_) => return Err(RemoveDownloadError::FileUnavailable),
                    }
                }
            }
            tx.execute("DELETE FROM downloads WHERE id=?1", [id])?;
            super::track_cleanup::collect_unreferenced(&tx, &[track_id])?;
            tx.commit()?;
            return Ok(());
        }
        let busy = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM downloads WHERE target_path=?1 AND status IN ('queued','downloading'))",
            [&path], |row| row.get::<_, bool>(0),
        )?;
        if status != "completed" || busy {
            return Err(RemoveDownloadError::InProgress);
        }
        let candidates = super::track_cleanup::track_ids(
            &tx,
            "DELETE FROM downloads WHERE target_path=?1 AND status='completed' RETURNING track_id",
            [&path],
        )?;
        super::track_cleanup::collect_unreferenced(&tx, &candidates)?;
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(RemoveDownloadError::FileUnavailable),
        }
        let lrc = crate::infrastructure::lyric_sidecar::path_for(std::path::Path::new(&path));
        let _ = std::fs::remove_file(lrc);
        tx.commit()?;
        Ok(())
    }

    pub fn list(connection: &Connection) -> rusqlite::Result<Vec<DownloadRecord>> {
        let mut statement = connection.prepare("SELECT id,track_id,target_path,status,received_bytes,total_bytes,error_message FROM downloads ORDER BY rowid DESC")?;
        statement
            .query_map([], |row| {
                Ok(DownloadRecord {
                    id: row.get(0)?,
                    track_id: row.get(1)?,
                    target_path: row.get(2)?,
                    status: row.get(3)?,
                    received_bytes: row.get(4)?,
                    total_bytes: row.get(5)?,
                    error_message: row.get(6)?,
                    track: None,
                    options: None,
                })
            })?
            .collect()
    }
}

pub(crate) fn part_path(directory: &Path, id: &str, converted: bool) -> std::path::PathBuf {
    let extension = if converted { "flac.part" } else { "part" };
    directory.join(format!(".download-{id}.{extension}"))
}
