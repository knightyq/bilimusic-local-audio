use super::plugin_platform::{Instance, PluginHost, current_account, main_window};
use crate::{
    infrastructure::plugins::{ExecutablePlugin, PluginRegistry},
    plugin_runtime::{
        PageAssets, PageBounds, PageCallback, PageHooks, PageMotion, PageRequest, PageStage,
        PageStageCallback, PluginCall, PluginFailure, PluginPage,
    },
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, atomic::Ordering},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::sync::watch;

#[path = "plugin_artwork.rs"]
mod artwork;
use artwork::{ArtworkBroker, PageArtwork, Size};

const MAX_PAGES_PER_PLUGIN: usize = 4;
const MAX_PAGES: usize = 16;
const MODEL_BYTES: usize = 128 * 1024;
const APPEARANCE_EVENT: &str = "appearanceChanged";

#[derive(Default)]
pub(super) struct PluginPages {
    scopes: Mutex<HashMap<String, Arc<PageScope>>>,
    artwork: Arc<ArtworkBroker>,
    resume: Arc<Mutex<Option<Resume>>>,
    transfers: Mutex<HashMap<(String, String), watch::Sender<bool>>>,
}

const RESUME_TTL: Duration = Duration::from_secs(60);

struct Resume {
    instance: String,
    id: String,
    input: ring::digest::Digest,
    state: Value,
    saved: Instant,
}

fn input_digest(input: &Value) -> ring::digest::Digest {
    ring::digest::digest(&ring::digest::SHA256, input.to_string().as_bytes())
}

impl Resume {
    fn matches(&self, instance: &str, id: &str, input: &Value) -> bool {
        self.instance == instance
            && self.id == id
            && self.input.as_ref() == input_digest(input).as_ref()
            && self.saved.elapsed() < RESUME_TTL
    }
}

// A checkpoint is only a list position, never page contents, handles or a bitmap.
fn valid_position(state: &Value) -> bool {
    state.as_object().is_some_and(|fields| {
        !fields.is_empty()
            && fields.iter().all(|(key, value)| {
                matches!(key.as_str(), "scrollTop" | "index" | "tab")
                    && value.as_u64().is_some_and(|n| n <= 100_000_000)
            })
    })
}

struct PageScope {
    id: String,
    handle: String,
    instance: Arc<Instance>,
    account: String,
    context: Mutex<Value>,
    page: Mutex<Option<PluginPage>>,
    closed: watch::Sender<bool>,
    artwork: PageArtwork,
    timing: PageTiming,
}

struct PageTiming {
    requested: Instant,
    marks: Mutex<HashMap<PageStage, Instant>>,
}

impl PageTiming {
    fn new(requested: Instant) -> Self {
        Self {
            requested,
            marks: Mutex::new(HashMap::new()),
        }
    }

    fn mark(&self, stage: PageStage) -> Option<Duration> {
        let mut marks = self.marks.lock().ok()?;
        let at = *marks.entry(stage).or_insert_with(Instant::now);
        Some(at.saturating_duration_since(self.requested))
    }
}

type Result<T> = std::result::Result<T, PluginFailure>;

impl PluginPages {
    fn insert(&self, scope: Arc<PageScope>) -> Result<()> {
        let mut scopes = self.scopes.lock().map_err(|_| internal())?;
        if scopes.len() >= MAX_PAGES
            || scopes
                .values()
                .filter(|current| current.instance.owner.instance == scope.instance.owner.instance)
                .count()
                >= MAX_PAGES_PER_PLUGIN
        {
            return Err(PluginFailure::new("limit_exceeded", "打开的插件页面过多"));
        }
        if !scope.instance.owner.active.load(Ordering::Acquire) {
            return Err(stale());
        }
        scopes.insert(scope.handle.clone(), scope);
        Ok(())
    }

    fn get(&self, instance: &str, handle: &str) -> Result<Arc<PageScope>> {
        self.scopes
            .lock()
            .map_err(|_| internal())?
            .get(handle)
            .filter(|scope| scope.instance.owner.instance == instance)
            .cloned()
            .ok_or_else(stale)
    }

