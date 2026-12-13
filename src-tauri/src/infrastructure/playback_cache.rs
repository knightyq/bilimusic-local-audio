//! Bounded, disposable, device-local audio chunks. No signed URLs or library metadata.
use super::repositories::offline_subtitle::SubtitleSources;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
pub const CHUNK_SIZE: u64 = 256 * 1024;
const ACCESS_INTERVAL: Duration = Duration::from_secs(30);
const DEFAULT_LIMIT: u64 = 512 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct Variant {
    pub key: String,
    pub track_id: String,
    pub bvid: String,
    pub cid: i64,
    pub quality: u32,
    pub fingerprint: String,
    pub mime: String,
    pub total: u64,
}
impl Variant {
    pub fn new(
        track_id: &str,
        bvid: &str,
        cid: i64,
        quality: u32,
        source: &super::providers::bilibili::PlaybackSource,
    ) -> Self {
        let path = reqwest::Url::parse(&source.audio_url)
            .ok()
            .map(|u| u.path().to_owned())
            .unwrap_or_default();
        let fingerprint = format!(
            "{path}|{}|{}|{}",
            source.mime_type, source.codecs, source.bandwidth
        );
        let key = format!(
            "{:x}",
            md5::compute(format!("{track_id}|{quality}|{fingerprint}"))
        );
        Self {
            key,
            track_id: track_id.into(),
            bvid: bvid.into(),
            cid,
            quality,
            fingerprint,
            mime: source.mime_type.clone(),
            total: 0,
        }
    }
}
#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct CacheStatus {
    pub limit_bytes: u64,
    pub used_bytes: u64,
    pub tracks: u64,
    pub complete_tracks: u64,
}
#[derive(Serialize, Deserialize)]
struct Config {
    limit_bytes: u64,
}
pub struct PlaybackCache {
    root: PathBuf,
    config_path: PathBuf,
    connection: Mutex<Connection>,
    activity: Mutex<CacheActivity>,
    file_revision: AtomicU64,
    limit: AtomicU64,
    pub generation: AtomicU64,
}
#[derive(Default)]
struct CacheActivity {
    validation: HashMap<String, FileValidation>,
    touched: HashMap<String, Instant>,
    removal_revision: u64,
}

struct FileValidation {
    revision: u64,
    checked: bool,
}

impl CacheActivity {
    fn removed_chunk(&mut self, key: &str) {
        self.validation.remove(key);
        self.removal_revision += 1;
    }
}

