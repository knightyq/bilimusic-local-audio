use super::{PluginFailure, protocol::FRAME_LIMIT};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    borrow::Cow,
    cell::RefCell,
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
#[cfg(desktop)]
use tauri::{WindowEvent, window::WindowBuilder};
use tokio::{sync::oneshot, task::AbortHandle};
use wry::{
    Rect,
    dpi::{PhysicalPosition, PhysicalSize},
    http::{Request, Response, StatusCode},
};
#[cfg(not(any(target_os = "android", target_env = "ohos")))]
use wry::{WebView, WebViewBuilder};

#[cfg(target_os = "android")]
#[path = "android_page.rs"]
pub(super) mod android;
#[cfg(target_env = "ohos")]
#[path = "ohos_page.rs"]
pub(super) mod ohos;

#[cfg(any(target_os = "android", target_env = "ohos"))]
struct NativeDocument {
    app: AppHandle,
    label: String,
    #[cfg(target_os = "android")]
    entry: String,
    url: String,
    origins: Arc<Origins>,
    assets: PageAssets,
    callback: PageCallback,
    session: Arc<PageSession>,
    token: String,
    initialization: String,
}

#[cfg(any(target_os = "android", target_env = "ohos"))]
async fn native_page_lost(document: &NativeDocument) {
    if document.session.close() {
        let _ = (document.callback)(PageRequest {
            method: "closed".into(),
            args: vec![],
            user_initiated: false,
        })
        .await;
        let label = document.label.clone();
        let _ = document.app.run_on_main_thread(move || {
            VIEWS.with_borrow_mut(|views| views.remove(&label));
        });
    }
}

const SCHEME: &str = "bilimusic-extension";
const PAGE_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'none'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts allow-same-origin";
const PAGE_MOTION: Duration = Duration::from_millis(160);
#[cfg(not(any(target_os = "android", target_env = "ohos")))]
const LOCAL_PAGE_WAIT: Duration = Duration::from_millis(500);

thread_local! {
    static VIEWS: RefCell<HashMap<String, RenderedPage>> = RefCell::new(HashMap::new());
}

#[derive(Debug, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct PageBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum PageMotion {
    Exit,
}

#[derive(Debug)]
struct PageLayout {
    bounds: Rect,
    visible_width: u32,
}

impl PageBounds {
    fn clipped(
        self,
        width: u32,
        height: u32,
        clip_right: Option<f64>,
    ) -> Result<Option<PageLayout>, PluginFailure> {
        if ![self.x, self.y, self.width, self.height]
            .into_iter()
            .all(f64::is_finite)
            || self.width < 0.0
            || self.height < 0.0
            || clip_right.is_some_and(|edge| !edge.is_finite())
        {
            return Err(PluginFailure::new("invalid_argument", "插件页面区域无效"));
        }
        let (width, height) = (f64::from(width), f64::from(height));
        let left = self.x.clamp(0.0, width).round();
        let top = self.y.clamp(0.0, height).round();
        let right = (self.x + self.width).clamp(0.0, width).round();
        let bottom = (self.y + self.height).clamp(0.0, height).round();
        let visible_right = clip_right.map_or(right, |edge| edge.floor().min(right));
        Ok((visible_right > left && bottom > top).then(|| PageLayout {
            bounds: Rect {
                position: PhysicalPosition::new(left as i32, top as i32).into(),
                size: PhysicalSize::new((right - left) as u32, (bottom - top) as u32).into(),
            },
            visible_width: (visible_right - left) as u32,
        }))
    }
}

#[derive(Clone, Copy)]
enum PageDestination {
    Embedded,
    #[cfg(desktop)]
    Detached {
        width: f64,
        height: f64,
        parented: bool,
    },
}

struct RenderedPage {
    #[cfg(not(any(target_os = "android", target_env = "ohos")))]
    view: WebView,
    #[cfg(target_os = "android")]
    view: android::Surface,
    #[cfg(target_env = "ohos")]
    view: ohos::Surface,
    #[cfg(target_os = "ios")]
    window: tauri::Window,
    session: Arc<PageSession>,
    motion_token: String,
    revision: u64,
    visible: bool,
    ready: bool,
    show_on_ready: bool,
    focus_on_ready: bool,
    first_reveal: bool,
    exiting: bool,
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    frame: Option<linux::Frame>,
    #[cfg(target_os = "macos")]
    frame: Option<macos::Frame>,
}

impl RenderedPage {
    fn layout(
        &mut self,
        revision: u64,
        layout: Option<PageLayout>,
        focus: bool,
        exit: Option<bool>,
    ) -> Result<bool, PluginFailure> {
        if revision <= self.revision {
            return Ok(false);
        }
        self.revision = revision;
        if !self.visible || layout.is_none() || exit.is_some() {
            *self
                .session
                .presentation
                .lock()
                .map_err(|_| layout_error())? = layout
                .as_ref()
                .filter(|_| exit.is_none())
                .map(|_| (revision, std::time::Instant::now(), !self.first_reveal));
        }
        if let Some(animate) = exit {
            self.session.retire();
            self.exiting = true;
            self.show_on_ready = false;
            self.focus_on_ready = false;
            let started = self.send_motion(if animate { "exit" } else { "retire" });
            if animate && self.visible && started {
                return Ok(true);
            }
            self.hide()?;
            return Ok(false);
        }
        if let Some(layout) = layout {
            if let Err(error) = self.resize(layout) {
                let _ = self.hide();
                return Err(error);
            }
            self.show_on_ready = true;
            self.focus_on_ready |= focus;
            if self.session.retiring.swap(false, Ordering::AcqRel) {
                self.exiting = false;
                self.send_motion("resume");
            }
            self.show_if_ready()?;
        } else {
            self.hide()?;
        }
        Ok(false)
    }

