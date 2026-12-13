use super::error::CommandError;
use crate::infrastructure::plugins::{MarketStats, PluginError, PluginRegistry, Rated, Snapshot};
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
use tauri::Manager;
use tauri::{AppHandle, State};

pub(super) async fn detect_plugin_web_view(app: &AppHandle, registry: &PluginRegistry) {
    registry
        .detect_web_view(async {
            let window = app.get_webview_window("main")?;
            super::diagnostics::diagnostic_environment(window.as_ref().clone())
                .await
                .webview_version
        })
        .await;
}

impl From<PluginError> for CommandError {
    fn from(error: PluginError) -> Self {
        let (code, retryable) = match error {
            PluginError::Unavailable => ("plugin_market_unavailable", true),
            PluginError::Expired => ("plugin_catalog_expired", true),
            PluginError::Unconfigured => ("plugin_market_unconfigured", false),
            PluginError::Incompatible => ("plugin_incompatible", false),
            PluginError::Revoked => ("plugin_revoked", false),
            PluginError::AlreadyInstalled => ("plugin_already_installed", false),
            PluginError::InvalidPackage => ("plugin_package_invalid", true),
            PluginError::NotInstalled => ("plugin_not_installed", false),
            PluginError::Storage => ("plugin_storage_error", true),
            PluginError::InvalidRating => ("plugin_invalid_rating", false),
            PluginError::RatingUnavailable => ("plugin_rating_unavailable", true),
            PluginError::PermissionRequired => ("plugin_permission_required", false),
            PluginError::Preparation => ("plugin_preparation_failed", false),
            PluginError::StaleContext | PluginError::StorageConflict => {
                ("plugin_context_changed", true)
            }
            PluginError::StorageQuota => ("plugin_storage_quota", false),
            PluginError::DependencyConflict(_) => ("plugin_dependency_conflict", false),
            PluginError::DependencyInUse(_) => ("plugin_dependency_in_use", false),
            PluginError::DependencyPlanRequired => ("plugin_dependency_plan_required", false),
            PluginError::StorageInput => ("plugin_storage_input", false),
        };
        Self::new(code, error.to_string(), retryable)
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_snapshot(
    app: AppHandle,
    registry: State<'_, PluginRegistry>,
) -> Result<Snapshot, CommandError> {
    detect_plugin_web_view(&app, &registry).await;
    Ok(registry.snapshot().await)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_market_refresh(
    app: AppHandle,
    registry: State<'_, PluginRegistry>,
) -> Result<Snapshot, CommandError> {
    detect_plugin_web_view(&app, &registry).await;
    Ok(registry.refresh().await?)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_market_stats(
    registry: State<'_, PluginRegistry>,
) -> Result<MarketStats, CommandError> {
    Ok(registry.market_stats().await)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_market_display(
    registry: State<'_, PluginRegistry>,
) -> Result<Option<serde_json::Value>, CommandError> {
    Ok(registry.market_display_index().await)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_reset_theme(
    registry: State<'_, PluginRegistry>,
) -> Result<Snapshot, CommandError> {
    Ok(registry.reset_plugin_theme().await?)
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_select_icon_theme(
    window: tauri::WebviewWindow,
    registry: State<'_, PluginRegistry>,
    selection: Option<crate::infrastructure::plugins::IconThemeSelection>,
) -> Result<Snapshot, CommandError> {
    check_main(&window)?;
    if selection.is_some() {
        let host = window.state::<super::plugin_platform::PluginHost>();
        if host.safe_mode(window.app_handle()).unwrap_or(true) {
            return Err(CommandError::new(
                "plugin_safe_mode",
                "请先退出插件安全模式再切换图标风格",
                false,
            ));
        }
        detect_plugin_web_view(window.app_handle(), &registry).await;
    }
    Ok(registry.select_icon_theme(selection).await?)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_rate(
    registry: State<'_, PluginRegistry>,
    id: String,
    score: u8,
) -> Result<Rated, CommandError> {
    Ok(registry.rate(&id, score).await?)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_set_enabled(
    app: AppHandle,
    registry: State<'_, PluginRegistry>,
    id: String,
    enabled: bool,
) -> Result<Snapshot, CommandError> {
    if enabled {
        detect_plugin_web_view(&app, &registry).await;
    }
    Ok(registry.set_enabled(&id, enabled).await?)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_uninstall(
    registry: State<'_, PluginRegistry>,
    id: String,
    retain_private: Option<bool>,
) -> Result<Snapshot, CommandError> {
    match retain_private {
        Some(retain) => Ok(registry.uninstall_with_data(&id, retain).await?),
        None => Ok(registry.uninstall(&id).await?),
    }
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_executable_install(
    window: tauri::WebviewWindow,
    registry: State<'_, PluginRegistry>,
    id: String,
    version: semver::Version,
    grants: Vec<crate::infrastructure::plugins::Grant>,
    legacy_storage: Option<crate::infrastructure::plugins::LegacyStorage>,
) -> Result<Snapshot, CommandError> {
    check_main(&window)?;
    let host = window.state::<super::plugin_platform::PluginHost>();
    let database = window.state::<crate::infrastructure::database::Database>();
    detect_plugin_web_view(window.app_handle(), &registry).await;
    host.monitor_publication(window.app_handle());
    let generation = host.generation();
    if host.safe_mode(window.app_handle()).unwrap_or(true) {
        return Err(CommandError::new(
            "plugin_safe_mode",
            "请先退出插件安全模式再安装或更新",
            false,
        ));
    }
    let (session, partition) = super::plugin_storage::current_storage_account(&database)?;
    Ok(registry
        .install_executable_prepared(
            &id,
            version,
            grants,
            legacy_storage.unwrap_or_default(),
            |candidate, previous, storage| {
                let mut changes = generation.clone();
                let account = partition.clone();
                async move {
                    tokio::select! {
                        biased;
                        _ = changes.changed() => Err(PluginError::StaleContext),
                        prepared = crate::plugin_runtime::prepare_candidate(candidate, previous, storage, Some(account)) => prepared,
                    }
                }
            },
            || {
                if generation.has_changed().unwrap_or(true) {
                    return Err(PluginError::StaleContext);
                }
                super::plugin_storage::lock_storage_account(&database, &session)
            },
        )
        .await?)
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_install_plan(
    window: tauri::WebviewWindow,
    registry: State<'_, PluginRegistry>,
    database: State<'_, crate::infrastructure::database::Database>,
    target: String,
    version: semver::Version,
    omitted: std::collections::BTreeSet<String>,
) -> Result<crate::infrastructure::plugins::InstallPlan, CommandError> {
    check_main(&window)?;
    detect_plugin_web_view(window.app_handle(), &registry).await;
    let (account, _) = super::plugin_storage::current_storage_account(&database)?;
    Ok(registry
        .preview_install_plan(&target, &version, &omitted, &account, || {
            super::plugin_storage::lock_storage_account(&database, &account)
        })
        .await?)
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_apply_install_plan(
    window: tauri::WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, super::plugin_platform::PluginHost>,
    database: State<'_, crate::infrastructure::database::Database>,
    consent: crate::infrastructure::plugins::PlanConsent,
) -> Result<Snapshot, CommandError> {
    check_main(&window)?;
    detect_plugin_web_view(window.app_handle(), &registry).await;
    host.monitor_publication(window.app_handle());
    let generation = host.generation();
    if host.safe_mode(window.app_handle()).unwrap_or(true) {
        return Err(CommandError::new(
            "plugin_safe_mode",
            "请先退出插件安全模式再安装或更新",
            false,
        ));
    }
    let (session, partition) = super::plugin_storage::current_storage_account(&database)?;
    Ok(registry.apply_install_plan(consent, &session, |candidate, previous, storage| {
        let mut changes = generation.clone();
        let account = partition.clone();
        async move {
            tokio::select! {
                biased;
                _ = changes.changed() => Err(PluginError::StaleContext),
                prepared = crate::plugin_runtime::prepare_candidate(candidate, previous, storage, Some(account)) => prepared,
            }
        }
    }, || {
        if generation.has_changed().unwrap_or(true) {
            return Err(PluginError::StaleContext);
        }
        super::plugin_storage::lock_storage_account(&database, &session)
    }).await?)
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_executable_grant(
    window: tauri::WebviewWindow,
    registry: State<'_, PluginRegistry>,
    id: String,
    grant: crate::infrastructure::plugins::Grant,
) -> Result<Snapshot, CommandError> {
    check_main(&window)?;
    detect_plugin_web_view(window.app_handle(), &registry).await;
    Ok(registry.grant_executable_permission(&id, grant).await?)
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_executable_revoke(
    window: tauri::WebviewWindow,
    registry: State<'_, PluginRegistry>,
    id: String,
    name: String,
) -> Result<Snapshot, CommandError> {
    check_main(&window)?;
    Ok(registry.revoke_executable_permission(&id, &name).await?)
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_executable_rollback(
    window: tauri::WebviewWindow,
    registry: State<'_, PluginRegistry>,
    database: State<'_, crate::infrastructure::database::Database>,
    id: String,
    revision: String,
) -> Result<Snapshot, CommandError> {
    check_main(&window)?;
    use super::plugin_storage::{current_storage_account, lock_storage_account};
    detect_plugin_web_view(window.app_handle(), &registry).await;
    let (account, _) = current_storage_account(&database)?;
    Ok(registry
        .rollback_executable_checked(&id, Some((&revision, &account)), || {
            lock_storage_account(&database, &account)
        })
        .await?)
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn plugin_executable_rollback_preview(
    window: tauri::WebviewWindow,
    registry: State<'_, PluginRegistry>,
    database: State<'_, crate::infrastructure::database::Database>,
    id: String,
) -> Result<crate::infrastructure::plugins::RollbackPreview, CommandError> {
    check_main(&window)?;
    use super::plugin_storage::{current_storage_account, lock_storage_account};
    let (account, partition) = current_storage_account(&database)?;
    Ok(registry
        .preview_executable_rollback(&id, &account, &partition, || {
            lock_storage_account(&database, &account)
        })
        .await?)
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
fn check_main(window: &tauri::WebviewWindow) -> Result<(), CommandError> {
    if window.label() != "main" {
        return Err(CommandError::new(
            "plugin_permission_required",
            "此操作需要 BiliMusic 主窗口",
            false,
        ));
    }
    Ok(())
}
