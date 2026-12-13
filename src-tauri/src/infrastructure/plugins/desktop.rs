use super::executable_package::{
    DesktopCatalog, DesktopEntry, DesktopRelease, ExecutableManifest, ExecutablePlugin, Grant,
    PermissionRequest, verify_executable,
};
use super::icon_themes::IconThemeSelection;
use super::private_storage::{LegacyStorage, PrivateStorage};
use super::schema::{self, Platform};
use super::service::{ServiceDescriptor, ServiceRoute};
use super::{
    PluginError, PluginRegistry, STATE_LIMIT, Snapshot, read_json, read_limited, time_now,
    write_atomic,
};
use semver::Version;
use std::time::Instant;

const VALIDATION_RULES: u32 = 1;
const CACHE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default)]
pub(super) struct VerifiedPackages {
    enabled: Option<bool>,
    entries: Vec<VerifiedEntry>,
}

struct VerifiedEntry {
    epoch: u64,
    rules: u32,
    release: DesktopRelease,
    plugin: ExecutablePlugin,
    read_started: Instant,
    bytes: usize,
}

impl PluginRegistry {
    pub(crate) fn clear_verified_packages(&self) {
        if let Ok(mut cache) = self.verified_packages.lock() {
            cache.entries.clear();
        }
    }

    pub(crate) fn page_acceleration(&self, setting: Option<bool>) -> Result<bool, PluginError> {
        let mut cache = self
            .verified_packages
            .lock()
            .map_err(|_| PluginError::Storage)?;
        let path = self.path.join("disable-page-acceleration");
        if let Some(enabled) = setting {
            if enabled {
                match fs::remove_file(&path) {
                    Ok(()) => (),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                    Err(_) => return Err(PluginError::Storage),
                }
            } else {
                write_atomic(&path, b"1").map_err(|_| PluginError::Storage)?;
                cache.entries.clear();
            }
            cache.enabled = Some(enabled);
        }
        Ok(*cache
            .enabled
            .get_or_insert_with(|| !path.try_exists().unwrap_or(true)))
    }

    // Callers hold operations and have just rechecked the signed catalog and
    // pointer. Only immutable package contents can be shared across requests.
    fn verified_active(
        &self,
        id: &str,
        pointer: &ExecutablePointer,
        release: &DesktopRelease,
        requested: Instant,
    ) -> Option<ExecutablePlugin> {
        if release.sha256 != pointer.digest {
            return None;
        }
        if !self.page_acceleration(None).ok()? {
            return self.load_published_package(id, pointer, release).ok();
        }
        let epoch = self.executable_epoch_stamp();
        let mut cache = self.verified_packages.lock().ok()?;
        let index = cache.entries.iter().position(|e| {
            e.epoch == epoch
                && e.rules == VALIDATION_RULES
                && e.plugin.manifest.id == id
                && e.release == *release
        });
        let read_started = Instant::now();
        let path = self.desktop_blob(&pointer.digest).ok()?;
        if let Some(index) = index {
            let mut hit = cache.entries.remove(index);
            // An overlapping request queued before this read can use it.
            // Reopens rehash even if the file size and modification time match.
            if requested >= hit.read_started {
                let bytes = read_limited(&path, release.size)?;
                if bytes.len() != release.size || schema::sha256(&bytes) != pointer.digest {
                    return None;
                }
                hit.read_started = read_started;
            }
            let result = hit.plugin.clone();
            cache.entries.push(hit);
            return Some(result);
        }
        let plugin = self.load_published_package(id, pointer, release).ok()?;
        let bytes = plugin.resource_bytes() + release.size;
        if cache.enabled == Some(true) && bytes <= CACHE_BYTES {
            while cache.entries.len() >= 8
                || cache.entries.iter().map(|e| e.bytes).sum::<usize>() + bytes > CACHE_BYTES
            {
                cache.entries.remove(0);
            }
            cache.entries.push(VerifiedEntry {
                epoch,
                rules: VALIDATION_RULES,
                release: release.clone(),
                plugin: plugin.clone(),
                read_started,
                bytes,
            });
        }
        Some(plugin)
    }
}
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, fs, io, path::PathBuf};

#[path = "install_plan.rs"]
mod install_plan;
pub use install_plan::{InstallPlan, PlanConsent};

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RollbackPreview {
    revision: String,
    version: String,
    settings_keys: Vec<String>,
    other_accounts: usize,
}

fn rollback_revision(
    installed: &InstalledExecutable,
    account: &str,
) -> Result<String, PluginError> {
    let data = serde_json::to_vec(&(installed, account)).map_err(|_| PluginError::Storage)?;
    Ok(schema::sha256(&data))
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct DesktopState {
    plugins: BTreeMap<String, InstalledExecutable>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    detached: BTreeMap<String, DetachedStorage>,
    #[serde(
        default,
        rename = "selectedIconTheme",
        skip_serializing_if = "Option::is_none"
    )]
    selected_icon_theme: Option<IconThemeSelection>,
}

impl DesktopState {
    fn storage_digest(&self, id: &str) -> Option<&String> {
        self.plugins
            .get(id)
            .and_then(|old| old.active.storage.as_ref())
            .or_else(|| self.detached.get(id).map(DetachedStorage::digest))
    }

    fn references_storage(&self, digest: &str) -> bool {
        self.detached.values().any(|value| value.digest() == digest)
            || self.plugins.values().any(|installed| {
                installed.active.storage.as_deref() == Some(digest)
                    || installed
                        .previous
                        .as_ref()
                        .is_some_and(|old| old.storage.as_deref() == Some(digest))
            })
    }
}

fn icon_theme_id(
    manifest: &ExecutableManifest,
    current: Option<&IconThemeSelection>,
) -> Option<String> {
    let choices = manifest.contributes.get("iconThemes")?.as_array()?;
    let preferred = current.filter(|choice| choice.plugin == manifest.id);
    let choice = preferred
        .and_then(|choice| {
            choices
                .iter()
                .find(|row| row.get("id").and_then(Value::as_str) == Some(choice.id.as_str()))
        })
        .or_else(|| choices.first())?;
    Some(choice.get("id")?.as_str()?.to_owned())
}

fn clear_icon_theme(state: &mut DesktopState, id: &str) {
    if state
        .selected_icon_theme
        .as_ref()
        .is_some_and(|selection| selection.plugin == id)
    {
        state.selected_icon_theme = None;
    }
}