    fn resize(&self, layout: PageLayout) -> Result<(), PluginFailure> {
        #[cfg(desktop)]
        let bounds = layout.bounds;
        #[cfg(any(
            all(target_os = "linux", not(target_env = "ohos")),
            target_os = "macos"
        ))]
        let bounds = self
            .frame
            .as_ref()
            .map_or(Ok(bounds), |frame| frame.place(&self.view, &layout))?;
        #[cfg(desktop)]
        self.view.set_bounds(bounds).map_err(|_| layout_error())?;
        #[cfg(target_os = "ios")]
        ios::place(&self.view, &self.window, &layout)?;
        #[cfg(target_os = "android")]
        self.view.place(layout).map_err(|_| layout_error())?;
        #[cfg(target_env = "ohos")]
        self.view.place(layout).map_err(|_| layout_error())?;
        #[cfg(target_os = "windows")]
        win32::clip_right(&self.view, &layout)?;
        Ok(())
    }

    fn show_if_ready(&mut self) -> Result<(), PluginFailure> {
        if !self.ready || !self.show_on_ready {
            return Ok(());
        }
        if !self.visible {
            if self.first_reveal {
                self.first_reveal = false;
                self.send_motion("enter");
            }
            self.view.set_visible(true).map_err(|_| layout_error())?;
            #[cfg(any(
                all(target_os = "linux", not(target_env = "ohos")),
                target_os = "macos"
            ))]
            if let Some(frame) = &self.frame {
                frame.set_visible(true);
            }
            self.visible = true;
            self.session.stage(PageStage::Visible);
            if self.session.embedded {
                self.view
                    .evaluate_script(&format!(
                        "window.__bilimusicPluginViewMotion('present', '{}', {});",
                        self.motion_token, self.revision
                    ))
                    .map_err(|_| layout_error())?;
            }
        }
        if std::mem::take(&mut self.focus_on_ready) {
            self.view.focus().map_err(|_| layout_error())?;
        }
        Ok(())
    }

    fn hide(&mut self) -> Result<(), PluginFailure> {
        self.show_on_ready = false;
        self.focus_on_ready = false;
        if self.visible {
            self.view.set_visible(false).map_err(|_| layout_error())?;
            #[cfg(any(
                all(target_os = "linux", not(target_env = "ohos")),
                target_os = "macos"
            ))]
            if let Some(frame) = &self.frame {
                frame.set_visible(false);
            }
            self.visible = false;
        }
        if std::mem::take(&mut self.exiting) {
            self.send_motion("reset");
        }
        Ok(())
    }

    fn send_motion(&self, direction: &'static str) -> bool {
        self.view
            .evaluate_script(&format!(
                "if (window.__bilimusicPluginViewMotion) window.__bilimusicPluginViewMotion('{direction}', '{}');",
                self.motion_token
            ))
            .is_ok()
    }
}

fn layout_error() -> PluginFailure {
    PluginFailure::new("internal", "无法调整插件页面")
}

#[cfg(target_os = "ios")]
mod ios {
    use super::*;
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use wry::WebViewExtIOS;

    pub(super) fn background(appearance: &Value) -> wry::RGBA {
        // The host palette publishes opaque, six-digit colors for --base.
        let color = appearance["variables"]["--background"]
            .as_str()
            .and_then(|value| value.strip_prefix('#'))
            .filter(|value| value.len() == 6 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .and_then(|value| u32::from_str_radix(value, 16).ok())
            .unwrap_or(if appearance["mode"] == "dark" {
                0x071019
            } else {
                0xf2f5fa
            });
        ((color >> 16) as u8, (color >> 8) as u8, color as u8, 255)
    }

    pub(super) fn place(
        view: &WebView,
        window: &tauri::Window,
        layout: &PageLayout,
    ) -> Result<(), PluginFailure> {
        let scale = window.scale_factor().map_err(|_| layout_error())?;
        if !scale.is_finite() || scale <= 0.0 {
            return Err(layout_error());
        }
        let (x, y) = layout.bounds.position.to_logical::<f64>(scale).into();
        let height = layout.bounds.size.to_logical::<f64>(scale).height;
        let width = f64::from(layout.visible_width) / scale;
        view.webview()
            .setFrame(CGRect::new(CGPoint::new(x, y), CGSize::new(width, height)));
        Ok(())
    }
}

pub type PageAssets = Arc<dyn Fn(&str) -> Option<Vec<u8>> + Send + Sync>;

#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
pub enum PageStage {
    Created,
    Loaded,
    Painted,
    Visible,
    Presented(u64, Duration, bool),
    Reopened,
}

pub type PageStageCallback = Arc<dyn Fn(PageStage) + Send + Sync>;

pub struct PageHooks {
    pub assets: PageAssets,
    pub callback: PageCallback,
    pub stages: Option<PageStageCallback>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageRequest {
    pub method: String,
    pub args: Vec<Value>,
    pub user_initiated: bool,
}

pub type PageCallback = Arc<
    dyn Fn(PageRequest) -> Pin<Box<dyn Future<Output = Result<Value, PluginFailure>> + Send>>
        + Send
        + Sync,
>;

pub struct PluginPage {
    app: AppHandle,
    label: String,
    embedded_session: Option<Arc<PageSession>>,
}

impl PluginPage {
    #[cfg(desktop)]
    pub async fn open(
        app: AppHandle,
        title: String,
        entry: String,
        hooks: PageHooks,
    ) -> Result<Self, PluginFailure> {
        Self::open_surface(
            app,
            title,
            entry,
            PageDestination::Detached {
                width: 800.0,
                height: 600.0,
                parented: false,
            },
            Value::Null,
            hooks,
        )
        .await
    }

    pub async fn open_with_presentation(
        app: AppHandle,
        title: String,
        entry: String,
        presentation: &str,
        appearance: Value,
        hooks: PageHooks,
    ) -> Result<Self, PluginFailure> {
        let destination = match presentation {
            "page" => PageDestination::Embedded,
            #[cfg(any(target_os = "ios", target_os = "android", target_env = "ohos"))]
            "panel" | "dialog" => PageDestination::Embedded,
            #[cfg(desktop)]
            "panel" => PageDestination::Detached {
                width: 460.0,
                height: 650.0,
                parented: true,
            },
            #[cfg(desktop)]
            "dialog" => PageDestination::Detached {
                width: 550.0,
                height: 450.0,
                parented: true,
            },
            _ => return Err(PluginFailure::new("invalid_argument", "插件页面类型无效")),
        };
        Self::open_surface(app, title, entry, destination, appearance, hooks).await
    }

