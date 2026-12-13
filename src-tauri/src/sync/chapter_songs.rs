//! Optional register per video part. Older clients continue to read chapters-v1 unchanged.
use super::{
    Config,
    causal::{Cell, Register},
    chapters::{packet_keys, read_register, revision, scope, selected, valid_key},
    model::Snapshot,
    register_extension::{self, RegisterExtension},
    transport::Secret,
};
use crate::infrastructure::database::{Database, account_session};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChapterSong {
    pub official: bool,
    pub start_ms: u64,
    pub chapter_title: String,
    pub title: String,
    pub artist: String,
    pub lyrics: String,
    pub translation: String,
    pub romanization: String,
    pub bias_ms: i32,
}

#[derive(Debug, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SongSnapshot {
    pub session: String,
    pub revision: String,
    pub chapter_revision: String,
    pub songs: Vec<ChapterSong>,
}

fn validate(rows: &[ChapterSong]) -> Result<(), String> {
    let mut keys = BTreeSet::new();
    if rows.is_empty()
        || rows.len() > 400
        || rows.iter().any(|row| {
            !keys.insert((row.official, row.start_ms))
                || row.start_ms > 9_007_199_254_740_991
                || row.title.trim().is_empty()
                || row.chapter_title.trim().is_empty()
                || row.chapter_title.chars().count() > 512
                || row.title.chars().count() > 256
                || row.artist.chars().count() > 512
                || row.bias_ms.unsigned_abs() > 600_000
                || row.lyrics.len() + row.translation.len() + row.romanization.len() > 256 * 1024
        })
        || serde_json::to_vec(rows).map_err(err)?.len() > 4 * 1024 * 1024
    {
        return Err("章节歌曲重复、信息无效或歌词过长".into());
    }
    Ok(())
}

fn read(c: &Connection, bvid: &str, cid: i64) -> Result<Register, String> {
    let raw: Option<String> = c
        .query_row(
            "SELECT register_json FROM chapter_songs WHERE bvid=?1 AND cid=?2",
            params![bvid, cid],
            |r| r.get(0),
        )
        .optional()
        .map_err(err)?;
    raw.map(|v| serde_json::from_str(&v).map_err(err))
        .transpose()
        .map(Option::unwrap_or_default)
}
fn write(c: &Connection, key: &str, r: &Register) -> Result<(), String> {
    let (bvid, cid) = packet_keys(key)?;
    c.execute("INSERT INTO chapter_songs(bvid,cid,register_json) VALUES(?1,?2,?3) ON CONFLICT(bvid,cid) DO UPDATE SET register_json=excluded.register_json",params![bvid,cid,serde_json::to_string(r).map_err(err)?]).map_err(err)?;
    Ok(())
}
fn rows(r: &Register) -> Result<Vec<ChapterSong>, String> {
    match selected(r) {
        Some(Cell::Value(v)) => serde_json::from_value(v.clone()).map_err(err),
        _ => Ok(Vec::new()),
    }
}
fn snapshot(c: &Connection, bvid: &str, cid: i64, r: &Register) -> Result<SongSnapshot, String> {
    Ok(SongSnapshot {
        session: account_session(c).map_err(err)?,
        revision: revision(r)?,
        chapter_revision: revision(&read_register(c, bvid, cid)?)?,
        songs: rows(r)?,
    })
}

pub fn get(db: &Database, bvid: &str, cid: i64) -> Result<SongSnapshot, String> {
    if !valid_key(bvid, cid) {
        return Err("无效的视频分 P".into());
    }
    let c = db.0.lock().map_err(|_| "数据库正忙")?;
    snapshot(&c, bvid, cid, &read(&c, bvid, cid)?)
}

fn put(
    c: &Connection,
    root: &std::path::Path,
    key: &str,
    r: &mut Register,
    songs: Vec<ChapterSong>,
) -> Result<(), String> {
    let cell = if songs.is_empty() {
        Cell::Missing
    } else {
        validate(&songs)?;
        Cell::Value(serde_json::to_value(songs).map_err(err)?)
    };
    if (r.values.is_empty() && cell == Cell::Missing)
        || (r.values.len() == 1 && selected(r) == Some(&cell))
    {
        return Ok(());
    }
    register_extension::edit_register(c, root, &EXTENSION, r, cell)?;
    write(c, key, r)
}

