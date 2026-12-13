//! Portable user data for the active profile. Cloud transport and device storage
//! have separate lifecycles and are outside the backup format.
mod files;
mod library;
#[cfg(test)]
mod tests;

use super::SyncState;
use crate::infrastructure::database::{Database, account_session};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tauri::State;

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "lowercase")]
enum Scope {
    Account,
    Guest,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum ImportMode {
    Merge,
    Overwrite,
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    safety_snapshot_path: String,
}

fn profile(db: &Database) -> Result<String, String> {
    match std::fs::read_to_string(db.1.join("active-profile")) {
        Ok(uid) if uid.bytes().all(|b| b.is_ascii_digit()) => Ok(uid),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        _ => Err("无法确认当前资料库".into()),
    }
}

fn scope(uid: &str) -> Scope {
    if uid.is_empty() {
        Scope::Guest
    } else {
        Scope::Account
    }
}

fn build(db: &Database, expected_epoch: &str) -> Result<files::Bundle, String> {
    let c = db.0.lock().map_err(|_| "数据库正忙")?;
    if account_session(&c).map_err(|_| "无法确认当前账号")? != expected_epoch {
        return Err("账号已切换，请重新选择文件夹".into());
    }
    let uid = profile(db)?;
    let tx = c.unchecked_transaction().map_err(|_| "无法读取本机资料")?;
    let data = library::capture(&tx, &db.1, &uid)?;
    let bundle = files::build(&tx, scope(&uid), &data)?;
    tx.commit().map_err(|_| "无法读取本机资料")?;
    Ok(bundle)
}

fn restore(
    db: &Database,
    data: library::Library,
    mode: ImportMode,
    expected_epoch: &str,
) -> Result<ImportResult, String> {
    let mut c = db.0.lock().map_err(|_| "数据库正忙")?;
    if account_session(&c).map_err(|_| "无法确认当前账号")? != expected_epoch {
        return Err("账号已切换，请重新选择备份文件夹".into());
    }
    let uid = profile(db)?;
    let tx = c
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| "数据库正忙，请稍后重试")?;
    let snapshot = files::build(&tx, scope(&uid), &library::capture(&tx, &db.1, &uid)?)?;
    let saved =
        files::write_bundle(&db.1, &snapshot).map_err(|_| "无法保存安全快照，导入已取消")?;
    library::apply(&tx, &db.1, &uid, data, mode)
        .and_then(|_| tx.commit().map_err(|_| "无法提交资料".into()))
        .map_err(|error| {
            format!(
                "导入失败，资料已回滚。{error}。安全快照位于 {}",
                saved.display()
            )
        })?;
    Ok(ImportResult {
        safety_snapshot_path: saved.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_data_build_bundle(
    database: State<'_, Database>,
    expected_epoch: String,
) -> Result<files::Bundle, String> {
    build(&database, &expected_epoch)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_data_export_to_directory(
    database: State<'_, Database>,
    directory: String,
    expected_epoch: String,
) -> Result<String, String> {
    let bundle = build(&database, &expected_epoch)?;
    files::write_bundle(Path::new(&directory), &bundle)
        .map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_data_preview_import_directory(directory: String) -> Result<files::Preview, String> {
    let (manifest, backup) = files::read_directory(Path::new(&directory))?;
    local_data_preview_import_payload(manifest, backup)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn local_data_preview_import_payload(
    manifest_json: String,
    backup_json: String,
) -> Result<files::Preview, String> {
    files::parse(&manifest_json, &backup_json).map(|(manifest, _)| files::Preview::from(manifest))
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_data_import_directory(
    database: State<'_, Database>,
    state: State<'_, SyncState>,
    directory: String,
    mode: ImportMode,
    expected_epoch: String,
    expected_sha256: String,
) -> Result<ImportResult, String> {
    let (manifest, backup) = files::read_directory(Path::new(&directory))?;
    local_data_import_payload(
        database,
        state,
        manifest,
        backup,
        mode,
        expected_epoch,
        expected_sha256,
    )
    .await
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn local_data_import_payload(
    database: State<'_, Database>,
    state: State<'_, SyncState>,
    manifest_json: String,
    backup_json: String,
    mode: ImportMode,
    expected_epoch: String,
    expected_sha256: String,
) -> Result<ImportResult, String> {
    let (manifest, data) = files::parse(&manifest_json, &backup_json)?;
    if manifest.backup_sha256 != expected_sha256 {
        return Err("备份文件已变更，请重新预览".into());
    }
    let _gate = state.gate.lock().await;
    let _statistics = state.statistics_gate.lock().await;
    restore(&database, data, mode, &expected_epoch)
}
