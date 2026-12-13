mod standard;
use super::{
    PluginFailure,
    protocol::{self, API_VERSION, FRAME_LIMIT, HostFrame, SOURCE_LIMIT, WorkerFrame},
};
use rquickjs::context::MultiWith;
use rquickjs::{
    Context, Ctx, Error, Function, Module, Promise, Runtime, Value as JsValue,
    function::Func,
    loader::{Loader, Resolver},
    module::Declared,
};
use serde_json::Value;
use std::{
    cell::RefCell,
    io::{self, Read, Write},
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const BOOT: &str = "bilimusic/runtime.mjs";
const ENTRY: &str = "plugin/entry.mjs";
const PREACT: &str = "bilimusic/preact.mjs";
const PREACT_SOURCE: &str = include_str!(concat!(env!("OUT_DIR"), "/preact.mjs"));
const SDK: &str = "@bilimusic/plugin-sdk/sdk.mjs";
const CONTRACT: &str = "@bilimusic/plugin-sdk/contract.mjs";
const WEBVIEW: &str = "@bilimusic/plugin-sdk/webview.mjs";
const SDK_SOURCE: &str = include_str!("../../../packages/plugin-sdk/sdk.mjs");
const CONTRACT_SOURCE: &str = include_str!("../../../packages/plugin-sdk/contract.mjs");
const WEBVIEW_SOURCE: &str = include_str!("../../../packages/plugin-sdk/webview.mjs");
const HEAP_LIMIT: usize = 48 * 1024 * 1024;
const STACK_LIMIT: usize = 512 * 1024;
const INTERPRETER_BUDGET: Duration = Duration::from_millis(1500);

struct BuiltinModules;

impl Resolver for BuiltinModules {
    fn resolve<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        base: &str,
        name: &str,
    ) -> rquickjs::Result<String> {
        match (base, name) {
            (BOOT | ENTRY, "@bilimusic/plugin-sdk") => Ok(SDK.to_owned()),
            (path, "preact") if path.starts_with("code/") => Ok(PREACT.to_owned()),
            (SDK, "./contract.mjs") => Ok(CONTRACT.to_owned()),
            (CONTRACT, "./webview.mjs") => Ok(WEBVIEW.to_owned()),
            _ => Err(Error::new_resolving_message(
                base,
                name,
                "plug-in imports must be bundled",
            )),
        }
    }
}

impl Loader for BuiltinModules {
    fn load<'js>(&mut self, ctx: &Ctx<'js>, name: &str) -> rquickjs::Result<Module<'js, Declared>> {
        let code = match name {
            PREACT => PREACT_SOURCE,
            SDK => SDK_SOURCE,
            CONTRACT => CONTRACT_SOURCE,
            WEBVIEW => WEBVIEW_SOURCE,
            _ => return Err(Error::new_loading(name)),
        };
        Module::declare(ctx.clone(), name, code)
    }
}

#[derive(Default)]
struct Outbox {
    frames: Vec<WorkerFrame>,
    bytes: usize,
}

impl Outbox {
    fn push(&mut self, frame: String) -> rquickjs::Result<()> {
        if self.bytes.saturating_add(frame.len()) > FRAME_LIMIT || self.frames.len() >= 32 {
            return Err(Error::new_from_js_message(
                "string",
                "frame",
                "message limit exceeded",
            ));
        }
        let length = frame.len();
        let frame = serde_json::from_str(&frame)
            .map_err(|_| Error::new_from_js_message("string", "frame", "invalid message"))?;
        if !matches!(frame, WorkerFrame::Call { .. } | WorkerFrame::Cancel { .. }) {
            return Err(Error::new_from_js_message(
                "string",
                "frame",
                "unexpected message",
            ));
        }
        self.bytes += length;
        self.frames.push(frame);
        Ok(())
    }

    fn flush(&mut self, output: &mut impl Write) -> io::Result<()> {
        for frame in self.frames.drain(..) {
            protocol::write(output, &frame)?;
        }
        self.bytes = 0;
        Ok(())
    }
}