    async fn open_surface(
        app: AppHandle,
        title: String,
        entry: String,
        destination: PageDestination,
        appearance: Value,
        hooks: PageHooks,
    ) -> Result<Self, PluginFailure> {
        let PageHooks {
            assets,
            callback,
            stages,
        } = hooks;
        #[cfg(any(target_os = "ios", target_os = "android", target_env = "ohos"))]
        let _ = title;
        if asset_path(&entry).as_deref() != Some(entry.as_str())
            || !entry.ends_with(".html")
            || assets(&entry).is_none()
        {
            return Err(PluginFailure::new("not_found", "插件页面入口无效"));
        }
        let label = format!("plugin-page-{}", uuid::Uuid::new_v4().simple());
        let embedded = matches!(destination, PageDestination::Embedded);
        let window = match destination {
            PageDestination::Embedded => app
                .get_webview_window("main")
                .map(|view| view.as_ref().window())
                .ok_or_else(|| PluginFailure::new("stale_context", "主窗口已关闭"))?,
            #[cfg(desktop)]
            PageDestination::Detached {
                width,
                height,
                parented,
            } => {
                let shown_title: String = title.chars().take(100).collect();
                let mut builder = WindowBuilder::new(&app, &label)
                    .title(format!("BiliMusic 插件 · {shown_title}"))
                    .inner_size(width, height)
                    .min_inner_size(420.0, 320.0)
                    .center()
                    .visible(false);
                if parented && let Some(main) = app.get_window("main") {
                    builder = builder
                        .parent(&main)
                        .map_err(|_| PluginFailure::new("internal", "无法关联插件窗口"))?;
                }
                builder
                    .build()
                    .map_err(|_| PluginFailure::new("internal", "无法创建插件窗口"))?
            }
        };
        let (built, result) = oneshot::channel();
        let handle = window.clone();
        let session = Arc::new(PageSession {
            embedded,
            stages,
            ..PageSession::default()
        });
        #[cfg(desktop)]
        if !embedded {
            let live_session = session.clone();
            let old_label = label.clone();
            let window_closed = callback.clone();
            window.on_window_event(move |event| {
                if matches!(event, WindowEvent::Destroyed) && live_session.close() {
                    VIEWS.with_borrow_mut(|views| views.remove(&old_label));
                    let handler = window_closed.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = handler(PageRequest {
                            method: "closed".into(),
                            args: vec![],
                            user_initiated: false,
                        })
                        .await;
                    });
                }
            });
        }
        let build_label = label.clone();
        let live_session = session.clone();
        let build = window.run_on_main_thread(move || {
            let placement = ViewPlacement {
                window: &handle,
                label: &build_label,
                embedded,
            };
            let opened = create_webview(
                placement,
                &entry,
                appearance,
                assets,
                callback,
                live_session.clone(),
            );
            if built.send(opened).is_err() {
                if embedded {
                    live_session.close();
                    VIEWS.with_borrow_mut(|views| views.remove(&build_label));
                }
                #[cfg(desktop)]
                if !embedded {
                    let _ = handle.destroy();
                }
            }
        });
        let opened = match build {
            Ok(()) => result
                .await
                .unwrap_or_else(|_| Err(PluginFailure::new("internal", "无法创建插件页面"))),
            Err(_) => Err(PluginFailure::new("internal", "无法调度插件页面")),
        };
        if let Err(failure) = opened {
            #[cfg(desktop)]
            if !embedded {
                let _ = window.destroy();
            }
            return Err(failure);
        }
        Ok(Self {
            app,
            label,
            embedded_session: embedded.then_some(session),
        })
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    pub fn emit(&self, event: &str, payload: Value) -> Result<(), PluginFailure> {
        deliver(&self.app, &self.label, &Outgoing::Event { event, payload })
    }

    pub fn layout(
        &self,
        revision: u64,
        bounds: Option<PageBounds>,
        clip_right: Option<f64>,
        focus: bool,
        exit: Option<bool>,
    ) -> Result<oneshot::Receiver<Result<(), PluginFailure>>, PluginFailure> {
        let session = self
            .embedded_session
            .as_ref()
            .cloned()
            .ok_or_else(|| PluginFailure::new("invalid_argument", "该插件页面不在主窗口内"))?;
        if revision == 0 {
            return Err(PluginFailure::new(
                "invalid_argument",
                "插件页面布局版本无效",
            ));
        }
        let stale = || PluginFailure::new("stale_context", "插件页面已关闭");
        let window = self
            .app
            .get_webview_window("main")
            .ok_or_else(stale)?
            .as_ref()
            .window();
        let label = self.label.clone();
        let app = self.app.clone();
        let (send, receive) = oneshot::channel();
        self.app
            .run_on_main_thread(move || {
                let result = (|| {
                    if session.closed.load(Ordering::Acquire) {
                        return Err(stale());
                    }
                    let layout = bounds
                        .map(|bounds| {
                            let size = window.inner_size().map_err(|_| stale())?;
                            bounds.clipped(size.width, size.height, clip_right)
                        })
                        .transpose()?
                        .flatten();
                    VIEWS.with_borrow_mut(|views| {
                        views
                            .get_mut(&label)
                            .ok_or_else(stale)?
                            .layout(revision, layout, focus, exit)
                    })
                })();
                if matches!(result, Ok(true)) {
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(PAGE_MOTION).await;
                        let _ = app.run_on_main_thread(move || {
                            let result = VIEWS.with_borrow_mut(|views| {
                                let Some(page) = views.get_mut(&label) else {
                                    return Ok(());
                                };
                                if page.revision == revision {
                                    page.hide()?;
                                }
                                Ok(())
                            });
                            let _ = send.send(result);
                        });
                    });
                } else {
                    let _ = send.send(result.map(|_| ()));
                }
            })
            .map_err(|_| PluginFailure::disconnected())?;
        Ok(receive)
    }

    pub fn close(&self) {
        if let Some(session) = &self.embedded_session
            && session.close()
        {
            let label = self.label.clone();
            let _ = self.app.run_on_main_thread(move || {
                VIEWS.with_borrow_mut(|views| views.remove(&label));
            });
        }
        #[cfg(desktop)]
        if self.embedded_session.is_none()
            && let Some(window) = self.app.get_window(&self.label)
        {
            let _ = window.destroy();
        }
    }
}

impl Drop for PluginPage {
    fn drop(&mut self) {
        self.close();
    }
}

#[derive(Default)]
struct PageSession {
    embedded: bool,
    closed: AtomicBool,
    retiring: AtomicBool,
    last_id: AtomicU64,
    jobs: Mutex<HashMap<u64, AbortHandle>>,
    staged: Mutex<u8>,
    presentation: Mutex<Option<(u64, std::time::Instant, bool)>>,
    stages: Option<PageStageCallback>,
}

impl PageSession {
    fn retire(&self) {
        if !self.retiring.swap(true, Ordering::AcqRel) {
            self.cancel_jobs();
        }
    }

    fn close(&self) -> bool {
        if self.closed.swap(true, Ordering::AcqRel) {
            return false;
        }
        self.cancel_jobs();
        true
    }

