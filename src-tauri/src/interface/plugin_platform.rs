use crate::{
    infrastructure::{
        database::{Database, account_session},
        diagnostics::Step,
        plugins::{ExecutablePlugin, Grant, PluginRegistry, blob::BlobIdentity, providers},
    },
    plugin_runtime::{
        HostCallback, PageStage, PluginCall, PluginFailure, PluginRuntime, RuntimeObserver,
        RuntimePhase,
    },
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::sync::{Mutex as AsyncMutex, oneshot, watch};

#[path = "plugin_supervision.rs"]
mod supervision;
#[path = "plugin_themes.rs"]
mod theme_resources;
use supervision::{DiagnosticSamples, Faults, StopReason, diagnostic_event};

const RPC_EVENT: &str = "bilimusic-extension-request";
const RPC_CANCELLED_EVENT: &str = "bilimusic-extension-request-cancelled";
const STOPPED_EVENT: &str = "bilimusic-extension-stopped";
const RECOVERED_EVENT: &str = "bilimusic-extension-recovered";
const MAX_PENDING: usize = 32;
const SDK_CALL_TIMEOUT: Duration = Duration::from_secs(90);
const CLOCK_RECHECK_INTERVAL: Duration = Duration::from_secs(5);

type Reply = Result<Value, PluginFailure>;

struct PendingCall {
    owner: Arc<Owner>,
    method: String,
    reply: oneshot::Sender<Reply>,
    may_show_prompt: bool,
    from_provider: bool,
}

#[derive(Default)]
pub(super) struct FrontendBridge {
    pending: Mutex<HashMap<String, PendingCall>>,
}

impl FrontendBridge {
    pub(super) async fn call(
        &self,
        app: &AppHandle,
        owner: &Arc<Owner>,
        mut call: PluginCall,
    ) -> Reply {
        if *call.cancelled.borrow() || !owner.is_current(app).await? {
            return Err(cancelled());
        }
        if (call.invocation == "extension" && call.context["context"]["queueResolution"] == true)
            || (call.invocation == "activate" && call.context["queueResolution"] == true)
        {
            if call.invocation == "extension"
                && call.context["contract"] == "bilimusic.content.browse"
                && call.method == "http.request"
            {
                let scope = owner
                    .grants
                    .iter()
                    .find(|grant| grant.name == "http.request")
                    .and_then(|grant| grant.scope.as_ref())
                    .ok_or_else(|| PluginFailure::new("permission_denied", "插件未获得联网授权"))?;
                let input = call.args.first().ok_or_else(internal)?;
                let result = tokio::select! {
                    biased;
                    _=call.cancelled.changed()=>return Err(cancelled()),
                    result=super::plugin_io::queue_http(input,scope)=>result
                };
                if *call.cancelled.borrow() || !owner.is_current(app).await? {
                    return Err(cancelled());
                }
                return result;
            }
            return super::plugin_storage::queue_read(app, owner, call).await;
        }
        if call.method == "statistics.query" {
            if !owner
                .grants
                .iter()
                .any(|grant| grant.name == "statistics.read")
            {
                return Err(PluginFailure::new(
                    "permission_denied",
                    "插件未获得统计读取授权",
                ));
            }
            let application = app.clone();
            let account = owner.account.clone();
            let args = call.args;
            let result = tauri::async_runtime::spawn_blocking(move || {
                super::plugin_statistics::query(&application, &account, args)
            })
            .await
            .map_err(|_| internal())?;
            if *call.cancelled.borrow() || !owner.is_current(app).await? {
                return Err(cancelled());
            }
            return result;
        }
        let request = uuid::Uuid::new_v4().to_string();
        let (reply, receiver) = oneshot::channel();
        let context = call
            .context
            .get("context")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let may_show_prompt = context.get("userInitiated").and_then(Value::as_bool) == Some(true)
            && matches!(
                call.method.as_str(),
                "workspace.prompt"
                    | "workspace.open"
                    | "workspace.showActions"
                    | "library.choosePlaylist"
                    | "library.commit"
                    | "chapters.commit"
                    | "downloads.request"
                    | "downloads.manage"
                    | "files.pick"
                    | "clipboard.read"
                    | "clipboard.write"
                    | "audio.sample"
                    | "accounts.connect"
                    | "accounts.disconnect"
                    | "host.requestPermission"
            );
        {
            let mut pending = self.pending.lock().map_err(|_| internal())?;
            if pending
                .values()
                .filter(|p| p.owner.instance == owner.instance)
                .count()
                >= MAX_PENDING
            {
                return Err(PluginFailure::new("limit_exceeded", "插件请求过多"));
            }
            pending.insert(
                request.clone(),
                PendingCall {
                    owner: owner.clone(),
                    method: call.method.clone(),
                    reply,
                    may_show_prompt,
                    from_provider: call.invocation == "extension",
                },
            );
        }
        struct RemovePending<'a> {
            bridge: &'a FrontendBridge,
            app: &'a AppHandle,
            request: &'a str,
            instance: &'a str,
        }
        impl Drop for RemovePending<'_> {
            fn drop(&mut self) {
                let removed = self
                    .bridge
                    .pending
                    .lock()
                    .is_ok_and(|mut pending| pending.remove(self.request).is_some());
                if removed {
                    let _ = self.app.emit_to(
                        "main",
                        RPC_CANCELLED_EVENT,
                        json!({
                            "request": self.request,
                            "instance": self.instance,
                        }),
                    );
                }
            }
        }
        let _guard = RemovePending {
            bridge: self,
            app,
            request: &request,
            instance: &owner.instance,
        };
        app.emit_to(
            "main",
            RPC_EVENT,
            json!({
                "request": request,
                "plugin": &owner.id,
                "version": &owner.version,
                "instance": &owner.instance,
                "method": call.method,
                "args": call.args,
                "context": context,
                "manifest": &owner.manifest,
                "grants": &owner.grants,
            }),
        )
        .map_err(|_| internal())?;
        let result = tokio::select! {
            biased;
            _ = call.cancelled.changed() => return Err(cancelled()),
            result = tokio::time::timeout(SDK_CALL_TIMEOUT, receiver) => {
                result
                    .map_err(|_| PluginFailure::new("timeout", "插件请求超时"))?
                    .map_err(|_| cancelled())?
            }
        };
        if owner.is_current(app).await? {
            result
        } else {
            Err(cancelled())
        }
    }

    fn cancel(&self, instance: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.retain(|_, call| call.owner.instance != instance);
        }
    }
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ManifestView {
    manifest: Value,
    digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_documents: Option<Value>,
    grants: Vec<Grant>,
}

