use super::*;
use crate::infrastructure::plugins::executable_package::Dependency;
use crate::infrastructure::plugins::schema::Author;
use semver::VersionReq;
use std::collections::BTreeSet;

const MAX_PACKAGES: usize = 32;
const MAX_SEARCH_STEPS: usize = 4096;

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct InstallPlan {
    pub id: String,
    pub snapshot_digest: String,
    pub install_revision: String,
    pub packages: Vec<PlanItem>,
    pub optional_ids: BTreeSet<String>,
    pub skipped: BTreeMap<String, String>,
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct PlanItem {
    pub id: String,
    pub name: String,
    pub author: Author,
    pub version: Version,
    pub digest: String,
    pub required: bool,
    pub already_active: bool,
    pub permissions: Vec<PermissionRequest>,
}

#[derive(Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanConsent {
    pub id: String,
    pub target: String,
    pub version: Version,
    #[serde(default)]
    pub omitted: BTreeSet<String>,
    #[serde(default)]
    pub grants: BTreeMap<String, Vec<Grant>>,
}

#[derive(Clone)]
struct Edge {
    source: String,
    dependency: Dependency,
}

#[derive(Clone, Default)]
struct Selection {
    releases: BTreeMap<String, DesktopRelease>,
    edges: BTreeMap<String, Vec<Dependency>>,
    optional_ids: BTreeSet<String>,
    skipped: BTreeMap<String, String>,
}

fn find_path(
    selected: &Selection,
    start: &str,
    end: &str,
    seen: &mut BTreeSet<String>,
) -> Option<Vec<String>> {
    if start == end {
        return Some(vec![start.to_owned()]);
    }
    if !seen.insert(start.to_owned()) {
        return None;
    }
    selected.edges.get(start)?.iter().find_map(|edge| {
        find_path(selected, &edge.id, end, seen).map(|mut path| {
            path.insert(0, start.to_owned());
            path
        })
    })
}

struct Solver<'a> {
    registry: &'a PluginRegistry,
    catalog: &'a DesktopCatalog,
    installed: &'a DesktopState,
    omitted: &'a BTreeSet<String>,
    steps: usize,
}