struct CandidatePackage<'a> {
    release: &'a DesktopRelease,
    package: &'a ExecutablePlugin,
    bytes: &'a [u8],
}

struct StagedCandidate {
    id: String,
    version: Version,
    digest: String,
    repairing: bool,
    active_pure_theme: bool,
    active_pure_icon_theme: Option<String>,
    discarded: Option<ExecutablePointer>,
    source: Option<String>,
    storage: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
enum DetachedStorage {
    Versioned { digest: String, version: Version },
    Legacy(String),
}

impl DetachedStorage {
    fn digest(&self) -> &String {
        match self {
            Self::Versioned { digest, .. } | Self::Legacy(digest) => digest,
        }
    }

    fn version(&self) -> Option<Version> {
        match self {
            Self::Versioned { version, .. } => Some(version.clone()),
            Self::Legacy(_) => None,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct InstalledExecutable {
    enabled: bool,
    active: ExecutablePointer,
    previous: Option<ExecutablePointer>,
    pinned: bool,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
struct ExecutablePointer {
    version: Version,
    digest: String,
    grants: Vec<Grant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    storage: Option<String>,
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub(super) struct InstalledExecutableView {
    id: String,
    version: Version,
    entry: Option<DesktopEntry>,
    manifest: Option<ExecutableManifest>,
    enabled: bool,
    trusted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    authority_issue: Option<&'static str>,
    compatible: bool,
    revoked: bool,
    grants: Vec<Grant>,
    pinned: bool,
    previous_version: Option<Version>,
}

impl PluginRegistry {
    pub(crate) fn desktop_authority_changes(&self) -> tokio::sync::watch::Receiver<()> {
        self.desktop_authority.subscribe()
    }

    pub(crate) fn recheck_desktop_authority(&self) {
        if self.desktop_authority.receiver_count() != 0 {
            self.desktop_authority.send_replace(());
        }
    }

    pub(crate) fn executable_epoch_stamp(&self) -> u64 {
        self.desktop_epoch_changes
            .load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn executable_catalog_expires_at(&self) -> Option<u64> {
        let expiry = self.cached_desktop_catalog()?.expires_at;
        (expiry > time_now()).then_some(expiry)
    }

    #[cfg(test)]
    pub(crate) fn executable_catalog_lease(&self) -> Option<std::time::Duration> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?;
        let expiry = std::time::Duration::from_secs(self.executable_catalog_expires_at()?);
        expiry
            .checked_sub(now)
            .filter(|remaining| !remaining.is_zero())
    }

    pub(crate) fn executable_release_authorized(
        &self,
        id: &str,
        version: &str,
        digest: &str,
    ) -> bool {
        let Ok(version) = Version::parse(version) else {
            return false;
        };
        self.cached_desktop_catalog()
            .and_then(|catalog| {
                self.trusted_release(&catalog, id, &version)
                    .ok()
                    .map(|release| release.sha256 == digest)
            })
            .unwrap_or(false)
    }
    pub(super) fn check_desktop_rating(&self, id: &str) -> Result<bool, PluginError> {
        let state = self.read_desktop_state()?;
        let Some(installed) = state.plugins.get(id) else {
            return Ok(false);
        };
        let catalog = self
            .cached_desktop_catalog()
            .ok_or(PluginError::Unavailable)?;
        self.load_executable(&catalog, id, &installed.active)?;
        Ok(true)
    }

    pub(super) fn snapshot_executables(
        &self,
        catalog: Option<&DesktopCatalog>,
    ) -> Vec<InstalledExecutableView> {
        let Ok(state) = self.read_desktop_state() else {
            return Vec::new();
        };
        let authority_issue = if catalog.is_none() {
            self.desktop_v4_issue()
        } else {
            None
        };
        state
            .plugins
            .iter()
            .map(|(id, installed)| {
                let entry = catalog.and_then(|catalog| find_entry(catalog, id)).cloned();
                let package = catalog
                    .and_then(|catalog| self.load_executable(catalog, id, &installed.active).ok());
                let dependencies_ready = catalog.is_some_and(|catalog| {
                    find_release(catalog, id, &installed.active.version).is_some_and(|release| {
                        self.required_dependencies_ready(catalog, &state, id, release)
                    })
                });
                let compatible = catalog
                    .and_then(|catalog| find_release(catalog, id, &installed.active.version))
                    .is_some_and(|release| {
                        release.compatible(
                            self.platform,
                            &self.version,
                            self.current_web_view_version(),
                        )
                    });
                let revoked =
                    catalog.is_some_and(|catalog| catalog.revoked(id, &installed.active.version));
                InstalledExecutableView {
                    id: id.clone(),
                    version: installed.active.version.clone(),
                    entry,
                    trusted: package.is_some(),
                    authority_issue: authority_issue.or_else(|| {
                        (installed.enabled && package.is_some() && !dependencies_ready)
                            .then_some("dependencyMissing")
                    }),
                    manifest: package.map(|plugin| plugin.manifest),
                    enabled: installed.enabled,
                    compatible,
                    revoked,
                    grants: installed.active.grants.clone(),
                    pinned: installed.pinned,
                    previous_version: installed
                        .previous
                        .as_ref()
                        .map(|previous| previous.version.clone()),
                }
            })
            .collect()
    }

    pub async fn active_executables(&self) -> Vec<ExecutablePlugin> {
        let requested = Instant::now();
        let _guard = self.operations.lock().await;
        let Some(catalog) = self.cached_desktop_catalog() else {
            return Vec::new();
        };
        let Ok(state) = self.read_desktop_state() else {
            return Vec::new();
        };
        state
            .plugins
            .iter()
            .filter_map(|(id, item)| self.load_active(&catalog, &state, id, item, requested))
            .collect()
    }

    pub async fn active_executable(&self, id: &str) -> Option<ExecutablePlugin> {
        let requested = Instant::now();
        let _guard = self.operations.lock().await;
        let catalog = self.cached_desktop_catalog()?;
        let state = self.read_desktop_state().ok()?;
        self.load_active(&catalog, &state, id, state.plugins.get(id)?, requested)
    }

    pub(crate) fn executable_revoked(&self, id: &str, version: &str) -> bool {
        let Ok(version) = Version::parse(version) else {
            return false;
        };
        self.cached_desktop_catalog()
            .is_some_and(|catalog| catalog.revoked(id, &version))
    }

    pub async fn is_active_executable(&self, id: &str, digest: &str, grants: &[Grant]) -> bool {
        self.lock_active_executable(id, digest, grants)
            .await
            .is_some()
    }

    pub async fn lock_active_executable(
        &self,
        id: &str,
        digest: &str,
        grants: &[Grant],
    ) -> Option<tokio::sync::MutexGuard<'_, ()>> {
        let guard = self.operations.lock().await;
        let catalog = self.cached_desktop_catalog()?;
        self.active_authority(&catalog, id)
            .filter(|(active_digest, effective)| active_digest == digest && effective == grants)
            .map(|_| guard)
    }

    pub async fn authorized_service(
        &self,
        plugin: &str,
        provider: &str,
    ) -> Option<ServiceDescriptor> {
        let _guard = self.operations.lock().await;
        let catalog = self.cached_desktop_catalog()?;
        self.check_service_grant(&catalog, plugin, "accounts.connect", "providers", provider)?;
        catalog
            .service_descriptors
            .into_iter()
            .find(|item| item.id == provider)
    }

    pub async fn authorized_service_route(
        &self,
        plugin: &str,
        route: &str,
    ) -> Option<(ServiceDescriptor, ServiceRoute)> {
        let _guard = self.operations.lock().await;
        let catalog = self.cached_desktop_catalog()?;
        let (provider, local_route) = route.rsplit_once('.')?;
        self.check_service_grant(&catalog, plugin, "accounts.request", "routes", route)?;
        let descriptor = catalog
            .service_descriptors
            .into_iter()
            .find(|item| item.id == provider)?;
        let endpoint = descriptor
            .routes
            .iter()
            .find(|item| item.id == local_route)?
            .clone();
        Some((descriptor, endpoint))
    }

    fn check_service_grant(
        &self,
        catalog: &DesktopCatalog,
        plugin: &str,
        permission: &str,
        field: &str,
        value: &str,
    ) -> Option<()> {
        if catalog.expires_at <= time_now() {
            return None;
        }
        let (_, grants) = self.active_authority(catalog, plugin)?;
        let grant = grants.iter().find(|grant| grant.name == permission)?;
        grant
            .scope
            .as_ref()?
            .get(field)?
            .as_array()?
            .iter()
            .any(|entry| entry.as_str() == Some(value))
            .then_some(())
    }

    fn active_authority(&self, catalog: &DesktopCatalog, id: &str) -> Option<(String, Vec<Grant>)> {
        let state = self.read_desktop_state().ok()?;
        let installed = state.plugins.get(id)?;
        if !installed.enabled {
            return None;
        }
        let pointer = &installed.active;
        let release = self.trusted_release(catalog, id, &pointer.version).ok()?;
        if pointer.digest != release.sha256
            || !self.required_dependencies_ready(catalog, &state, id, release)
        {
            return None;
        }
        // The full package is verified before worker startup. Check the signed authority and
        // installed pointer without re-opening the verified code for every capability call.
        let metadata = fs::symlink_metadata(self.desktop_blob(&pointer.digest).ok()?).ok()?;
        if !metadata.is_file() || metadata.len() != release.size as u64 {
            return None;
        }
        let requests = release.permission_requests()?;
        let grants = effective_grants(
            &requests,
            self.platform,
            &pointer.grants,
            self.supports_plugin_page(&release.min_web_view),
        );
        required_grants(&requests, self.platform, &grants)
            .then_some((pointer.digest.clone(), grants))
    }

    fn load_active(
        &self,
        catalog: &DesktopCatalog,
        state: &DesktopState,
        id: &str,
        item: &InstalledExecutable,
        requested: Instant,
    ) -> Option<ExecutablePlugin> {
        if !item.enabled {
            return None;
        }
        let release = self
            .trusted_release(catalog, id, &item.active.version)
            .ok()?;
        if !self.required_dependencies_ready(catalog, state, id, release) {
            return None;
        }
        let mut plugin = self.verified_active(id, &item.active, release, requested)?;
        plugin.grants = effective_grants(
            &plugin.manifest.permissions,
            self.platform,
            &item.active.grants,
            self.supports_executable_page(&plugin),
        );
        required_grants(&plugin.manifest.permissions, self.platform, &plugin.grants)
            .then_some(plugin)
    }

    #[cfg(test)]
    pub(super) async fn install_executable(
        &self,
        id: &str,
        version: Version,
        grants: Vec<Grant>,
    ) -> Result<Snapshot, PluginError> {
        self.install_executable_prepared(
            id,
            version,
            grants,
            LegacyStorage::new(),
            |_, _, storage| async move { Ok(storage) },
            || Ok(()),
        )
        .await
    }

    pub async fn install_executable_prepared<F, Pending, Guard>(
        &self,
        id: &str,
        version: Version,
        requested: Vec<Grant>,
        legacy_data: LegacyStorage,
        prepare: F,
        ensure_current: impl Fn() -> Result<Guard, PluginError>,
    ) -> Result<Snapshot, PluginError>
    where
        F: Fn(ExecutablePlugin, Option<Version>, PrivateStorage) -> Pending,
        Pending: Future<Output = Result<PrivateStorage, PluginError>>,
    {
        // Read authenticated metadata and pin the previous activation before downloading. Writes to
        // the current plugin remain available while the candidate runs in its isolated process.
        let (release, original, detached, previous_version, epoch) = {
            let _lock = self.operations.lock().await;
            let catalog = self
                .cached_desktop_catalog()
                .ok_or(PluginError::Unavailable)?;
            let release = self.trusted_release(&catalog, id, &version)?.clone();
            let state = self.read_desktop_state()?;
            if release
                .dependencies
                .iter()
                .any(|edge| edge.applies(self.platform))
                && (!self.required_dependencies_ready(&catalog, &state, id, &release)
                    || release
                        .dependencies
                        .iter()
                        .any(|edge| edge.applies(self.platform) && edge.optional))
            {
                return Err(PluginError::DependencyPlanRequired);
            }
            self.check_dependents_version(&catalog, &state, id, &version)?;
            let previous = state.plugins.get(id);
            if let Some(previous) = previous {
                let current = &previous.active;
                if (current.version > version && !catalog.revoked(id, &current.version))
                    || (current.version == version
                        && self.load_executable(&catalog, id, current).is_ok())
                {
                    return Err(PluginError::AlreadyInstalled);
                }
            }
            let detached = state.detached.get(id);
            let previous_version = previous
                .map(|item| item.active.version.clone())
                .or_else(|| detached.and_then(DetachedStorage::version))
                .or_else(|| {
                    self.read_state()
                        .installed
                        .into_iter()
                        .find(|item| item.package.id == id)
                        .map(|item| item.package.version)
                });
            (
                release,
                previous.cloned(),
                detached.cloned(),
                previous_version,
                self.executable_epoch_stamp(),
            )
        };
        let (bytes, mut package) = self.download_candidate(id, &release).await?;
        for _ in 0..3 {
            let (source, mut data) = {
                let _lock = self.operations.lock().await;
                if epoch != self.executable_epoch_stamp() {
                    return Err(PluginError::StaleContext);
                }
                let catalog = self
                    .cached_desktop_catalog()
                    .ok_or(PluginError::Unavailable)?;
                let state = self.check_candidate(
                    &catalog,
                    &package,
                    &release,
                    original.as_ref(),
                    detached.as_ref(),
                )?;
                let source = state.storage_digest(id).cloned();
                let mut data = self.read_private(source.as_deref())?;
                data.import(legacy_data.clone())?;
                package.grants = candidate_grants(
                    &package,
                    self.platform,
                    &catalog,
                    original.as_ref(),
                    &requested,
                    self.supports_executable_page(&package),
                )?;
                (source, data)
            };
            data = prepare(package.clone(), previous_version.clone(), data).await?;
            let _lock = self.operations.lock().await;
            if epoch != self.executable_epoch_stamp() {
                return Err(PluginError::StaleContext);
            }
            let catalog = self
                .cached_desktop_catalog()
                .ok_or(PluginError::Unavailable)?;
            let state = self.check_candidate(
                &catalog,
                &package,
                &release,
                original.as_ref(),
                detached.as_ref(),
            )?;
            if state.storage_digest(id) != source.as_ref() {
                continue;
            }
            let _current = ensure_current()?;
            return self.commit_candidate(
                state,
                &catalog,
                CandidatePackage {
                    release: &release,
                    package: &package,
                    bytes: &bytes,
                },
                data,
                source,
            );
        }
        Err(PluginError::StorageConflict)
    }

    async fn download_candidate(
        &self,
        id: &str,
        release: &DesktopRelease,
    ) -> Result<(Vec<u8>, ExecutablePlugin), PluginError> {
        let path = release.path(id);
        for origin in &self.origins {
            if let Some(bytes) = self.fetch(origin, &path, release.size).await
                && let Some(package) = verify_executable(&bytes, id, release)
            {
                return Ok((bytes, package));
            }
        }
        Err(PluginError::InvalidPackage)
    }

    fn check_candidate(
        &self,
        catalog: &DesktopCatalog,
        package: &ExecutablePlugin,
        release: &DesktopRelease,
        original: Option<&InstalledExecutable>,
        detached: Option<&DetachedStorage>,
    ) -> Result<DesktopState, PluginError> {
        let current_release =
            self.trusted_release(catalog, &package.manifest.id, &package.manifest.version)?;
        let state = self.read_desktop_state()?;
        let current = state.plugins.get(&package.manifest.id);
        if current_release != release
            || !same_activation(current, original)
            || state.detached.get(&package.manifest.id) != detached
        {
            return Err(PluginError::StaleContext);
        }
        Ok(state)
    }

    fn commit_candidate(
        &self,
        mut state: DesktopState,
        catalog: &DesktopCatalog,
        candidate: CandidatePackage<'_>,
        data: PrivateStorage,
        source: Option<String>,
    ) -> Result<Snapshot, PluginError> {
        let original = state.clone();
        let staged = [self.stage_candidate(&mut state, candidate, &data, source, false)?];
        self.select_staged_theme(&original, &mut state, catalog, &staged)?;
        self.finish_candidates(&original, &state, &staged)?;
        Ok(self.snapshot_from(self.cached_catalog(), false))
    }

    fn stage_candidate(
        &self,
        state: &mut DesktopState,
        candidate: CandidatePackage<'_>,
        data: &PrivateStorage,
        source: Option<String>,
        enable_dependency: bool,
    ) -> Result<StagedCandidate, PluginError> {
        let CandidatePackage {
            release,
            package,
            bytes,
        } = candidate;
        let id = &package.manifest.id;
        let previous = state.plugins.get(id);
        let repairing = previous.is_some_and(|old| old.active.version == release.version);
        let enabled = enable_dependency
            || previous
                .map(|old| old.enabled)
                .or_else(|| {
                    self.read_state()
                        .installed
                        .iter()
                        .find(|old| old.package.id == *id)
                        .map(|old| old.enabled)
                })
                .unwrap_or(true);
        let discarded = previous.and_then(|old| old.previous.clone());
        let retained = if repairing {
            discarded.clone()
        } else {
            previous.map(|old| old.active.clone())
        };
        let pinned = repairing && previous.is_some_and(|installed| installed.pinned);
        let storage = self.persist_private(data)?;
        let package_path = self.desktop_blob(&release.sha256)?;
        if write_atomic(&package_path, bytes).is_err() {
            if let Some(digest) = storage.as_ref() {
                self.cleanup_private(state, digest);
            }
            return Err(PluginError::Storage);
        }
        state.detached.remove(id);
        state.plugins.insert(
            id.clone(),
            InstalledExecutable {
                enabled,
                active: ExecutablePointer {
                    version: release.version.clone(),
                    digest: release.sha256.clone(),
                    grants: package.grants.clone(),
                    storage: storage.clone(),
                },
                previous: retained,
                pinned,
            },
        );
        Ok(StagedCandidate {
            id: id.clone(),
            version: release.version.clone(),
            digest: release.sha256.clone(),
            repairing,
            active_pure_theme: enabled && package.manifest.is_pure_theme("themes"),
            active_pure_icon_theme: (enabled && package.manifest.is_pure_theme("iconThemes"))
                .then(|| icon_theme_id(&package.manifest, state.selected_icon_theme.as_ref()))
                .flatten(),
            discarded,
            source,
            storage,
        })
    }

    fn select_staged_theme(
        &self,
        original: &DesktopState,
        next: &mut DesktopState,
        catalog: &DesktopCatalog,
        staged: &[StagedCandidate],
    ) -> Result<(), PluginError> {
        let result = (|| {
            if let Some(theme) = staged.iter().rev().find(|row| row.active_pure_theme) {
                self.disable_other_themes(next, catalog, "themes", Some(&theme.id))?;
            }
            if let Some((row, id)) = staged
                .iter()
                .rev()
                .find_map(|row| row.active_pure_icon_theme.as_ref().map(|id| (row, id)))
            {
                self.activate_icon_theme(next, catalog, &row.id, id)?;
            }
            Ok(())
        })();
        if result.is_err() {
            self.discard_staged(original, staged);
        }
        result
    }

    fn discard_staged(&self, original: &DesktopState, staged: &[StagedCandidate]) {
        for row in staged {
            self.cleanup_blob(original, &row.digest);
            if let Some(digest) = &row.storage {
                self.cleanup_private(original, digest);
            }
        }
    }

    fn finish_candidates(
        &self,
        original: &DesktopState,
        state: &DesktopState,
        staged: &[StagedCandidate],
    ) -> Result<(), PluginError> {
        if let Err(error) = self.save_desktop_state(state) {
            self.discard_staged(original, staged);
            return Err(error);
        }
        for row in staged {
            if let Some(old) = &row.discarded {
                self.cleanup_blob(state, &old.digest);
                if let Some(digest) = &old.storage {
                    self.cleanup_private(state, digest);
                }
            }
            if let Some(digest) = &row.source {
                self.cleanup_private(state, digest);
            }
        }
        if !self.development && staged.iter().any(|row| !row.repairing) {
            let mut legacy = self.read_state();
            for row in staged.iter().filter(|row| !row.repairing) {
                legacy.record_download(&row.id, row.version.clone());
            }
            let _ = self.save_state(&legacy);
        }
        Ok(())
    }

    pub async fn preview_executable_rollback<Guard>(
        &self,
        id: &str,
        account: &str,
        partition: &str,
        ensure_current: impl FnOnce() -> Result<Guard, PluginError>,
    ) -> Result<RollbackPreview, PluginError> {
        let _lock = self.operations.lock().await;
        let mut state = self.read_desktop_state()?;
        let catalog = self
            .cached_desktop_catalog()
            .ok_or(PluginError::Unavailable)?;
        let _current = ensure_current()?;
        let installed = state.plugins.get(id).ok_or(PluginError::NotInstalled)?;
        let previous = installed
            .previous
            .as_ref()
            .ok_or(PluginError::NotInstalled)?;
        let current_settings = self.read_private(installed.active.storage.as_deref())?;
        let previous_settings = self.read_private(previous.storage.as_deref())?;
        let (settings_keys, other_accounts) = current_settings
            .settings
            .rollback_changes(&previous_settings.settings, partition);
        let revision = rollback_revision(installed, account)?;
        let version = previous.version.to_string();
        // Use the same trust and permission checks as a real rollback.
        self.rollback_pointer(&mut state, &catalog, id)?;
        Ok(RollbackPreview {
            revision,
            version,
            settings_keys,
            other_accounts,
        })
    }

    pub async fn rollback_executable_checked<Guard>(
        &self,
        id: &str,
        expected: Option<(&str, &str)>,
        ensure_current: impl FnOnce() -> Result<Guard, PluginError>,
    ) -> Result<Snapshot, PluginError> {
        let _lock = self.operations.lock().await;
        let mut state = self.read_desktop_state()?;
        let catalog = self
            .cached_desktop_catalog()
            .ok_or(PluginError::Unavailable)?;
        let _current = ensure_current()?;
        if let Some((revision, account)) = expected {
            let installed = state.plugins.get(id).ok_or(PluginError::NotInstalled)?;
            if rollback_revision(installed, account)? != revision {
                return Err(PluginError::StorageConflict);
            }
        }
        self.rollback_pointer(&mut state, &catalog, id)?;
        self.save_desktop_state(&state)?;
        Ok(self.snapshot_from(self.cached_catalog(), false))
    }

    #[cfg(test)]
    pub async fn rollback_executable(&self, id: &str) -> Result<Snapshot, PluginError> {
        self.rollback_executable_checked(id, None, || Ok(())).await
    }

    pub async fn recover_executable<Guard>(
        &self,
        id: &str,
        failed_digest: &str,
        failed_grants: &[Grant],
        ensure_current: impl FnOnce() -> Option<Guard>,
    ) -> Option<ExecutablePlugin> {
        let _lock = self.operations.lock().await;
        let mut state = self.read_desktop_state().ok()?;
        let installed = state.plugins.get(id)?;
        if !installed.enabled || installed.active.digest != failed_digest {
            return None;
        }
        let catalog = self.cached_desktop_catalog()?;
        if !self
            .active_authority(&catalog, id)
            .is_some_and(|(digest, grants)| digest == failed_digest && grants == failed_grants)
        {
            return None;
        }
        let restored = self.rollback_pointer(&mut state, &catalog, id).ok()?;
        let _current = ensure_current()?;
        // Drop the failed version rather than automatically bouncing between two faulty versions.
        let failed = state.plugins.get_mut(id)?.previous.take();
        self.save_desktop_state(&state).ok()?;
        if let Some(failed) = failed {
            self.cleanup_blob(&state, &failed.digest);
            if let Some(digest) = failed.storage {
                self.cleanup_private(&state, &digest);
            }
        }
        Some(restored)
    }

    fn rollback_pointer(
        &self,
        state: &mut DesktopState,
        catalog: &DesktopCatalog,
        id: &str,
    ) -> Result<ExecutablePlugin, PluginError> {
        let previous = state
            .plugins
            .get(id)
            .and_then(|item| item.previous.as_ref())
            .ok_or(PluginError::NotInstalled)?;
        self.check_dependents_version(catalog, state, id, &previous.version)?;
        let release = self.trusted_release(catalog, id, &previous.version)?;
        if !self.required_dependencies_ready(catalog, state, id, release) {
            return Err(PluginError::DependencyPlanRequired);
        }
        let installed = state.plugins.get_mut(id).ok_or(PluginError::NotInstalled)?;
        let previous = installed
            .previous
            .as_ref()
            .ok_or(PluginError::NotInstalled)?;
        let mut old = self.load_executable(catalog, id, previous)?;
        self.read_private(previous.storage.as_deref())?;
        let grants = effective_grants(
            &old.manifest.permissions,
            self.platform,
            &installed.active.grants,
            self.supports_executable_page(&old),
        );
        if !required_grants(&old.manifest.permissions, self.platform, &grants) {
            return Err(PluginError::PermissionRequired);
        }
        old.grants = grants.clone();
        let target = ExecutablePointer {
            grants,
            ..previous.clone()
        };
        installed.previous = Some(std::mem::replace(&mut installed.active, target));
        installed.pinned = true;
        if installed.enabled {
            self.apply_pure_theme(state, catalog, &old.manifest)?;
        }
        Ok(old)
    }

    pub async fn access_private<R, Guard>(
        &self,
        id: &str,
        digest: &str,
        grants: &[Grant],
        ensure_current: impl FnOnce() -> Result<Guard, PluginError>,
        action: impl FnOnce(&mut PrivateStorage) -> Result<R, PluginError>,
    ) -> Result<R, PluginError> {
        let _lock = self.operations.lock().await;
        let catalog = self
            .cached_desktop_catalog()
            .ok_or(PluginError::Unavailable)?;
        if !self
            .active_authority(&catalog, id)
            .is_some_and(|(active_digest, effective)| {
                active_digest == digest && effective == grants
            })
        {
            return Err(PluginError::StaleContext);
        }
        let _current = ensure_current()?;
        let mut state = self.read_desktop_state()?;
        let installed = state.plugins.get_mut(id).ok_or(PluginError::NotInstalled)?;
        let previous = installed.active.storage.clone();
        let mut current = self.read_private(previous.as_deref())?;
        let response = action(&mut current)?;
        let digest = self.persist_private(&current)?;
        if digest != previous {
            installed.active.storage = digest;
            self.save_desktop_state(&state)?;
            if let Some(old) = previous {
                self.cleanup_private(&state, &old);
            }
        }
        Ok(response)
    }

    pub async fn grant_executable_permission(
        &self,
        id: &str,
        grant: Grant,
    ) -> Result<Snapshot, PluginError> {
        let _guard = self.operations.lock().await;
        let mut state = self.read_desktop_state()?;
        let installed = state.plugins.get_mut(id).ok_or(PluginError::NotInstalled)?;
        let catalog = self
            .cached_desktop_catalog()
            .ok_or(PluginError::Unavailable)?;
        let package = self.load_executable(&catalog, id, &installed.active)?;
        if !catalog.supports_service_scope(&grant)
            || !package.manifest.permissions.iter().any(|permission| {
                permission.supported(self.platform)
                    && permission.applies(self.platform)
                    && permission.accepts_webview(self.supports_executable_page(&package))
                    && permission.grant() == grant
            })
        {
            return Err(PluginError::PermissionRequired);
        }
        installed
            .active
            .grants
            .retain(|existing| existing.name != grant.name);
        installed.active.grants.push(grant);
        self.save_desktop_state(&state)?;
        Ok(self.snapshot_from(self.cached_catalog(), false))
    }

    pub async fn revoke_executable_permission(
        &self,
        id: &str,
        name: &str,
    ) -> Result<Snapshot, PluginError> {
        let _guard = self.operations.lock().await;
        let mut state = self.read_desktop_state()?;
        let installed = state.plugins.get_mut(id).ok_or(PluginError::NotInstalled)?;
        installed.active.grants.retain(|grant| grant.name != name);
        if let Some(previous) = &mut installed.previous {
            previous.grants.retain(|grant| grant.name != name);
        }
        self.save_desktop_state(&state)?;
        Ok(self.snapshot_from(self.cached_catalog(), false))
    }

    fn disable_other_themes(
        &self,
        state: &mut DesktopState,
        catalog: &DesktopCatalog,
        kind: &str,
        selected: Option<&str>,
    ) -> Result<(), PluginError> {
        let mut disabled = Vec::new();
        for (id, row) in &mut state.plugins {
            if !row.enabled || Some(id.as_str()) == selected {
                continue;
            }
            // Disabling works for incompatible packages too. Enabling still requires
            // a current, compatible release and its full grant and dependency checks.
            let package = find_release(catalog, id, &row.active.version)
                .and_then(|release| self.load_published_package(id, &row.active, release).ok());
            if package.is_some_and(|package| package.manifest.is_pure_theme(kind)) {
                row.enabled = false;
                disabled.push(id.clone());
            }
        }
        for id in disabled {
            self.protect_dependents(catalog, state, &id)?;
        }
        Ok(())
    }

    pub async fn reset_plugin_theme(&self) -> Result<Snapshot, PluginError> {
        let _guard = self.operations.lock().await;
        let mut state = self.read_desktop_state()?;
        if let Some(catalog) = self.cached_desktop_catalog() {
            self.disable_other_themes(&mut state, &catalog, "themes", None)?;
            self.save_desktop_state(&state)?;
        }
        Ok(self.snapshot_from(self.cached_catalog(), false))
    }

    pub(super) fn icon_theme_selection(&self) -> Option<IconThemeSelection> {
        self.read_desktop_state().ok()?.selected_icon_theme
    }

    #[cfg(any(desktop, test))]
    pub async fn current_icon_theme(&self) -> Option<Value> {
        let _guard = self.operations.lock().await;
        let catalog = self.cached_desktop_catalog()?;
        let state = self.read_desktop_state().ok()?;
        let selection = state.selected_icon_theme.as_ref()?;
        self.load_active(
            &catalog,
            &state,
            &selection.plugin,
            state.plugins.get(&selection.plugin)?,
            Instant::now(),
        )?
        .icon_theme(&selection.id)
    }

    pub async fn preview_icon_theme(
        &self,
        id: &str,
        version: &Version,
        theme_id: &str,
    ) -> Option<Value> {
        let _guard = self.operations.lock().await;
        let catalog = self.cached_desktop_catalog()?;
        let state = self.read_desktop_state().ok()?;
        let installed = state.plugins.get(id)?;
        if &installed.active.version != version {
            return None;
        }
        self.load_executable(&catalog, id, &installed.active)
            .ok()?
            .icon_theme(theme_id)
    }

    pub async fn select_icon_theme(
        &self,
        selection: Option<IconThemeSelection>,
    ) -> Result<Snapshot, PluginError> {
        let _guard = self.operations.lock().await;
        let mut state = self.read_desktop_state()?;
        if let Some(selection) = selection {
            let catalog = self
                .cached_desktop_catalog()
                .ok_or(PluginError::Unavailable)?;
            let package = self.enable_desktop_package(&mut state, &catalog, &selection.plugin)?;
            package
                .icon_theme(&selection.id)
                .ok_or(PluginError::InvalidPackage)?;
            // An icon-capable mixed or executable plugin can remain enabled while
            // another icon theme is selected. Only pure icon plugins are exclusive.
            self.activate_icon_theme(&mut state, &catalog, &selection.plugin, &selection.id)?;
        } else {
            if let Some(catalog) = self.cached_desktop_catalog() {
                self.disable_other_themes(&mut state, &catalog, "iconThemes", None)?;
            }
            state.selected_icon_theme = None;
        }
        self.save_desktop_state(&state)?;
        Ok(self.snapshot_from(self.cached_catalog(), false))
    }

    fn activate_icon_theme(
        &self,
        state: &mut DesktopState,
        catalog: &DesktopCatalog,
        plugin: &str,
        id: &str,
    ) -> Result<(), PluginError> {
        self.disable_other_themes(state, catalog, "iconThemes", Some(plugin))?;
        state.selected_icon_theme = Some(IconThemeSelection {
            plugin: plugin.to_owned(),
            id: id.to_owned(),
        });
        Ok(())
    }

    fn apply_pure_theme(
        &self,
        state: &mut DesktopState,
        catalog: &DesktopCatalog,
        manifest: &ExecutableManifest,
    ) -> Result<(), PluginError> {
        if manifest.is_pure_theme("themes") {
            self.disable_other_themes(state, catalog, "themes", Some(&manifest.id))?;
        }
        if manifest.is_pure_theme("iconThemes")
            && let Some(id) = icon_theme_id(manifest, state.selected_icon_theme.as_ref())
        {
            self.activate_icon_theme(state, catalog, &manifest.id, &id)?;
        }
        Ok(())
    }

    fn enable_desktop_package(
        &self,
        state: &mut DesktopState,
        catalog: &DesktopCatalog,
        id: &str,
    ) -> Result<ExecutablePlugin, PluginError> {
        let item = state.plugins.get(id).ok_or(PluginError::NotInstalled)?;
        let release = self.trusted_release(catalog, id, &item.active.version)?;
        if !self.required_dependencies_ready(catalog, state, id, release) {
            return Err(PluginError::DependencyPlanRequired);
        }
        let package = self.load_executable(catalog, id, &item.active)?;
        let grants = effective_grants(
            &package.manifest.permissions,
            self.platform,
            &item.active.grants,
            self.supports_executable_page(&package),
        );
        if !required_grants(&package.manifest.permissions, self.platform, &grants) {
            return Err(PluginError::PermissionRequired);
        }
        state
            .plugins
            .get_mut(id)
            .ok_or(PluginError::NotInstalled)?
            .enabled = true;
        Ok(package)
    }

    pub(super) fn set_desktop_enabled(&self, id: &str, enabled: bool) -> Result<bool, PluginError> {
        let mut state = self.read_desktop_state()?;
        if !state.plugins.contains_key(id) {
            return Ok(false);
        }
        let catalog = self.cached_desktop_catalog();
        if enabled {
            let catalog = catalog.as_ref().ok_or(PluginError::Unavailable)?;
            let package = self.enable_desktop_package(&mut state, catalog, id)?;
            self.apply_pure_theme(&mut state, catalog, &package.manifest)?;
        } else {
            if let Some(catalog) = catalog.as_ref() {
                self.protect_dependents(catalog, &state, id)?;
            }
            state
                .plugins
                .get_mut(id)
                .ok_or(PluginError::NotInstalled)?
                .enabled = false;
            clear_icon_theme(&mut state, id);
        }
        self.save_desktop_state(&state)?;
        Ok(true)
    }

    pub(super) fn uninstall_desktop(
        &self,
        id: &str,
        retain_private: bool,
    ) -> Result<(), PluginError> {
        let mut state = self.read_desktop_state()?;
        if let Some(catalog) = self.cached_desktop_catalog() {
            self.protect_dependents(&catalog, &state, id)?;
        }
        let detached = if retain_private {
            None
        } else {
            state.detached.remove(id)
        };
        let installed = state.plugins.remove(id);
        clear_icon_theme(&mut state, id);
        if retain_private
            && let Some(item) = &installed
            && let Some(digest) = &item.active.storage
        {
            state.detached.insert(
                id.to_owned(),
                DetachedStorage::Versioned {
                    digest: digest.clone(),
                    version: item.active.version.clone(),
                },
            );
        }
        if installed.is_none() && detached.is_none() {
            return Ok(());
        }
        self.save_desktop_state(&state)?;
        if let Some(detached) = detached {
            self.cleanup_private(&state, detached.digest());
        }
        if let Some(installed) = installed {
            self.cleanup_blob(&state, &installed.active.digest);
            if let Some(digest) = installed.active.storage {
                self.cleanup_private(&state, &digest);
            }
            if let Some(previous) = installed.previous {
                self.cleanup_blob(&state, &previous.digest);
                if let Some(digest) = previous.storage {
                    self.cleanup_private(&state, &digest);
                }
            }
        }
        Ok(())
    }

    fn trusted_release<'a>(
        &self,
        catalog: &'a DesktopCatalog,
        id: &str,
        version: &Version,
    ) -> Result<&'a DesktopRelease, PluginError> {
        if catalog.expires_at <= time_now() {
            return Err(PluginError::Expired);
        }
        if catalog.revoked(id, version) {
            return Err(PluginError::Revoked);
        }
        find_release(catalog, id, version)
            .filter(|release| {
                release.compatible(
                    self.platform,
                    &self.version,
                    self.current_web_view_version(),
                )
            })
            .ok_or(PluginError::Incompatible)
    }

    fn load_executable(
        &self,
        catalog: &DesktopCatalog,
        id: &str,
        pointer: &ExecutablePointer,
    ) -> Result<ExecutablePlugin, PluginError> {
        let release = self.trusted_release(catalog, id, &pointer.version)?;
        self.load_published_package(id, pointer, release)
    }

    fn load_published_package(
        &self,
        id: &str,
        pointer: &ExecutablePointer,
        release: &DesktopRelease,
    ) -> Result<ExecutablePlugin, PluginError> {
        if release.sha256 != pointer.digest {
            return Err(PluginError::InvalidPackage);
        }
        let bytes = read_limited(&self.desktop_blob(&pointer.digest)?, release.size)
            .ok_or(PluginError::InvalidPackage)?;
        verify_executable(&bytes, id, release).ok_or(PluginError::InvalidPackage)
    }

    fn desktop_blob(&self, digest: &str) -> Result<PathBuf, PluginError> {
        if !schema::lower_hex(digest, 64) {
            return Err(PluginError::InvalidPackage);
        }
        Ok(self
            .path
            .join("desktop-packages")
            .join(format!("{digest}.bmplugin")))
    }

    fn cleanup_blob(&self, state: &DesktopState, digest: &str) {
        if !state.plugins.values().any(|installed| {
            installed.active.digest == digest
                || installed
                    .previous
                    .as_ref()
                    .is_some_and(|previous| previous.digest == digest)
        }) && let Ok(path) = self.desktop_blob(digest)
        {
            let _ = fs::remove_file(path);
        }
    }

    fn read_desktop_state(&self) -> Result<DesktopState, PluginError> {
        let path = self.desktop_state_path();
        let state = match fs::metadata(&path) {
            Ok(_) => read_json(&path, STATE_LIMIT).ok_or(PluginError::Storage),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(DesktopState::default()),
            Err(_) => Err(PluginError::Storage),
        }?;
        self.private_collected.get_or_init(|| {
            if let Ok(files) = fs::read_dir(self.private_root()) {
                for file in files.flatten() {
                    let path_name = file.file_name();
                    let Some(digest) = path_name
                        .to_str()
                        .and_then(|name| name.strip_suffix(".json"))
                    else {
                        continue;
                    };
                    self.cleanup_private(&state, digest);
                }
            }
        });
        Ok(state)
    }

    fn save_desktop_state(&self, state: &DesktopState) -> Result<(), PluginError> {
        let bytes = serde_json::to_vec(state).map_err(|_| PluginError::Storage)?;
        if bytes.len() > STATE_LIMIT {
            return Err(PluginError::Storage);
        }
        write_atomic(&self.desktop_state_path(), &bytes).map_err(|_| PluginError::Storage)?;
        self.clear_verified_packages();
        Ok(())
    }

    fn desktop_platform_name(&self) -> &'static str {
        match self.platform {
            Platform::Macos => "macos",
            Platform::Windows => "windows",
            Platform::Linux => "linux",
            Platform::Ios => "ios",
            Platform::Android => "android",
            Platform::Car => "car",
            Platform::Harmony => "harmony",
        }
    }

    fn desktop_state_path(&self) -> PathBuf {
        self.path.join(format!(
            "desktop-installed-{}.json",
            self.desktop_platform_name()
        ))
    }

    pub(super) fn private_root(&self) -> PathBuf {
        self.path
            .join(format!("desktop-private-{}", self.desktop_platform_name()))
    }

    fn cleanup_private(&self, state: &DesktopState, digest: &str) {
        if !state.references_storage(digest) {
            self.remove_private(digest);
        }
    }
}

fn same_activation(
    current: Option<&InstalledExecutable>,
    original: Option<&InstalledExecutable>,
) -> bool {
    match (current, original) {
        (None, None) => true,
        (Some(current), Some(original)) => {
            current.enabled == original.enabled
                && current.pinned == original.pinned
                && current.previous == original.previous
                && current.active.version == original.active.version
                && current.active.digest == original.active.digest
                && current.active.grants == original.active.grants
        }
        _ => false,
    }
}

fn candidate_grants(
    package: &ExecutablePlugin,
    platform: Platform,
    catalog: &DesktopCatalog,
    previous: Option<&InstalledExecutable>,
    requested: &[Grant],
    can_open_page: bool,
) -> Result<Vec<Grant>, PluginError> {
    let permissions = &package.manifest.permissions;
    let mut grants = previous.map_or_else(Vec::new, |old| {
        effective_grants(permissions, platform, &old.active.grants, can_open_page)
    });
    grants.retain(|grant| catalog.supports_service_scope(grant));
    for grant in requested {
        if !catalog.supports_service_scope(grant)
            || !permissions.iter().any(|permission| {
                permission.supported(platform)
                    && permission.applies(platform)
                    && permission.accepts_webview(can_open_page)
                    && permission.grant() == *grant
            })
        {
            return Err(PluginError::PermissionRequired);
        }
        if !grants.contains(grant) {
            grants.push(grant.clone());
        }
    }
    required_grants(permissions, platform, &grants)
        .then_some(grants)
        .ok_or(PluginError::PermissionRequired)
}

fn find_entry<'a>(catalog: &'a DesktopCatalog, id: &str) -> Option<&'a DesktopEntry> {
    catalog.plugins.iter().find(|entry| entry.id == id)
}