    fn cancel_jobs(&self) {
        if let Ok(mut jobs) = self.jobs.lock() {
            for job in jobs.drain().map(|(_, job)| job) {
                job.abort();
            }
        }
    }

    fn presented(&self, revision: u64) {
        let Ok(mut active) = self.presentation.lock() else {
            return;
        };
        let Some((expected, started, restored)) = *active else {
            return;
        };
        if revision != expected || self.retiring.load(Ordering::Acquire) {
            return;
        }
        *active = None;
        drop(active);
        self.stage(PageStage::Presented(revision, started.elapsed(), restored));
    }

    fn stage(&self, stage: PageStage) {
        let Some(callback) = &self.stages else {
            return;
        };
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let bit = match stage {
            PageStage::Created => 0b0001,
            PageStage::Loaded => 0b0010,
            PageStage::Painted => 0b0100,
            PageStage::Visible => 0b1000,
            PageStage::Presented(..) | PageStage::Reopened => return callback(stage),
        };
        let Ok(mut staged) = self.staged.lock() else {
            return;
        };
        if *staged & bit != 0 {
            return;
        }
        *staged |= bit;
        drop(staged);
        callback(stage);
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Incoming {
    Request {
        id: u64,
        token: String,
        method: String,
        args: Vec<Value>,
        #[serde(rename = "userInitiated")]
        user_initiated: bool,
    },
    Cancel {
        id: u64,
        token: String,
    },
    Presented {
        token: String,
        revision: u64,
    },
    Painted {
        token: String,
    },
    Back {
        id: u64,
        token: String,
    },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Outgoing<'a> {
    Response {
        id: u64,
        outcome: Result<Value, PluginFailure>,
    },
    Event {
        event: &'a str,
        payload: Value,
    },
}

struct ViewPlacement<'a> {
    window: &'a tauri::Window,
    label: &'a str,
    embedded: bool,
}

fn create_webview(
    placement: ViewPlacement<'_>,
    entry: &str,
    appearance: Value,
    assets: PageAssets,
    callback: PageCallback,
    session: Arc<PageSession>,
) -> Result<(), PluginFailure> {
    let ViewPlacement {
        window,
        label,
        embedded,
    } = placement;
    let source = format!("{label}.localhost");
    let origins = Arc::new(Origins::new(&source));
    let mut url = origins.start_url();
    let Ok(mut path) = url.path_segments_mut() else {
        return Err(PluginFailure::new("invalid_argument", "插件页面地址无效"));
    };
    path.pop_if_empty().extend(entry.split('/'));
    drop(path);

    let token = uuid::Uuid::new_v4().simple().to_string();
    let motion_token = token.clone();
    let initialization = include_str!("page.js")
        .replace("__BILIMUSIC_PRIVATE_TOKEN__", &format!("\"{token}\""))
        .replace(
            "__BILIMUSIC_EMBEDDED_VIEW__",
            if embedded { "true" } else { "false" },
        )
        .replace(
            "__BILIMUSIC_VIEW_MOTION_MS__",
            &PAGE_MOTION.as_millis().to_string(),
        )
        .replace("__BILIMUSIC_INITIAL_APPEARANCE__", &appearance.to_string());
    #[cfg(any(target_os = "android", target_env = "ohos"))]
    let document = NativeDocument {
        app: window.app_handle().clone(),
        label: label.to_owned(),
        #[cfg(target_os = "android")]
        entry: entry.to_owned(),
        url: url.to_string(),
        origins,
        assets,
        callback,
        session: session.clone(),
        token,
        initialization,
    };
    #[cfg(target_os = "android")]
    let webview = android::Surface::open(document)?;
    #[cfg(target_env = "ohos")]
    let webview = ohos::Surface::open(document)?;
    #[cfg(not(any(target_os = "android", target_env = "ohos")))]
    let (webview, _frame) = create_wry_view(WryViewRequest {
        placement: &ViewPlacement {
            window,
            label,
            embedded,
        },
        entry,
        url,
        #[cfg(target_os = "ios")]
        background: ios::background(&appearance),
        initialization,
        token,
        origins,
        assets,
        session: session.clone(),
        callback,
    })?;
    session.stage(PageStage::Created);
    let page = RenderedPage {
        view: webview,
        #[cfg(target_os = "ios")]
        window: window.clone(),
        session,
        motion_token,
        revision: 0,
        visible: !embedded,
        ready: !embedded,
        show_on_ready: false,
        focus_on_ready: false,
        first_reveal: embedded,
        exiting: false,
        #[cfg(any(
            all(target_os = "linux", not(target_env = "ohos")),
            target_os = "macos"
        ))]
        frame: _frame,
    };
    VIEWS.with_borrow_mut(|views| views.insert(label.into(), page));
    #[cfg(not(any(target_os = "android", target_env = "ohos")))]
    if embedded {
        // A missed load callback must not leave a signed local page hidden indefinitely.
        let app = window.app_handle().clone();
        let name = label.to_owned();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(LOCAL_PAGE_WAIT).await;
            page_ready(&app, name);
        });
    }
    #[cfg(desktop)]
    if !embedded {
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
type WryFrame = Option<linux::Frame>;
#[cfg(target_os = "macos")]
type WryFrame = Option<macos::Frame>;
#[cfg(any(target_os = "ios", target_os = "windows"))]
type WryFrame = ();

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
struct WryViewRequest<'a> {
    placement: &'a ViewPlacement<'a>,
    entry: &'a str,
    url: url::Url,
    #[cfg(target_os = "ios")]
    background: wry::RGBA,
    initialization: String,
    token: String,
    origins: Arc<Origins>,
    assets: PageAssets,
    session: Arc<PageSession>,
    callback: PageCallback,
}

