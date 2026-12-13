use super::plugin_platform::{PluginHost, main_window};
use crate::{
    infrastructure::plugins::{
        blob::{
            BlobDiagnostics, BlobError, BlobIdentity, BlobLocation, BlobMigrationReport,
            BlobMigrationTarget, BlobSettingsOverview, BlobStorage, BlobUploadRequest, BlobUsage,
            BlobWrite, TARGET_TOKEN_TTL_MS, now_ms, sweep_interval,
        },
        valid_plugin_id,
    },
    plugin_runtime::PluginFailure,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

/// Largest payload accepted by `put`. Mirrors `params::MAX_WRITE_BYTES`; the
/// base64 text is that size plus its expansion and the JSON envelope.
const MAX_PUT_BYTES: usize = 1024 * 1024;

/// Device-scoped Blob root, created on first use so installations without a
/// Blob-using plugin never open SQLite or create `plugin-blobs/`.
pub struct Blobs {
    storage: BlobStorage,
    app: AppHandle,
    ready: Mutex<bool>,
    /// Folder returned by the native picker, waiting for the confirmation
    /// dialog. One entry is enough: a second pick replaces the first.
    target: Mutex<Option<PendingTarget>>,
}

/// Host-side signal that Blob usage changed outside a plugin call. The plugin
/// host listens and re-sends `storage.changed` to the affected instances.
const BLOB_CHANGED_EVENT: &str = "plugin-blob-changed";

struct PendingTarget {
    token: String,
    path: std::path::PathBuf,
    expires_at_ms: u64,
}

impl Blobs {
    pub fn new(storage: BlobStorage, app: AppHandle) -> Self {
        Self {
            storage,
            app,
            ready: Mutex::new(false),
            target: Mutex::new(None),
        }
    }

    /// Reads the settings-page overview without creating `plugin-blobs/`:
    /// a device that never used Blob storage renders no entry.
    pub fn overview(&self) -> Result<BlobSettingsOverview, PluginFailure> {
        self.storage.settings_overview().map_err(failure)
    }

    /// Root state for the settings page; does not initialize the store.
    pub fn location(&self) -> BlobLocation {
        self.storage.location()
    }

    /// Sanitized support snapshot for the settings page. It reads only
    /// aggregate counters and audit rows, so it also does not initialize the
    /// store.
    pub fn diagnostics(&self) -> Result<BlobDiagnostics, PluginFailure> {
        self.storage.diagnostics().map_err(failure)
    }

    /// Opens the native folder picker and validates the choice, returning a
    /// single-use token for the confirmation step.
    pub async fn pick_target(
        &self,
        window: &WebviewWindow,
    ) -> Result<Option<BlobMigrationTarget>, PluginFailure> {
        if !BlobStorage::root_supported() {
            return Err(failure(BlobError::Unsupported));
        }
        // Starting another picker (including a cancellation) revokes the
        // previous unconfirmed choice.
        self.target
            .lock()
            .map_err(|_| failure(BlobError::Invalid))?
            .take();
        #[cfg(desktop)]
        let picked = {
            use tauri_plugin_dialog::DialogExt;
            let picker = window.clone();
            let folder = tauri::async_runtime::spawn_blocking(move || {
                picker
                    .dialog()
                    .file()
                    .set_title("选择插件大文件存储位置")
                    .blocking_pick_folder()
            })
            .await
            .map_err(|_| failure(BlobError::Invalid))?;
            folder
                .map(|folder| folder.into_path().map_err(|_| failure(BlobError::Invalid)))
                .transpose()?
        };
        #[cfg(not(desktop))]
        let picked: Option<std::path::PathBuf> = {
            let _ = window;
            None
        };
        let Some(path) = picked else {
            return Ok(None);
        };
        let (path, copy_bytes, required_bytes, available_bytes) =
            self.storage()?.validate_target(&path).map_err(failure)?;
        let token = uuid::Uuid::new_v4().to_string();
        let target = BlobMigrationTarget {
            token: token.clone(),
            path: path.display().to_string(),
            copy_bytes,
            required_bytes,
            available_bytes,
        };
        *self
            .target
            .lock()
            .map_err(|_| failure(BlobError::Invalid))? = Some(PendingTarget {
            token,
            path,
            expires_at_ms: now_ms().saturating_add(TARGET_TOKEN_TTL_MS),
        });
        Ok(Some(target))
    }

    /// Runs the migration on a blocking thread so the webview stays
    /// responsive; data-plane calls fail with `storage_migrating` meanwhile.
    pub async fn migrate(&self, token: &str) -> Result<BlobMigrationReport, PluginFailure> {
        let target = self
            .target
            .lock()
            .map_err(|_| failure(BlobError::Invalid))?
            .take()
            .filter(|target| target.token == token && target.expires_at_ms > now_ms())
            .ok_or_else(|| failure(BlobError::Invalid))?;
        let storage = self.storage()?;
        let report = tauri::async_runtime::spawn_blocking(move || storage.migrate_to(&target.path))
            .await
            .map_err(|_| failure(BlobError::Invalid))?
            .map_err(failure)?;
        // Every plugin with stored bytes moved with the root; tell running
        // instances that the next read or write starts on the new location.
        if let Ok(rows) = self.storage.overview() {
            for row in rows {
                self.emit_changed(&row.plugin_id, "migration");
            }
        }
        Ok(report)
    }

    fn emit_changed(&self, plugin: &str, kind: &str) {
        let _ = self
            .app
            .emit(BLOB_CHANGED_EVENT, json!({"plugin": plugin, "kind": kind}));
    }

    pub fn delete_previous_root(&self) -> Result<BlobLocation, PluginFailure> {
        if !BlobStorage::root_supported() {
            return Err(failure(BlobError::Unsupported));
        }
        self.storage.delete_previous_root().map_err(failure)?;
        Ok(self.storage.location())
    }

    /// Recovery for "the configured root is missing": point back at the
    /// default root. Only offered while the current root is unavailable.
    pub fn reset_root(&self) -> Result<BlobLocation, PluginFailure> {
        if !BlobStorage::root_supported() {
            return Err(failure(BlobError::Unsupported));
        }
        let location = self.storage.location();
        if location.available {
            return Err(failure(BlobError::Invalid));
        }
        self.storage.reset_root().map_err(|error| match error {
            BlobError::Unavailable => PluginFailure::new(
                "storage_unavailable",
                "默认位置的副本不完整，已保留原设置。请重新连接原磁盘。",
            ),
            other => failure(other),
        })
    }

    fn storage(&self) -> Result<BlobStorage, PluginFailure> {
        let mut ready = self.ready.lock().map_err(|_| failure(BlobError::Invalid))?;
        if *ready {
            return Ok(self.storage.clone());
        }
        self.storage.initialize().map_err(failure)?;
        *ready = true;
        let opened = self.storage.clone();
        let sweeper = opened.clone();
        let events = self.app.clone();
        tauri::async_runtime::spawn(async move {
            let period = sweep_interval();
            loop {
                tokio::time::sleep(period).await;
                if let Ok(changed) = sweeper.sweep() {
                    for plugin in changed {
                        let _ = events
                            .emit(BLOB_CHANGED_EVENT, json!({"plugin": plugin, "kind": "gc"}));
                    }
                }
            }
        });
        Ok(opened)
    }
}

// Serde normally collapses an omitted field and an explicit JSON null.
// The latter is the create-only precondition, even for an empty object.
fn expected_revision<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(de).map(Some)
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum BlobOperation {
    Put {
        key: String,
        bytes: String,
        #[serde(default)]
        content_type: Option<String>,
        #[serde(default)]
        cache: Option<bool>,
        #[serde(default, deserialize_with = "expected_revision")]
        #[cfg_attr(all(test, desktop), specta(type = Option<String>))]
        expected: Option<Option<String>>,
    },
    Get {
        key: String,
        #[serde(default)]
        offset: Option<u64>,
        #[serde(default)]
        length: Option<u64>,
    },
    Stat {
        key: String,
    },
    List {
        #[serde(default)]
        prefix: Option<String>,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        limit: Option<u32>,
    },
    Delete {
        key: String,
        #[serde(default, deserialize_with = "expected_revision")]
        #[cfg_attr(all(test, desktop), specta(type = Option<String>))]
        expected: Option<Option<String>>,
    },
    Usage,
    CreateUpload {
        key: String,
        #[serde(default)]
        size_hint: Option<u64>,
        #[serde(default)]
        content_type: Option<String>,
        #[serde(default)]
        cache: Option<bool>,
        #[serde(default, deserialize_with = "expected_revision")]
        #[cfg_attr(all(test, desktop), specta(type = Option<String>))]
        expected: Option<Option<String>>,
    },
    WriteUpload {
        upload_id: String,
        offset: u64,
        bytes: String,
    },
    FinishUpload {
        upload_id: String,
    },
    OpenRead {
        key: String,
    },
    Read {
        read_id: String,
        offset: u64,
        #[serde(default)]
        length: Option<u64>,
    },
    CloseRead {
        read_id: String,
    },
}

impl BlobOperation {
    fn method(&self) -> &'static str {
        match self {
            Self::Put { .. } => "blob.put",
            Self::Get { .. } => "blob.get",
            Self::Stat { .. } => "blob.stat",
            Self::List { .. } => "blob.list",
            Self::Delete { .. } => "blob.delete",
            Self::Usage => "blob.usage",
            Self::CreateUpload { .. } => "blob.createUpload",
            Self::WriteUpload { .. } => "blob.write",
            Self::FinishUpload { .. } => "blob.finish",
            Self::OpenRead { .. } => "blob.openRead",
            Self::Read { .. } => "blob.read",
            Self::CloseRead { .. } => "blob.closeRead",
        }
    }
}