pub(super) struct Owner {
    pub(super) id: String,
    pub(super) version: String,
    digest: String,
    pub(super) instance: String,
    account: String,
    manifest: Value,
    grants: Vec<Grant>,
    blob_identity: Option<BlobIdentity>,
    pub(super) active: AtomicBool,
    authority_expires_at: AtomicU64,
    authority_epoch: u64,
}

pub(super) struct Instance {
    pub(super) owner: Arc<Owner>,
    pub(super) runtime: PluginRuntime,
    pub(super) opened_pages: Mutex<std::collections::HashSet<String>>,
}

#[derive(Default)]
pub struct PluginHost {
    instances: AsyncMutex<HashMap<String, Arc<Instance>>>,
    publication_monitor: AtomicBool,
    starting: Mutex<HashMap<String, Weak<AsyncMutex<()>>>>,
    generation: watch::Sender<u64>,
    safe_mode: Mutex<Option<bool>>,
    exit_phase: AtomicU8,
    faults: Mutex<Faults>,
    samples: Mutex<DiagnosticSamples>,
    pub(super) bridge: Arc<FrontendBridge>,
    pub(super) pages: super::plugin_pages::PluginPages,
}

impl PluginHost {
    pub(super) fn monitor_publication(&self, app: &AppHandle) {
        if self.publication_monitor.swap(true, Ordering::AcqRel) {
            return;
        }
        let app = app.clone();
        let registry = app.state::<PluginRegistry>();
        let mut changes = registry.desktop_authority_changes();
        let mut prior_epoch = registry.executable_epoch_stamp();
        tauri::async_runtime::spawn(async move {
            let host = app.state::<PluginHost>();
            let registry = app.state::<PluginRegistry>();
            let mut prior_usable = true;
            while host.exit_phase.load(Ordering::Acquire) == 0 {
                let publication_changed = changes.has_changed().unwrap_or(false);
                if publication_changed {
                    changes.borrow_and_update();
                }
                let epoch = registry.executable_epoch_stamp();
                let expires_at = registry.executable_catalog_expires_at();
                if (expires_at.is_none() && prior_usable) || prior_epoch != epoch {
                    host.stop_instances(&app, StopReason::CatalogUnavailable)
                        .await;
                    if expires_at.is_none() {
                        registry.remember_desktop_expiry().await;
                    }
                }
                if let Some(due) = expires_at
                    && publication_changed
                {
                    let mut instances = host.instances.lock().await;
                    instances.retain(|id, instance| {
                        let owner = &instance.owner;
                        let authorized = registry.executable_release_authorized(
                            id,
                            &owner.version,
                            &owner.digest,
                        );
                        if !authorized {
                            host.stop_instance(&app, instance, StopReason::Revoked);
                        } else {
                            owner.authority_expires_at.store(due, Ordering::Release);
                        }
                        authorized
                    });
                }
                prior_epoch = epoch;
                prior_usable = expires_at.is_some();
                let delay = expires_at
                    .zip(registry.executable_authority_time())
                    .map(|(due, now)| Duration::from_secs(due).saturating_sub(now))
                    .unwrap_or(CLOCK_RECHECK_INTERVAL)
                    .min(CLOCK_RECHECK_INTERVAL);
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    change = changes.changed() => {
                        if change.is_err() {
                            break;
                        }
                        changes.mark_changed();
                    }
                }
            }
        });
    }

    pub(super) fn safe_mode(&self, app: &AppHandle) -> Result<bool, PluginFailure> {
        let mut cached = self.safe_mode.lock().map_err(|_| internal())?;
        if let Some(enabled) = *cached {
            return Ok(enabled);
        }
        let enabled = safe_mode_path(app)?.try_exists().map_err(|_| internal())?;
        *cached = Some(enabled);
        Ok(enabled)
    }

    fn invalidate(&self) {
        self.generation
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }

    pub(super) fn generation(&self) -> watch::Receiver<u64> {
        self.generation.subscribe()
    }

    fn record_fault(&self, id: &str, digest: &str) {
        if let Ok(mut faults) = self.faults.lock() {
            faults.record(id, digest, Instant::now());
        }
    }

    fn cooling_down(&self, id: &str, digest: &str) -> Result<bool, PluginFailure> {
        let mut faults = self.faults.lock().map_err(|_| internal())?;
        Ok(faults.cooling_down(id, digest, Instant::now()))
    }

    pub(super) fn pending_owner(
        &self,
        request: &str,
        method: &str,
    ) -> Result<Arc<Owner>, PluginFailure> {
        self.bridge
            .pending
            .lock()
            .map_err(|_| internal())?
            .get(request)
            .filter(|pending| {
                pending.method == method && pending.owner.active.load(Ordering::Acquire)
            })
            .map(|pending| pending.owner.clone())
            .ok_or_else(cancelled)
    }

    fn provider_caller(
        &self,
        request: &str,
        provider: &str,
        contract: &str,
        account: &str,
    ) -> Result<Arc<Owner>, PluginFailure> {
        let pending = self.bridge.pending.lock().map_err(|_| internal())?;
        let call = pending
            .get(request)
            .filter(|call| {
                call.method == "extensions.call" && call.owner.active.load(Ordering::Acquire)
            })
            .ok_or_else(cancelled)?;
        if call.from_provider || call.owner.id == provider {
            return Err(PluginFailure::new("conflict", "插件不能递归调用扩展接口"));
        }
        if call.owner.account() != account
            || !providers::permits(
                &call.owner.grants,
                "extensions.call",
                contract,
                Some(provider),
            )
        {
            return Err(PluginFailure::new("permission_denied", "超出调用授权范围"));
        }
        Ok(call.owner.clone())
    }

    pub(super) fn prompted_owner(
        &self,
        request: &str,
        methods: &[&str],
    ) -> Result<Arc<Owner>, PluginFailure> {
        self.bridge
            .pending
            .lock()
            .map_err(|_| internal())?
            .get(request)
            .filter(|pending| {
                pending.may_show_prompt
                    && methods.contains(&pending.method.as_str())
                    && pending.owner.active.load(Ordering::Acquire)
            })
            .map(|pending| pending.owner.clone())
            .ok_or_else(cancelled)
    }

    pub(super) async fn page_owner(&self, instance: &str) -> Result<Arc<Instance>, PluginFailure> {
        let instances = self.instances.lock().await;
        instances
            .values()
            .find(|current| {
                current.owner.instance == instance
                    && current.owner.active.load(Ordering::Acquire)
                    && current.runtime.is_running()
            })
            .cloned()
            .ok_or_else(cancelled)
    }

    async fn reconcile(
        &self,
        app: &AppHandle,
        plugins: &[ExecutablePlugin],
    ) -> Result<bool, PluginFailure> {
        let verified: HashMap<_, _> = plugins
            .iter()
            .map(|plugin| (plugin.manifest.id.as_str(), plugin))
            .collect();
        let mut instances = self.instances.lock().await;
        if self.safe_mode(app)? {
            return Ok(false);
        }
        let registry = app.state::<PluginRegistry>();
        instances.retain(|id, instance| {
            let owner = &instance.owner;
            let keep = instance.runtime.is_running()
                && verified
                    .get(id.as_str())
                    .is_some_and(|plugin| owner.matches_plugin(plugin));
            if !keep {
                let reason = match verified.get(id.as_str()) {
                    Some(plugin) if owner.digest != plugin.digest => StopReason::Updated,
                    Some(_) => StopReason::PermissionChanged,
                    None if registry.executable_revoked(id, &owner.version) => StopReason::Revoked,
                    None => StopReason::Disabled,
                };
                self.stop_instance(app, instance, reason);
            }
            keep
        });
        Ok(true)
    }

    fn stop_instance(
        &self,
        app: &AppHandle,
        instance: &Arc<Instance>,
        reason: StopReason,
    ) -> tauri::async_runtime::JoinHandle<()> {
        let owner = &instance.owner;
        owner.active.store(false, Ordering::Release);
        self.pages.close_instance(&owner.instance);
        app.state::<PluginRegistry>().clear_verified_packages();
        self.bridge.cancel(&owner.instance);
        instance.runtime.begin_deactivation(reason.as_str());
        let _ = app.emit_to("main", STOPPED_EVENT, &owner.instance);
        let instance = instance.clone();
        tauri::async_runtime::spawn(async move { instance.runtime.finish_deactivation().await })
    }

    async fn stop_instances(&self, app: &AppHandle, reason: StopReason) {
        app.state::<PluginRegistry>().clear_verified_packages();
        self.invalidate();
        let stops = self
            .instances
            .lock()
            .await
            .drain()
            .map(|(_, instance)| self.stop_instance(app, &instance, reason))
            .collect::<Vec<_>>();
        futures_util::future::join_all(stops).await;
    }

    #[cfg(desktop)]
    pub(crate) fn defer_exit(
        &self,
        app: &AppHandle,
        code: Option<i32>,
        api: &tauri::ExitRequestApi,
    ) {
        if code == Some(tauri::RESTART_EXIT_CODE) || self.exit_phase.load(Ordering::Acquire) == 2 {
            return;
        }
        api.prevent_exit();
        if self
            .exit_phase
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let _ = crate::desktop_media::emit_action(app, "pause", 0.);
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let host = app.state::<PluginHost>();
                host.stop_instances(&app, StopReason::Shutdown).await;
                host.exit_phase.store(2, Ordering::Release);
                app.exit(code.unwrap_or_default());
            });
        }
    }

    async fn start(
        &self,
        app: &AppHandle,
        plugin: &ExecutablePlugin,
        account: String,
        activation: Value,
    ) -> Result<Arc<Instance>, PluginFailure> {
        let id = &plugin.manifest.id;
        if self.exit_phase.load(Ordering::Acquire) != 0 {
            return Err(cancelled());
        }
        if self.safe_mode(app)? {
            return Err(PluginFailure::new("plugin_safe_mode", "插件安全模式已开启"));
        }
        let generation = *self.generation.borrow();
        let starting = {
            let mut starting = self.starting.lock().map_err(|_| internal())?;
            starting.retain(|_, lock| lock.strong_count() > 0);
            if let Some(lock) = starting.get(id).and_then(Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(AsyncMutex::new(()));
                starting.insert(id.clone(), Arc::downgrade(&lock));
                lock
            }
        };
        let _start = starting.lock().await;
        let still_current = || {
            generation == *self.generation.borrow()
                && current_account(app).is_ok_and(|current| current == account)
        };
        if !still_current() {
            return Err(cancelled());
        }
        let registry = app.state::<PluginRegistry>();
        let installed = if registry
            .is_active_executable(id, &plugin.digest, &plugin.grants)
            .await
        {
            None
        } else {
            Some(registry.active_executable(id).await.ok_or_else(cancelled)?)
        };
        let plugin = installed.as_ref().unwrap_or(plugin);
        self.monitor_publication(app);
        if plugin.manifest.entry.is_none() {
            return Err(PluginFailure::new("unsupported", "主题包没有程序入口"));
        }
        let error = match self
            .start_active(app, plugin, &account, activation.clone(), generation)
            .await
        {
            Ok(instance) => return Ok(instance),
            Err(error) => error,
        };
        if !still_current() || !startup_failure_is_recoverable(&error) {
            return Err(error);
        }
        let database = app.state::<Database>();
        let Some(previous) = registry
            .recover_executable(id, &plugin.digest, &plugin.grants, || {
                if generation != *self.generation.borrow() {
                    return None;
                }
                super::plugin_storage::lock_storage_account(&database, &account).ok()
            })
            .await
        else {
            return Err(error);
        };
        let _ = app.emit_to(
            "main",
            RECOVERED_EVENT,
            json!({"plugin": id, "version": previous.manifest.version.to_string()}),
        );
        self.start_active(app, &previous, &account, activation, generation)
            .await
    }

    async fn start_active(
        &self,
        app: &AppHandle,
        plugin: &ExecutablePlugin,
        account: &str,
        activation: Value,
        generation: u64,
    ) -> Result<Arc<Instance>, PluginFailure> {
        if generation != *self.generation.borrow()
            || current_account(app)? != account
            || self.safe_mode(app)?
            || !app.state::<PluginRegistry>().executable_release_authorized(
                &plugin.manifest.id,
                &plugin.manifest.version.to_string(),
                &plugin.digest,
            )
        {
            return Err(cancelled());
        }
        let id = plugin.manifest.id.clone();
        if self.cooling_down(&id, &plugin.digest)? {
            return Err(PluginFailure::new(
                "plugin_cooldown",
                "此插件多次异常退出，请稍后重试或恢复上一版本",
            ));
        }
        let version = plugin.manifest.version.to_string();
        let digest = plugin.digest.clone();
        let manifest = serde_json::to_value(&plugin.manifest).map_err(|_| internal())?;
        let grants = plugin.grants.clone();
        let registry = app.state::<PluginRegistry>();
        let blob_identity = registry.blob_identity(&id);
        let authority_epoch = registry.executable_epoch_stamp();
        let authority_expires_at = registry
            .executable_catalog_expires_at()
            .ok_or_else(cancelled)?;
        let entry = manifest
            .get("entry")
            .and_then(Value::as_str)
            .ok_or_else(|| PluginFailure::new("unsupported", "主题包没有程序入口"))?;
        let source = plugin
            .asset(entry)
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .ok_or_else(|| PluginFailure::new("invalid_argument", "插件入口无效"))?
            .to_owned();
        {
            let mut instances = self.instances.lock().await;
            if let Some(current) = instances.get(&id) {
                if current.runtime.is_running()
                    && current.owner.matches_plugin(plugin)
                    && current.owner.authority_active(app)
                    && current.owner.account == account
                {
                    return Ok(current.clone());
                }
                let reason = if current.owner.account != account {
                    StopReason::AccountChanged
                } else if current.owner.digest != plugin.digest {
                    StopReason::Updated
                } else {
                    StopReason::PermissionChanged
                };
                self.stop_instance(app, current, reason);
                instances.remove(&id);
            }
        }
        let owner = Arc::new(Owner {
            id: id.clone(),
            version: version.clone(),
            digest,
            instance: uuid::Uuid::new_v4().to_string(),
            account: account.to_owned(),
            manifest,
            grants,
            blob_identity,
            active: AtomicBool::new(true),
            authority_expires_at: AtomicU64::new(authority_expires_at),
            authority_epoch,
        });
        let callback_owner = owner.clone();
        let bridge = self.bridge.clone();
        let handle = app.clone();
        let callback: HostCallback = Arc::new(move |call| {
            let owner = callback_owner.clone();
            let bridge = bridge.clone();
            let app = handle.clone();
            Box::pin(async move {
                let host = app.state::<PluginHost>();
                if generation != *host.generation.borrow() {
                    return Err(cancelled());
                }
                bridge.call(&app, &owner, call).await
            })
        });
        let diagnostics_app = app.clone();
        let plugin_id = id.clone();
        let plugin_digest = owner.digest.clone();
        let observer: RuntimeObserver = Arc::new(move |operation, phase, duration, failure| {
            if matches!(phase, RuntimePhase::Exit)
                || matches!(phase, RuntimePhase::Activate)
                    && failure.is_some_and(startup_failure_is_recoverable)
            {
                diagnostics_app
                    .state::<PluginHost>()
                    .record_fault(&plugin_id, &plugin_digest);
            }
            let step = match phase {
                RuntimePhase::Activate => Step::PluginActivate,
                RuntimePhase::Queue => Step::PluginQueue,
                RuntimePhase::Execute => Step::PluginExecute,
                RuntimePhase::Capability => Step::PluginCapability,
                RuntimePhase::Deactivate => Step::PluginDeactivate,
                RuntimePhase::Exit => Step::PluginExit,
            };
            diagnostic_event(
                &diagnostics_app,
                operation,
                &plugin_id,
                &version,
                step,
                duration,
                failure,
            );
        });
        let mut changes = self.generation();
        let runtime = if *changes.borrow() != generation {
            Err(cancelled())
        } else {
            tokio::select! {
                biased;
                _ = changes.changed() => Err(cancelled()),
                runtime = PluginRuntime::start_observed(source, activation, callback, observer) => runtime,
            }
        };
        let verified = if runtime.is_ok() {
            app.state::<PluginRegistry>().active_executable(&id).await
        } else {
            None
        };
        let mut instances = self.instances.lock().await;
        let ready = runtime.and_then(|runtime| {
            if generation == *self.generation.borrow()
                && current_account(app)? == owner.account
                && owner.authority_active(app)
                && app.state::<PluginRegistry>().executable_release_authorized(
                    &id,
                    &owner.version,
                    &owner.digest,
                )
                && verified
                    .as_ref()
                    .is_some_and(|current| owner.matches_plugin(current))
            {
                Ok(runtime)
            } else {
                Err(cancelled())
            }
        });
        match ready {
            Ok(runtime) => {
                let instance = Arc::new(Instance {
                    owner,
                    runtime,
                    opened_pages: Mutex::default(),
                });
                instances.insert(id.clone(), instance.clone());
                let observed = instance.clone();
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    observed.runtime.closed().await;
                    let host = app.state::<PluginHost>();
                    let mut instances = host.instances.lock().await;
                    if instances
                        .get(&id)
                        .is_some_and(|current| Arc::ptr_eq(current, &observed))
                    {
                        instances.remove(&id);
                        host.stop_instance(&app, &observed, StopReason::Shutdown);
                    }
                });
                Ok(instance)
            }
            Err(error) => {
                owner.active.store(false, Ordering::Release);
                self.bridge.cancel(&owner.instance);
                let _ = app.emit_to("main", STOPPED_EVENT, &owner.instance);
                Err(error)
            }
        }
    }
}