#[derive(Default)]
pub(crate) struct CacheWrite {
    pub stored: bool,
    pub evicted: bool,
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}
impl PlaybackCache {
    pub fn open(root: PathBuf, config_path: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&root).map_err(|_| "无法创建播放缓存")?;
        let c = Connection::open(root.join("index.sqlite3")).map_err(|_| "无法打开播放缓存")?;
        c.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS variants(key TEXT PRIMARY KEY,track_id TEXT NOT NULL,bvid TEXT NOT NULL,cid INTEGER NOT NULL,quality INTEGER NOT NULL,fingerprint TEXT NOT NULL,mime TEXT NOT NULL,total INTEGER NOT NULL DEFAULT 0,accessed INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS variant_track ON variants(track_id,quality,accessed);
            CREATE INDEX IF NOT EXISTS variant_source ON variants(bvid,cid);
            CREATE TABLE IF NOT EXISTS chunks(variant TEXT NOT NULL REFERENCES variants(key) ON DELETE CASCADE,idx INTEGER NOT NULL,bytes INTEGER NOT NULL,accessed INTEGER NOT NULL,PRIMARY KEY(variant,idx));
            CREATE INDEX IF NOT EXISTS chunk_lru ON chunks(accessed);") .map_err(|_|"无法初始化播放缓存")?;
        let limit = std::fs::read(&config_path)
            .ok()
            .and_then(|v| serde_json::from_slice::<Config>(&v).ok())
            .map(|c| c.limit_bytes)
            .unwrap_or(DEFAULT_LIMIT)
            .min(10 * 1024 * 1024 * 1024);
        let cache = Self {
            root,
            config_path,
            connection: Mutex::new(c),
            activity: Mutex::new(CacheActivity::default()),
            file_revision: AtomicU64::new(0),
            limit: AtomicU64::new(limit),
            generation: AtomicU64::new(0),
        };
        cache.evict()?;
        Ok(cache)
    }
    pub fn enabled(&self) -> bool {
        self.limit.load(Ordering::Relaxed) > 0
    }
    pub fn total(&self, key: &str) -> Option<u64> {
        self.connection
            .lock()
            .ok()?
            .query_row("SELECT total FROM variants WHERE key=?1", [key], |r| {
                r.get(0)
            })
            .optional()
            .ok()
            .flatten()
    }
    fn path(&self, key: &str, index: u64) -> PathBuf {
        self.root.join(key).join(format!("{index}.chunk"))
    }
    pub fn find(&self, track_id: &str, quality: u32) -> Option<Variant> {
        if !self.enabled() {
            return None;
        }
        let c = self.connection.lock().ok()?;
        c.query_row("SELECT key,bvid,cid,fingerprint,mime,total FROM variants WHERE track_id=?1 AND quality=?2 AND total>0 AND (?2!=0 OR lower(fingerprint) NOT LIKE '%|flac|%') AND EXISTS(SELECT 1 FROM chunks WHERE variant=variants.key) ORDER BY accessed DESC LIMIT 1",params![track_id,quality],|r|Ok(Variant{key:r.get(0)?,track_id:track_id.into(),bvid:r.get(1)?,cid:r.get(2)?,quality,fingerprint:r.get(3)?,mime:r.get(4)?,total:r.get(5)?})).optional().ok().flatten()
    }
    pub fn complete(&self, variant: &Variant) -> bool {
        variant.total > 0 && self.connection.lock().ok().and_then(|c| c.query_row(
            "SELECT COALESCE(SUM(bytes),0)=?2 AND COUNT(*)=?3 FROM chunks WHERE variant=?1",
            params![variant.key, variant.total, variant.total.div_ceil(CHUNK_SIZE)], |r| r.get::<_,bool>(0),
        ).ok()).unwrap_or(false)
    }
    /// Use a complete preferred representation, or another complete AAC
    /// representation. A newer partial variant must not shadow an older full one.
    pub fn find_complete(&self, track_id: &str, quality: u32) -> Option<Variant> {
        if !self.enabled() {
            return None;
        }
        let candidates =
            {
                let c = self.connection.lock().ok()?;
                let mut query = c
                    .prepare_cached(
                        "SELECT key,bvid,cid,quality,fingerprint,mime,total FROM variants
                 WHERE track_id=?1 AND total>0
                   AND (lower(fingerprint) NOT LIKE '%|flac|%' OR (?2!=0 AND quality=?2))
                   AND total=(SELECT COALESCE(SUM(bytes),0) FROM chunks WHERE variant=variants.key)
                   AND (total-1)/?3+1=(SELECT COUNT(*) FROM chunks WHERE variant=variants.key)
                 ORDER BY (quality=?2) DESC,accessed DESC,key",
                    )
                    .ok()?;
                let candidates = query
                    .query_map(params![track_id, quality, CHUNK_SIZE], |r| {
                        Ok(Variant {
                            key: r.get(0)?,
                            track_id: track_id.into(),
                            bvid: r.get(1)?,
                            cid: r.get(2)?,
                            quality: r.get(3)?,
                            fingerprint: r.get(4)?,
                            mime: r.get(5)?,
                            total: r.get(6)?,
                        })
                    })
                    .ok()?
                    .filter_map(Result::ok)
                    .collect::<Vec<_>>();
                let mut activity = self.activity.lock().ok()?;
                let revision = activity.removal_revision;
                candidates
                    .into_iter()
                    .map(|variant| {
                        let validation = activity.validation.entry(variant.key.clone()).or_insert(
                            FileValidation {
                                revision,
                                checked: false,
                            },
                        );
                        (variant, validation.revision, validation.checked)
                    })
                    .collect::<Vec<_>>()
            };
        candidates
            .into_iter()
            .find_map(|(variant, revision, checked)| {
                self.validate_files(&variant, revision, checked)
                    .then_some(variant)
            })
    }