fn failure(error: BlobError) -> PluginFailure {
    match error {
        BlobError::Invalid => PluginFailure::new("invalid_argument", "Blob 参数无效"),
        BlobError::TooLarge => PluginFailure::new("storage_too_large", "Blob 内容超出大小限制"),
        BlobError::Full => PluginFailure::new("storage_full", "插件 Blob 存储空间不足"),
        BlobError::RevisionConflict => {
            PluginFailure::new("blob_revision_conflict", "Blob 内容已更新，请重新读取")
        }
        BlobError::NotFound => PluginFailure::new("not_found", "Blob 对象或上传不存在"),
        BlobError::Unavailable => {
            PluginFailure::new("storage_unavailable", "Plugin Blob 存储位置不可用")
        }
        BlobError::Migrating => {
            PluginFailure::new("storage_migrating", "Plugin Blob 存储正在迁移，请稍后重试")
        }
        BlobError::InsufficientSpace {
            required,
            available,
        } => PluginFailure::new(
            "storage_insufficient_space",
            format!("迁移目标空间不足：需要 {required} 字节，可用 {available} 字节"),
        ),
        BlobError::Unsupported => {
            PluginFailure::new("storage_unsupported", "当前平台不支持 Plugin Blob 根迁移")
        }
        BlobError::IdentityMismatch => PluginFailure::new(
            "permission_denied",
            "此插件 ID 的 Blob 数据属于其他发布者，请在设置中清理后再使用",
        ),
        BlobError::Io(_) | BlobError::Database(_) => {
            PluginFailure::new("internal", "Blob 存储暂时不可用")
        }
    }
}

