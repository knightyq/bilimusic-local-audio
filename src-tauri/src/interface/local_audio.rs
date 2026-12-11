use super::account::check_account_session;
use super::error::CommandError;
use crate::infrastructure::database::Database;
use crate::infrastructure::repositories::library::{LibraryRepository, LocalAudioTrack, TrackRecord};
use crate::infrastructure::repositories::playlists::PlaylistRepository;
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, State};

#[tauri::command]
pub async fn local_audio_browse(
    app: AppHandle,
    parent: Option<String>,
    choose: bool,
) -> Result<Value, CommandError> {
    let command = if choose {
        "choose_local_audio_directory"
    } else {
        "list_local_audio_directory"
    };
    tauri_plugin_android_player::local_audio(&app, command, json!({ "parent": parent }))
        .await
        .map_err(CommandError::provider)
}

#[derive(Deserialize)]
struct Selection {
    tracks: Vec<LocalAudioTrack>,
}

#[tauri::command]
pub async fn local_audio_register(
    app: AppHandle,
    database: State<'_, Database>,
    selection: Vec<String>,
    playlist_id: Option<String>,
    expected_account_session: String,
) -> Result<Vec<TrackRecord>, CommandError> {
    if selection.is_empty() || selection.len() > 5000 {
        return Err(CommandError::validation("请选择 1 至 5000 个文件或文件夹"));
    }
    let result = tauri_plugin_android_player::local_audio(
        &app,
        "local_audio_details",
        json!({ "selection": selection }),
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
    let mut registered = Vec::with_capacity(tracks.len());
    for track in &tracks {
        LibraryRepository::upsert_local_audio(&tx, track).map_err(CommandError::database)?;
        registered.push(
            LibraryRepository::get(&tx, &track.id)
                .map_err(CommandError::database)?
                .ok_or_else(|| CommandError::database("无法读取已保存的本地音频"))?,
        );
    }
    if let Some(playlist_id) = playlist_id {
        let ids: Vec<_> = tracks.into_iter().map(|track| track.id).collect();
        PlaylistRepository::add_tracks_in_transaction(&tx, &playlist_id, &ids, false)
            .map_err(CommandError::database)?;
    }
    tx.commit().map_err(CommandError::database)?;
    Ok(registered)
}

#[tauri::command]
pub fn local_audio_record_play(
    database: State<'_, Database>,
    track_id: String,
    expected_account_session: String,
) -> Result<TrackRecord, CommandError> {
    let mut connection = database
        .0
        .lock()
        .map_err(|_| CommandError::database("数据库正忙"))?;
    check_account_session(&connection, &expected_account_session)?;
    LibraryRepository::record_local_play(&mut connection, &track_id).map_err(CommandError::database)
}