#[cfg(not(any(target_os = "android", target_env = "ohos")))]
fn create_wry_view(request: WryViewRequest<'_>) -> Result<(WebView, WryFrame), PluginFailure> {
    let WryViewRequest {
        placement,
        entry,
        url,
        #[cfg(target_os = "ios")]
        background,
        initialization,
        token,
        origins,
        assets,
        session,
        callback,
    } = request;
    let ViewPlacement {
        window,
        label,
        embedded,
    } = *placement;
    let message_origins = origins.clone();
    let resource_origins = origins.clone();
    #[cfg(target_os = "windows")]
    let filter_origins = origins.clone();
    let navigation_origins = origins;
    let main_app = window.app_handle().clone();
    let ipc_label = label.to_owned();
    let entry = entry.to_owned();
    let initial_navigation = AtomicBool::new(true);
    let builder = WebViewBuilder::new()
        .with_visible(!embedded)
        .with_focused(!embedded)
        .with_transparent(embedded)
        .with_incognito(true)
        .with_devtools(false)
        .with_clipboard(false)
        .with_autoplay(false)
        .with_permission_handler(|_| wry::PermissionResponse::Deny)
        .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_drag_drop_handler(|_| true)
        .with_navigation_handler(move |url| {
            navigation_origins.path(&url).as_deref() == Some(entry.as_str())
                && initial_navigation.swap(false, Ordering::AcqRel)
        })
        .with_initialization_script(initialization)
        .with_custom_protocol(SCHEME.into(), move |_, request| {
            resource(&resource_origins, &assets, request)
        })
        .with_ipc_handler(move |request| {
            if message_origins.path(&request.uri().to_string()).is_some() {
                handle_incoming(
                    &main_app,
                    &ipc_label,
                    &session,
                    &callback,
                    &token,
                    request.body(),
                );
            }
        });

    #[cfg(target_os = "ios")]
    let builder = builder.with_background_color(background);
    let builder = if embedded {
        let app = window.app_handle().clone();
        let name = label.to_owned();
        builder.with_on_page_load_handler(move |event, _| {
            if matches!(event, wry::PageLoadEvent::Finished) {
                page_ready(&app, name.clone());
            }
        })
    } else {
        builder
    };
    #[cfg(target_os = "windows")]
    let builder = use_https(builder);
    #[cfg(not(target_os = "windows"))]
    let builder = builder.with_url(url.to_string());
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    let (webview, frame) = linux::build(builder, window, embedded)?;
    #[cfg(not(target_os = "linux"))]
    let webview = if embedded {
        builder.build_as_child(window)
    } else {
        builder.build(window)
    }
    .map_err(|_| PluginFailure::new("internal", "隔离的插件页面无法启动"))?;
    #[cfg(target_os = "windows")]
    {
        win32::isolate(&webview, filter_origins)
            .map_err(|_| PluginFailure::new("internal", "无法隔离插件页面请求"))?;
        webview
            .load_url(url.as_str())
            .map_err(|_| PluginFailure::new("internal", "插件页面无法加载"))?;
    }
    #[cfg(target_os = "macos")]
    let frame = embedded.then(|| macos::Frame::new(&webview)).transpose()?;
    #[cfg(any(target_os = "ios", target_os = "windows"))]
    let frame = ();
    Ok((webview, frame))
}