#[cfg(test)]
#[test]
fn blob_wire_distinguishes_missing_null_and_revision() {
    let parse = |v| serde_json::from_value::<BlobOperation>(v).unwrap();
    let mut put = json!({"kind":"put","key":"art","bytes":"","contentType":"image/png"});
    assert!(
        matches!(parse(put.clone()), BlobOperation::Put { expected: None, content_type:Some(t), .. } if t == "image/png")
    );
    put["expected"] = Value::Null;
    assert!(matches!(
        parse(put),
        BlobOperation::Put {
            expected: Some(None),
            ..
        }
    ));
    let upload = parse(json!({"kind":"createUpload","key":"art","sizeHint":32,"expected":null}));
    assert!(matches!(
        upload,
        BlobOperation::CreateUpload {
            size_hint: Some(32),
            expected: Some(None),
            ..
        }
    ));
    assert!(
        matches!(parse(json!({"kind":"writeUpload","uploadId":"u","offset":0,"bytes":""})), BlobOperation::WriteUpload {upload_id, ..} if upload_id=="u")
    );
    let read = parse(json!({"kind":"read","readId":"r","offset":0}));
    assert!(matches!(read, BlobOperation::Read {read_id, length:None, ..} if read_id=="r"));
    for value in [Value::Null, json!("v1")] {
        let op = parse(json!({"kind":"delete","key":"art","expected":value}));
        assert!(
            matches!(op, BlobOperation::Delete { expected:Some(ref e), .. } if e.as_deref()==value.as_str())
        );
    }
}