    fn remove(&self, handle: &str) -> Option<Arc<PageScope>> {
        let scope = self.scopes.lock().ok()?.remove(handle)?;
        scope.close();
        Some(scope)
    }

    pub(super) fn purge_positions(&self) {
        if let Ok(mut resume) = self.resume.lock() {
            *resume = None;
        }
        if let Ok(scopes) = self.active_scopes() {
            for scope in scopes {
                if let Ok(mut context) = scope.context.lock()
                    && let Some(fields) = context.as_object_mut()
                {
                    fields.remove("position");
                }
            }
        }
    }

    fn remember(&self, scope: &PageScope, registry: &PluginRegistry) {
        let Ok(mut slot) = self.resume.lock() else {
            return;
        };
        if !scope.instance.owner.active.load(Ordering::Acquire)
            || !matches!(registry.page_acceleration(None), Ok(true))
        {
            return;
        }
        let Ok(context) = scope.context.lock() else {
            return;
        };
        let Some(state) = context.get("position") else {
            return;
        };
        let saved = Instant::now();
        *slot = Some(Resume {
            instance: scope.instance.owner.instance.clone(),
            id: scope.id.clone(),
            input: input_digest(&context["initialState"]),
            state: state.clone(),
            saved,
        });
        let weak = Arc::downgrade(&self.resume);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(RESUME_TTL).await;
            if let Some(slot) = weak.upgrade()
                && let Ok(mut guard) = slot.lock()
                && guard
                    .as_ref()
                    .is_some_and(|s| s.saved == saved && s.saved.elapsed() >= RESUME_TTL)
            {
                *guard = None;
            }
        });
    }

    pub(super) fn close_instance(&self, instance: &str) {
        if let Ok(mut guard) = self.resume.lock()
            && guard.as_ref().is_some_and(|s| s.instance == instance)
        {
            *guard = None;
        }
        let closing = if let Ok(mut scopes) = self.scopes.lock() {
            scopes
                .extract_if(|_, scope| scope.instance.owner.instance == instance)
                .map(|(_, scope)| scope)
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        for scope in closing {
            scope.close();
        }
        if let Ok(mut transfers) = self.transfers.lock() {
            transfers.retain(|(owner, _), signal| {
                if owner != instance {
                    return true;
                }
                signal.send_replace(true);
                false
            });
        }
        self.artwork.retire(instance);
    }

    fn active_scopes(&self) -> Result<Vec<Arc<PageScope>>> {
        Ok(self
            .scopes
            .lock()
            .map_err(|_| internal())?
            .values()
            .cloned()
            .collect())
    }
}

impl PageScope {
    fn close(&self) {
        self.closed.send_replace(true);
        self.artwork.close();
        if let Ok(mut stored) = self.page.lock() {
            let page = stored.take();
            drop(stored);
            drop(page);
        }
    }

    async fn check(&self, app: &AppHandle) -> Result<()> {
        if *self.closed.borrow() {
            return Err(stale());
        }
        if !self.instance.runtime.is_running()
            || !self.instance.owner.is_current(app).await?
            || current_account(app)? != self.account
            || *self.closed.borrow()
        {
            return Err(stale());
        }
        Ok(())
    }
}

fn stale() -> PluginFailure {
    PluginFailure::new("stale_context", "插件页面已关闭或已失去当前会话")
}

fn internal() -> PluginFailure {
    PluginFailure::new("internal", "插件页面暂时不可用")
}

async fn check_instance(app: &AppHandle, instance: &Instance) -> Result<ExecutablePlugin> {
    let registry = app.state::<PluginRegistry>();
    registry
        .active_executable(&instance.owner.id)
        .await
        .filter(|plugin| instance.runtime.is_running() && instance.owner.matches_plugin(plugin))
        .ok_or_else(stale)
}

fn check_size(value: &Value) -> Result<()> {
    if serde_json::to_vec(value).is_ok_and(|model| model.len() <= MODEL_BYTES) {
        return Ok(());
    }
    Err(PluginFailure::new("limit_exceeded", "插件页面数据过大"))
}