// Re-anchor a uniquely named song when a timestamp is corrected. Never
// transfer a recording just because a replacement list reuses that timestamp.
pub(super) fn update_anchors(
    c: &Connection,
    root: &std::path::Path,
    bvid: &str,
    cid: i64,
    chapters: &[super::chapters::SavedChapter],
) -> Result<(), String> {
    let mut r = read(c, bvid, cid)?;
    let before = rows(&r)?;
    let mut after = Vec::with_capacity(before.len());
    for song in &before {
        if song.official
            || chapters
                .iter()
                .any(|ch| ch.start_ms == song.start_ms && ch.title == song.chapter_title)
        {
            after.push(song.clone());
            continue;
        }
        let mut same = chapters.iter().filter(|ch| ch.title == song.chapter_title);
        if let Some(ch) = same.next()
            && same.next().is_none()
            && before
                .iter()
                .filter(|s| !s.official && s.chapter_title == song.chapter_title)
                .count()
                == 1
        {
            after.push(ChapterSong {
                start_ms: ch.start_ms,
                ..song.clone()
            });
        }
    }
    if after != before {
        put(c, root, &format!("{bvid}:{cid}"), &mut r, after)?;
    }
    Ok(())
}

pub fn save(
    db: &Database,
    bvid: &str,
    cid: i64,
    session: &str,
    expected: &str,
    chapter_revision: &str,
    songs: Vec<ChapterSong>,
) -> Result<SongSnapshot, String> {
    if !valid_key(bvid, cid) {
        return Err("无效的视频分 P".into());
    }
    let c = db.0.lock().map_err(|_| "数据库正忙")?;
    let tx = c.unchecked_transaction().map_err(err)?;
    let mut r = read(&tx, bvid, cid)?;
    if account_session(&tx).map_err(err)? != session
        || revision(&r)? != expected
        || revision(&read_register(&tx, bvid, cid)?)? != chapter_revision
    {
        return Err("账号、章节或歌曲已变化，请重新打开编辑".into());
    }
    put(&tx, &db.1, &format!("{bvid}:{cid}"), &mut r, songs)?;
    let result = snapshot(&tx, bvid, cid, &r)?;
    tx.commit().map_err(err)?;
    Ok(result)
}

fn project(
    c: &Connection,
    scope: Option<&BTreeSet<String>>,
) -> Result<BTreeMap<String, Register>, String> {
    let mut result = BTreeMap::new();
    let mut q = c
        .prepare("SELECT bvid,cid,register_json FROM chapter_songs")
        .map_err(err)?;
    let mut cursor = q.query([]).map_err(err)?;
    while let Some(row) = cursor.next().map_err(err)? {
        let key = format!(
            "{}:{}",
            row.get::<_, String>(0).map_err(err)?,
            row.get::<_, i64>(1).map_err(err)?
        );
        if scope.is_none_or(|s| s.contains(&key)) {
            result.insert(
                key,
                serde_json::from_str(&row.get::<_, String>(2).map_err(err)?).map_err(err)?,
            );
        }
    }
    Ok(result)
}

type Backup = BTreeMap<String, Vec<ChapterSong>>;
pub(super) fn backup(c: &Connection) -> Result<Backup, String> {
    let mut data = Backup::new();
    for (k, r) in project(c, None)? {
        let songs = rows(&r)?;
        if !songs.is_empty() {
            data.insert(k, songs);
        }
    }
    Ok(data)
}
pub(super) fn validate_backup(data: &Backup) -> Result<(), String> {
    for (key, songs) in data {
        packet_keys(key)?;
        validate(songs)?;
    }
    Ok(())
}
pub(super) fn restore(
    c: &Connection,
    root: &std::path::Path,
    mut data: Backup,
    overwrite: bool,
) -> Result<(), String> {
    if overwrite {
        for key in backup(c)?.into_keys() {
            data.entry(key).or_default();
        }
    }
    for (key, songs) in data {
        let (bvid, cid) = packet_keys(&key)?;
        let mut r = read(c, bvid, cid)?;
        if overwrite || r.values.is_empty() {
            put(c, root, &key, &mut r, songs)?;
        }
    }
    Ok(())
}
const EXTENSION: RegisterExtension = RegisterExtension {
    namespace: "chapter-songs-v1",
    writer_key: "chapter-songs-writer",
    cache_dir: "chapter-songs-sync-cache",
    validate_key: |k| packet_keys(k).map(|_| ()),
    validate_value: |v| {
        validate(&serde_json::from_value::<Vec<ChapterSong>>(v.clone()).map_err(err)?)
    },
    project: |c, s| project(c, Some(s)),
    write,
    selected,
};
pub(super) async fn exchange(
    db: &Database,
    cfg: &Config,
    secret: &Secret,
    owner: &str,
    session: &str,
    library: &Snapshot,
) -> Result<bool, String> {
    EXTENSION
        .exchange(db, cfg, secret, owner, session, scope(library))
        .await
}