impl Solver<'_> {
    fn include(
        &mut self,
        mut selected: Selection,
        pending: Vec<Edge>,
        edge: &Edge,
    ) -> Result<Selection, PluginError> {
        let target = &edge.dependency.id;
        if let Some(mut cycle) = find_path(&selected, target, &edge.source, &mut BTreeSet::new()) {
            cycle.insert(0, edge.source.clone());
            return Err(PluginError::DependencyConflict(cycle.join(" → ")));
        }
        selected
            .edges
            .entry(edge.source.clone())
            .or_default()
            .push(edge.dependency.clone());
        let range =
            VersionReq::parse(&edge.dependency.range).map_err(|_| PluginError::InvalidPackage)?;
        let conflict = || {
            PluginError::DependencyConflict(format!(
                "{} → {} {}",
                edge.source, target, edge.dependency.range
            ))
        };
        if let Some(release) = selected.releases.get(target) {
            return if range.matches(&release.version) {
                self.resolve(selected, pending)
            } else {
                Err(conflict())
            };
        }
        if selected.releases.len() >= MAX_PACKAGES {
            return Err(PluginError::DependencyConflict("依赖数量超出上限".into()));
        }
        let installed = self.installed.plugins.get(target);
        let mut choices: Vec<_> = find_entry(self.catalog, target)
            .into_iter()
            .flat_map(|entry| &entry.releases)
            .filter(|release| {
                range.matches(&release.version)
                    && self
                        .registry
                        .trusted_release(self.catalog, target, &release.version)
                        .is_ok()
                    && installed.is_none_or(|current| {
                        current.active.version <= release.version
                            || self.catalog.revoked(target, &current.active.version)
                    })
            })
            .cloned()
            .collect();
        choices.sort_by(|a, b| {
            let preferred = |release: &DesktopRelease| {
                installed.is_some_and(|item| item.active.version == release.version)
            };
            preferred(b)
                .cmp(&preferred(a))
                .then_with(|| b.version.cmp(&a.version))
        });
        let mut last_error = conflict();
        for release in choices {
            if self.steps >= MAX_SEARCH_STEPS {
                break;
            }
            let mut branch = selected.clone();
            branch.releases.insert(target.clone(), release.clone());
            let mut next = pending.clone();
            self.append_edges(&mut next, target, &release);
            match self.resolve(branch, next) {
                Ok(result) => return Ok(result),
                Err(error) => last_error = error,
            }
        }
        Err(last_error)
    }

    fn append_edges(&self, queue: &mut Vec<Edge>, source: &str, release: &DesktopRelease) {
        queue.extend(
            release
                .dependencies
                .iter()
                .filter(|edge| edge.applies(self.registry.platform))
                .rev()
                .map(|dependency| Edge {
                    source: source.to_owned(),
                    dependency: dependency.clone(),
                }),
        );
    }

    fn resolve(
        &mut self,
        mut selected: Selection,
        mut pending: Vec<Edge>,
    ) -> Result<Selection, PluginError> {
        self.steps += 1;
        if self.steps > MAX_SEARCH_STEPS {
            return Err(PluginError::DependencyConflict("依赖选择过多".into()));
        }
        // Resolve mandatory constraints before considering any optional branch.
        let edge = pending
            .iter()
            .rposition(|edge| !edge.dependency.optional)
            .map(|index| pending.remove(index))
            .or_else(|| pending.pop());
        let Some(edge) = edge else {
            for (id, release) in &selected.releases {
                for (dependent, constraint) in
                    self.registry
                        .enabled_dependents(self.catalog, self.installed, id)
                {
                    if !selected.releases.contains_key(dependent)
                        && !VersionReq::parse(&constraint.range)
                            .is_ok_and(|range| range.matches(&release.version))
                    {
                        return Err(PluginError::DependencyInUse(format!(
                            "{dependent} → {id} {}",
                            constraint.range
                        )));
                    }
                }
            }
            return Ok(selected);
        };
        if !edge.dependency.optional {
            return self.include(selected, pending, &edge);
        }
        let target = &edge.dependency.id;
        selected.optional_ids.insert(target.clone());
        if !self.omitted.contains(target) {
            match self.include(selected.clone(), pending.clone(), &edge) {
                Ok(result) => return Ok(result),
                Err(reason) => {
                    selected.skipped.insert(target.clone(), reason.to_string());
                }
            }
        }
        self.resolve(selected, pending)
    }
}

fn plan_hash(value: &impl Serialize) -> Result<String, PluginError> {
    serde_json::to_vec(value)
        .map(|bytes| schema::sha256(&bytes))
        .map_err(|_| PluginError::Storage)
}

fn install_revision(state: &DesktopState) -> Result<String, PluginError> {
    let mut activation = state.clone();
    for entry in activation.plugins.values_mut() {
        entry.active.storage = None;
        if let Some(previous) = &mut entry.previous {
            previous.storage = None;
        }
    }
    plan_hash(&activation)
}

