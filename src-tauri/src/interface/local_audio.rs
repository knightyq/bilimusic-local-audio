use super::account::check_account_session;
use super::commands::validate_playlist_name;
use super::error::CommandError;
use crate::infrastructure::database::{Database, account_session};
use crate::infrastructure::repositories::library::{LibraryRepository, LocalAudioTrack, TrackRecord};
use crate::infrastructure::repositories::playlists::{PlaylistRecord, PlaylistRepository};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, State};

#[tauri::command]
pub async fn local_audio_browse(
    app: AppHandle,
    parent: Option<String>,
    choose: bool,
    recursive: Option<bool>,
    files_only: Option<bool>,
    settings_only: Option<bool>,
) -> Result<Value, CommandError> {
    let command = if choose {
        "choose_local_audio_directory"
    } else {
        "list_local_audio_directory"
    };
    tauri_plugin_android_player::local_audio(
        &app,
        command,
        json!({
            "parent": parent,
            "recursive": recursive.unwrap_or(false),
            "filesOnly": files_only.unwrap_or(false),
            "settingsOnly": settings_only.unwrap_or(false),
        }),
    )
    .await
    .map_err(CommandError::provider)
}

#[tauri::command]
pub async fn local_audio_exclusion(
    app: AppHandle,
    uri: String,
    excluded: bool,
) -> Result<(), CommandError> {
    tauri_plugin_android_player::local_audio(
        &app,
        "set_local_audio_exclusion",
        json!({ "uri": uri, "excluded": excluded }),
    )
    .await
    .map(|_| ())
    .map_err(CommandError::provider)
}

#[derive(Deserialize)]
struct Selection {
    tracks: Vec<LocalAudioTrack>,
}

#[tauri::command]
pub async fn local_audio_thumbnail(
    app: AppHandle,
    database: State<'_, Database>,
    uri: String,
) -> Result<Value, CommandError> {
    let result = tauri_plugin_android_player::local_audio(
        &app,
        "local_audio_thumbnail",
        json!({ "uri": uri }),
    )
    .await
    .map_err(CommandError::provider)?;
    let Some(id) = result["id"].as_str() else {
        return Ok(json!({}));
    };
    let connection = database
        .0
        .lock()
        .map_err(|_| CommandError::database("数据库正忙"))?;
    let [title, artist, album, cover] = LibraryRepository::metadata_overrides(&connection, id)
        .map_err(CommandError::database)?
        .map(|metadata| metadata.values)
        .unwrap_or_default();
    Ok(json!({
        "id": id,
        "title": title,
        "artist": artist,
        "album": album,
        "coverUrl": cover.as_deref().or_else(|| result["coverUrl"].as_str()),
    }))
}

#[derive(Serialize)]
pub struct LocalAudioRegistration {
    tracks: Vec<TrackRecord>,
    playlist: Option<PlaylistRecord>,
}

#[tauri::command]
pub async fn local_audio_register(
    app: AppHandle,
    database: State<'_, Database>,
    selection: Vec<String>,
    playlist_id: Option<String>,
    playlist_name: Option<String>,
    single_track: Option<bool>,
    expected_account_session: String,
) -> Result<LocalAudioRegistration, CommandError> {
    if selection.is_empty() || selection.len() > 5000 {
        return Err(CommandError::validation("请选择 1 至 5000 个文件或文件夹"));
    }
    if let Some(name) = &playlist_name {
        validate_playlist_name(name)?;
        if playlist_id.is_some() {
            return Err(CommandError::validation("请选择已有歌单或创建新歌单"));
        }
    }
    let single_track = single_track.unwrap_or(false)
        && selection.len() == 1
        && playlist_id.is_none()
        && playlist_name.is_none();
    let result = tauri_plugin_android_player::local_audio(
        &app,
        "local_audio_details",
        json!({ "singleTrack": single_track, "selection": selection }),
    )
    .await
    .map_err(CommandError::provider)?;
    let Selection { tracks } = serde_json::from_value(result).map_err(CommandError::provider)?;
    if tracks.is_empty() {
        return Err(CommandError::validation("所选位置没有可加入的音频"));
    }

    let mut connection = database
        .0
        .lock()
        .map_err(|_| CommandError::database("数据库正忙"))?;
    check_account_session(&connection, &expected_account_session)?;
    let tx = connection.transaction().map_err(CommandError::database)?;
    let playlist = playlist_name
        .as_deref()
        .map(|name| PlaylistRepository::create(&tx, &uuid::Uuid::new_v4().to_string(), name))
        .transpose()
        .map_err(CommandError::database)?;
    let mut registered = Vec::with_capacity(tracks.len());
    for track in &tracks {
        LibraryRepository::upsert_local_audio(&tx, track).map_err(CommandError::database)?;
        registered.push(
            LibraryRepository::get(&tx, &track.id)
                .map_err(CommandError::database)?
                .ok_or_else(|| CommandError::database("无法读取已保存的本地音频"))?,
        );
    }
    let target_id = playlist
        .as_ref()
        .map(|list| list.id.as_str())
        .or(playlist_id.as_deref());
    if let Some(playlist_id) = target_id {
        let ids: Vec<_> = tracks.into_iter().map(|track| track.id).collect();
        PlaylistRepository::add_tracks_in_transaction(&tx, playlist_id, &ids, false)
            .map_err(CommandError::database)?;
    }
    let playlist = playlist
        .map(|list| PlaylistRepository::get(&tx, &list.id))
        .transpose()
        .map_err(CommandError::database)?;
    tx.commit().map_err(CommandError::database)?;
    Ok(LocalAudioRegistration {
        tracks: registered,
        playlist,
    })
}

pub(crate) async fn refresh_local_cover(
    app: &AppHandle,
    database: &Database,
    track_id: &str,
    expected_session: Option<&str>,
) -> Result<(), CommandError> {
    let (uri, session) = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        if let Some(session) = expected_session {
            check_account_session(&connection, session)?;
        }
        let uri: Option<String> = connection.query_row(
            "SELECT a.path FROM local_audio a JOIN tracks t ON t.id = a.track_id
             WHERE t.id = ?1 AND t.cover_url IS NULL AND a.path LIKE 'content://%'",
            [track_id],
            |row| row.get(0),
        ).optional().map_err(CommandError::database)?;
        (uri, account_session(&connection).map_err(CommandError::database)?)
    };
    let Some(uri) = uri else { return Ok(()) };
    let result = tauri_plugin_android_player::local_audio(
        app,
        "local_audio_details",
        json!({ "selection": [uri], "singleTrack": true }),
    ).await.map_err(CommandError::provider)?;
    let Selection { tracks } = serde_json::from_value(result).map_err(CommandError::provider)?;
    if let Some(track) = tracks.into_iter().find(|track| track.id == track_id) {
        let connection = database.0.lock().map_err(CommandError::database)?;
        check_account_session(&connection, &session)?;
        connection.execute(
            "UPDATE tracks SET cover_url = ?2 WHERE id = ?1 AND cover_url IS NULL",
            rusqlite::params![track_id, track.cover_url],
        ).map_err(CommandError::database)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn local_audio_record_play(
    app: AppHandle,
    database: State<'_, Database>,
    track_id: String,
    expected_account_session: String,
) -> Result<TrackRecord, CommandError> {
    let _ = refresh_local_cover(&app, &database, &track_id, Some(&expected_account_session)).await;
    let mut connection = database
        .0
        .lock()
        .map_err(|_| CommandError::database("数据库正忙"))?;
    check_account_session(&connection, &expected_account_session)?;
    LibraryRepository::record_local_play(&mut connection, &track_id).map_err(CommandError::database)
}