fn named(value: &str) -> bool {
    let mut bytes = value.bytes();
    value.len() <= 128
        && bytes.next().is_some_and(|first| first.is_ascii_lowercase())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

async fn notify_view(app: AppHandle, scope: Arc<PageScope>, method: &'static str) {
    notify_layout(app, scope, method, None).await;
}

async fn notify_layout(
    app: AppHandle,
    scope: Arc<PageScope>,
    method: &'static str,
    revision: Option<u64>,
) {
    let mut payload = json!({"id": scope.id, "instance": scope.handle});
    if let Some(revision) = revision {
        payload["revision"] = revision.into();
    }
    let host = app.state::<PluginHost>();
    let (_cancel, cancelled) = watch::channel(false);
    let _ = host
        .bridge
        .call(
            &app,
            &scope.instance.owner,
            PluginCall {
                method: method.into(),
                args: vec![payload],
                invocation: "view".into(),
                context: Value::Null,
                programmatic: false,
                cancelled,
            },
        )
        .await;
}

async fn page_artwork(
    app: &AppHandle,
    scope: &PageScope,
    reference: &str,
    size: Size,
    legacy: bool,
) -> Result<Value> {
    let host = app.state::<PluginHost>();
    let resolution = async {
        let value = host
            .bridge
            .call(
                app,
                &scope.instance.owner,
                PluginCall {
                    method: "$artwork".into(),
                    args: vec![
                        Value::String(reference.to_owned()),
                        Value::String(size.name().into()),
                    ],
                    invocation: "view".into(),
                    context: json!({"context": {"trigger": "view", "view": scope.handle}}),
                    programmatic: false,
                    cancelled: scope.closed.subscribe(),
                },
            )
            .await?;
        let (source, grant) = if let Some(source) = value.as_str() {
            (source, None)
        } else if let (Some(source), Some(grant)) = (value["url"].as_str(), value.get("scope")) {
            (source, Some(grant))
        } else {
            return Ok(Value::Null);
        };
        let Some(prepared) = scope.artwork.load(source, grant, size).await? else {
            return Ok(Value::Null);
        };
        scope.check(app).await?;
        let artwork = scope.artwork.publish(prepared, legacy)?;
        Ok(if legacy {
            json!(artwork.url)
        } else {
            json!(artwork)
        })
    };
    let mut closed = scope.closed.subscribe();
    tokio::select! {
        biased;
        _ = closed.wait_for(|closed| *closed) => Err(stale()),
        result = resolution => result,
    }
}

async fn on_page(app: AppHandle, scope: Arc<PageScope>, call: PageRequest) -> Result<Value> {
    let host = app.state::<PluginHost>();
    if call.method == "closed" {
        if let Some(closed) = host.pages.remove(&scope.handle) {
            notify_view(app, closed, "$viewClosed").await;
        }
        return Ok(Value::Null);
    }
    if let Err(error) = scope.check(&app).await {
        host.pages.remove(&scope.handle);
        return Err(error);
    }
    match (call.method.as_str(), call.args.as_slice()) {
        ("back", []) => {
            notify_view(app, scope, "$viewBack").await;
            Ok(Value::Null)
        }
        ("context", []) => Ok(scope.context.lock().map_err(|_| internal())?.clone()),
        ("savePosition", [state]) if valid_position(state) => {
            let mut context = scope.context.lock().map_err(|_| internal())?;
            if *scope.closed.borrow() {
                return Err(stale());
            }
            if matches!(
                app.state::<PluginRegistry>().page_acceleration(None),
                Ok(true)
            ) {
                context["position"] = state.clone();
            }
            Ok(Value::Null)
        }
        ("request", [Value::String(action), payload]) if named(action) => {
            check_size(payload)?;
            let result = scope
                .instance
                .runtime
                .invoke(
                    "view",
                    json!({
                        "id": scope.id,
                        "action": action,
                        "payload": payload,
                        "window": scope.handle,
                        "context": {"trigger": "view", "userInitiated": call.user_initiated, "view": scope.handle},
                    }),
                )
                .await?;
            scope.check(&app).await?;
            Ok(result)
        }
        ("artwork", [Value::String(reference)]) => {
            page_artwork(&app, &scope, reference, Size::Thumbnail, true).await
        }
        ("artworkInfo", [Value::String(reference), Value::String(size)]) => {
            let size = match size.as_str() {
                "thumbnail" => Size::Thumbnail,
                "preview" => Size::Preview,
                _ => return Err(PluginFailure::new("invalid_argument", "未知图片尺寸")),
            };
            page_artwork(&app, &scope, reference, size, false).await
        }
        ("artworkRelease", [Value::String(url)]) => {
            scope.artwork.release(url)?;
            Ok(Value::Null)
        }
        _ => Err(PluginFailure::new("invalid_argument", "未知插件页面请求")),
    }
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArtworkInput {
    instance: String,
    ticket: String,
    consumer: String,
    source: String,
    scoped: bool,
    size: String,
}

async fn host_artwork(
    app: &AppHandle,
    host: &PluginHost,
    input: ArtworkInput,
) -> Result<tauri::ipc::Response> {
    let current = host.page_owner(&input.instance).await?;
    let owner = &current.owner;
    if !owner.is_current(app).await? {
        return Err(stale());
    }
    let size = match input.size.as_str() {
        "preview" => Size::Preview,
        "thumbnail" => Size::Thumbnail,
        _ => return Err(stale()),
    };
    let plugin = check_instance(app, &current).await?;
    let grant = if input.scoped {
        Some(
            plugin
                .grants
                .iter()
                .find(|grant| grant.name == "http.request")
                .and_then(|grant| grant.scope.as_ref())
                .ok_or_else(stale)?,
        )
    } else {
        None
    };
    if let Ok(dir) = app.path().app_cache_dir() {
        host.pages.artwork.configure(dir);
    }
    let page = PageArtwork::new(
        host.pages.artwork.clone(),
        &input.instance,
        &format!("host:{}:{}", input.instance, input.consumer),
    );
    let prepared = page
        .load(&input.source, grant, size)
        .await?
        .ok_or_else(stale)?;
    if !owner.is_current(app).await? {
        return Err(stale());
    }
    let result = page.publish(prepared, false)?;
    let bytes = page
        .asset(result.url.trim_start_matches('/'))
        .ok_or_else(stale)?;
    Ok(tauri::ipc::Response::new(bytes))
}

// Only the main host may redeem a handle already resolved by PluginSession.
// Foreign WebViews neither receive an IPC method nor access to the disk key.
// Forward Tauri's raw response unchanged. The Android fallback may supply
// an array of bytes where desktop WebViews receive an ArrayBuffer.
pub struct ArtworkResponse(tauri::ipc::Response);

impl tauri::ipc::IpcResponse for ArtworkResponse {
    fn body(self) -> tauri::Result<tauri::ipc::InvokeResponseBody> {
        self.0.body()
    }
}

#[cfg(all(test, desktop))]
impl specta::Type for ArtworkResponse {
    fn definition(_: &mut specta::Types) -> specta::datatype::DataType {
        specta_typescript::define("ArrayBuffer | number[]").into()
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_artwork(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    input: ArtworkInput,
) -> Result<ArtworkResponse> {
    main_window(&window)?;
    if input.consumer.len() > 160 || input.ticket.len() > 64 || input.source.len() > 1_100_000 {
        return Err(stale());
    }
    let key = (input.instance.clone(), input.ticket.clone());
    let (tx, mut cancelled) = watch::channel(false);
    {
        let mut requests = host.pages.transfers.lock().map_err(|_| internal())?;
        if requests.len() >= 64 || requests.contains_key(&key) {
            return Err(stale());
        }
        requests.insert(key.clone(), tx);
    }
    let result = tokio::select! {
        biased;
        _=cancelled.wait_for(|stopped|*stopped)=>Err(stale()),
        output=host_artwork(window.app_handle(),&host,input)=>output,
    };
    host.pages
        .transfers
        .lock()
        .map_err(|_| internal())?
        .remove(&key);
    result.map(ArtworkResponse)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn extension_cancel_artwork(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    instance: String,
    ticket: String,
) -> Result<()> {
    main_window(&window)?;
    if let Some(signal) = host
        .pages
        .transfers
        .lock()
        .map_err(|_| internal())?
        .get(&(instance, ticket))
    {
        signal.send_replace(true);
    }
    Ok(())
}

/// Only the main renderer can drive a page. Load code from the currently
/// authorized package, never from a message supplied by a plug-in.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_standard_view(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    instance: String,
    id: String,
    page: String,
    message: Value,
) -> Result<Value> {
    main_window(&window)?;
    let app = window.app_handle();
    let owner = host.page_owner(&instance).await?;
    let plugin = check_instance(app, &owner).await?;
    if !owner.owner.is_current(app).await?
        || !plugin.grants.iter().any(|g| {
            g.name == "views.open"
                && g.scope
                    .as_ref()
                    .and_then(|scope| scope.get("renderers"))
                    .and_then(Value::as_array)
                    .is_some_and(|items| items.iter().any(|v| v == "standard"))
        })
    {
        return Err(PluginFailure::new(
            "permission_denied",
            "标准页面授权已失效",
        ));
    }
    let declaration = plugin
        .manifest
        .contributes
        .get("views")
        .and_then(Value::as_array)
        .and_then(|views| {
            views
                .iter()
                .find(|v| v["id"] == id && v["renderer"] == "standard")
        })
        .ok_or_else(stale)?;
    let entry = declaration["uiEntry"].as_str().ok_or_else(stale)?;
    if message["kind"] == "dispatch" {
        check_size(&message)?;
        let action = message["action"]
            .as_str()
            .filter(|action| named(action))
            .ok_or_else(stale)?;
        let user = matches!(
            message["event"].as_str(),
            Some(
                "press"
                    | "select"
                    | "menu"
                    | "selectVideo"
                    | "retry"
                    | "refresh"
                    | "submit"
                    | "change"
            )
        );
        let result=owner.runtime.invoke("view",json!({"id":declaration["registration"],"action":action,"payload":message["payload"],"window":page,
         "context":{"trigger":"view","userInitiated":user,"view":page,"sourceEntryId":message["entry"]}})).await?;
        if !owner.owner.is_current(app).await? {
            return Err(stale());
        }
        return Ok(result);
    }
    let opening = message["kind"] == "open";
    let mut args = json!({"page":page,"message":message});
    if opening {
        args["entry"] = json!(entry);
        args["source"] = json!(
            std::str::from_utf8(plugin.asset(entry).ok_or_else(stale)?).map_err(|_| stale())?
        );
    }
    let output = owner.runtime.invoke("$standard", args).await?;
    if !owner.owner.is_current(app).await? {
        return Err(stale());
    }
    Ok(output)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_open_view(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    instance: String,
    id: String,
    initial_state: Option<Value>,
    appearance: Option<Value>,
) -> Result<String> {
    main_window(&window)?;
    let requested = Instant::now();
    let handle = uuid::Uuid::new_v4().to_string();
    let app = window.app_handle();
    let instance = host.page_owner(&instance).await?;
    let checked = Instant::now();
    let plugin = check_instance(app, &instance).await?;
    instance
        .owner
        .report_package_check(app, &handle, checked.elapsed());
    if !plugin.grants.iter().any(|grant| grant.name == "views.open") {
        return Err(PluginFailure::new(
            "permission_denied",
            "插件没有打开页面的授权",
        ));
    }
    let declaration = plugin
        .manifest
        .contributes
        .get("views")
        .and_then(Value::as_array)
        .and_then(|views| {
            views
                .iter()
                .find(|view| view.get("id").and_then(Value::as_str) == Some(&id))
        })
        .ok_or_else(|| PluginFailure::new("not_found", "插件未声明该页面"))?;
    if declaration.get("renderer").and_then(Value::as_str) == Some("standard") {
        return Err(PluginFailure::new(
            "unsupported",
            "标准页面不使用独立 WebView",
        ));
    }
    if !app
        .state::<PluginRegistry>()
        .supports_executable_page(&plugin)
    {
        return Err(PluginFailure::new(
            "unsupported",
            "当前 WebView 无法打开此插件页面",
        ));
    }
    let title = declaration
        .get("title")
        .and_then(Value::as_str)
        .ok_or_else(internal)?
        .to_owned();
    let entry = declaration
        .get("entry")
        .and_then(Value::as_str)
        .ok_or_else(internal)?
        .to_owned();
    let presentation = declaration
        .get("presentation")
        .and_then(Value::as_str)
        .ok_or_else(internal)?
        .to_owned();

    let appearance = appearance.unwrap_or(Value::Null);
    let mut context = json!({"id": id, "instance": handle, "initialState": initial_state, "appearance": appearance, "presentation": presentation});
    check_size(&context)?;
    if let Ok(mut guard) = host.pages.resume.lock()
        && let Some(saved) = guard.as_ref()
        && saved.matches(&instance.owner.instance, &id, &context["initialState"])
        && matches!(
            app.state::<PluginRegistry>().page_acceleration(None),
            Ok(true)
        )
    {
        context["position"] = saved.state.clone();
        *guard = None;
    }
    if let Ok(dir) = app.path().app_cache_dir() {
        host.pages.artwork.configure(dir);
    }
    let scope = Arc::new(PageScope {
        id,
        handle: handle.clone(),
        artwork: PageArtwork::new(
            host.pages.artwork.clone(),
            &instance.owner.instance,
            &handle,
        ),
        instance,
        account: current_account(app)?,
        context: Mutex::new(context),
        page: Mutex::new(None),
        closed: watch::channel(false).0,
        timing: PageTiming::new(requested),
    });
    host.pages.insert(scope.clone())?;
    let captured_app = app.clone();
    let weak_scope = Arc::downgrade(&scope);
    let callback: PageCallback = Arc::new(move |call| {
        let app = captured_app.clone();
        let scope = weak_scope.upgrade();
        Box::pin(async move { on_page(app, scope.ok_or_else(stale)?, call).await })
    });
    let asset_scope = Arc::downgrade(&scope);
    let asset_app = app.clone();
    let assets: PageAssets = Arc::new(move |path| {
        let scope = asset_scope.upgrade()?;
        if *scope.closed.borrow()
            || !scope.instance.owner.authority_active(&asset_app)
            || !current_account(&asset_app).is_ok_and(|account| account == scope.account)
        {
            return None;
        }
        if path.starts_with(artwork::PREFIX) {
            scope.artwork.asset(path)
        } else {
            plugin.asset(path).map(<[u8]>::to_vec)
        }
    });
    let stages: PageStageCallback = {
        let weak = Arc::downgrade(&scope);
        let app = app.clone();
        Arc::new(move |stage| {
            let Some(scope) = weak.upgrade() else {
                return;
            };
            // Repeated presentations never enter the one-shot marks map.
            if let PageStage::Presented(revision, elapsed, _) = stage {
                scope
                    .instance
                    .owner
                    .report_page_stage(&app, &scope.handle, stage, elapsed);
                tauri::async_runtime::spawn(notify_layout(
                    app.clone(),
                    scope,
                    "$viewShown",
                    Some(revision),
                ));
                return;
            }
            let Some(elapsed) = scope.timing.mark(stage) else {
                return;
            };
            scope
                .instance
                .owner
                .report_page_stage(&app, &scope.handle, stage, elapsed);
            if stage == PageStage::Created
                && scope
                    .instance
                    .opened_pages
                    .lock()
                    .is_ok_and(|mut seen| !seen.insert(scope.id.clone()))
            {
                scope.instance.owner.report_page_stage(
                    &app,
                    &scope.handle,
                    PageStage::Reopened,
                    elapsed,
                );
            }
        })
    };
    let opening_at = Instant::now();
    let opened = PluginPage::open_with_presentation(
        app.clone(),
        title,
        entry,
        &presentation,
        appearance,
        PageHooks {
            assets,
            callback,
            stages: Some(stages),
        },
    )
    .await;
    let result = async {
        let page = opened?;
        scope.check(app).await?;
        let mut stored = scope.page.lock().map_err(|_| internal())?;
        if *scope.closed.borrow() {
            return Err(stale());
        }
        *stored = Some(page);
        Ok(handle.clone())
    }
    .await;
    scope
        .instance
        .owner
        .report_page(app, &handle, opening_at, result.as_ref().err());
    if result.is_ok() {
        tauri::async_runtime::spawn(notify_view(app.clone(), scope, "$viewOpened"));
    } else {
        host.pages.remove(&handle);
    }
    result
}

#[derive(serde::Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ViewLayout {
    revision: u64,
    bounds: Option<PageBounds>,
    clip_right: Option<f64>,
    #[serde(default)]
    focus: bool,
    motion: Option<PageMotion>,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_layout_view(
    window: WebviewWindow,
    instance: String,
    view: String,
    layout: ViewLayout,
) -> Result<()> {
    main_window(&window)?;
    let host = window.state::<PluginHost>();
    let scope = host.pages.get(&instance, &view)?;
    scope.check(window.app_handle()).await?;
    let exit = if layout.motion == Some(PageMotion::Exit) {
        let context = scope.context.lock().map_err(|_| internal())?;
        Some(context["appearance"]["reducedMotion"].as_bool() != Some(true))
    } else {
        None
    };
    let updated = scope
        .page
        .lock()
        .map_err(|_| internal())?
        .as_ref()
        .ok_or_else(stale)?
        .layout(
            layout.revision,
            layout.bounds,
            layout.clip_right,
            layout.focus,
            exit,
        )?;
    updated.await.map_err(|_| stale())?
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_close_view(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    instance: String,
    view: String,
) -> Result<()> {
    main_window(&window)?;
    host.pages.get(&instance, &view)?;
    if let Some(closed) = host.pages.remove(&view) {
        host.pages
            .remember(&closed, &window.state::<PluginRegistry>());
        // The owner may be waiting for this command's return inside its worker.
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn(notify_view(app, closed, "$viewClosed"));
    }
    Ok(())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_post_view(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    instance: String,
    view: String,
    event: String,
    payload: Value,
) -> Result<()> {
    main_window(&window)?;
    if !named(&event) || event == APPEARANCE_EVENT {
        return Err(PluginFailure::new(
            "invalid_argument",
            "插件页面事件名称无效",
        ));
    }
    check_size(&payload)?;
    let scope = host.pages.get(&instance, &view)?;
    scope.check(window.app_handle()).await?;
    scope
        .page
        .lock()
        .map_err(|_| internal())?
        .as_ref()
        .ok_or_else(stale)?
        .emit(&event, payload)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_view_appearance(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    appearance: Value,
) -> Result<()> {
    main_window(&window)?;
    check_size(&appearance)?;
    let account = current_account(window.app_handle())?;
    for scope in host.pages.active_scopes()? {
        if *scope.closed.borrow()
            || scope.account != account
            || !scope.instance.owner.active.load(Ordering::Acquire)
        {
            host.pages.remove(&scope.handle);
            continue;
        }
        let mut context = scope.context.lock().map_err(|_| internal())?;
        if context["appearance"] != appearance {
            context["appearance"] = appearance.clone();
            if let Some(page) = scope.page.lock().map_err(|_| internal())?.as_ref() {
                let _ = page.emit(APPEARANCE_EVENT, appearance.clone());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_are_bounded_and_isolated() {
        assert!(valid_position(&json!({"index": 57, "scrollTop": 10})));
        for invalid in [
            json!({"text":"sample"}),
            json!({"index": -1}),
            json!({"tab":0,"html":true}),
        ] {
            assert!(!valid_position(&invalid));
        }
        let mut saved = Resume {
            instance: "a".into(),
            id: "browse".into(),
            input: input_digest(&json!(3)),
            state: json!({"tab":1}),
            saved: Instant::now(),
        };
        assert!(saved.matches("a", "browse", &json!(3)));
        assert!(!saved.matches("b", "browse", &json!(3)));
        assert!(!saved.matches("a", "browse", &json!(4)));
        assert!(!saved.matches("a", "other", &json!(3)));
        saved.saved -= RESUME_TTL;
        assert!(!saved.matches("a", "browse", &json!(3)));
    }

    #[test]
    fn page_timing_keeps_the_first_mark_per_stage() {
        let timing = PageTiming::new(Instant::now());
        let created = timing.mark(PageStage::Created).unwrap();
        assert_eq!(timing.mark(PageStage::Created), Some(created));
        assert!(timing.mark(PageStage::Loaded).unwrap() >= created);
    }
}