fn startup_failure_is_recoverable(failure: &PluginFailure) -> bool {
    matches!(
        failure.code.as_str(),
        "internal" | "timeout" | "unsupported" | "invalid_argument" | "limit_exceeded"
    )
}

impl Owner {
    pub(super) fn authority_active(&self, app: &AppHandle) -> bool {
        let registry = app.state::<PluginRegistry>();
        self.active.load(Ordering::Acquire)
            && self.authority_epoch == registry.executable_epoch_stamp()
            && registry.executable_authority_time().is_some_and(|now| {
                now < Duration::from_secs(self.authority_expires_at.load(Ordering::Acquire))
            })
    }

    pub(super) fn report_page(
        &self,
        app: &AppHandle,
        operation: &str,
        started: Instant,
        failure: Option<&PluginFailure>,
    ) {
        diagnostic_event(
            app,
            operation,
            &self.id,
            &self.version,
            Step::PluginRender,
            started.elapsed(),
            failure,
        );
    }

    pub(super) fn report_package_check(&self, app: &AppHandle, operation: &str, elapsed: Duration) {
        diagnostic_event(
            app,
            operation,
            &self.id,
            &self.version,
            Step::PluginPackageCheck,
            elapsed,
            None,
        );
    }

    pub(super) fn report_page_stage(
        &self,
        app: &AppHandle,
        operation: &str,
        stage: PageStage,
        elapsed: Duration,
    ) {
        let step = match stage {
            PageStage::Created => Step::PluginPageCreated,
            PageStage::Loaded => Step::PluginPageLoaded,
            PageStage::Painted => Step::PluginPagePainted,
            PageStage::Visible => Step::PluginPageVisible,
            PageStage::Reopened => Step::PluginPageReopened,
            PageStage::Presented(_, _, true) => Step::PluginPageRestored,
            PageStage::Presented(_, _, false) => Step::PluginPagePresented,
        };
        diagnostic_event(app, operation, &self.id, &self.version, step, elapsed, None);
    }

