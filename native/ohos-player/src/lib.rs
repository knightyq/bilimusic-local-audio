use serde_json::Value;
use std::sync::Mutex;
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

static STATE: Mutex<Option<tauri::ipc::Channel<Value>>> = Mutex::new(None);
static LISTENING: Mutex<Option<tauri::ipc::Channel<Value>>> = Mutex::new(None);

pub fn publish_state(payload: String) {
    if let Ok(value) = serde_json::from_str::<Value>(&payload) {
        let channel = STATE.lock().unwrap().clone();
        if let Some(channel) = channel {
            let _ = channel.send(value);
        }
    }
}

pub fn publish_listening(payload: String) {
    if let Ok(value) = serde_json::from_str::<Value>(&payload) {
        let channel = LISTENING.lock().unwrap().clone();
        if let Some(channel) = channel {
            let _ = channel.send(value);
        }
    }
}

#[tauri::command]
fn observe(handler: tauri::ipc::Channel<Value>) {
    *STATE.lock().unwrap() = Some(handler);
}

struct Native<R: Runtime>(tauri::plugin::PluginHandle<R>);

pub async fn download_directory<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<std::path::PathBuf, String> {
    let path: String = app.state::<Native<R>>()
        .0
        .run_mobile_plugin_async("download_directory", serde_json::json!({}))
        .await
        .map_err(|_| "无法访问系统下载目录，请在下载列表重新导出".to_string())?;
    let directory = std::path::PathBuf::from(path);
    if !directory.is_absolute() || !directory.is_dir() {
        return Err("系统下载目录不可用".to_string());
    }
    Ok(directory)
}

pub async fn diagnostic_environment<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Option<Value> {
    app.state::<Native<R>>()
        .0
        .run_mobile_plugin_async("diagnostic_environment", serde_json::json!({}))
        .await
        .ok()
}

// Called from Rust only so the authenticated session never crosses the web IPC.
pub async fn netease_web_login<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<Option<(String, String)>, String> {
    let result: Value = app
        .state::<Native<R>>()
        .0
        .run_mobile_plugin_async("netease_web_login", serde_json::json!({}))
        .await
        .map_err(|_| "无法打开网易云登录页".to_owned())?;
    match result["status"].as_str() {
        Some("cancelled") => Ok(None),
        Some("timeout") => Err("网易云登录等待超时，请重试".into()),
        Some("authorized") => {
            let music_u = result["musicU"]
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "网易云未返回登录状态".to_owned())?;
            let csrf = result["csrf"].as_str().unwrap_or_default();
            Ok(Some((music_u.to_owned(), csrf.to_owned())))
        }
        _ => Err("无法打开网易云登录页".into()),
    }
}

pub async fn cancel_netease_web_login<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    app.state::<Native<R>>()
        .0
        .run_mobile_plugin_async::<Value>("netease_web_login_cancel", serde_json::json!({}))
        .await
        .map(|_| ())
        .map_err(|_| "无法关闭网易云登录页".to_owned())
}

pub fn secret<R: Runtime>(
    app: &tauri::AppHandle<R>,
    key: &str,
    value: Option<&str>,
    remove: bool,
) -> Result<Option<String>, String> {
    let result: serde_json::Value = app
        .state::<Native<R>>()
        .0
        .run_mobile_plugin(
            "secret",
            serde_json::json!({ "key": key, "value": value, "remove": remove }),
        )
        .map_err(|_| "无法访问鸿蒙安全存储")?;
    Ok(result
        .get("value")
        .and_then(|v| v.as_str())
        .map(str::to_owned))
}

pub async fn observe_listening<R: Runtime>(
    app: &tauri::AppHandle<R>,
    profile_path: &std::path::Path,
    channel: tauri::ipc::Channel<serde_json::Value>,
) -> Result<(), String> {
    *LISTENING.lock().unwrap() = Some(channel);
    app.state::<Native<R>>()
        .0
        .run_mobile_plugin_async::<Value>(
            "observe_listening",
            serde_json::json!({ "profilePath": profile_path }),
        )
        .await
        .map(|_| ())
        .map_err(|error| error.to_string())
}

pub async fn open_url<R: Runtime>(app: &tauri::AppHandle<R>, url: &str) -> Result<(), String> {
    app.state::<Native<R>>()
        .0
        .run_mobile_plugin_async::<Value>("open_url", serde_json::json!({"url": url}))
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub async fn put_webdav<R: Runtime>(
    app: &tauri::AppHandle<R>,
    url: &str,
    authorization: String,
    body_base64: String,
) -> Result<Value, String> {
    app.state::<Native<R>>().0.run_mobile_plugin_async::<Value>(
        "webdav_put", serde_json::json!({ "url": url, "authorization": authorization, "bodyBase64": body_base64 }),
    ).await.map_err(|_| "鸿蒙同步上传接口暂不可用，请重新打开应用后重试".into())
}

pub async fn resolved<R: Runtime>(app: &tauri::AppHandle<R>, request: u32, data: String) -> Result<(), String> {
    app.state::<Native<R>>().0.run_mobile_plugin_async::<Value>("resolved",serde_json::json!({"request":request,"data":data})).await.map(|_|()).map_err(|e|e.to_string())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("ohos-player")
        .invoke_handler(tauri::generate_handler![observe])
        .setup(|app, api| {
            app.manage(Native(api.register_ohos_plugin()?));
            Ok(())
        })
        .build()
}