fn page_ready(app: &AppHandle, label: String) {
    let _ = app.run_on_main_thread(move || {
        VIEWS.with_borrow_mut(|views| {
            if let Some(page) = views.get_mut(&label) {
                page.ready = true;
                page.session.stage(PageStage::Loaded);
                let _ = page.show_if_ready();
            }
        });
    });
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
mod linux {
    use super::*;
    use gtk::prelude::*;
    use wry::{WebViewBuilderExtUnix, dpi::LogicalPosition};

    const OVERLAY_NAME: &str = "bilimusic-plugin-stage";

    pub(super) struct Frame {
        clip: gtk::Layout,
        content: gtk::Fixed,
    }

    impl Frame {
        pub(super) fn place(
            &self,
            _view: &WebView,
            layout: &PageLayout,
        ) -> Result<Rect, PluginFailure> {
            let scale = f64::from(self.clip.scale_factor());
            let position = layout.bounds.position.to_logical::<i32>(scale);
            let size = layout.bounds.size.to_logical::<i32>(scale);
            let visible_width = (f64::from(layout.visible_width) / scale).floor() as i32;
            self.clip.set_margin_start(position.x);
            self.clip.set_margin_top(position.y);
            self.clip.set_size_request(visible_width, size.height);
            self.clip.set_size(size.width as u32, size.height as u32);
            self.content.set_size_request(size.width, size.height);
            if let Some(child) = self.content.children().first() {
                child.set_size_request(size.width, size.height);
            }
            Ok(Rect {
                position: LogicalPosition::new(0, 0).into(),
                size: layout.bounds.size,
            })
        }

        pub(super) fn set_visible(&self, visible: bool) {
            self.clip.set_visible(visible);
        }
    }

    impl Drop for Frame {
        fn drop(&mut self) {
            if let Some(parent) = self.clip.parent().and_downcast::<gtk::Overlay>() {
                parent.remove(&self.clip);
            }
        }
    }

    fn stage_overlay(container: &gtk::Box) -> Result<gtk::Overlay, PluginFailure> {
        let children = container.children();
        if let Some(overlay) = children.iter().find_map(|child| {
            (child.widget_name() == OVERLAY_NAME)
                .then(|| child.clone().downcast::<gtk::Overlay>().ok())
                .flatten()
        }) {
            return Ok(overlay);
        }
        let webkit_type = gtk::glib::Type::from_name("WebKitWebView")
            .ok_or_else(|| PluginFailure::new("unsupported", "主 WebView 容器不可用"))?;
        let (position, main_view) = children
            .into_iter()
            .enumerate()
            .find(|(_, child)| child.type_().is_a(webkit_type))
            .ok_or_else(|| PluginFailure::new("unsupported", "主 WebView 容器不可用"))?;
        let overlay = gtk::Overlay::new();
        overlay.set_widget_name(OVERLAY_NAME);
        container.remove(&main_view);
        overlay.add(&main_view);
        container.pack_start(&overlay, true, true, 0);
        container.reorder_child(&overlay, position as i32);
        overlay.show();
        Ok(overlay)
    }

    pub(super) fn build(
        builder: WebViewBuilder<'_>,
        window: &tauri::Window,
        embedded: bool,
    ) -> Result<(WebView, Option<Frame>), PluginFailure> {
        let container = window
            .default_vbox()
            .map_err(|_| PluginFailure::new("internal", "插件窗口容器无效"))?;
        let failed = |_| PluginFailure::new("internal", "隔离的插件页面无法启动");
        if !embedded {
            return Ok((builder.build_gtk(&container).map_err(failed)?, None));
        }
        let overlay = stage_overlay(&container)?;
        // GtkLayout's own window clips its full-width child independently of its allocation.
        let clip = gtk::Layout::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
        clip.set_direction(gtk::TextDirection::Ltr);
        clip.set_halign(gtk::Align::Start);
        clip.set_valign(gtk::Align::Start);
        let content = gtk::Fixed::new();
        clip.put(&content, 0, 0);
        content.show();
        overlay.add_overlay(&clip);
        let frame = Frame { clip, content };
        let view = builder.build_gtk(&frame.content).map_err(failed)?;
        Ok((view, Some(frame)))
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use objc2::{
        class, msg_send,
        rc::Retained,
        runtime::{AnyObject, Bool},
    };
    use wry::{WebViewExtMacOS, dpi::LogicalPosition};

    pub(super) struct Frame(Retained<AnyObject>);

    impl Frame {
        pub(super) fn new(view: &WebView) -> Result<Self, PluginFailure> {
            let child = view.webview();
            // Both views are on AppKit's main thread. Keep a real NSView ancestor so the
            // covered portion is clipped for both drawing and hit testing.
            unsafe {
                let parent = child.superview().ok_or_else(layout_error)?;
                let clip: Retained<AnyObject> = msg_send![class!(NSView), new];
                let _: () = msg_send![&*clip, setClipsToBounds: Bool::YES];
                let _: () = msg_send![&*clip, setHidden: Bool::YES];
                let _: () = msg_send![&*parent, addSubview: &*clip];
                child.removeFromSuperview();
                let _: () = msg_send![&*clip, addSubview: &*child];
                Ok(Self(clip))
            }
        }

        pub(super) fn place(
            &self,
            view: &WebView,
            layout: &PageLayout,
        ) -> Result<Rect, PluginFailure> {
            let child = view.webview();
            // The renderer and its AppKit hierarchy are accessed on the main thread.
            let parent = unsafe { child.superview().and_then(|frame| frame.superview()) }
                .ok_or_else(layout_error)?;
            let scale = child
                .window()
                .ok_or_else(layout_error)?
                .backingScaleFactor();
            let position = layout.bounds.position.to_logical::<f64>(scale);
            let size = layout.bounds.size.to_logical::<i32>(scale);
            let full_width = layout.bounds.size.to_physical::<u32>(scale).width;
            let width = if layout.visible_width < full_width {
                f64::from(layout.visible_width) / scale
            } else {
                f64::from(size.width)
            };
            let mut frame = parent.frame();
            frame.size.width = width;
            frame.size.height = f64::from(size.height);
            frame.origin.x = position.x;
            frame.origin.y = if parent.isFlipped() {
                position.y
            } else {
                parent.frame().size.height - position.y - frame.size.height
            };
            // NSView.setFrame uses a CGRect in the original parent's coordinates.
            unsafe {
                let _: () = msg_send![&*self.0, setFrame: frame];
            }
            Ok(Rect {
                position: LogicalPosition::new(0, 0).into(),
                size: layout.bounds.size,
            })
        }

        pub(super) fn set_visible(&self, visible: bool) {
            // The empty clipping view must also leave input dispatch when off screen.
            unsafe {
                let _: () = msg_send![&*self.0, setHidden: Bool::new(!visible)];
            }
        }
    }

    impl Drop for Frame {
        fn drop(&mut self) {
            unsafe {
                let _: () = msg_send![&*self.0, removeFromSuperview];
            }
        }
    }
}

#[cfg(target_os = "windows")]
mod win32 {
    use super::*;
    use windows::Win32::Graphics::Gdi::{CreateRectRgn, DeleteObject, SetWindowRgn};
    use wry::WebViewExtWindows;

    // Cancelling a navigation does not guarantee WebView2 hasn't started its
    // network request. Install the response filter before loading any page.
    pub(super) fn isolate(view: &WebView, origins: Arc<Origins>) -> windows::core::Result<()> {
        use webview2_com::{
            Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL, ICoreWebView2_22,
            },
            WebResourceRequestedEventHandler, take_pwstr,
        };
        use windows::core::{Interface, PWSTR, w};

        let core = view.webview();
        let environment = view.environment();
        // SAFETY: setup and callbacks run on the owning WebView2 UI thread.
        // The callback owns its environment, never the controller or WebView.
        unsafe {
            for pattern in [w!("http://*"), w!("https://*")] {
                if let Ok(modern) = core.cast::<ICoreWebView2_22>() {
                    modern.AddWebResourceRequestedFilterWithRequestSourceKinds(
                        pattern,
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                    )?;
                } else {
                    core.AddWebResourceRequestedFilter(
                        pattern,
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    )?;
                }
            }
            let mut token = 0;
            core.add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut uri = PWSTR::null();
                    let read = args.Request().and_then(|request| request.Uri(&mut uri));
                    let address = take_pwstr(uri);
                    if read.is_ok() && origins.path(&address).is_some() {
                        // Wry serves this view's virtual origin from its package.
                        return Ok(());
                    }
                    let blocked = environment.CreateWebResourceResponse(
                        None,
                        403,
                        w!("Forbidden"),
                        w!("Cache-Control: no-store"),
                    )?;
                    args.SetResponse(&blocked)?;
                    Ok(())
                })),
                &mut token,
            )?;
        }
        Ok(())
    }

    pub(super) fn clip_right(view: &WebView, layout: &PageLayout) -> Result<(), PluginFailure> {
        let size = layout.bounds.size.to_physical::<i32>(1.0);
        let result = if layout.visible_width >= size.width as u32 {
            unsafe { SetWindowRgn(view.hwnd(), None, true) }
        } else {
            unsafe {
                let region = CreateRectRgn(0, 0, layout.visible_width as i32, size.height);
                if region.is_invalid() {
                    return Err(layout_error());
                }
                let result = SetWindowRgn(view.hwnd(), Some(region), true);
                // Windows takes ownership only when SetWindowRgn succeeds.
                if result == 0 {
                    let _ = DeleteObject(region.into());
                }
                result
            }
        };
        if result == 0 {
            return Err(layout_error());
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn use_https(builder: WebViewBuilder<'_>) -> WebViewBuilder<'_> {
    use wry::WebViewBuilderExtWindows;
    builder.with_https_scheme(true)
}

#[derive(Clone, Debug)]
struct Origins {
    site: String,
    translated: String,
}

impl Origins {
    fn new(site: &str) -> Self {
        Self {
            site: site.into(),
            translated: format!("{SCHEME}.{site}"),
        }
    }

    fn start_url(&self) -> url::Url {
        #[cfg(any(target_os = "windows", target_os = "android", target_env = "ohos"))]
        let origin = format!("https://{}/", self.translated);
        #[cfg(not(any(target_os = "windows", target_os = "android", target_env = "ohos")))]
        let origin = format!("{SCHEME}://{}/", self.site);
        url::Url::parse(&origin).expect("generated plugin origin")
    }

    fn path(&self, raw: &str) -> Option<String> {
        let url = url::Url::parse(raw).ok()?;
        let allowed = (url.scheme() == SCHEME && url.host_str() == Some(&self.site))
            || (cfg!(any(
                target_os = "windows",
                target_os = "android",
                target_env = "ohos"
            )) && url.scheme() == "https"
                && url.host_str() == Some(&self.translated));
        if !allowed
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
        {
            return None;
        }
        asset_path(url.path().strip_prefix('/')?)
    }
}

fn asset_path(raw: &str) -> Option<String> {
    let path = percent_decode_str(raw).decode_utf8().ok()?;
    if path.is_empty()
        || path.len() > 512
        || path.contains(['\\', '\0', ':'])
        || path.split('/').any(|part| matches!(part, "" | "." | ".."))
    {
        return None;
    }
    Some(path.into_owned())
}

fn mime(path: &str) -> Option<&'static str> {
    Some(
        match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
            "html" => "text/html; charset=utf-8",
            "js" | "mjs" => "text/javascript; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "svg" => "image/svg+xml",
            "gif" => "image/gif",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            "ttf" => "font/ttf",
            "otf" => "font/otf",
            _ => return None,
        },
    )
}

fn resource(
    origins: &Origins,
    assets: &PageAssets,
    request: Request<Vec<u8>>,
) -> Response<Cow<'static, [u8]>> {
    let response = if request.method() == "GET" {
        origins.path(&request.uri().to_string()).and_then(|path| {
            let content_type = mime(&path)?;
            let bytes = assets(&path)?;
            Some((content_type, bytes))
        })
    } else {
        None
    };
    let (status, kind, body) = match response {
        Some((kind, bytes)) => (StatusCode::OK, kind, Cow::Owned(bytes)),
        None => (
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            Cow::Borrowed(&b"Not found"[..]),
        ),
    };
    Response::builder()
        .status(status)
        .header("Content-Type", kind)
        .header("Content-Security-Policy", PAGE_CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), display-capture=(), usb=()")
        .header("X-DNS-Prefetch-Control", "off")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .body(body)
        .expect("fixed response headers")
}

