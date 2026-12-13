//! A native channel, rather than a WebView event, resolves queue transitions.
use crate::infrastructure::database::Database;
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::Manager;

pub fn initialize(app: tauri::AppHandle) {
    let profile_path = app.state::<Database>().1.join("active-profile");
    let handle = app.clone();
    let channel = tauri::ipc::Channel::new(move |body| {
        #[derive(Deserialize)]
        struct Request {
            request: i64,
            payload: Value,
        }
        if let Ok(request) = body.deserialize::<Request>() {
            let app = handle.clone();
            if request.payload["kind"] == "diagnostic" {
                tauri::async_runtime::spawn_blocking(move || {
                    crate::native_playback::record_diagnostic(&app, &request.payload);
                });
                return Ok(());
            }
            let transition = request.payload["kind"]
                .is_null()
                .then(crate::native_playback::begin_transition);
            tauri::async_runtime::spawn(async move {
                if request.payload["kind"] == "notification-favorite" {
                    use crate::interface::commands::library_toggle_favorite;
                    let mut response = json!({"kind":"notification-favorite"});
                    if let (Some(id), Some(account)) = (request.payload["id"].as_str(), request.payload["accountSession"].as_str()) {
                        if let Ok(liked) = library_toggle_favorite(app.state::<Database>(), account.to_owned(), id.to_owned()) {
                            response["liked"] = json!(liked);
                        }
                    }
                    let _ = tauri_plugin_android_player::resolved(&app, request.request, &response).await;
                    return;
                }
                if request.payload["kind"] == "resume-checkpoint" {
                    let result =
                        crate::interface::playback::native_resume_checkpoint(&app, request.payload);
                    let _ =
                        tauri_plugin_android_player::resolved(&app, request.request, &result).await;
                    return;
                }
                if request.payload["kind"] == "lyrics" {
                    let timeline = tokio::time::timeout(
                        std::time::Duration::from_secs(12),
                        crate::native_playback::lyrics::resolve(&app, &request.payload),
                    )
                    .await
                    .ok()
                    .flatten();
                    let result = json!({"kind":"lyrics", "timeline":timeline});
                    if let Err(error) =
                        tauri_plugin_android_player::resolved(&app, request.request, &result).await
                    {
                        eprintln!("Native lyric reply failed: {error}");
                    }
                    return;
                }
                let Some(current) = transition else { return };
                let result =
                    crate::native_playback::resolve_with_guard(&app, request.payload, current)
                        .await;
                let result = crate::native_playback::resolution_response(result);
                if let Err(error) =
                    tauri_plugin_android_player::resolved(&app, request.request, &result).await
                {
                    eprintln!("Native playback reply failed: {error}");
                }
            });
        }
        Ok(())
    });
    tauri::async_runtime::spawn(async move {
        if let Err(error) =
            tauri_plugin_android_player::observe_playback(&app, &profile_path, channel).await
        {
            eprintln!("Native playback observation failed: {error}");
        }
    });
}