impl PluginRegistry {
    fn computed_plan(
        &self,
        catalog: &DesktopCatalog,
        installed: &DesktopState,
        target: &str,
        version: &Version,
        omitted: &BTreeSet<String>,
        account: &str,
    ) -> Result<(InstallPlan, BTreeMap<String, DesktopRelease>), PluginError> {
        if omitted.len() > MAX_PACKAGES || omitted.iter().any(|id| !schema::valid_id(id)) {
            return Err(PluginError::StorageInput);
        }
        let root = self.trusted_release(catalog, target, version)?.clone();
        if installed.plugins.get(target).is_some_and(|item| {
            item.active.version > *version && !catalog.revoked(target, &item.active.version)
        }) {
            return Err(PluginError::AlreadyInstalled);
        }
        let mut solver = Solver {
            registry: self,
            catalog,
            installed,
            omitted,
            steps: 0,
        };
        let mut pending = Vec::new();
        solver.append_edges(&mut pending, target, &root);
        let mut initial = Selection::default();
        initial.releases.insert(target.to_owned(), root);
        let selection = solver.resolve(initial, pending)?;
        let mut required = BTreeSet::new();
        let mut frontier = vec![target];
        while let Some(item) = frontier.pop() {
            if required.insert(item) {
                frontier.extend(
                    selection
                        .edges
                        .get(item)
                        .into_iter()
                        .flatten()
                        .filter(|edge| !edge.optional)
                        .map(|dependency| dependency.id.as_str()),
                );
            }
        }
        let mut packages = Vec::new();
        for (id, release) in &selection.releases {
            let entry = find_entry(catalog, id).ok_or(PluginError::Unavailable)?;
            let author = catalog
                .authors
                .iter()
                .find(|author| author.id() == entry.author)
                .cloned()
                .ok_or(PluginError::Unavailable)?;
            let requests = release
                .permission_requests()
                .ok_or(PluginError::InvalidPackage)?;
            let current = installed.plugins.get(id);
            let can_open_page = self.supports_plugin_page(&release.min_web_view);
            let already_active = current.is_some_and(|item| {
                item.enabled
                    && item.active.version == release.version
                    && self.load_executable(catalog, id, &item.active).is_ok()
                    && required_grants(
                        &requests,
                        self.platform,
                        &effective_grants(
                            &requests,
                            self.platform,
                            &item.active.grants,
                            can_open_page,
                        ),
                    )
            });
            let permissions = requests
                .into_iter()
                .filter(|request| {
                    request.applies(self.platform)
                        && request.supported(self.platform)
                        && request.accepts_webview(can_open_page)
                        && !current.is_some_and(|item| {
                            effective_grants(
                                std::slice::from_ref(request),
                                self.platform,
                                &item.active.grants,
                                can_open_page,
                            )
                            .iter()
                            .any(|grant| {
                                *grant == request.grant() && catalog.supports_service_scope(grant)
                            })
                        })
                })
                .collect();
            packages.push(PlanItem {
                id: id.clone(),
                name: entry.name.clone(),
                author,
                version: release.version.clone(),
                digest: release.sha256.clone(),
                required: required.contains(id.as_str()),
                already_active,
                permissions,
            });
        }
        packages.sort_by_key(|row| row.id != target);
        let snapshot_digest = plan_hash(catalog)?;
        let install_revision = install_revision(installed)?;
        let id = plan_hash(&(
            &snapshot_digest,
            &install_revision,
            target,
            version,
            omitted,
            account,
        ))?;
        Ok((
            InstallPlan {
                id,
                snapshot_digest,
                install_revision,
                packages,
                optional_ids: selection.optional_ids,
                skipped: selection.skipped,
            },
            selection.releases,
        ))
    }

    pub async fn preview_install_plan<Guard>(
        &self,
        target: &str,
        version: &Version,
        omitted: &BTreeSet<String>,
        account: &str,
        ensure_current: impl FnOnce() -> Result<Guard, PluginError>,
    ) -> Result<InstallPlan, PluginError> {
        let _lock = self.operations.lock().await;
        let catalog = self
            .cached_desktop_catalog()
            .ok_or(PluginError::Unavailable)?;
        let installed = self.read_desktop_state()?;
        let _current = ensure_current()?;
        self.computed_plan(&catalog, &installed, target, version, omitted, account)
            .map(|(plan, _)| plan)
    }
}

struct Prepared {
    release: DesktopRelease,
    package: ExecutablePlugin,
    bytes: Vec<u8>,
    storage: PrivateStorage,
    source: Option<String>,
}