fn valid_view_call(call: &PageRequest) -> bool {
    match (call.method.as_str(), call.args.as_slice()) {
        ("context", []) | ("savePosition", [Value::Object(_)]) => true,
        ("artwork", [Value::String(reference)]) => (1..=160).contains(&reference.len()),
        ("artworkInfo", [Value::String(reference), Value::String(size)]) => {
            (1..=160).contains(&reference.len()) && matches!(size.as_str(), "thumbnail" | "preview")
        }
        ("artworkRelease", [Value::String(url)]) => (1..=160).contains(&url.len()),
        ("request", [Value::String(action), _]) => (1..=128).contains(&action.len()),
        _ => false,
    }
}

fn handle_incoming(
    app: &AppHandle,
    label: &str,
    session: &Arc<PageSession>,
    callback: &PageCallback,
    token: &str,
    body: &str,
) {
    if body.len() > FRAME_LIMIT / 2 || session.closed.load(Ordering::Acquire) {
        return;
    }
    let Ok(message) = serde_json::from_str::<Incoming>(body) else {
        return;
    };
    if let Incoming::Presented {
        token: received,
        revision,
    } = &message
    {
        if received == token {
            session.presented(*revision);
        }
        return;
    }
    if let Incoming::Painted { token: received } = &message {
        if received == token {
            session.stage(PageStage::Painted);
        }
        return;
    }
    let Ok(mut jobs) = session.jobs.lock() else {
        return;
    };
    let (id, call, back) = match message {
        Incoming::Cancel {
            id,
            token: received,
        } if received == token => {
            if let Some(handle) = jobs.remove(&id) {
                handle.abort();
            }
            return;
        }
        Incoming::Request {
            id,
            token: received,
            method,
            args,
            user_initiated,
        } if received == token => (
            id,
            PageRequest {
                method,
                args,
                user_initiated,
            },
            false,
        ),
        Incoming::Back {
            id,
            token: received,
        } if received == token && session.embedded => (
            id,
            PageRequest {
                method: "back".into(),
                args: vec![],
                user_initiated: false,
            },
            true,
        ),
        _ => return,
    };
    if id == 0 || session.last_id.fetch_max(id, Ordering::Relaxed) >= id {
        return;
    }
    if session.retiring.load(Ordering::Acquire) {
        let outcome = Err(PluginFailure::new("stale_context", "插件页面正在关闭"));
        let _ = deliver(app, label, &Outgoing::Response { id, outcome });
        return;
    }
    if (!back && !valid_view_call(&call))
        || jobs.len() >= super::MAX_PARALLEL_CALLS + usize::from(back)
    {
        let outcome = Err(PluginFailure::new(
            "invalid_argument",
            "插件页面请求无效或过多",
        ));
        let _ = deliver(app, label, &Outgoing::Response { id, outcome });
        return;
    }

    let owner = session.clone();
    let handler = callback.clone();
    let app = app.clone();
    let label = label.to_owned();
    let task = tauri::async_runtime::spawn(async move {
        let outcome = tokio::time::timeout(super::OPERATION_TIMEOUT, handler(call))
            .await
            .unwrap_or_else(|_| Err(PluginFailure::new("timeout", "插件页面操作已超时")));
        if let Ok(mut jobs) = owner.jobs.lock()
            && jobs.remove(&id).is_some()
            && !owner.closed.load(Ordering::Acquire)
            && deliver(&app, &label, &Outgoing::Response { id, outcome }).is_err()
        {
            let _ = deliver(
                &app,
                &label,
                &Outgoing::Response {
                    id,
                    outcome: Err(PluginFailure::new("limit_exceeded", "插件页面结果过大")),
                },
            );
        }
    });
    jobs.insert(id, task.inner().abort_handle());
}