#[cfg(test)]
#[test]
fn blob_delete_reports_only_actual_removals_to_the_host() {
    let root = std::env::temp_dir().join(format!("bilimusic-blob-ipc-{}", uuid::Uuid::new_v4()));
    let storage = BlobStorage::at(&root);
    storage.initialize().unwrap();
    let apply = |input| {
        run(
            &storage,
            "test.blob",
            None,
            serde_json::from_value(input).unwrap(),
        )
        .unwrap()
    };
    apply(json!({"kind":"put","key":"art","bytes":"AQ=="}));
    let delete = json!({"kind":"delete","key":"art"});
    assert_eq!(apply(delete.clone()), Value::Bool(true));
    assert_eq!(apply(delete), Value::Bool(false));
    std::fs::remove_dir_all(&root).unwrap();
}

#[cfg(test)]
#[test]
fn blob_ipc_denies_data_recorded_under_another_publisher() {
    let root = std::env::temp_dir().join(format!("bilimusic-blob-ipc-{}", uuid::Uuid::new_v4()));
    let storage = BlobStorage::at(&root);
    storage.initialize().unwrap();
    let alice = BlobIdentity {
        publisher: "alice".into(),
        key_id: Some("catalog-key".into()),
    };
    let bob = BlobIdentity {
        publisher: "bob".into(),
        key_id: Some("catalog-key".into()),
    };
    let apply = |identity, input| {
        run(
            &storage,
            "test.blob",
            identity,
            serde_json::from_value(input).unwrap(),
        )
    };
    apply(
        Some(&alice),
        json!({"kind":"put","key":"art","bytes":"AQ=="}),
    )
    .unwrap();
    let denied = apply(Some(&bob), json!({"kind":"get","key":"art","offset":0})).unwrap_err();
    assert_eq!(denied.code, "permission_denied");
    // The owner and the settings surface still see the object.
    assert_eq!(
        apply(Some(&alice), json!({"kind":"stat","key":"art"})).unwrap()["sizeBytes"],
        json!(1)
    );
    assert_eq!(storage.usage("test.blob").unwrap().object_count, 1);
    std::fs::remove_dir_all(&root).unwrap();
}

fn permission_denied() -> PluginFailure {
    PluginFailure::new("permission_denied", "插件未获授 Blob 存储权限")
}