struct Budget {
    deadline: Arc<Mutex<Option<Instant>>>,
    expired: Arc<AtomicBool>,
}

impl Budget {
    fn install(runtime: &Runtime, cancelled: Arc<AtomicBool>) -> Self {
        let deadline = Arc::new(Mutex::new(None::<Instant>));
        let expired = Arc::new(AtomicBool::new(false));
        let clock = deadline.clone();
        let flag = expired.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            let interrupted = cancelled.load(Ordering::Acquire)
                || clock
                    .lock()
                    .ok()
                    .and_then(|value| *value)
                    .is_some_and(|limit| Instant::now() >= limit);
            if interrupted {
                flag.store(true, Ordering::Relaxed);
            }
            interrupted
        })));
        Self { deadline, expired }
    }

    fn set(&self) {
        self.expired.store(false, Ordering::Relaxed);
        *self.deadline.lock().expect("worker clock") = Some(Instant::now() + INTERPRETER_BUDGET);
    }

    fn clear(&self) {
        *self.deadline.lock().expect("worker clock") = None;
    }

    fn interrupted(&self) -> bool {
        if self.expired.load(Ordering::Relaxed) {
            return true;
        }
        let overdue = self
            .deadline
            .lock()
            .ok()
            .and_then(|value| *value)
            .is_some_and(|limit| Instant::now() >= limit);
        if overdue {
            self.expired.store(true, Ordering::Relaxed);
        }
        overdue
    }

    fn failure(&self, ctx: &Ctx<'_>) -> PluginFailure {
        if self.interrupted() {
            return PluginFailure::new("timeout", "插件 JavaScript 执行超时");
        }
        let exception = ctx.catch();
        let code = exception
            .as_object()
            .and_then(|object| object.get::<_, String>("code").ok());
        let known = code.filter(|value| {
            matches!(
                value.as_str(),
                "invalid_argument"
                    | "unsupported"
                    | "not_found"
                    | "permission_denied"
                    | "user_cancelled"
                    | "cancelled"
                    | "stale_context"
                    | "conflict"
                    | "read_only"
                    | "auth_required"
                    | "verification_required"
                    | "offline"
                    | "upstream_error"
                    | "rate_limited"
                    | "busy"
                    | "limit_exceeded"
                    | "timeout"
                    | "internal"
            )
        });
        PluginFailure::new(
            known.unwrap_or_else(|| "internal".into()),
            "插件无法完成操作",
        )
    }
}

struct Bridge<'js> {
    complete: Function<'js>,
    count: Function<'js>,
    invoke: Function<'js>,
    serialize: Function<'js>,
    shutdown: Function<'js>,
    deactivate: Option<Function<'js>>,
}

fn finish<'js>(
    ctx: &Ctx<'js>,
    result: Promise<'js>,
    bridge: &Bridge<'js>,
    outbox: &RefCell<Outbox>,
    budget: &Budget,
    input: &mut impl Read,
    output: &mut impl Write,
) -> Result<Value, PluginFailure> {
    loop {
        while ctx.execute_pending_job() {
            if budget.interrupted() {
                return Err(budget.failure(ctx));
            }
        }
        outbox
            .borrow_mut()
            .flush(output)
            .map_err(|_| PluginFailure::protocol())?;
        let pending = bridge
            .count
            .call::<_, usize>(())
            .map_err(|_| budget.failure(ctx))?;
        if pending == 0 {
            let value = result
                .result::<JsValue>()
                .ok_or_else(|| PluginFailure::new("timeout", "插件没有完成当前操作"))?
                .map_err(|_| budget.failure(ctx))?;
            let data = bridge
                .serialize
                .call::<_, String>((value,))
                .map_err(|_| budget.failure(ctx))?;
            if data.len() > FRAME_LIMIT / 2 {
                return Err(PluginFailure::new("limit_exceeded", "插件返回的数据过大"));
            }
            return serde_json::from_str(&data)
                .map_err(|_| PluginFailure::new("invalid_argument", "插件返回的数据无法传输"));
        }

        budget.clear();
        let frame = protocol::read(input).map_err(|_| PluginFailure::protocol())?;
        budget.set();
        let Some(HostFrame::Complete { id, outcome }) = frame else {
            return Err(PluginFailure::protocol());
        };
        let encoded = match &outcome {
            Ok(value) => serde_json::to_string(value),
            Err(failure) => serde_json::to_string(failure),
        }
        .map_err(|_| PluginFailure::protocol())?;
        bridge
            .complete
            .call::<_, ()>((id, outcome.is_ok(), encoded))
            .map_err(|_| budget.failure(ctx))?;
    }
}