    pub(super) fn allows_service_read(&self, route: &str, provider: Option<&str>) -> bool {
        let permits = |name: &str, field: &str, value: &str| {
            self.grants
                .iter()
                .find(|grant| grant.name == name)
                .and_then(|grant| grant.scope.as_ref())
                .and_then(|scope| scope[field].as_array())
                .is_some_and(|entries| entries.iter().any(|entry| entry.as_str() == Some(value)))
        };
        permits("accounts.request", "routes", route)
            && provider.is_none_or(|id| permits("accounts.connect", "providers", id))
    }

    pub(super) fn storage_identity(&self) -> (&str, &[Grant]) {
        (&self.digest, &self.grants)
    }

    /// Publisher identity captured when this instance started. Blob data
    /// recorded under a different publisher is not mounted.
    pub(super) fn blob_identity(&self) -> Option<&BlobIdentity> {
        self.blob_identity.as_ref()
    }

    pub(super) fn account(&self) -> &str {
        &self.account
    }

    pub(super) fn matches_plugin(&self, plugin: &ExecutablePlugin) -> bool {
        self.active.load(Ordering::Acquire)
            && self.id == plugin.manifest.id
            && self.digest == plugin.digest
            && self.grants == plugin.grants
    }

    pub(super) async fn is_current(&self, app: &AppHandle) -> Result<bool, PluginFailure> {
        if !self.authority_active(app) || current_account(app)? != self.account {
            return Ok(false);
        }
        let registry = app.state::<PluginRegistry>();
        Ok(registry
            .is_active_executable(&self.id, &self.digest, &self.grants)
            .await
            && self.authority_active(app)
            && current_account(app)? == self.account)
    }
}