pub(super) fn find_release<'a>(
    catalog: &'a DesktopCatalog,
    id: &str,
    version: &Version,
) -> Option<&'a DesktopRelease> {
    find_entry(catalog, id)?
        .releases
        .iter()
        .find(|release| &release.version == version)
}

fn effective_grants(
    requests: &[PermissionRequest],
    platform: Platform,
    stored: &[Grant],
    can_open_page: bool,
) -> Vec<Grant> {
    requests
        .iter()
        .filter(|request| {
            request.supported(platform)
                && request.applies(platform)
                && request.accepts_webview(can_open_page)
        })
        .filter_map(|request| {
            let grant = request.grant();
            stored
                .iter()
                .any(|previous| {
                    previous.name == grant.name
                        && match (&previous.scope, &grant.scope) {
                            (Some(previous), Some(requested)) => {
                                contains_scope(previous, requested)
                            }
                            (None, None) => true,
                            _ => false,
                        }
                })
                .then_some(grant)
        })
        .collect()
}

fn contains_scope(previous: &Value, requested: &Value) -> bool {
    match (previous, requested) {
        (Value::Object(previous), Value::Object(requested)) => {
            previous.len() == requested.len()
                && requested.iter().all(|(key, value)| {
                    previous
                        .get(key)
                        .is_some_and(|prior| contains_scope(prior, value))
                })
        }
        (Value::Array(previous), Value::Array(requested)) => requested
            .iter()
            .all(|value| previous.iter().any(|prior| contains_scope(prior, value))),
        _ => previous == requested,
    }
}

fn required_grants(requests: &[PermissionRequest], platform: Platform, granted: &[Grant]) -> bool {
    requests
        .iter()
        .filter(|permission| permission.required && permission.applies(platform))
        .all(|permission| granted.contains(&permission.grant()))
}