impl PluginRegistry {
    pub async fn apply_install_plan<F, Pending, Guard>(
        &self,
        consent: PlanConsent,
        account: &str,
        prepare: F,
        ensure_current: impl Fn() -> Result<Guard, PluginError>,
    ) -> Result<Snapshot, PluginError>
    where
        F: Fn(ExecutablePlugin, Option<Version>, PrivateStorage) -> Pending,
        Pending: Future<Output = Result<PrivateStorage, PluginError>>,
    {
        let (plan, releases, original, catalog) = {
            let _lock = self.operations.lock().await;
            let catalog = self
                .cached_desktop_catalog()
                .ok_or(PluginError::Unavailable)?;
            let state = self.read_desktop_state()?;
            let _current = ensure_current()?;
            let (plan, releases) = self.computed_plan(
                &catalog,
                &state,
                &consent.target,
                &consent.version,
                &consent.omitted,
                account,
            )?;
            if plan.id != consent.id {
                return Err(PluginError::StaleContext);
            }
            (plan, releases, state, catalog)
        };
        if consent.grants.iter().any(|(id, approved)| {
            !plan.packages.iter().any(|row| {
                row.id == *id
                    && !row.already_active
                    && approved.iter().all(|grant| {
                        row.permissions
                            .iter()
                            .any(|permission| permission.grant() == *grant)
                    })
            })
        }) {
            return Err(PluginError::PermissionRequired);
        }
        if plan
            .packages
            .iter()
            .filter(|row| !row.already_active)
            .map(|row| releases[&row.id].size)
            .sum::<usize>()
            > 64 * 1024 * 1024
        {
            return Err(PluginError::DependencyConflict(
                "待下载插件包总大小超出上限".into(),
            ));
        }
        let mut prepared = Vec::new();
        for row in plan.packages.iter().filter(|row| !row.already_active) {
            let id = &row.id;
            let release = releases[id].clone();
            let (bytes, mut package) = self.download_candidate(id, &release).await?;
            let original_item = original.plugins.get(id);
            package.grants = candidate_grants(
                &package,
                self.platform,
                &catalog,
                original_item,
                consent
                    .grants
                    .get(id)
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
                self.supports_executable_page(&package),
            )?;
            let source = original.storage_digest(id).cloned();
            let storage = self.read_private(source.as_deref())?;
            let previous = original_item
                .map(|item| item.active.version.clone())
                .or_else(|| original.detached.get(id).and_then(DetachedStorage::version));
            let storage = prepare(package.clone(), previous, storage).await?;
            prepared.push(Prepared {
                release,
                package,
                bytes,
                storage,
                source,
            });
        }
        let _lock = self.operations.lock().await;
        let live = self.read_desktop_state()?;
        let latest_catalog = self
            .cached_desktop_catalog()
            .ok_or(PluginError::Unavailable)?;
        let _current = ensure_current()?;
        if install_revision(&live)? != plan.install_revision
            || plan_hash(&latest_catalog)? != plan.snapshot_digest
            || latest_catalog.expires_at <= time_now()
        {
            return Err(PluginError::StaleContext);
        }
        for row in plan.packages.iter().filter(|row| row.already_active) {
            let current = live.plugins.get(&row.id).ok_or(PluginError::StaleContext)?;
            if current.active.digest != row.digest
                || self
                    .load_executable(&latest_catalog, &row.id, &current.active)
                    .is_err()
            {
                return Err(PluginError::StaleContext);
            }
        }
        if prepared
            .iter()
            .any(|row| live.storage_digest(&row.package.manifest.id) != row.source.as_ref())
        {
            return Err(PluginError::StorageConflict);
        }
        let mut next = live.clone();
        let mut staged = Vec::new();
        for row in prepared {
            let dependency = row.package.manifest.id != consent.target;
            match self.stage_candidate(
                &mut next,
                CandidatePackage {
                    release: &row.release,
                    package: &row.package,
                    bytes: &row.bytes,
                },
                &row.storage,
                row.source,
                dependency,
            ) {
                Ok(row) => staged.push(row),
                Err(error) => {
                    self.discard_staged(&live, &staged);
                    return Err(error);
                }
            }
        }
        self.select_staged_theme(&live, &mut next, &latest_catalog, &staged)?;
        if releases.iter().any(|(id, release)| {
            !self.required_dependencies_ready(&latest_catalog, &next, id, release)
        }) {
            self.discard_staged(&live, &staged);
            return Err(PluginError::StaleContext);
        }
        self.finish_candidates(&live, &next, &staged)?;
        Ok(self.snapshot_from(self.cached_catalog(), false))
    }

