use super::error::CommandError;
use crate::infrastructure::{
    database::Database,
    playback_queue::{self, Commit},
};
use serde_json::Value;
use tauri::{State, WebviewWindow};

fn main_only(window: &WebviewWindow) -> Result<(), CommandError> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(CommandError::validation("MAIN_WINDOW_REQUIRED"))
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playback_queue_read(
    window: WebviewWindow,
    database: State<'_, Database>,
    backup: Option<bool>,
) -> Result<Value, CommandError> {
    main_only(&window)?;
    let c = database.0.lock().map_err(CommandError::database)?;
    playback_queue::read(&c, backup.unwrap_or(false)).map_err(CommandError::database)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playback_queue_commit(
    window: WebviewWindow,
    database: State<'_, Database>,
    session: String,
    change: Commit,
) -> Result<String, CommandError> {
    main_only(&window)?;
    let mut c = database.0.lock().map_err(CommandError::database)?;
    playback_queue::commit(&mut c, &session, change)
        .map_err(CommandError::database)?
        .ok_or_else(|| CommandError::new("queue_conflict", "账号或队列已更新", false))
}