fn run(
    storage: &BlobStorage,
    plugin: &str,
    identity: Option<&BlobIdentity>,
    operation: BlobOperation,
) -> Result<Value, PluginFailure> {
    // Retained data recorded under another publisher stays on disk for the
    // settings page, but this instance may not read or overwrite it. A
    // mutation also claims legacy rows that predate publisher isolation.
    let mutating = matches!(
        &operation,
        BlobOperation::Put { .. }
            | BlobOperation::Delete { .. }
            | BlobOperation::CreateUpload { .. }
            | BlobOperation::WriteUpload { .. }
            | BlobOperation::FinishUpload { .. }
    );
    if mutating {
        storage.mount_for_write(plugin, identity).map_err(failure)?;
    } else {
        storage.mount(plugin, identity).map_err(failure)?;
    }
    let publisher = identity.map(|identity| identity.publisher.as_str());
    let key_id = identity.and_then(|identity| identity.key_id.as_deref());
    match operation {
        BlobOperation::Put {
            key,
            bytes,
            content_type,
            cache,
            expected,
        } => {
            let bytes = STANDARD
                .decode(bytes.as_bytes())
                .map_err(|_| failure(BlobError::Invalid))?;
            if bytes.len() > MAX_PUT_BYTES {
                return Err(failure(BlobError::TooLarge));
            }
            let expected = expected.as_ref().map(|value| value.as_deref());
            let meta = storage
                .put(
                    plugin,
                    publisher,
                    key_id,
                    BlobWrite {
                        key: &key,
                        bytes: &bytes,
                        content_type: content_type.as_deref(),
                        expected,
                        cache: cache.unwrap_or(false),
                    },
                )
                .map_err(failure)?;
            serde_json::to_value(meta).map_err(|_| failure(BlobError::Invalid))
        }
        BlobOperation::Get {
            key,
            offset,
            length,
        } => {
            let bytes = storage
                .get(plugin, &key, offset.unwrap_or(0), length)
                .map_err(failure)?;
            Ok(bytes.map_or(
                Value::Null,
                |bytes| json!({"$bytes": STANDARD.encode(bytes)}),
            ))
        }
        BlobOperation::Stat { key } => {
            let meta = storage.stat(plugin, &key).map_err(failure)?;
            serde_json::to_value(meta).map_err(|_| failure(BlobError::Invalid))
        }
        BlobOperation::List {
            prefix,
            cursor,
            limit,
        } => {
            let page = storage
                .list(
                    plugin,
                    prefix.as_deref().unwrap_or(""),
                    cursor.as_deref(),
                    limit,
                )
                .map_err(failure)?;
            serde_json::to_value(page).map_err(|_| failure(BlobError::Invalid))
        }
        BlobOperation::Delete { key, expected } => {
            let expected = expected.as_ref().map(|value| value.as_deref());
            // Only the host needs to distinguish an actual removal from a no-op.
            storage
                .delete(plugin, &key, expected)
                .map(Value::Bool)
                .map_err(failure)
        }
        BlobOperation::Usage => {
            let usage = storage.usage(plugin).map_err(failure)?;
            serde_json::to_value(usage).map_err(|_| failure(BlobError::Invalid))
        }
        BlobOperation::CreateUpload {
            key,
            size_hint,
            content_type,
            cache,
            expected,
        } => {
            let expected = expected.as_ref().map(|value| value.as_deref());
            let upload = storage
                .create_upload(
                    plugin,
                    BlobUploadRequest {
                        key: &key,
                        size_hint,
                        content_type: content_type.as_deref(),
                        expected,
                        cache: cache.unwrap_or(false),
                    },
                )
                .map_err(failure)?;
            serde_json::to_value(upload).map_err(|_| failure(BlobError::Invalid))
        }
        BlobOperation::WriteUpload {
            upload_id,
            offset,
            bytes,
        } => {
            let bytes = STANDARD
                .decode(bytes.as_bytes())
                .map_err(|_| failure(BlobError::Invalid))?;
            if bytes.len() > MAX_PUT_BYTES {
                return Err(failure(BlobError::TooLarge));
            }
            let offset = storage
                .write_upload(plugin, &upload_id, offset, &bytes)
                .map_err(failure)?;
            Ok(json!({"offset": offset}))
        }
        BlobOperation::FinishUpload { upload_id } => {
            let meta = storage
                .finish_upload(plugin, publisher, key_id, &upload_id)
                .map_err(failure)?;
            serde_json::to_value(meta).map_err(|_| failure(BlobError::Invalid))
        }
        BlobOperation::OpenRead { key } => {
            let lease = storage.open_read(plugin, &key).map_err(failure)?;
            serde_json::to_value(lease).map_err(|_| failure(BlobError::Invalid))
        }
        BlobOperation::Read {
            read_id,
            offset,
            length,
        } => {
            let bytes = storage
                .read_lease(plugin, &read_id, offset, length)
                .map_err(failure)?;
            Ok(json!({"$bytes": STANDARD.encode(bytes)}))
        }
        BlobOperation::CloseRead { read_id } => {
            storage.close_read(plugin, &read_id).map_err(failure)?;
            Ok(Value::Null)
        }
    }
}