    pub(super) fn required_dependencies_ready(
        &self,
        catalog: &DesktopCatalog,
        state: &DesktopState,
        id: &str,
        release: &DesktopRelease,
    ) -> bool {
        fn check(
            registry: &PluginRegistry,
            catalog: &DesktopCatalog,
            state: &DesktopState,
            id: &str,
            release: &DesktopRelease,
            visiting: &mut BTreeSet<String>,
            verified: &mut BTreeSet<String>,
        ) -> Option<()> {
            if verified.contains(id) {
                return Some(());
            }
            if visiting.len() >= MAX_PACKAGES
                || !visiting.insert(id.to_owned())
                || verified.len() >= MAX_PACKAGES
            {
                return None;
            }
            for edge in release
                .dependencies
                .iter()
                .filter(|edge| !edge.optional && edge.applies(registry.platform))
            {
                let installed = state.plugins.get(&edge.id).filter(|item| item.enabled)?;
                let pointer = &installed.active;
                let dependency = registry
                    .trusted_release(catalog, &edge.id, &pointer.version)
                    .ok()?;
                if pointer.digest != dependency.sha256
                    || !VersionReq::parse(&edge.range)
                        .ok()?
                        .matches(&pointer.version)
                {
                    return None;
                }
                let blob =
                    fs::symlink_metadata(registry.desktop_blob(&pointer.digest).ok()?).ok()?;
                if !blob.is_file() || blob.len() != dependency.size as u64 {
                    return None;
                }
                let requests = dependency.permission_requests()?;
                let grants = effective_grants(
                    &requests,
                    registry.platform,
                    &pointer.grants,
                    registry.supports_plugin_page(&dependency.min_web_view),
                );
                if !required_grants(&requests, registry.platform, &grants) {
                    return None;
                }
                check(
                    registry, catalog, state, &edge.id, dependency, visiting, verified,
                )?;
            }
            visiting.remove(id);
            verified.insert(id.to_owned());
            Some(())
        }
        check(
            self,
            catalog,
            state,
            id,
            release,
            &mut BTreeSet::new(),
            &mut BTreeSet::new(),
        )
        .is_some()
    }

    fn enabled_dependents<'a>(
        &self,
        catalog: &'a DesktopCatalog,
        state: &'a DesktopState,
        id: &str,
    ) -> Vec<(&'a str, &'a Dependency)> {
        state
            .plugins
            .iter()
            .filter(|(other, item)| other.as_str() != id && item.enabled)
            .filter_map(|(other, item)| {
                let release = find_release(catalog, other, &item.active.version)?;
                release
                    .dependencies
                    .iter()
                    .find(|edge| edge.id == id && !edge.optional && edge.applies(self.platform))
                    .map(|edge| (other.as_str(), edge))
            })
            .collect()
    }

    pub(super) fn check_dependents_version(
        &self,
        catalog: &DesktopCatalog,
        state: &DesktopState,
        id: &str,
        version: &Version,
    ) -> Result<(), PluginError> {
        let blocked: Vec<_> = self
            .enabled_dependents(catalog, state, id)
            .iter()
            .filter(|(_, edge)| {
                !VersionReq::parse(&edge.range).is_ok_and(|range| range.matches(version))
            })
            .map(|(dependent, _)| *dependent)
            .collect();
        if blocked.is_empty() {
            Ok(())
        } else {
            Err(PluginError::DependencyInUse(blocked.join("、")))
        }
    }

    pub(super) fn protect_dependents(
        &self,
        catalog: &DesktopCatalog,
        state: &DesktopState,
        id: &str,
    ) -> Result<(), PluginError> {
        let dependent: Vec<_> = self
            .enabled_dependents(catalog, state, id)
            .iter()
            .map(|(id, _)| *id)
            .collect();
        if dependent.is_empty() {
            Ok(())
        } else {
            Err(PluginError::DependencyInUse(dependent.join("、")))
        }
    }
}