    fn validate_files(&self, variant: &Variant, revision: u64, checked: bool) -> bool {
        let last = (variant.total - 1) / CHUNK_SIZE;
        let check = |idx| {
            let bytes = CHUNK_SIZE.min(variant.total - idx * CHUNK_SIZE);
            std::fs::metadata(self.path(&variant.key, idx))
                .is_ok_and(|m| m.is_file() && m.len() == bytes)
        };
        let valid = check(0) && (last == 0 || check(last)) && (checked || (1..last).all(check));
        let mut activity = self.activity.lock().unwrap();
        let Some(validation) = activity.validation.get_mut(&variant.key) else {
            return false;
        };
        // An eviction, clear or read miss invalidates only the affected scans.
        if validation.revision != revision {
            return false;
        }
        validation.checked = valid;
        valid
    }

    pub fn complete_track_ids(&self, quality: u32) -> Vec<String> {
        if !self.enabled() {
            return Vec::new();
        }
        let ids = (|| {
            let connection = self.connection.lock().ok()?;
            let mut query = connection
                .prepare("SELECT DISTINCT track_id FROM variants WHERE total>0")
                .ok()?;
            Some(
                query
                    .query_map([], |row| row.get::<_, String>(0))
                    .ok()?
                    .filter_map(Result::ok)
                    .collect::<Vec<_>>(),
            )
        })()
        .unwrap_or_default();
        ids.into_iter()
            .filter(|id| self.find_complete(id, quality).is_some())
            .collect()
    }
    pub fn read(&self, key: &str, index: u64) -> Option<Vec<u8>> {
        let (expected, revision) = {
            let c = self.connection.lock().ok()?;
            let expected: u64 = c
                .prepare_cached("SELECT bytes FROM chunks WHERE variant=?1 AND idx=?2")
                .ok()?
                .query_row(params![key, index], |r| r.get(0))
                .optional()
                .ok()??;
            (expected, self.file_revision.load(Ordering::Relaxed))
        };
        let bytes = std::fs::read(self.path(key, index))
            .ok()
            .filter(|v| v.len() as u64 == expected);
        if bytes.is_some()
            && self
                .activity
                .lock()
                .ok()?
                .touched
                .get(key)
                .is_some_and(|last| last.elapsed() < ACCESS_INTERVAL)
        {
            return bytes;
        }
        let mut c = self.connection.lock().ok()?;
        let mut activity = self.activity.lock().ok()?;
        if bytes.is_none() {
            activity.removed_chunk(key);
        }
        if revision != self.file_revision.load(Ordering::Relaxed) {
            // A concurrent writer may already have repaired this chunk.
            return bytes;
        }
        if bytes.is_some() {
            if !activity
                .touched
                .get(key)
                .is_some_and(|last| last.elapsed() < ACCESS_INTERVAL)
            {
                let updated = (|| -> rusqlite::Result<()> {
                    let tx = c.transaction()?;
                    let timestamp = now();
                    tx.execute(
                        "UPDATE variants SET accessed=?2 WHERE key=?1",
                        params![key, timestamp],
                    )?;
                    tx.execute(
                        "UPDATE chunks SET accessed=?3 WHERE variant=?1 AND idx=?2",
                        params![key, index, timestamp],
                    )?;
                    tx.commit()
                })();
                if updated.is_ok() {
                    activity.touched.insert(key.to_owned(), Instant::now());
                }
            }
        } else {
            let _ = c.execute(
                "DELETE FROM chunks WHERE variant=?1 AND idx=?2",
                params![key, index],
            );
        }
        bytes
    }
    pub(crate) fn write(
        &self,
        variant: &Variant,
        total: u64,
        index: u64,
        bytes: &[u8],
        generation: u64,
    ) -> Result<CacheWrite, String> {
        if !self.enabled() || generation != self.generation.load(Ordering::Acquire) {
            return Ok(CacheWrite::default());
        }
        if total == 0
            || index.saturating_mul(CHUNK_SIZE) >= total
            || bytes.len() as u64 != CHUNK_SIZE.min(total - index * CHUNK_SIZE)
        {
            return Err("缓存片段不完整".into());
        }
        let c = self.connection.lock().map_err(|_| "缓存正忙")?;
        if generation != self.generation.load(Ordering::Acquire) {
            return Ok(CacheWrite::default());
        }
        let old: Option<u64> = c
            .query_row(
                "SELECT total FROM variants WHERE key=?1",
                [&variant.key],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| "无法读取缓存索引")?;
        if old.is_some_and(|old| old != total) {
            return Err("缓存音源已变化，请重新播放".into());
        }
        let directory = self.root.join(&variant.key);
        std::fs::create_dir_all(&directory).map_err(|_| "缓存空间不足")?;
        let path = self.path(&variant.key, index);
        let temporary = directory.join(format!("{index}.tmp"));
        std::fs::write(&temporary, bytes).map_err(|_| "缓存空间不足")?;
        std::fs::rename(&temporary, &path).map_err(|_| "无法保存播放缓存")?;
        self.file_revision.fetch_add(1, Ordering::Relaxed);
        c.execute("INSERT INTO variants(key,track_id,bvid,cid,quality,fingerprint,mime,total,accessed) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(key) DO UPDATE SET accessed=excluded.accessed",params![variant.key,variant.track_id,variant.bvid,variant.cid,variant.quality,variant.fingerprint,variant.mime,total,now()]).map_err(|_|"无法保存缓存索引")?;
        c.execute("INSERT INTO chunks(variant,idx,bytes,accessed) VALUES(?1,?2,?3,?4) ON CONFLICT(variant,idx) DO UPDATE SET bytes=excluded.bytes,accessed=excluded.accessed",params![variant.key,index,bytes.len(),now()]).map_err(|_|"无法保存缓存索引")?;
        let evicted = self.evict_locked(&c)?;
        Ok(CacheWrite {
            stored: true,
            evicted,
        })
    }
    fn evict(&self) -> Result<(), String> {
        let c = self.connection.lock().map_err(|_| "缓存正忙")?;
        self.evict_locked(&c).map(|_| ())
    }
    fn evict_locked(&self, c: &Connection) -> Result<bool, String> {
        let mut used: u64 = c
            .query_row("SELECT COALESCE(SUM(bytes),0) FROM chunks", [], |r| {
                r.get(0)
            })
            .map_err(|_| "无法读取缓存大小")?;
        let limit = self.limit.load(Ordering::Relaxed);
        while used > limit {
            // Retain container headers/tail indexes while useful body chunks remain.
            let (key,index,size):(String,u64,u64)=c.query_row("SELECT variant,idx,bytes FROM chunks JOIN variants ON variants.key=chunks.variant ORDER BY variants.accessed,CASE WHEN idx=0 OR idx=(total-1)/?1 THEN 1 ELSE 0 END,chunks.accessed LIMIT 1",[CHUNK_SIZE],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(|_|"无法清理旧缓存")?;
            self.activity.lock().unwrap().removed_chunk(&key);
            self.file_revision.fetch_add(1, Ordering::Relaxed);
            match std::fs::remove_file(self.path(&key, index)) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err("无法清理旧缓存".into()),
            }
            c.execute(
                "DELETE FROM chunks WHERE variant=?1 AND idx=?2",
                params![key, index],
            )
            .map_err(|_| "无法清理缓存索引")?;
            used = used.saturating_sub(size);
        }
        let empty:Vec<String>=c.prepare("SELECT key FROM variants WHERE NOT EXISTS(SELECT 1 FROM chunks WHERE variant=variants.key)").and_then(|mut s|s.query_map([],|r|r.get(0))?.collect()).map_err(|_|"无法清理缓存索引")?;
        let evicted = !empty.is_empty();
        for key in empty {
            self.activity.lock().unwrap().touched.remove(&key);
            let _ = std::fs::remove_dir(self.root.join(&key));
            c.execute("DELETE FROM variants WHERE key=?1", [key])
                .map_err(|_| "无法清理缓存索引")?;
        }
        Ok(evicted)
    }
    pub fn invalidate(&self, key: &str, generation: u64) -> bool {
        self.connection.lock().is_ok_and(|c| {
            if generation != self.generation.load(Ordering::Acquire) {
                return false;
            }
            {
                let mut activity = self.activity.lock().unwrap();
                activity.removed_chunk(key);
                activity.touched.remove(key);
            }
            self.file_revision.fetch_add(1, Ordering::Relaxed);
            let _ = std::fs::remove_dir_all(self.root.join(key));
            c.execute("DELETE FROM variants WHERE key=?1", [key]) == Ok(1)
        })
    }
    // Callers already hold the profile database lock. Keep the cache index
    // stable until subtitle pruning has committed.
    pub(crate) fn with_subtitle_sources<T>(
        &self,
        use_sources: impl FnOnce(SubtitleSources) -> T,
    ) -> Result<T, String> {
        let c = self.connection.lock().map_err(|_| "缓存正忙")?;
        let sources = (|| -> rusqlite::Result<_> {
            let mut q = c.prepare("SELECT key,bvid,cid FROM variants")?;
            let mut sources = SubtitleSources::new();
            for variant in
                q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?)))?
            {
                let (key, bvid, cid) = variant?;
                if self.has_chunk_file(&c, &key)? {
                    sources.insert((bvid, cid));
                }
            }
            Ok(sources)
        })()
        .map_err(|_| "无法读取缓存索引")?;
        Ok(use_sources(sources))
    }

    pub(crate) fn has_subtitle_source(&self, bvid: &str, cid: i64) -> bool {
        let found = || -> Option<bool> {
            let c = self.connection.lock().ok()?;
            let mut query = c
                .prepare_cached("SELECT key FROM variants WHERE bvid=?1 AND cid=?2")
                .ok()?;
            for key in query
                .query_map(params![bvid, cid], |row| row.get::<_, String>(0))
                .ok()?
            {
                if self.has_chunk_file(&c, &key.ok()?).ok()? {
                    return Some(true);
                }
            }
            Some(false)
        };
        found().unwrap_or(false)
    }

    fn has_chunk_file(&self, c: &Connection, key: &str) -> rusqlite::Result<bool> {
        let mut chunks = c.prepare_cached("SELECT idx,bytes FROM chunks WHERE variant=?1")?;
        for chunk in chunks.query_map([key], |r| Ok((r.get::<_, u64>(0)?, r.get::<_, u64>(1)?)))? {
            let (index, bytes) = chunk?;
            if std::fs::metadata(self.path(key, index))
                .is_ok_and(|file| file.is_file() && file.len() == bytes)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn status(&self) -> Result<CacheStatus, String> {
        let c = self.connection.lock().map_err(|_| "缓存正忙")?;
        let used = c
            .query_row("SELECT COALESCE(SUM(bytes),0) FROM chunks", [], |r| {
                r.get(0)
            })
            .map_err(|_| "无法读取缓存大小")?;
        let tracks = c
            .query_row("SELECT COUNT(DISTINCT track_id) FROM variants", [], |r| {
                r.get(0)
            })
            .map_err(|_| "无法读取缓存索引")?;
        let complete=c.query_row("SELECT COUNT(DISTINCT track_id) FROM variants WHERE total>0 AND total=(SELECT COALESCE(SUM(bytes),0) FROM chunks WHERE variant=variants.key) AND (total-1)/?1+1=(SELECT COUNT(*) FROM chunks WHERE variant=variants.key)",[CHUNK_SIZE],|r|r.get(0)).map_err(|_|"无法读取缓存索引")?;
        Ok(CacheStatus {
            limit_bytes: self.limit.load(Ordering::Relaxed),
            used_bytes: used,
            tracks,
            complete_tracks: complete,
        })
    }
    pub fn set_limit(&self, megabytes: u64) -> Result<CacheStatus, String> {
        if megabytes > 10240 {
            return Err("缓存上限不能超过 10 GB".into());
        }
        let bytes = megabytes * 1024 * 1024;
        if let Some(parent) = self.config_path.parent() {
            std::fs::create_dir_all(parent).map_err(|_| "无法保存缓存设置")?
        }
        let temporary = self.config_path.with_extension("tmp");
        std::fs::write(
            &temporary,
            serde_json::to_vec(&Config { limit_bytes: bytes }).unwrap(),
        )
        .map_err(|_| "无法保存缓存设置")?;
        std::fs::rename(&temporary, &self.config_path).map_err(|_| "无法保存缓存设置")?;
        self.limit.store(bytes, Ordering::Relaxed);
        self.evict()?;
        self.status()
    }
    pub fn clear(&self) -> Result<CacheStatus, String> {
        {
            let c = self.connection.lock().map_err(|_| "缓存正忙")?;
            self.generation.fetch_add(1, Ordering::AcqRel);
            self.file_revision.fetch_add(1, Ordering::Relaxed);
            {
                let mut activity = self.activity.lock().unwrap();
                activity.validation.clear();
                activity.touched.clear();
                activity.removal_revision += 1;
            }
            let keys: Vec<String> = c
                .prepare("SELECT key FROM variants")
                .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
                .map_err(|_| "无法清理缓存")?;
            for key in keys {
                std::fs::remove_dir_all(self.root.join(key))
                    .or_else(|e| {
                        if e.kind() == std::io::ErrorKind::NotFound {
                            Ok(())
                        } else {
                            Err(e)
                        }
                    })
                    .map_err(|_| "无法清理缓存文件")?;
            }
            c.execute_batch("DELETE FROM variants; PRAGMA wal_checkpoint(TRUNCATE);")
                .map_err(|_| "无法清理缓存索引")?;
        }
        self.status()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn fixture() -> (PathBuf, PlaybackCache, Variant) {
        let root = std::env::temp_dir().join(format!("bilimusic-cache-{}", uuid::Uuid::new_v4()));
        let cache = PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap();
        let variant = Variant::new(
            "bilibili:BVtest:42",
            "BVtest",
            42,
            0,
            &super::super::providers::bilibili::PlaybackSource {
                quality_id: 30280,
                audio_url: "https://cdn.example/audio.m4s?token=secret".into(),
                backup_urls: vec![],
                mime_type: "audio/mp4".into(),
                codecs: "mp4a.40.2".into(),
                bandwidth: 128000,
            },
        );
        (root, cache, variant)
    }
    #[test]
    fn automatic_playback_does_not_reuse_legacy_hires_chunks() {
        let (root, cache, aac) = fixture();
        let source = super::super::providers::bilibili::PlaybackSource {
            quality_id: 30251,
            audio_url: "https://cdn.example/hires.m4s".into(),
            backup_urls: vec![],
            mime_type: "audio/mp4".into(),
            codecs: "fLaC".into(),
            bandwidth: 1500000,
        };
        let automatic = Variant::new(&aac.track_id, &aac.bvid, aac.cid, 0, &source);
        cache.write(&automatic, 8, 0, &[7; 8], 0).unwrap();
        assert!(cache.find(&aac.track_id, 0).is_none());
        let explicit = Variant::new(&aac.track_id, &aac.bvid, aac.cid, 30251, &source);
        cache.write(&explicit, 8, 0, &[7; 8], 0).unwrap();
        assert_eq!(cache.find(&aac.track_id, 30251).unwrap().key, explicit.key);
        cache.write(&aac, 8, 0, &[7; 8], 0).unwrap();
        assert_eq!(cache.find(&aac.track_id, 0).unwrap().key, aac.key);
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn offline_ignores_newer_partial_representations_and_missing_files_after_restart() {
        let (root, cache, full) = fixture();
        let partial = Variant {
            key: "partial".into(),
            quality: 30280,
            ..full.clone()
        };
        cache.write(&full, 9, 0, &[9; 9], 0).unwrap();
        cache
            .write(
                &partial,
                CHUNK_SIZE + 1,
                0,
                &vec![1; CHUNK_SIZE as usize],
                0,
            )
            .unwrap();
        drop(cache);
        let cache = PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap();
        assert_eq!(
            cache.find_complete(&full.track_id, 30280).unwrap().key,
            full.key
        );
        assert_eq!(cache.complete_track_ids(30280), vec![full.track_id.clone()]);
        std::fs::remove_file(cache.path(&full.key, 0)).unwrap();
        assert!(cache.complete_track_ids(30280).is_empty());
        assert!(cache.find_complete(&full.track_id, 30280).is_none());
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn survives_restart_and_rejects_incomplete_or_changed_chunks() {
        let (root, cache, variant) = fixture();
        let bytes = vec![7; CHUNK_SIZE as usize];
        assert!(
            cache
                .write(&variant, CHUNK_SIZE + 8, 0, &bytes[..17], 0)
                .is_err()
        );
        assert_eq!(cache.status().unwrap().used_bytes, 0);
        cache.write(&variant, CHUNK_SIZE + 8, 0, &bytes, 0).unwrap();
        assert!(!cache.complete(&cache.find(&variant.track_id, variant.quality).unwrap()));
        cache
            .write(&variant, CHUNK_SIZE + 8, 1, &[9; 8], 0)
            .unwrap();
        assert!(cache.complete(&cache.find(&variant.track_id, variant.quality).unwrap()));
        assert!(
            cache
                .write(&variant, CHUNK_SIZE + 9, 1, &[9; 9], 0)
                .is_err()
        );
        assert_eq!(cache.status().unwrap().complete_tracks, 1);
        cache.set_limit(1).unwrap();
        drop(cache);
        let cache = PlaybackCache::open(root.join("media"), root.join("config.json")).unwrap();
        assert_eq!(cache.status().unwrap().limit_bytes, 1024 * 1024);
        assert_eq!(
            cache.find(&variant.track_id, 0).unwrap().total,
            CHUNK_SIZE + 8
        );
        assert_eq!(cache.read(&variant.key, 0).unwrap(), bytes);
        assert!(cache.find(&variant.track_id, 30280).is_none());
        std::fs::remove_file(cache.path(&variant.key, 1)).unwrap();
        assert!(cache.read(&variant.key, 1).is_none());
        assert_eq!(cache.status().unwrap().used_bytes, CHUNK_SIZE);
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn eviction_protects_headers_and_recent_chunks_and_clear_blocks_old_writes() {
        let (root, cache, variant) = fixture();
        cache.set_limit(1).unwrap();
        let bytes = vec![7; CHUNK_SIZE as usize];
        for index in 0..4 {
            cache
                .write(&variant, CHUNK_SIZE * 8, index, &bytes, 0)
                .unwrap();
        }
        {
            // Make the eviction order deterministic without timing-dependent sleeps.
            let c = cache.connection.lock().unwrap();
            c.execute("UPDATE chunks SET accessed=idx+1", []).unwrap();
        }
        cache.read(&variant.key, 1).unwrap();
        cache.write(&variant, CHUNK_SIZE * 8, 4, &bytes, 0).unwrap();
        assert!(cache.read(&variant.key, 0).is_some());
        assert!(cache.read(&variant.key, 1).is_some());
        assert!(cache.read(&variant.key, 2).is_none());
        assert_eq!(cache.status().unwrap().used_bytes, 1024 * 1024);
        assert_eq!(cache.clear().unwrap().used_bytes, 0);
        cache.write(&variant, CHUNK_SIZE * 8, 0, &bytes, 0).unwrap();
        assert_eq!(cache.status().unwrap().used_bytes, 0);
        cache.write(&variant, CHUNK_SIZE * 8, 0, &bytes, 1).unwrap();
        assert_eq!(cache.status().unwrap().used_bytes, CHUNK_SIZE);
        assert_eq!(cache.set_limit(0).unwrap().used_bytes, 0);
        assert!(cache.find(&variant.track_id, 0).is_none());
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn hot_reads_throttle_access_writes_per_variant() {
        let (root, cache, variant) = fixture();
        let bytes = vec![7; CHUNK_SIZE as usize];
        cache.write(&variant, CHUNK_SIZE + 8, 0, &bytes, 0).unwrap();
        cache
            .write(&variant, CHUNK_SIZE + 8, 1, &[9; 8], 0)
            .unwrap();
        let changes = || cache.connection.lock().unwrap().total_changes();
        let initial = changes();
        assert_eq!(cache.read(&variant.key, 0).unwrap(), bytes);
        assert_eq!(changes(), initial + 2);
        for _ in 0..20 {
            assert_eq!(cache.read(&variant.key, 1).unwrap(), [9; 8]);
        }
        assert_eq!(changes(), initial + 2);

        cache
            .activity
            .lock()
            .unwrap()
            .touched
            .insert(variant.key.clone(), Instant::now() - ACCESS_INTERVAL);
        assert!(cache.read(&variant.key, 1).is_some());
        assert_eq!(changes(), initial + 4);
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn complete_file_validation_is_reused_and_a_missed_read_invalidates_it() {
        let (root, cache, variant) = fixture();
        let total = 2 * CHUNK_SIZE + 1;
        let block = vec![7; CHUNK_SIZE as usize];
        cache.write(&variant, total, 0, &block, 0).unwrap();
        cache.write(&variant, total, 1, &block, 0).unwrap();
        cache.write(&variant, total, 2, &[9], 0).unwrap();
        let middle = cache.path(&variant.key, 1);
        std::fs::remove_file(&middle).unwrap();
        let find = || cache.find_complete(&variant.track_id, variant.quality);
        assert!(find().is_none(), "cold validation checks interior chunks");
        std::fs::write(&middle, &block).unwrap();
        assert!(find().is_some());

        std::fs::remove_file(&middle).unwrap();
        assert!(find().is_some(), "warm validation reuses the interior scan");
        assert_eq!(
            cache.complete_track_ids(variant.quality),
            std::slice::from_ref(&variant.track_id)
        );
        assert!(cache.read(&variant.key, 1).is_none());
        assert!(
            !cache
                .activity
                .lock()
                .unwrap()
                .validation
                .contains_key(&variant.key)
        );
        assert!(find().is_none());

        cache.write(&variant, total, 1, &block, 0).unwrap();
        assert!(find().is_some());
        assert!(cache.invalidate(&variant.key, 0));
        assert!(find().is_none());
        assert!(cache.activity.lock().unwrap().validation.is_empty());
        assert!(cache.activity.lock().unwrap().touched.is_empty());
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn signed_url_refresh_keeps_identity_but_quality_and_representation_do_not() {
        let (root, cache, variant) = fixture();
        let source = super::super::providers::bilibili::PlaybackSource {
            quality_id: 30280,
            audio_url: "https://backup.example/audio.m4s?token=different".into(),
            backup_urls: vec![],
            mime_type: "audio/mp4".into(),
            codecs: "mp4a.40.2".into(),
            bandwidth: 128000,
        };
        assert_eq!(
            Variant::new(&variant.track_id, "BVtest", 42, 0, &source).key,
            variant.key
        );
        assert_ne!(
            Variant::new(&variant.track_id, "BVtest", 42, 30280, &source).key,
            variant.key
        );
        assert_ne!(
            Variant::new(
                &variant.track_id,
                "BVtest",
                42,
                0,
                &super::super::providers::bilibili::PlaybackSource {
                    bandwidth: 256000,
                    ..source
                }
            )
            .key,
            variant.key
        );
        drop(cache);
        std::fs::remove_dir_all(root).unwrap();
    }
}