/// Host-side quota view for the settings surface. Plugins reach their own
/// usage through `sdk.blob.usage`; this command stays on the app window.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_quota(
    window: WebviewWindow,
    id: String,
) -> Result<BlobUsage, PluginFailure> {
    main_window(&window)?;
    if !valid_plugin_id(&id) {
        return Err(failure(BlobError::Invalid));
    }
    window
        .state::<Blobs>()
        .storage()?
        .usage(&id)
        .map_err(failure)
}

/// Stores the quota tier a user granted. `limit_bytes` is a byte count; the
/// settings entry offers the documented tiers. Plugins cannot call this.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_grant(
    window: WebviewWindow,
    id: String,
    limit_bytes: u64,
) -> Result<BlobUsage, PluginFailure> {
    main_window(&window)?;
    if !valid_plugin_id(&id) {
        return Err(failure(BlobError::Invalid));
    }
    window
        .state::<Blobs>()
        .storage()?
        .set_quota(&id, limit_bytes)
        .map_err(failure)
}

/// Lists the plugins that currently store Blob objects. The settings page
/// retains diagnostic access after cleanup. Reading never initializes the store.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_overview(
    window: WebviewWindow,
) -> Result<BlobSettingsOverview, PluginFailure> {
    main_window(&window)?;
    window.state::<Blobs>().overview()
}

/// Sanitized Blob diagnostics for support reports: aggregate usage, root
/// state without paths, and the recent management audit. It never creates the
/// store.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_diagnostics(
    window: WebviewWindow,
) -> Result<BlobDiagnostics, PluginFailure> {
    main_window(&window)?;
    window.state::<Blobs>().diagnostics()
}

/// Deletes one plugin's objects, unfinished uploads and GC records while
/// keeping the quota the user granted. The settings page confirms the
/// consequences before calling it; plugins rebuild what they still need.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_clear(
    window: WebviewWindow,
    id: String,
) -> Result<BlobUsage, PluginFailure> {
    main_window(&window)?;
    if !valid_plugin_id(&id) {
        return Err(failure(BlobError::Invalid));
    }
    window
        .state::<Blobs>()
        .storage()?
        .clear(&id)
        .map_err(failure)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob(
    window: WebviewWindow,
    request: String,
    operation: BlobOperation,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let host = window.state::<PluginHost>();
    let blobs = window.state::<Blobs>();
    let method = operation.method();
    let owner = host.pending_owner(&request, method)?;
    let (_, grants) = owner.storage_identity();
    if !grants.iter().any(|grant| grant.name == "storage.blob") {
        return Err(permission_denied());
    }
    let plugin = owner.id.clone();
    let storage = blobs.storage()?;
    run(&storage, &plugin, owner.blob_identity(), operation)
}

/// Current Blob location for the settings page. Reading does not initialize
/// the store, so an installation that never used Blob still shows nothing.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_location(window: WebviewWindow) -> Result<BlobLocation, PluginFailure> {
    main_window(&window)?;
    Ok(window.state::<Blobs>().location())
}

/// Opens the native folder picker and validates the chosen folder. Returns
/// `null` when the user cancels. The folder stays in the host window; plugins
/// only ever see their key namespace.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_pick_target(
    window: WebviewWindow,
) -> Result<Option<BlobMigrationTarget>, PluginFailure> {
    main_window(&window)?;
    let blobs = window.state::<Blobs>();
    blobs.pick_target(&window).await
}

/// Copies and verifies the chunk tree, then switches the root. The old tree
/// stays until `plugin_blob_delete_previous_root`.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_migrate(
    window: WebviewWindow,
    token: String,
) -> Result<BlobMigrationReport, PluginFailure> {
    main_window(&window)?;
    let blobs = window.state::<Blobs>();
    blobs.migrate(&token).await
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_delete_previous_root(
    window: WebviewWindow,
) -> Result<BlobLocation, PluginFailure> {
    main_window(&window)?;
    window.state::<Blobs>().delete_previous_root()
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_blob_reset_root(window: WebviewWindow) -> Result<BlobLocation, PluginFailure> {
    main_window(&window)?;
    window.state::<Blobs>().reset_root()
}
