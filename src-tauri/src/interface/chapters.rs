use crate::{
    infrastructure::database::Database,
    sync::chapters::{self, SavedChapter, SavedChapters},
};
use tauri::State;

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn get_saved_chapters(
    database: State<'_, Database>,
    bvid: String,
    cid: i64,
) -> Result<SavedChapters, String> {
    chapters::get(&database, &bvid, cid)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn save_chapters(
    database: State<'_, Database>,
    bvid: String,
    cid: i64,
    session: String,
    revision: String,
    chapters: Option<Vec<SavedChapter>>,
) -> Result<SavedChapters, String> {
    chapters::save(&database, &bvid, cid, &session, &revision, chapters)
}

use crate::sync::chapter_songs::{self, ChapterSong, SongSnapshot};

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn get_chapter_songs(
    database: State<'_, Database>,
    bvid: String,
    cid: i64,
) -> Result<SongSnapshot, String> {
    chapter_songs::get(&database, &bvid, cid)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn save_chapter_songs(
    database: State<'_, Database>,
    bvid: String,
    cid: i64,
    session: String,
    revision: String,
    chapter_revision: String,
    songs: Vec<ChapterSong>,
) -> Result<SongSnapshot, String> {
    chapter_songs::save(
        &database,
        &bvid,
        cid,
        &session,
        &revision,
        &chapter_revision,
        songs,
    )
}