fn session<'js>(
    contexts: (Ctx<'js>, Ctx<'js>),
    source: String,
    activation: Value,
    preparing: bool,
    budget: &Budget,
    mut input: impl Read,
    mut output: impl Write,
) -> io::Result<()> {
    let (ctx, ui) = contexts;
    let mut pages = standard::Pages::default();
    let outbox = Rc::new(RefCell::new(Outbox::default()));
    budget.set();
    let setup = (|| {
        let pending = outbox.clone();
        ctx.globals().set(
            "__bilimusicRuntimeSend",
            Func::from(move |frame: String| pending.borrow_mut().push(frame)),
        )?;
        ctx.eval::<(), _>(include_str!("platform.js"))?;
        let (boot, promise) =
            Module::declare(ctx.clone(), BOOT, include_str!("bootstrap.mjs"))?.eval()?;
        promise.finish::<()>()?;
        let (entry, promise) = Module::declare(ctx.clone(), ENTRY, source)?.eval()?;
        promise.finish::<()>()?;
        let activate = entry.get::<_, Function>("activate")?;
        let bridge = Bridge {
            complete: boot.get("complete")?,
            count: boot.get("count")?,
            invoke: boot.get("invoke")?,
            serialize: boot.get("serialize")?,
            shutdown: boot.get("shutdown")?,
            deactivate: entry.get("deactivate").ok(),
        };
        let startup = if preparing && activation.get("settingsMigration").is_some() {
            let prepare = boot.get::<_, Function>("prepareSettings")?;
            let migrate = entry.get::<_, Option<Function>>("migrateSettings")?;
            prepare.call::<_, Promise>((migrate, activation.to_string()))?
        } else if preparing {
            let prepare = boot.get::<_, Function>("prepare")?;
            let migrate = entry.get::<_, Option<Function>>("migrateStorage")?;
            let _: Option<Function> = entry.get("migrateSettings")?;
            prepare.call::<_, Promise>((migrate, activation.to_string()))?
        } else {
            let begin = boot.get::<_, Function>("begin")?;
            begin.call::<_, Promise>((activate, activation.to_string()))?
        };
        Ok::<_, Error>((bridge, startup))
    })();

    let (bridge, startup) = match setup {
        Ok(setup) => setup,
        Err(_) => {
            return protocol::write(
                &mut output,
                &WorkerFrame::Ready {
                    protocol: API_VERSION,
                    outcome: Err(budget.failure(&ctx)),
                },
            );
        }
    };

    let ready = finish(
        &ctx,
        startup,
        &bridge,
        &outbox,
        budget,
        &mut input,
        &mut output,
    );
    let started = ready.is_ok();
    protocol::write(
        &mut output,
        &WorkerFrame::Ready {
            protocol: API_VERSION,
            outcome: ready,
        },
    )?;
    if !started || preparing {
        return Ok(());
    }

    let mut last_id = 0;
    while let Some(frame) = protocol::read(&mut input)? {
        let (id, method, args) = match frame {
            HostFrame::Invoke { id, method, args } if id > last_id => (id, method, args),
            // A previously cancelled capability can finish while the worker is idle.
            HostFrame::Complete { .. } => continue,
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "unexpected invocation",
                ));
            }
        };
        last_id = id;
        budget.set();
        if method == "$standard" {
            let outcome = pages.invoke(&ui, args, budget);
            protocol::write(&mut output, &WorkerFrame::Return { id, outcome })?;
            if budget.interrupted() {
                break;
            }
            continue;
        }
        let result = if method == "deactivate" {
            bridge
                .shutdown
                .call::<_, Promise>((bridge.deactivate.clone(), args.to_string()))
        } else {
            bridge
                .invoke
                .call::<_, Promise>((&method, args.to_string()))
        };
        let outcome = match result {
            Ok(promise) => finish(
                &ctx,
                promise,
                &bridge,
                &outbox,
                budget,
                &mut input,
                &mut output,
            ),
            Err(_) => Err(budget.failure(&ctx)),
        };
        let interrupted = budget.interrupted();
        protocol::write(&mut output, &WorkerFrame::Return { id, outcome })?;
        if interrupted || method == "deactivate" {
            break;
        }
    }
    Ok(())
}

