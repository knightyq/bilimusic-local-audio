//! Native WebView transport smoke check. Run with `cargo run --example plugin_page_check`.

#[cfg(desktop)]
fn main() {
    use bilimusic_lib::plugin_runtime::{
        HostCallback, PageAssets, PageCallback, PageHooks, PluginPage, PluginRuntime,
        run_worker_if_requested,
    };
    use serde_json::{Value, json};
    use std::{sync::Arc, time::Duration};
    use tokio::sync::mpsc;

    if let Some(status) = run_worker_if_requested() {
        std::process::exit(status);
    }
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let monitor = handle.clone();
            let check = tauri::async_runtime::spawn(async move {
                let (entered, mut entered_calls) = mpsc::channel(1);
                let capability: HostCallback = Arc::new(move |call| {
                    let entered = entered.clone();
                    Box::pin(async move {
                        entered.send(call.cancelled).await.unwrap();
                        std::future::pending().await
                    })
                });
                let logic = Arc::new(PluginRuntime::start(
                    "export function activate(sdk) { sdk.commands.bind('pending', () => sdk.host.getInfo()); sdk.commands.bind('status', () => { const timer = setTimeout(() => { throw new Error('cancelled timer fired') }, 5000); clearTimeout(timer); return new Promise(resolve => setTimeout(resolve, 20, 'alive')); }) }".into(),
                    json!({"reason":"command"}),
                    capability,
                ).await.unwrap());
                let pending = tokio::spawn({
                    let logic = logic.clone();
                    async move { logic.invoke("command", json!({"id":"pending"})).await }
                });
                let mut cancelled = tokio::time::timeout(Duration::from_secs(5), entered_calls.recv()).await.unwrap().unwrap();
                pending.abort();
                tokio::time::timeout(Duration::from_secs(5), cancelled.changed()).await.unwrap().unwrap();
                assert!(*cancelled.borrow());
                assert_eq!(logic.invoke("command", json!({"id":"status"})).await.unwrap(), "alive");
                logic.stop();
                logic.closed().await;

                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let endpoint = format!("http://{}/probe", listener.local_addr().unwrap());
                let assets: PageAssets = Arc::new(move |path| match path {
                    "views/probe.html" => Some(r#"<!doctype html><meta charset="utf-8"><title>插件测试</title><p>插件容器校验</p><script defer src="probe.js"></script>"#.as_bytes().to_vec()),
                    "views/probe.js" => Some(format!(r#"
                        (async () => {{
                          const bridge = globalThis.__bilimusicPluginView;
                          const direct = globalThis.chrome?.webview ?? globalThis.webkit?.messageHandlers?.ipc;
                          direct.postMessage(JSON.stringify({{type: 'request', token: 'guessed', id: 900000, method: 'context', args: [], userInitiated: true}}));
                          const context = await bridge.request('context', []);
                          const input = document.createElement('input');
                          input.type = 'file';
                          document.body.appendChild(input);
                          const fileInteractionBlocked = !input.dispatchEvent(new MouseEvent('click', {{bubbles:true,cancelable:true,composed:true}}));
                          input.remove();
                          const controller = new AbortController();
                          setTimeout(() => controller.abort(), 700);
                          let blocked = false;
                          try {{ await fetch('{endpoint}', {{ signal: controller.signal }}); }}
                          catch {{ blocked = true; }}
                          await bridge.request('request', ['report', {{
                            localReply: context.ok === true,
                            isolated: typeof globalThis.__TAURI_INTERNALS__ === 'undefined',
                            blocked,
                            fileInteractionBlocked,
                            appearanceApplied: document.documentElement.style.getPropertyValue('--accent') === '#007f90'
                          }}]);
                        }})().catch(() => {{}});
                    "#).into_bytes()),
                    _ => None,
                });
                let (report, mut reports) = mpsc::channel(2);
                let callback: PageCallback = Arc::new(move |call| {
                    let report = report.clone();
                    Box::pin(async move {
                        if call.method == "context" {
                            assert!(!call.user_initiated);
                            return Ok(json!({"ok": true}));
                        }
                        if call.method == "request" && call.args.first().and_then(Value::as_str) == Some("report") {
                            let _ = report.send(call.args[1].clone()).await;
                        }
                        Ok(Value::Null)
                    })
                });
                let appearance = json!({"mode":"light","variables":{"--accent":"#007f90"}});
                let passed = match PluginPage::open_with_presentation(handle.clone(), "容器校验".into(), "views/probe.html".into(), "panel", appearance, PageHooks { assets, callback, stages: None }).await {
                    Ok(page) => {
                        let report = tokio::time::timeout(Duration::from_secs(8), reports.recv()).await.ok().flatten();
                        // Connecting at any point, even without getting a response, violates isolation.
                        let connected = tokio::time::timeout(Duration::from_millis(20), listener.accept()).await.is_ok();
                        let passed = !connected && report == Some(json!({
                            "localReply": true, "isolated": true, "blocked": true, "fileInteractionBlocked": true, "appearanceApplied": true
                        }));
                        println!("worker cancellation passed; native plugin page report={report:?}; loopback connected={connected}");
                        page.close();
                        passed
                    }
                    Err(failure) => {
                        eprintln!("native plugin page did not open: {failure}");
                        false
                    }
                };
                handle.exit(i32::from(!passed));
            });
            tauri::async_runtime::spawn(async move {
                if let Err(error) = check.await {
                    eprintln!("plugin host smoke check failed: {error}");
                    monitor.exit(1);
                }
            });
            Ok(())
        })
        .run(context)
        .expect("native page smoke check");
}

#[cfg(not(desktop))]
fn main() {}