fn deliver(app: &AppHandle, label: &str, message: &Outgoing<'_>) -> Result<(), PluginFailure> {
    #[cfg(target_os = "ios")]
    let background = match message {
        Outgoing::Event {
            event: "appearanceChanged",
            payload,
        } => Some(ios::background(payload)),
        _ => None,
    };
    let payload = serde_json::to_string(message).map_err(|_| PluginFailure::protocol())?;
    if payload.len() > FRAME_LIMIT / 2 {
        return Err(PluginFailure::new("limit_exceeded", "插件页面消息过大"));
    }
    let payload = serde_json::to_string(&payload).map_err(|_| PluginFailure::protocol())?;
    let script = format!(
        "if (window.__bilimusicPluginViewReceive) window.__bilimusicPluginViewReceive(JSON.parse({payload}));"
    );
    let label = label.to_owned();
    app.run_on_main_thread(move || {
        VIEWS.with_borrow(|views| {
            if let Some(page) = views.get(&label) {
                #[cfg(target_os = "ios")]
                if let Some(background) = background {
                    let _ = page.view.set_background_color(background);
                }
                let _ = page.view.evaluate_script(&script);
            }
        })
    })
    .map_err(|_| PluginFailure::disconnected())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_bounds_stay_inside_the_main_content_area() {
        let bounds = PageBounds {
            x: -12.0,
            y: 15.5,
            width: 42.0,
            height: 100.0,
        };
        let clipped = bounds.clipped(50, 60, None).unwrap().unwrap();
        assert_eq!(clipped.bounds.position, PhysicalPosition::new(0, 16).into());
        assert_eq!(clipped.bounds.size, PhysicalSize::new(30, 44).into());
        let offscreen = PageBounds {
            x: 51.0,
            y: 0.0,
            width: 20.0,
            height: 12.0,
        };
        assert!(offscreen.clipped(50, 60, None).unwrap().is_none());
    }

    #[test]
    fn embedded_bounds_reject_invalid_dimensions() {
        for (x, width, clip_right) in [
            (0.0, -1.0, None),
            (f64::INFINITY, 10.0, None),
            (0.0, 10.0, Some(f64::NAN)),
        ] {
            let bounds = PageBounds {
                x,
                y: 0.0,
                width,
                height: 10.0,
            };
            assert_eq!(
                bounds.clipped(50, 60, clip_right).unwrap_err().code,
                "invalid_argument"
            );
        }
    }

    #[test]
    fn embedded_queue_clip_keeps_the_full_viewport() {
        let layout = |clip_right| {
            PageBounds {
                x: 120.0,
                y: 180.0,
                width: 900.0,
                height: 560.0,
            }
            .clipped(1200, 900, clip_right)
            .unwrap()
        };
        let open = layout(Some(700.7)).unwrap();
        let closed = layout(None).unwrap();
        assert_eq!(open.bounds, closed.bounds);
        assert_eq!(open.visible_width, 580);
        assert_eq!(closed.visible_width, 900);
        assert!(layout(Some(120.0)).is_none());
    }

    #[test]
    fn resource_protocol_is_local_and_nonce_scoped() {
        let origins = Origins::new("page.localhost");
        let entry = origins.start_url().join("views/main.js").unwrap();
        assert_eq!(
            origins.path(entry.as_str()).as_deref(),
            Some("views/main.js")
        );
        for external in [
            "http://127.0.0.1/other.html",
            "https://bilimusic-extension.other.localhost/views/main.js",
            "https://bilimusic-extension.page.localhost:8443/views/main.js",
        ] {
            assert!(origins.path(external).is_none());
        }
        assert_eq!(
            origins
                .path("bilimusic-extension://page.localhost/entry.html")
                .as_deref(),
            Some("entry.html")
        );
        assert!(
            origins
                .path("bilimusic-extension://other.localhost/entry.html")
                .is_none()
        );
        assert!(
            origins
                .path("bilimusic-extension://page.localhost/entry.html?anything=true")
                .is_none()
        );
        assert!(
            origins
                .path("bilimusic-extension://secret@page.localhost/entry.html")
                .is_none()
        );
        assert!(asset_path("some/%2e%2e/private").is_none());
        assert!(asset_path("some/%5cprivate").is_none());
        assert_eq!(
            asset_path("assets/%E6%AD%8C%E8%AF%8D.woff2").as_deref(),
            Some("assets/歌词.woff2")
        );
        let assets: PageAssets = Arc::new(|_| Some(b"page".to_vec()));
        let request = |url| Request::get(url).body(vec![]).unwrap();
        let response = resource(
            &origins,
            &assets,
            request("bilimusic-extension://page.localhost/entry.html"),
        );
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["Content-Security-Policy"], PAGE_CSP);
        let response = resource(
            &origins,
            &assets,
            request("https://page.localhost/entry.html"),
        );
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn page_bridge_accepts_only_the_public_view_transport() {
        let Incoming::Request { method, args, .. } = serde_json::from_str(
            r#"{"type":"request","id":1,"token":"scope","method":"request","args":["load",null],"userInitiated":true}"#,
        )
        .unwrap() else {
            panic!("request expected");
        };
        assert!(valid_view_call(&PageRequest {
            method,
            args,
            user_initiated: true
        }));
        assert!(!valid_view_call(&PageRequest {
            method: "invoke".into(),
            args: vec![],
            user_initiated: false
        }));
        assert!(!valid_view_call(&PageRequest {
            method: "context".into(),
            args: vec![Value::Bool(true)],
            user_initiated: false
        }));
        assert!(!valid_view_call(&PageRequest {
            method: "back".into(),
            args: vec![],
            user_initiated: true
        }));
        assert!(matches!(
            serde_json::from_value::<Incoming>(serde_json::json!({
                "type": "back", "id": 2, "token": "scope"
            }))
            .unwrap(),
            Incoming::Back { id: 2, .. }
        ));
        assert!(matches!(
            serde_json::from_value::<Incoming>(serde_json::json!({
                "type": "painted", "token": "scope"
            }))
            .unwrap(),
            Incoming::Painted { .. }
        ));
    }

    #[test]
    fn page_stages_report_once_and_stop_after_close() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let recorded = seen.clone();
        let session = PageSession {
            stages: Some(Arc::new(move |stage| {
                recorded.lock().unwrap().push(stage);
            })),
            ..PageSession::default()
        };
        session.stage(PageStage::Created);
        session.stage(PageStage::Created);
        session.stage(PageStage::Loaded);
        session.stage(PageStage::Painted);
        session.stage(PageStage::Visible);
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                PageStage::Created,
                PageStage::Loaded,
                PageStage::Painted,
                PageStage::Visible
            ]
        );
        *session.presentation.lock().unwrap() = Some((7, std::time::Instant::now(), true));
        session.presented(5);
        assert_eq!(seen.lock().unwrap().len(), 4);
        session.presented(7);
        session.presented(7);
        assert!(matches!(
            seen.lock().unwrap()[4],
            PageStage::Presented(7, _, true)
        ));
        session.close();
        *session.presentation.lock().unwrap() = Some((8, std::time::Instant::now(), true));
        session.presented(8);
        session.stage(PageStage::Loaded);
        assert_eq!(seen.lock().unwrap().len(), 5);
    }
}
