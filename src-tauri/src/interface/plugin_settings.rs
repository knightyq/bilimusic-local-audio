use super::{
    plugin_platform::{PluginHost, main_window},
    plugin_storage::{current_storage_account, lock_storage_account, storage_failure},
};
use crate::{
    infrastructure::{
        database::Database,
        plugins::{Configuration, PluginError, PluginRegistry, SettingsSnapshot, SettingsUpdate},
    },
    plugin_runtime::PluginFailure,
};
use std::sync::atomic::Ordering;
use tauri::{State, WebviewWindow};

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_settings(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    database: State<'_, Database>,
    plugin: String,
    request: Option<String>,
    update: Option<SettingsUpdate>,
) -> Result<SettingsSnapshot, PluginFailure> {
    main_window(&window)?;
    let method = if update.is_some() {
        "settings.update"
    } else {
        "settings.read"
    };
    let owner = request
        .as_deref()
        .map(|id| host.pending_owner(id, method))
        .transpose()?;
    let (account, partition) = current_storage_account(&database).map_err(storage_failure)?;
    let package = registry
        .active_executable(&plugin)
        .await
        .ok_or_else(|| storage_failure(PluginError::StaleContext))?;
    if owner.as_ref().is_some_and(|owner| {
        owner.id != plugin
            || owner.account() != account
            || owner.storage_identity() != (package.digest.as_str(), package.grants.as_slice())
    }) {
        return Err(storage_failure(PluginError::StaleContext));
    }
    let config = package
        .manifest
        .contributes
        .get("configuration")
        .ok_or_else(|| PluginFailure::new("not_found", "插件未声明设置"))?;
    let config = Configuration::parse(config).map_err(storage_failure)?;
    registry
        .access_private(
            &plugin,
            &package.digest,
            &package.grants,
            || {
                let guard = lock_storage_account(&database, &account)?;
                if let Some(owner) = &owner
                    && (!owner.active.load(Ordering::Acquire)
                        || request
                            .as_deref()
                            .is_none_or(|id| host.pending_owner(id, method).is_err()))
                {
                    return Err(PluginError::StaleContext);
                }
                Ok(guard)
            },
            |storage| match update {
                Some(update) => {
                    storage
                        .settings
                        .update(&config, &partition, &account, &package.digest, update)
                }
                None => Ok(storage
                    .settings
                    .read(&config, &partition, &account, &package.digest)),
            },
        )
        .await
        .map_err(storage_failure)
}