pub(super) fn main_window(window: &WebviewWindow) -> Result<(), PluginFailure> {
    if window.label() != "main" {
        return Err(PluginFailure::new(
            "permission_denied",
            "此操作需要 BiliMusic 主窗口",
        ));
    }
    Ok(())
}

fn cancelled() -> PluginFailure {
    PluginFailure::new("cancelled", "插件操作已取消")
}
fn internal() -> PluginFailure {
    PluginFailure::new("internal", "插件宿主暂时不可用")
}

fn safe_mode_path(app: &AppHandle) -> Result<std::path::PathBuf, PluginFailure> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|_| internal())?
        .join("plugin-safe-mode"))
}

pub(crate) fn purge_page_cache(app: &AppHandle) {
    if let Some(registry) = app.try_state::<PluginRegistry>() {
        registry.clear_verified_packages();
    }
    if let Some(host) = app.try_state::<PluginHost>() {
        host.pages.purge_positions();
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_page_acceleration(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    enabled: Option<bool>,
    purge: Option<bool>,
) -> Result<bool, PluginFailure> {
    main_window(&window)?;

    let active = registry
        .page_acceleration(enabled)
        .map_err(|_| internal())?;
    if !active || purge == Some(true) {
        purge_page_cache(window.app_handle());
    }
    Ok(active)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_safe_mode(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
) -> Result<bool, PluginFailure> {
    main_window(&window)?;
    host.safe_mode(window.app_handle())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_set_safe_mode(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    enabled: bool,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    {
        let mut cached = host.safe_mode.lock().map_err(|_| internal())?;
        let path = safe_mode_path(window.app_handle())?;
        if enabled {
            std::fs::create_dir_all(path.parent().ok_or_else(internal)?).map_err(|_| internal())?;
            std::fs::File::create(&path).map_err(|_| internal())?;
            host.invalidate();
        } else if let Err(error) = std::fs::remove_file(&path)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(internal());
        }
        *cached = Some(enabled);
    }
    if enabled {
        host.stop_instances(window.app_handle(), StopReason::SafeMode)
            .await;
    }
    Ok(())
}

pub(super) fn current_account(app: &AppHandle) -> Result<String, PluginFailure> {
    let database = app.state::<Database>();
    let connection = database.0.lock().map_err(|_| internal())?;
    account_session(&connection).map_err(|_| internal())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_active(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
) -> Result<Vec<ManifestView>, PluginFailure> {
    main_window(&window)?;
    if host.safe_mode(window.app_handle())? {
        return Ok(Vec::new());
    }
    super::plugins::detect_plugin_web_view(window.app_handle(), &registry).await;
    let plugins = registry.active_executables().await;
    if !host.reconcile(window.app_handle(), &plugins).await? {
        return Ok(Vec::new());
    }
    plugins
        .iter()
        .map(|plugin| {
            Ok(ManifestView {
                digest: plugin.digest.clone(),
                icon_documents: plugin.contribution_icons(),
                manifest: serde_json::to_value(&plugin.manifest).map_err(|_| internal())?,
                grants: plugin.grants.clone(),
            })
        })
        .collect()
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    running: bool,
    cooling_down: bool,
    safe_mode: bool,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_runtime_status(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    plugin_id: String,
) -> Result<RuntimeStatus, PluginFailure> {
    main_window(&window)?;
    let safe_mode = host.safe_mode(window.app_handle())?;
    let active = registry.active_executable(&plugin_id).await;
    let cooling_down = match &active {
        Some(plugin) => host.cooling_down(&plugin_id, &plugin.digest)?,
        None => false,
    };
    let running = !safe_mode
        && host
            .instances
            .lock()
            .await
            .get(&plugin_id)
            .is_some_and(|instance| {
                instance.runtime.is_running()
                    && active
                        .as_ref()
                        .is_some_and(|plugin| instance.owner.matches_plugin(plugin))
            });
    Ok(RuntimeStatus {
        running,
        cooling_down,
        safe_mode,
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_retry_runtime(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    plugin_id: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .ok_or_else(cancelled)?;
    if host.safe_mode(window.app_handle())? {
        return Err(cancelled());
    }
    host.faults
        .lock()
        .map_err(|_| internal())?
        .retry(&plugin_id, &plugin.digest);
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    plugin_id: String,
    version: semver::Version,
    theme_id: String,
) -> Result<theme_resources::ThemeView, PluginFailure> {
    main_window(&window)?;
    let missing = || PluginFailure::new("not_found", "插件主题未启用或已不可用");
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .filter(|plugin| plugin.manifest.version == version)
        .ok_or_else(missing)?;
    theme_resources::theme(&plugin, &theme_id).ok_or_else(missing)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_icon_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
    plugin_id: String,
    version: semver::Version,
    theme_id: String,
    preview: Option<bool>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let missing = || PluginFailure::new("not_found", "图标主题未启用或已不可用");
    if host.safe_mode(window.app_handle())? {
        return Err(missing());
    }
    let document = if preview.unwrap_or(false) {
        registry
            .preview_icon_theme(&plugin_id, &version, &theme_id)
            .await
    } else {
        registry
            .active_executable(&plugin_id)
            .await
            .filter(|plugin| plugin.manifest.version == version)
            .and_then(|plugin| theme_resources::icon_theme(&plugin, &theme_id))
    };
    if host.safe_mode(window.app_handle())? {
        return Err(missing());
    }
    document.ok_or_else(missing)
}

#[cfg(desktop)]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_current_icon_theme(
    window: WebviewWindow,
    registry: State<'_, PluginRegistry>,
    host: State<'_, PluginHost>,
) -> Result<Option<Value>, PluginFailure> {
    if !matches!(
        window.label(),
        "tray-player" | "floating-lyrics" | "floating-lyrics-unlock"
    ) {
        return Err(PluginFailure::new(
            "permission_denied",
            "此操作需要 BiliMusic 附属窗口",
        ));
    }
    if host.safe_mode(window.app_handle())? {
        return Ok(None);
    }
    let document = registry.current_icon_theme().await;
    Ok(if host.safe_mode(window.app_handle())? {
        None
    } else {
        document
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_task_scope(
    window: WebviewWindow,
    database: State<'_, Database>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let connection = database.0.lock().map_err(|_| internal())?;
    Ok(json!({
        "partition": super::playlist_import::scope(&connection),
        "session": account_session(&connection).map_err(|_| internal())?,
    }))
}

fn scheduled_command_allowed(commands: Option<&Value>, grants: &[Grant], command: &str) -> bool {
    let declared = commands.and_then(Value::as_array).is_some_and(|items| {
        items
            .iter()
            .any(|item| item["id"].as_str() == Some(command))
    });
    declared
        && grants.iter().any(|grant| {
            grant.name == "tasks.background"
                && grant
                    .scope
                    .as_ref()
                    .and_then(|scope| scope["commands"].as_array())
                    .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(command)))
        })
}

pub(super) async fn call_provider(
    app: &AppHandle,
    host: &PluginHost,
    plugin: &ExecutablePlugin,
    caller_request: Option<&str>,
    queue_resolution: bool,
    account: String,
    mut payload: Value,
) -> Reply {
    const MAX_INPUT: usize = 64 * 1024;
    const MAX_OUTPUT: usize = 256 * 1024;
    if serde_json::to_vec(&payload).map_or(true, |bytes| bytes.len() > MAX_INPUT) {
        return Err(PluginFailure::new("limit_exceeded", "扩展接口参数过大"));
    }
    let invalid = || PluginFailure::new("invalid_argument", "扩展接口参数无效");
    let contract = payload
        .get("contract")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?
        .to_owned();
    let version = payload
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(invalid)?;
    if !providers::host_route(
        &contract,
        version,
        &payload,
        caller_request.is_some(),
        &plugin.digest,
    ) {
        return Err(PluginFailure::new(
            "permission_denied",
            "内容来源未授权或已变更",
        ));
    }
    payload
        .as_object_mut()
        .ok_or_else(invalid)?
        .remove("digest");
    let provider = &plugin.manifest.id;
    let caller = caller_request
        .map(|request| host.provider_caller(request, provider, &contract, &account))
        .transpose()?;
    if !providers::permits(&plugin.grants, "extensions.provide", &contract, None) {
        return Err(PluginFailure::new(
            "permission_denied",
            "提供方没有此扩展接口的授权",
        ));
    }
    if plugin.manifest.host_api_version >= 2 {
        let registered = plugin
            .manifest
            .contributes
            .get("providers")
            .and_then(Value::as_array);
        let id = payload.get("id").and_then(Value::as_str);
        if !registered.is_some_and(|entries| {
            entries.iter().any(|entry| {
                entry["contract"] == contract
                    && entry["version"] == version
                    && id.is_none_or(|id| entry["id"] == id)
            })
        }) {
            return Err(PluginFailure::new("not_found", "插件未声明可用的扩展接口"));
        }
    }
    // A provider invocation never carries a user gesture or the caller's permissions.
    payload["context"] = match &caller {
        Some(caller) => json!({"fromExtension": caller.id}),
        None if queue_resolution => json!({"queueResolution":true}),
        None => json!({}),
    };
    let mut activation = json!({"reason":"provider"});
    if queue_resolution {
        activation["queueResolution"] = json!(true);
    }
    let operation = async {
        let instance = host.start(app, plugin, account.clone(), activation).await?;
        let result = instance.runtime.invoke("extension", payload).await?;
        if !instance.owner.is_current(app).await? {
            return Err(cancelled());
        }
        if serde_json::to_vec(&result).map_or(true, |bytes| bytes.len() > MAX_OUTPUT) {
            return Err(PluginFailure::new("limit_exceeded", "扩展接口返回内容过大"));
        }
        Ok(result)
    };
    let caller_stopped = async {
        let Some(request) = caller_request else {
            return std::future::pending::<()>().await;
        };
        loop {
            if host
                .provider_caller(request, provider, &contract, &account)
                .is_err()
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::select! {
        biased;
        _ = caller_stopped => Err(cancelled()),
        outcome = tokio::time::timeout(Duration::from_secs(8), operation) => {
            let result = outcome.map_err(|_| PluginFailure::new("timeout", "扩展接口响应超时"))??;
            if let Some(request) = caller_request {
                host.provider_caller(request, provider, &contract, &account)?;
            }
            Ok(result)
        }
    }
}

fn instance_event_allowed(event: &Value, grants: &[Grant]) -> bool {
    match event.as_str() {
        Some("settings.changed") => true,
        Some("storage.changed") => grants.iter().any(|grant| grant.name == "storage.blob"),
        _ => false,
    }
}

#[test]
fn netease_account_routes_require_both_provider_and_exact_operation_grants() {
    let routes: Value = serde_json::from_str(include_str!(
        "../../../src/services/applicationServiceRoutes.json"
    ))
    .unwrap();
    let mut owner = Owner {
        id: "example.reader".into(),
        blob_identity: None,
        version: "1.0.0".into(),
        digest: String::new(),
        instance: "run".into(),
        account: "current".into(),
        manifest: json!({}),
        grants: vec![],
        active: AtomicBool::new(true),
        authority_expires_at: AtomicU64::new(u64::MAX),
        authority_epoch: 1,
    };
    let mut checked = 0;
    for (name, route) in routes.as_object().unwrap() {
        if route["provider"] != "netease" || route["kind"] != "account" {
            continue;
        }
        let grant = |key: &str, scope| Grant {
            name: key.into(),
            scope: Some(scope),
        };
        let connect = grant("accounts.connect", json!({"providers":["netease"]}));
        let request = grant("accounts.request", json!({"routes":[name]}));
        let denied = [
            vec![],
            vec![connect.clone()],
            vec![request.clone()],
            vec![
                connect.clone(),
                grant(
                    "accounts.request",
                    json!({"routes":["netease.legacy-daily"]}),
                ),
            ],
            vec![
                request.clone(),
                grant("accounts.connect", json!({"providers":["bilibili"]})),
            ],
        ];
        for grants in denied {
            owner.grants = grants;
            assert!(!owner.allows_service_read(name, Some("netease")), "{name}");
        }
        owner.grants = vec![connect, request];
        assert!(owner.allows_service_read(name, Some("netease")), "{name}");
        checked += 1;
    }
    assert!(checked >= 17);
}

#[cfg(test)]
#[test]
fn blob_instance_events_require_storage_grant() {
    let grants = [Grant {
        name: "storage.blob".into(),
        scope: None,
    }];
    assert!(instance_event_allowed(&json!("settings.changed"), &[]));
    assert!(!instance_event_allowed(&json!("storage.changed"), &[]));
    assert!(instance_event_allowed(&json!("storage.changed"), &grants));
    assert!(!instance_event_allowed(&json!("tasks.changed"), &grants));
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_dispatch(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    plugin_id: String,
    kind: String,
    mut payload: Value,
    expected_instance: Option<String>,
    caller_request: Option<String>,
) -> Reply {
    main_window(&window)?;
    let registry = window.state::<PluginRegistry>();
    if !matches!(kind.as_str(), "command" | "event" | "extension") {
        return Err(PluginFailure::new("invalid_argument", "插件触发类型无效"));
    }
    let account = current_account(window.app_handle())?;
    // A usage snapshot belongs to a live subscriber. Never start a new plugin for it.
    if expected_instance.is_some() || (kind == "event" && payload["event"] == "storage.changed") {
        let expected = expected_instance.ok_or_else(cancelled)?;
        let instance = host.page_owner(&expected).await?;
        if instance.owner.id != plugin_id
            || instance.owner.account() != account
            || kind != "event"
            || !instance_event_allowed(&payload["event"], &instance.owner.grants)
            || !instance.owner.is_current(window.app_handle()).await?
        {
            return Err(cancelled());
        }
        return instance.runtime.invoke(&kind, payload).await;
    }
    let task_account = payload
        .as_object_mut()
        .and_then(|data| data.remove("taskAccount"));
    let scheduled = kind == "command" && payload["context"]["trigger"].as_str() == Some("schedule");
    let event = payload.get("event").and_then(Value::as_str);
    let task_event = kind == "event" && event == Some("tasks.changed");
    let task_invocation = scheduled || task_event;
    if task_invocation && task_account.as_ref().and_then(Value::as_str) != Some(account.as_str()) {
        return Err(PluginFailure::new("stale_context", "插件任务账号已切换"));
    }
    let checked = Instant::now();
    let plugin = registry
        .active_executable(&plugin_id)
        .await
        .ok_or_else(|| PluginFailure::new("not_found", "插件未启用或已不可用"))?;
    let version = plugin.manifest.version.to_string();
    diagnostic_event(
        window.app_handle(),
        &uuid::Uuid::new_v4().to_string(),
        &plugin_id,
        &version,
        Step::PluginPackageCheck,
        checked.elapsed(),
        None,
    );
    if kind == "extension" {
        return call_provider(
            window.app_handle(),
            &host,
            &plugin,
            caller_request.as_deref(),
            false,
            account,
            payload,
        )
        .await;
    }
    let command = if task_event {
        payload["payload"]["value"]["command"].as_str()
    } else {
        payload["id"].as_str()
    }
    .unwrap_or_default();
    let scope_error = || PluginFailure::new("permission_denied", "未授权执行这个后台命令");
    if task_invocation
        && !scheduled_command_allowed(
            plugin.manifest.contributes.get("commands"),
            &plugin.grants,
            command,
        )
    {
        return Err(scope_error());
    }
    let reason = match kind.as_str() {
        "event" if event == Some("views.slotVisibilityChanged") => "slot",
        "event" => "event",
        "extension" => "provider",
        "command" if scheduled => "task",
        _ => "command",
    };
    let mut activation = json!({"reason": reason});
    if let Some(event) = event.filter(|_| kind == "event") {
        activation["event"] = Value::String(event.to_owned());
    }
    let instance = host
        .start(window.app_handle(), &plugin, account, activation)
        .await?;
    if task_invocation {
        let owner = &instance.owner;
        if !scheduled_command_allowed(
            owner.manifest["contributes"].get("commands"),
            &owner.grants,
            command,
        ) {
            return Err(scope_error());
        }
        if !owner.is_current(window.app_handle()).await? {
            return Err(cancelled());
        }
    }
    instance.runtime.invoke(&kind, payload).await
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_complete(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    request: String,
    result: Option<Value>,
    error: Option<PluginFailure>,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let pending = host
        .bridge
        .pending
        .lock()
        .map_err(|_| internal())?
        .remove(&request)
        .ok_or_else(cancelled)?;
    let reply = match error {
        Some(error) => Err(error),
        None => Ok(result.unwrap_or(Value::Null)),
    };
    let _ = pending.reply.send(reply);
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_focus_main(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    request: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let show = host
        .bridge
        .pending
        .lock()
        .map_err(|_| internal())?
        .get(&request)
        .is_some_and(|pending| pending.may_show_prompt);
    if !show {
        return Err(PluginFailure::new(
            "permission_denied",
            "当前请求不能调出主窗口",
        ));
    }
    #[cfg(desktop)]
    {
        window.show().map_err(|_| internal())?;
        if window.is_minimized().unwrap_or(false) {
            window.unminimize().map_err(|_| internal())?;
        }
        window.set_focus().map_err(|_| internal())?;
    }
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_stop_all(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    reason: Option<String>,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let reason = if reason.as_deref() == Some("accountChanged") {
        StopReason::AccountChanged
    } else {
        StopReason::Shutdown
    };
    host.stop_instances(window.app_handle(), reason).await;
    Ok(())
}
