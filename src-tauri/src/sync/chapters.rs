//! Account-scoped chapter lists, published through an optional WebDAV extension.
use super::{
    Config,
    causal::{self, Cell, Register},
    model::{self, Snapshot},
    register_extension::{self, RegisterExtension},
    transport::Secret,
};
use crate::infrastructure::database::{Database, account_session};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[cfg(test)]
const PREFIX: &str = "ext-chapters-v1-";
const MAX_CHAPTERS: usize = 200;
const MAX_TITLE_CHARS: usize = 160;
const MAX_START_MS: u64 = 9_007_199_254_740_991;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavedChapter {
    pub start_ms: u64,
    pub title: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct SavedChapters {
    pub session: String,
    pub revision: String,
    pub chapters: Option<Vec<SavedChapter>>,
}

pub(super) fn valid_key(bvid: &str, cid: i64) -> bool {
    cid > 0
        && bvid.len() == 12
        && bvid.starts_with("BV")
        && bvid.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn validate_list(chapters: &[SavedChapter]) -> Result<(), String> {
    if chapters.is_empty()
        || chapters.len() > MAX_CHAPTERS
        || chapters
            .windows(2)
            .any(|pair| pair[0].start_ms >= pair[1].start_ms)
        || chapters.iter().any(|chapter| {
            chapter.start_ms > MAX_START_MS
                || chapter.title.is_empty()
                || chapter.title.trim() != chapter.title
                || chapter.title.contains(['\r', '\n', '\0'])
                || chapter.title.chars().count() > MAX_TITLE_CHARS
        })
    {
        return Err("章节的时间或标题无效".into());
    }
    Ok(())
}

pub(super) fn read_register(c: &Connection, bvid: &str, cid: i64) -> Result<Register, String> {
    let raw: Option<String> = c
        .query_row(
            "SELECT register_json FROM saved_chapters WHERE bvid=?1 AND cid=?2",
            params![bvid, cid],
            |row| row.get(0),
        )
        .optional()
        .map_err(err)?;
    raw.map(|json| serde_json::from_str(&json).map_err(err))
        .transpose()
        .map(Option::unwrap_or_default)
}

fn write_register(c: &Connection, bvid: &str, cid: i64, value: &Register) -> Result<(), String> {
    c.execute(
        "INSERT INTO saved_chapters(bvid,cid,register_json) VALUES(?1,?2,?3)
         ON CONFLICT(bvid,cid) DO UPDATE SET register_json=excluded.register_json",
        params![bvid, cid, serde_json::to_string(value).map_err(err)?],
    )
    .map_err(err)?;
    Ok(())
}

pub(super) fn selected(register: &Register) -> Option<&Cell> {
    // Causal merging removes superseded operations. Concurrent deletion wins over
    // edits, and concurrent edits select a whole list by the register's stable order.
    register
        .values
        .iter()
        .find(|candidate| candidate.cell == Cell::Missing)
        .or_else(|| register.values.last())
        .map(|candidate| &candidate.cell)
}

pub(super) fn revision(register: &Register) -> Result<String, String> {
    Ok(causal::hash(&serde_json::to_vec(register).map_err(err)?))
}

fn snapshot(session: String, register: &Register) -> Result<SavedChapters, String> {
    let chapters = match selected(register) {
        Some(Cell::Value(value)) => {
            Some(serde_json::from_value::<Vec<SavedChapter>>(value.clone()).map_err(err)?)
        }
        Some(Cell::Missing) | None => None,
    };
    Ok(SavedChapters {
        session,
        revision: revision(register)?,
        chapters,
    })
}

pub fn get(db: &Database, bvid: &str, cid: i64) -> Result<SavedChapters, String> {
    if !valid_key(bvid, cid) {
        return Err("章节对应的视频分 P 无效".into());
    }
    let c = db.0.lock().map_err(|_| "数据库正忙")?;
    snapshot(
        account_session(&c).map_err(err)?,
        &read_register(&c, bvid, cid)?,
    )
}

pub fn save(
    db: &Database,
    bvid: &str,
    cid: i64,
    expected_session: &str,
    expected_revision: &str,
    chapters: Option<Vec<SavedChapter>>,
) -> Result<SavedChapters, String> {
    if !valid_key(bvid, cid) {
        return Err("章节对应的视频分 P 无效".into());
    }
    let cell = if let Some(chapters) = chapters {
        validate_list(&chapters)?;
        Cell::Value(serde_json::to_value(chapters).map_err(err)?)
    } else {
        Cell::Missing
    };
    let c = db.0.lock().map_err(|_| "数据库正忙")?;
    let session = account_session(&c).map_err(err)?;
    if session != expected_session {
        return Err("账号已切换，请重新打开章节编辑".into());
    }
    let tx = c.unchecked_transaction().map_err(err)?;
    let mut register = read_register(&tx, bvid, cid)?;
    if revision(&register)? != expected_revision {
        return Err("章节已在别处修改，请重新打开编辑".into());
    }
    if (register.values.is_empty() && cell == Cell::Missing)
        || (register.values.len() == 1 && register.values[0].cell == cell)
    {
        return snapshot(session, &register);
    }

    register_extension::edit_register(&tx, &db.1, &EXTENSION, &mut register, cell)?;
    write_register(&tx, bvid, cid, &register)?;
    super::chapter_songs::update_anchors(
        &tx,
        &db.1,
        bvid,
        cid,
        snapshot(String::new(), &register)?
            .chapters
            .as_deref()
            .unwrap_or_default(),
    )?;
    let result = snapshot(session, &register)?;
    tx.commit().map_err(err)?;
    Ok(result)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct BackupChapter {
    bvid: String,
    cid: i64,
    pub(super) chapters: Vec<SavedChapter>,
}

pub(super) fn backup(c: &Connection) -> Result<Vec<BackupChapter>, String> {
    let mut q = c
        .prepare("SELECT bvid,cid,register_json FROM saved_chapters ORDER BY bvid,cid")
        .map_err(err)?;
    let rows = q
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(err)?;
    let mut entries = Vec::new();
    for row in rows {
        let (bvid, cid, raw) = row.map_err(err)?;
        let register = serde_json::from_str(&raw).map_err(err)?;
        if let Some(chapters) = snapshot(String::new(), &register)?.chapters {
            entries.push(BackupChapter {
                bvid,
                cid,
                chapters,
            });
        }
    }
    Ok(entries)
}

pub(super) fn validate_backup(entries: &[BackupChapter]) -> Result<(), String> {
    let mut keys = BTreeSet::new();
    for entry in entries {
        if !valid_key(&entry.bvid, entry.cid) || !keys.insert((&entry.bvid, entry.cid)) {
            return Err("备份的章节对应的视频无效".into());
        }
        validate_list(&entry.chapters)?;
    }
    Ok(())
}

pub(super) fn restore_backup(
    c: &Connection,
    root: &std::path::Path,
    entries: Vec<BackupChapter>,
    overwrite: bool,
) -> Result<(), String> {
    let mut values: BTreeMap<_, _> = entries
        .into_iter()
        .map(|entry| {
            (
                (entry.bvid, entry.cid),
                Cell::Value(serde_json::json!(entry.chapters)),
            )
        })
        .collect();
    if overwrite {
        for entry in backup(c)? {
            values
                .entry((entry.bvid, entry.cid))
                .or_insert(Cell::Missing);
        }
    }
    for ((bvid, cid), cell) in values {
        let mut current = read_register(c, &bvid, cid)?;
        if selected(&current) == Some(&cell) || (!overwrite && !current.values.is_empty()) {
            continue;
        }
        register_extension::edit_register(c, root, &EXTENSION, &mut current, cell)?;
        write_register(c, &bvid, cid, &current)?;
    }
    Ok(())
}

pub(super) fn packet_keys(key: &str) -> Result<(&str, i64), String> {
    let (bvid, cid) = key.split_once(':').ok_or("章节同步键无效")?;
    let number = cid.parse::<i64>().map_err(err)?;
    if !valid_key(bvid, number) || number.to_string() != cid {
        return Err("章节同步键无效".into());
    }
    Ok((bvid, number))
}

pub(super) fn scope(library: &Snapshot) -> BTreeSet<String> {
    // The core snapshot already excludes local files, unreferenced tracks, and
    // recent plays outside the device's history sync setting and limit.
    library
        .records
        .values()
        .filter(|record| record.kind == "track")
        .map(|record| (model::text(record, "bvid"), model::number(record, "cid")))
        .filter(|(bvid, cid)| valid_key(bvid, *cid))
        .map(|(bvid, cid)| format!("{bvid}:{cid}"))
        .collect()
}

fn project(c: &Connection, scope: &BTreeSet<String>) -> Result<BTreeMap<String, Register>, String> {
    let mut registers = BTreeMap::new();
    if scope.is_empty() {
        return Ok(registers);
    }
    let mut query = c
        .prepare("SELECT bvid,cid,register_json FROM saved_chapters ORDER BY bvid,cid")
        .map_err(err)?;
    let rows = query
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(err)?;
    for row in rows {
        let (bvid, cid, value) = row.map_err(err)?;
        let key = format!("{bvid}:{cid}");
        if scope.contains(&key) {
            registers.insert(key, serde_json::from_str(&value).map_err(err)?);
        }
    }
    Ok(registers)
}

const EXTENSION: RegisterExtension = RegisterExtension {
    namespace: "chapters-v1",
    writer_key: "chapters-writer",
    cache_dir: "chapter-sync-cache",
    validate_key: |key| packet_keys(key).map(|_| ()),
    validate_value: |value| {
        validate_list(&serde_json::from_value::<Vec<SavedChapter>>(value.clone()).map_err(err)?)
    },
    project,
    write: |c, key, register| {
        let (bvid, cid) = packet_keys(key)?;
        write_register(c, bvid, cid, register)
    },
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::{migration::Genesis, v2_net::Client};
    use std::{fs, sync::Mutex};

    const BV: &str = "BV1qFuQz2EVx";

    fn database(cfg: &Config, secret: &Secret) -> Database {
        let root = std::env::temp_dir().join(format!("chapter-sync-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("active-profile"), &cfg.uid).unwrap();
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute(
            "INSERT INTO sync_settings VALUES(1,?1)",
            [serde_json::to_string(cfg).unwrap()],
        )
        .unwrap();
        let target =
            super::super::storage::target_key(&cfg.provider, &cfg.uid, &cfg.url, &secret.username)
                .unwrap();
        super::super::engine::bind_target(&c, cfg, &target).unwrap();
        Database(Mutex::new(c), root)
    }

    fn list(title: &str) -> Vec<SavedChapter> {
        vec![
            SavedChapter {
                start_ms: 0,
                title: title.to_owned(),
            },
            SavedChapter {
                start_ms: 3_652_000,
                title: "跨小时的续帖".into(),
            },
        ]
    }

    fn edit_part(db: &Database, cid: i64, chapters: Option<Vec<SavedChapter>>) -> SavedChapters {
        let old = get(db, BV, cid).unwrap();
        save(db, BV, cid, &old.session, &old.revision, chapters).unwrap()
    }

    fn edit(db: &Database, chapters: Option<Vec<SavedChapter>>) -> SavedChapters {
        edit_part(db, 1, chapters)
    }

    fn track(c: &Connection, cid: i64) -> String {
        let id = format!("bilibili:{BV}:{cid}");
        c.execute(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili',?2,?3)",
            params![id, BV, cid],
        )
        .unwrap();
        c.execute(
            "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'Test track')",
            [&id],
        )
        .unwrap();
        id
    }

    async fn run(
        db: &Database,
        cfg: &Config,
        secret: &Secret,
        owner: &str,
        session: &str,
    ) -> Result<bool, String> {
        let library = super::super::storage::export(&db.0.lock().unwrap(), &cfg.uid, cfg.history)?;
        exchange(db, cfg, secret, owner, session, &library).await
    }

    #[tokio::test]
    async fn chapter_song_register_roundtrip_and_stale_writes() {
        use super::super::{chapter_songs as songs, test_dav};
        let (cfg, secret, _store, _server) = test_dav::server().await;
        let a = database(&cfg, &secret);
        let b = database(&cfg, &secret);
        let g = Genesis::for_config(&cfg).unwrap();
        let net = Client::new(&cfg, &secret).unwrap();
        net.parents().await.unwrap();
        net.mkdir(&format!("sync-v2/{}/control/", g.vault))
            .await
            .unwrap();
        for db in [&a, &b] {
            let c = db.0.lock().unwrap();
            c.execute("INSERT INTO favorites(track_id) VALUES(?1)", [track(&c, 1)])
                .unwrap();
        }
        let original = songs::get(&a, BV, 1).unwrap();
        let song = songs::ChapterSong {
            official: true,
            start_ms: 32000,
            chapter_title: "开场".into(),
            title: "夏日".into(),
            artist: "歌手".into(),
            lyrics: "[00:01]歌词".into(),
            translation: String::new(),
            romanization: String::new(),
            bias_ms: 250,
        };
        let save = |base: &songs::SongSnapshot, list| {
            songs::save(
                &a,
                BV,
                1,
                &base.session,
                &base.revision,
                &base.chapter_revision,
                list,
            )
        };
        assert!(save(&original, vec![song.clone(), song.clone()]).is_err());
        let saved = save(&original, vec![song.clone()]).unwrap();
        assert!(save(&original, vec![]).is_err());
        assert!(songs::get(&a, BV, 2).unwrap().songs.is_empty());
        let backup = songs::backup(&a.0.lock().unwrap()).unwrap();
        songs::validate_backup(&backup).unwrap();
        let owner = uuid::Uuid::new_v4().to_string();
        let peer = uuid::Uuid::new_v4().to_string();
        let other = songs::get(&b, BV, 1).unwrap();
        let library =
            super::super::storage::export(&a.0.lock().unwrap(), &cfg.uid, cfg.history).unwrap();
        songs::exchange(&a, &cfg, &secret, &owner, &saved.session, &library)
            .await
            .unwrap();
        songs::exchange(&b, &cfg, &secret, &peer, &other.session, &library)
            .await
            .unwrap();
        assert_eq!(songs::get(&b, BV, 1).unwrap().songs, vec![song.clone()]);
        edit_part(&a, 1, Some(list("变更")));
        assert!(save(&saved, vec![]).is_err());
        let latest = songs::get(&a, BV, 1).unwrap();
        save(&latest, vec![]).unwrap();
        songs::exchange(&a, &cfg, &secret, &owner, &saved.session, &library)
            .await
            .unwrap();
        songs::exchange(&b, &cfg, &secret, &peer, &other.session, &library)
            .await
            .unwrap();
        assert!(songs::get(&b, BV, 1).unwrap().songs.is_empty());
        songs::restore(&b.0.lock().unwrap(), &b.1, backup, true).unwrap();
        assert_eq!(songs::get(&b, BV, 1).unwrap().songs, vec![song.clone()]);
        let stale = songs::get(&a, BV, 1).unwrap();
        a.0.lock()
            .unwrap()
            .execute_batch("DROP TABLE temp.account_session")
            .unwrap();
        assert!(save(&stale, vec![song]).is_err());
    }

    #[test]
    fn retiming_preserves_unique_songs_without_attaching_to_a_replacement() {
        use super::super::chapter_songs as songs;
        let cfg = Config {
            uid: "42".into(),
            ..Config::default()
        };
        let db = database(
            &cfg,
            &Secret {
                username: "test".into(),
                password: "test".into(),
            },
        );
        let mut chapters = list("原曲");
        edit(&db, Some(chapters.clone()));
        let base = songs::get(&db, BV, 1).unwrap();
        let song = songs::ChapterSong {
            official: false,
            start_ms: 0,
            chapter_title: "原曲".into(),
            title: "歌曲".into(),
            artist: String::new(),
            lyrics: String::new(),
            translation: String::new(),
            romanization: String::new(),
            bias_ms: 0,
        };
        songs::save(
            &db,
            BV,
            1,
            &base.session,
            &base.revision,
            &base.chapter_revision,
            vec![song],
        )
        .unwrap();
        chapters[0].start_ms = 2000;
        edit(&db, Some(chapters.clone()));
        assert_eq!(songs::get(&db, BV, 1).unwrap().songs[0].start_ms, 2000);
        chapters[0].title = "别的歌".into();
        edit(&db, Some(chapters));
        assert!(songs::get(&db, BV, 1).unwrap().songs.is_empty());
    }

    #[test]
    fn saved_chapters_require_current_revision_and_account_session() {
        let cfg = Config {
            uid: "42".into(),
            ..Config::default()
        };
        let secret = Secret {
            username: "test".into(),
            password: "test".into(),
        };
        let db = database(&cfg, &secret);
        let initial = get(&db, BV, 1).unwrap();
        assert!(initial.chapters.is_none());
        assert!(
            save(
                &db,
                BV,
                1,
                &initial.session,
                &initial.revision,
                Some(vec![])
            )
            .is_err()
        );
        let mut invalid = list("段名");
        invalid[1].start_ms = invalid[0].start_ms;
        assert!(
            save(
                &db,
                BV,
                1,
                &initial.session,
                &initial.revision,
                Some(invalid)
            )
            .is_err()
        );
        let saved = edit(&db, Some(list("我的段名")));
        assert!(get(&db, BV, 2).unwrap().chapters.is_none());
        assert!(save(&db, BV, 1, &initial.session, &initial.revision, None).is_err());
        assert_eq!(edit(&db, saved.chapters.clone()).revision, saved.revision);
        db.0.lock()
            .unwrap()
            .execute_batch("DROP TABLE temp.account_session")
            .unwrap();
        let reopened = get(&db, BV, 1).unwrap();
        assert_ne!(saved.session, reopened.session);
        assert!(save(&db, BV, 1, &saved.session, &saved.revision, None).is_err());
        assert_eq!(reopened.chapters, Some(list("我的段名")));
        fs::remove_dir_all(db.1).unwrap();
    }

    #[tokio::test]
    async fn only_synced_tracks_publish_chapters_and_membership_changes_need_no_edit() {
        use super::super::test_dav;
        let (cfg, secret, store, server) = test_dav::server().await;
        let db = database(&cfg, &secret);
        let owner = uuid::Uuid::new_v4().to_string();
        let g = Genesis::for_config(&cfg).unwrap();
        let net = Client::new(&cfg, &secret).unwrap();
        net.parents().await.unwrap();
        let control = format!("sync-v2/{}/control/", g.vault);
        net.mkdir(&control).await.unwrap();

        let (orphan, favorite, playlist, recent) = {
            let c = db.0.lock().unwrap();
            (track(&c, 1), track(&c, 2), track(&c, 3), track(&c, 4))
        };
        let session = edit(&db, Some(list("本机章节"))).session;
        run(&db, &cfg, &secret, &owner, &session).await.unwrap();
        assert!(
            !store
                .lock()
                .unwrap()
                .requests
                .iter()
                .any(|(method, _)| method == "PUT")
        );
        assert_eq!(get(&db, BV, 1).unwrap().chapters, Some(list("本机章节")));

        let playlist_id = uuid::Uuid::new_v4().to_string();
        {
            let c = db.0.lock().unwrap();
            c.execute("INSERT INTO favorites(track_id) VALUES(?1)", [&favorite])
                .unwrap();
            c.execute(
                "INSERT INTO playlists(id,name) VALUES(?1,'Test playlist')",
                [&playlist_id],
            )
            .unwrap();
            c.execute(
                "INSERT INTO playlist_items(playlist_id,track_id,position) VALUES(?1,?2,0)",
                params![playlist_id, playlist],
            )
            .unwrap();
            c.execute("INSERT INTO play_history(track_id) VALUES(?1)", [&recent])
                .unwrap();
        }
        for cid in 2..=4 {
            edit_part(&db, cid, Some(list("分 P 章节")));
        }
        let latest = async || {
            let path = format!("{control}{owner}/");
            let head = net
                .list(&path)
                .await
                .unwrap()
                .0
                .iter()
                .filter_map(|name| EXTENSION.parse_head(name))
                .max_by_key(|head| head.generation)
                .unwrap();
            let body = net
                .get(&EXTENSION.object(&g, &head.hash))
                .await
                .unwrap()
                .unwrap()
                .body;
            EXTENSION
                .decode_packet(&body, &g, &owner, &head)
                .unwrap()
                .registers
                .into_keys()
                .collect::<BTreeSet<_>>()
        };
        run(&db, &cfg, &secret, &owner, &session).await.unwrap();
        assert_eq!(
            latest().await,
            BTreeSet::from([format!("{BV}:2"), format!("{BV}:3")])
        );

        edit_part(&db, 2, Some(list("尚未发布的章节修改")));
        store.lock().unwrap().fault = Some(test_dav::Fault {
            ordinal: None,
            method: Some("PUT".into()),
            contains: PREFIX.into(),
            failure: test_dav::Failure::DelayPut,
        });
        assert!(run(&db, &cfg, &secret, &owner, &session).await.is_err());
        {
            let c = db.0.lock().unwrap();
            c.execute("DELETE FROM favorites WHERE track_id=?1", [&favorite])
                .unwrap();
            c.execute("INSERT INTO favorites(track_id) VALUES(?1)", [&orphan])
                .unwrap();
        }
        run(&db, &cfg, &secret, &owner, &session).await.unwrap();
        assert_eq!(
            latest().await,
            BTreeSet::from([format!("{BV}:1"), format!("{BV}:3")])
        );
        store.lock().unwrap().flush_delayed();
        run(&db, &cfg, &secret, &owner, &session).await.unwrap();
        assert_eq!(
            latest().await,
            BTreeSet::from([format!("{BV}:1"), format!("{BV}:3")])
        );
        assert_eq!(
            get(&db, BV, 2).unwrap().chapters,
            Some(list("尚未发布的章节修改"))
        );
        assert_eq!(get(&db, BV, 4).unwrap().chapters, Some(list("分 P 章节")));
        fs::remove_dir_all(db.1).unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn remote_history_chapters_wait_for_history_sync_without_echo() {
        use super::super::test_dav;
        let (mut cfg, secret, store, server) = test_dav::server().await;
        cfg.history = true;
        let without_history = Config {
            history: false,
            ..cfg.clone()
        };
        let a = database(&cfg, &secret);
        let b = database(&without_history, &secret);
        let owner = uuid::Uuid::new_v4().to_string();
        let peer = uuid::Uuid::new_v4().to_string();
        let net = Client::new(&cfg, &secret).unwrap();
        let g = Genesis::for_config(&cfg).unwrap();
        net.parents().await.unwrap();
        net.mkdir(&format!("sync-v2/{}/control/", g.vault))
            .await
            .unwrap();
        for db in [&a, &b] {
            let c = db.0.lock().unwrap();
            c.execute(
                "INSERT INTO play_history(track_id) VALUES(?1)",
                [track(&c, 1)],
            )
            .unwrap();
        }

        let a_session = edit(&a, Some(list("历史中的章节"))).session;
        run(&a, &cfg, &secret, &owner, &a_session).await.unwrap();
        let b_session = get(&b, BV, 1).unwrap().session;
        assert!(
            !run(&b, &without_history, &secret, &peer, &b_session)
                .await
                .unwrap()
        );
        assert!(get(&b, BV, 1).unwrap().chapters.is_none());

        b.0.lock()
            .unwrap()
            .execute(
                "UPDATE sync_settings SET json=?1",
                [serde_json::to_string(&cfg).unwrap()],
            )
            .unwrap();
        store.lock().unwrap().requests.clear();
        assert!(run(&b, &cfg, &secret, &peer, &b_session).await.unwrap());
        assert_eq!(get(&b, BV, 1).unwrap().chapters, Some(list("历史中的章节")));
        assert!(
            !store
                .lock()
                .unwrap()
                .requests
                .iter()
                .any(|(method, path)| method == "PUT"
                    || (method == "GET" && path.contains("/extensions/chapters-v1/")))
        );

        for db in [a, b] {
            fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }

    #[tokio::test]
    async fn dav_restores_edits_and_deletions_without_echo_or_legacy_heads() {
        use super::super::{protocol_v2, test_dav};
        use std::{sync::Arc, time::Duration};
        use tokio::sync::Notify;
        let (cfg, secret, store, server) = test_dav::server().await;
        let a = database(&cfg, &secret);
        let b = database(&cfg, &secret);
        for db in [&a, &b] {
            let c = db.0.lock().unwrap();
            c.execute("INSERT INTO favorites(track_id) VALUES(?1)", [track(&c, 1)])
                .unwrap();
        }
        let owner = uuid::Uuid::new_v4().to_string();
        let peer = uuid::Uuid::new_v4().to_string();
        let g = Genesis::for_config(&cfg).unwrap();
        let net = Client::new(&cfg, &secret).unwrap();
        net.parents().await.unwrap();
        net.mkdir(&format!("sync-v2/{}/control/", g.vault))
            .await
            .unwrap();

        let a_start = edit(&a, Some(list("初稿")));
        run(&a, &cfg, &secret, &owner, &a_start.session)
            .await
            .unwrap();
        assert!(
            protocol_v2::discover(&net, &g.uid, &g.vault, &g.seed, &owner, 0)
                .await
                .unwrap()
                .is_none()
        );
        let b_before_switch = get(&b, BV, 1).unwrap();
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        store.lock().unwrap().gate = Some(test_dav::Gate {
            method: "GET".into(),
            contains: "/extensions/chapters-v1/".into(),
            entered: entered.clone(),
            release: release.clone(),
        });
        let switch_session = async {
            entered.notified().await;
            b.0.lock()
                .unwrap()
                .execute_batch("DROP TABLE temp.account_session")
                .unwrap();
            release.notify_one();
        };
        let (in_flight, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(
                run(&b, &cfg, &secret, &peer, &b_before_switch.session),
                switch_session
            )
        })
        .await
        .unwrap();
        assert!(in_flight.unwrap_err().contains("账号已切换"));
        let b_start = get(&b, BV, 1).unwrap();
        assert!(b_start.chapters.is_none());
        store.lock().unwrap().requests.clear();
        assert!(
            run(&b, &cfg, &secret, &peer, &b_start.session)
                .await
                .unwrap()
        );
        assert_eq!(get(&b, BV, 1).unwrap().chapters, a_start.chapters);
        assert!(
            store
                .lock()
                .unwrap()
                .requests
                .iter()
                .all(|(method, _)| method != "PUT")
        );
        assert!(
            save(
                &b,
                BV,
                1,
                &b_start.session,
                &b_start.revision,
                Some(list("过期编辑"))
            )
            .is_err()
        );

        edit(&a, Some(list("离线改名")));
        edit(&b, None);
        run(&a, &cfg, &secret, &owner, &a_start.session)
            .await
            .unwrap();
        run(&b, &cfg, &secret, &peer, &b_start.session)
            .await
            .unwrap();
        assert!(
            run(&a, &cfg, &secret, &owner, &a_start.session)
                .await
                .unwrap()
        );
        assert!(get(&a, BV, 1).unwrap().chapters.is_none());
        assert!(get(&b, BV, 1).unwrap().chapters.is_none());

        edit(&a, Some(list("重新确认")));
        store.lock().unwrap().fail_head_once = true;
        assert!(
            run(&a, &cfg, &secret, &owner, &a_start.session)
                .await
                .is_err()
        );
        store.lock().unwrap().requests.clear();
        run(&a, &cfg, &secret, &owner, &a_start.session)
            .await
            .unwrap();
        assert!(
            store
                .lock()
                .unwrap()
                .requests
                .iter()
                .all(|(method, _)| method != "PUT")
        );
        run(&b, &cfg, &secret, &peer, &b_start.session)
            .await
            .unwrap();
        assert_eq!(get(&b, BV, 1).unwrap().chapters, Some(list("重新确认")));
        for db in [a, b] {
            fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }
}