#[cfg(any(desktop, test))]
pub(super) fn run(input: impl Read, output: impl Write) -> io::Result<()> {
    run_cancellable(input, output, Arc::new(AtomicBool::new(false)))
}

pub(super) fn run_cancellable(
    mut input: impl Read,
    output: impl Write,
    cancelled: Arc<AtomicBool>,
) -> io::Result<()> {
    let Some(HostFrame::Start {
        protocol: API_VERSION,
        source,
        activation,
        preparing,
    }) = protocol::read(&mut input)?
    else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid worker startup",
        ));
    };
    if source.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "empty entry source",
        ));
    }
    if source.len() > SOURCE_LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "entry source is {} bytes, over the {SOURCE_LIMIT}-byte limit",
                source.len()
            ),
        ));
    }
    let to_io = |_| io::Error::other("cannot initialize plug-in runtime");
    let runtime = Runtime::new().map_err(to_io)?;
    runtime.set_memory_limit(HEAP_LIMIT);
    runtime.set_max_stack_size(STACK_LIMIT);
    runtime.set_loader(BuiltinModules, BuiltinModules);
    let budget = Budget::install(&runtime, cancelled);
    let context = Context::full(&runtime).map_err(to_io)?;
    let ui = Context::full(&runtime).map_err(to_io)?;
    (&context, &ui).with(|contexts| {
        session(
            contexts, source, activation, preparing, &budget, input, output,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn execute_mode(source: &str, preparing: bool, extras: &[HostFrame]) -> Vec<WorkerFrame> {
        let activation = if preparing {
            json!({"previousVersion":"1.0.0","version":"1.1.0"})
        } else {
            json!({"reason":"command"})
        };
        execute_with_context(source, preparing, activation, extras)
    }

    fn execute_with_context(
        source: &str,
        preparing: bool,
        activation: Value,
        extras: &[HostFrame],
    ) -> Vec<WorkerFrame> {
        let mut requests = Vec::new();
        protocol::write(
            &mut requests,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: source.into(),
                activation,
                preparing,
            },
        )
        .unwrap();
        for frame in extras {
            protocol::write(&mut requests, frame).unwrap();
        }
        let mut responses = Vec::new();
        run(requests.as_slice(), &mut responses).unwrap();
        let mut responses = responses.as_slice();
        std::iter::from_fn(|| protocol::read(&mut responses).unwrap()).collect()
    }

    #[test]
    fn standard_pages_use_a_separate_context_and_drop_old_actions() {
        let source = r#"export default async function(page,initial){
            if(typeof __bilimusicRuntimeSend !== 'undefined' || typeof document!=='undefined')throw Error()
            globalThis.document={title:initial}
            return async msg=>msg.kind==='close'?null:document.title
        }"#;
        let call = |id, args| HostFrame::Invoke {
            id,
            method: "$standard".to_owned(),
            args,
        };
        let frames = execute(
            "export function activate(){return [typeof window,typeof document]} export function deactivate(){return typeof document}",
            &[
                call(
                    1,
                    json!({"page":"a","entry":"code/view.js","source":source,"message":{"kind":"open","value":"mounted"}}),
                ),
                call(2, json!({"page":"a","message":{"kind":"close"}})),
                call(
                    3,
                    json!({"page":"a","message":{"kind":"event","action":"old"}}),
                ),
                HostFrame::Invoke {
                    id: 4,
                    method: "deactivate".into(),
                    args: Value::Null,
                },
            ],
        );
        assert!(
            matches!(&frames[..],[
          WorkerFrame::Ready{outcome:Ok(a),..},
          WorkerFrame::Return{outcome:Ok(b),..},
          WorkerFrame::Return{outcome:Ok(c),..},
          WorkerFrame::Return{outcome:Err(d),..},
          WorkerFrame::Return{outcome:Ok(e),..},
        ]if a==&json!(["undefined","undefined"]) && b=="mounted" && c.is_null() && d.code=="stale_context" && e=="undefined"),
            "{frames:?}"
        );
    }

    #[test]
    fn standard_and_logic_imports_are_disjoint() {
        let runtime = Runtime::new().unwrap();
        Context::full(&runtime).unwrap().with(|ctx| {
            let mut modules = BuiltinModules;
            assert!(modules.resolve(&ctx, ENTRY, "preact").is_err());
            assert!(modules.resolve(&ctx, "code/ui.js", SDK).is_err());
            assert!(
                modules
                    .resolve(&ctx, "code/ui.js", "@bilimusic/plugin-sdk")
                    .is_err()
            );
            assert!(modules.resolve(&ctx, "code/ui.js", "preact/hooks").is_err());
            assert_eq!(
                modules.resolve(&ctx, "code/ui.js", "preact").unwrap(),
                PREACT
            );
        });
    }

    #[test]
    fn standard_view_round_trip() {
        let bundle = std::process::Command::new("node")
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
            .arg("scripts/plugins/build-ui-fixture.mjs")
            .output()
            .expect("Node is required for the standard UI integration test");
        assert!(
            bundle.status.success(),
            "{}",
            String::from_utf8_lossy(&bundle.stderr)
        );
        let source = String::from_utf8(bundle.stdout).unwrap();
        let mut input = json!({"page":"fixture","entry":"code/test.js","source":source});
        let calls = [
            json!({"kind":"open","value":"hello"}),
            json!({"kind":"ack","sequence":1,"revision":"1"}),
            json!({"kind":"event","action":"2-press","revision":"1"}),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, message)| {
            input["message"] = message;
            let args = std::mem::replace(&mut input, json!({"page":"fixture"}));
            HostFrame::Invoke {
                id: index as u64 + 1,
                method: "$standard".to_owned(),
                args,
            }
        })
        .collect::<Vec<_>>();
        let frames = execute("export function activate(){}", &calls);
        assert!(
            matches!(&frames[..],[_,WorkerFrame::Return{outcome:Ok(first),..},WorkerFrame::Return{outcome:Ok(_),..},WorkerFrame::Return{outcome:Ok(last),..}] if first["batch"]["changes"].as_array().unwrap().iter().any(|c|c["value"]["props"]["label"]=="hello") && last["result"]=="hello"),
            "{frames:?}"
        );
    }

    fn execute(source: &str, extras: &[HostFrame]) -> Vec<WorkerFrame> {
        execute_mode(source, false, extras)
    }

    #[test]
    fn no_ambient_authority_and_no_module_loader_outside_signed_bundle() {
        let safe = execute(
            "export async function activate() { return [typeof fetch, typeof process, typeof require, typeof __bilimusicRuntimeSend] }",
            &[],
        );
        assert!(
            matches!(&safe[..], [WorkerFrame::Ready { outcome: Ok(value), .. }] if value == &json!(["undefined", "undefined", "undefined", "undefined"]))
        );
        let unsupported = execute("import 'node:fs'; export function activate() {}", &[]);
        assert!(matches!(
            &unsupported[..],
            [WorkerFrame::Ready {
                outcome: Err(_),
                ..
            }]
        ));
    }

    #[test]
    fn host_calls_resolve_through_async_bridge() {
        let requests = [HostFrame::Complete {
            id: 1,
            outcome: Ok(json!({"platform":"macos"})),
        }];
        let frames = execute(
            "export async function activate(sdk) { return (await sdk.host.getInfo()).platform }",
            &requests,
        );
        assert!(
            matches!(&frames[..], [WorkerFrame::Call { id: 1, method, args, .. }, WorkerFrame::Ready { outcome: Ok(value), .. }] if method == "host.getInfo" && args.is_empty() && value == "macos")
        );
    }

    #[test]
    fn stops_infinite_javascript_without_terminating_host() {
        let frames = execute("export function activate() { while (true) {} }", &[]);
        assert!(
            matches!(&frames[..], [WorkerFrame::Ready { outcome: Err(error), .. }] if error.code == "timeout")
        );
    }

    #[test]
    fn deactivation_receives_the_host_reason_and_deadline() {
        let args = json!({"reason":"accountChanged", "deadlineMs":1234});
        let frames = execute(
            "export function activate() {} export function deactivate(context) { return context }",
            &[HostFrame::Invoke {
                id: 1,
                method: "deactivate".into(),
                args: args.clone(),
            }],
        );
        assert!(matches!(
            &frames[..],
            [WorkerFrame::Ready { outcome: Ok(_), .. }, WorkerFrame::Return { id: 1, outcome: Ok(value) }] if value == &args
        ));
    }

    #[test]
    fn preparation_uses_migration_entry_and_never_calls_live_activation() {
        let requests = [HostFrame::Complete {
            id: 1,
            outcome: Ok(json!([{"key":"previous","value":7,"revision":"r1"}])),
        }];
        let frames = execute_mode(
            r#"
                export function activate() { throw new Error('live activation executes separately') }
                export async function migrateStorage(sdk) {
                    if (Object.keys(sdk).join() !== "storage") throw new Error('unexpected capability')
                    const [row] = await sdk.storage.get(["previous"])
                    return row.value
                }
            "#,
            true,
            &requests,
        );
        assert!(matches!(&frames[..],
            [WorkerFrame::Call { id: 1, method, args, .. }, WorkerFrame::Ready { outcome: Ok(value), .. }]
            if method == "storage.get" && args == &vec![json!(["previous"])] && value == &json!(7)
        ));
    }

    #[test]
    fn settings_migration_sees_only_one_frozen_snapshot_and_no_sdk() {
        let frames = execute_with_context(
            r#"
                export function activate() { throw new Error('live') }
                export function migrateStorage() { throw new Error('storage') }
                export function migrateSettings(input) {
                    if (arguments.length !== 1 || !Object.isFrozen(input) ||
                        !Object.isFrozen(input.values) || Object.keys(input).sort().join() !== 'from,to,values')
                        throw new Error('unexpected migration scope')
                    return {renamed: input.values.old + 1}
                }
            "#,
            true,
            json!({"settingsMigration":{"from":1,"to":2,"values":{"old":7}}}),
            &[HostFrame::Complete {
                id: 1,
                outcome: Ok(Value::Null),
            }],
        );
        assert!(matches!(&frames[..],
            [WorkerFrame::Call { id: 1, method, args, .. }, WorkerFrame::Ready { outcome: Ok(_), .. }]
            if method == "settings.migration.write" && args == &[json!({"renamed":8})]
        ));
    }

    #[test]
    fn preparation_rejects_invalid_module_and_migration_failure() {
        for entry in [
            "export function notActivate() {}",
            "export function activate() {} export const migrateStorage = 5",
            "export function activate() {} export function migrateStorage() { throw new Error('migration failed') }",
        ] {
            let frames = execute_mode(entry, true, &[]);
            assert!(matches!(
                &frames[..],
                [WorkerFrame::Ready {
                    outcome: Err(_),
                    ..
                }]
            ));
        }
        let no_migration = execute_mode("export function activate() {}", true, &[]);
        assert!(matches!(
            &no_migration[..],
            [WorkerFrame::Ready { outcome: Ok(value), .. }] if value.is_null()
        ));
    }
}
