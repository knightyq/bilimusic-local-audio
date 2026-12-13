use super::{
    Budget, Ctx, Function, Module, PluginFailure, Promise, Value,
    protocol::{SOURCE_LIMIT, StandardInvocation, UI_LIMIT},
};
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Pages<'js> {
    factories: HashMap<String, Function<'js>>,
    instances: HashMap<String, Function<'js>>,
    initialized: bool,
}

fn stale() -> PluginFailure {
    PluginFailure::new("stale_context", "标准页面实例已失效")
}

impl<'js> Pages<'js> {
    fn factory(
        &mut self,
        ctx: &Ctx<'js>,
        path: String,
        code: String,
        budget: &Budget,
    ) -> Result<Function<'js>, PluginFailure> {
        if code.is_empty()
            || code.len() > SOURCE_LIMIT
            || !path.starts_with("code/")
            || !path.ends_with(".js")
        {
            return Err(PluginFailure::new("invalid_argument", "标准页入口无效"));
        }
        // Paths are resolved by the host against this instance's immutable signed package.
        if let Some(cached) = self.factories.get(&path) {
            return Ok(cached.clone());
        }
        if !self.initialized {
            ctx.eval::<(), _>(include_str!("../platform.js"))
                .map_err(|_| budget.failure(ctx))?;
            self.initialized = true;
        }
        let (entry, ready) = Module::declare(ctx.clone(), path.clone(), code)
            .and_then(|module| module.eval())
            .map_err(|_| budget.failure(ctx))?;
        ready.finish::<()>().map_err(|_| budget.failure(ctx))?;
        let factory = entry
            .get::<_, Function>("default")
            .map_err(|_| budget.failure(ctx))?;
        self.factories.insert(path, factory.clone());
        Ok(factory)
    }

    pub(super) fn invoke(
        &mut self,
        ctx: &Ctx<'js>,
        input: Value,
        budget: &Budget,
    ) -> Result<Value, PluginFailure> {
        let StandardInvocation {
            page,
            entry,
            source,
            message,
        } = serde_json::from_value(input).map_err(|_| PluginFailure::protocol())?;
        let kind = message["kind"]
            .as_str()
            .ok_or_else(PluginFailure::protocol)?;
        let encoded = message.to_string();
        if page.is_empty() || page.len() > 128 || encoded.len() > UI_LIMIT {
            return Err(PluginFailure::new("limit_exceeded", "标准页消息过大"));
        }
        let opening = kind == "open";
        let handler = match kind {
            "open" => {
                if self.instances.contains_key(&page) || self.instances.len() >= 4 {
                    return Err(PluginFailure::new("busy", "标准页面已打开或超限"));
                }
                let factory = self.factory(
                    ctx,
                    entry.ok_or_else(stale)?,
                    source.ok_or_else(stale)?,
                    budget,
                )?;
                let state = ctx
                    .json_parse(message["value"].to_string())
                    .map_err(|_| budget.failure(ctx))?;
                factory
                    .call::<_, Promise>((page.clone(), state))
                    .and_then(|p| p.finish::<Function>())
                    .map_err(|_| budget.failure(ctx))?
            }
            "close" => self.instances.remove(&page).ok_or_else(stale)?,
            "event" | "state" | "ack" | "resync" => {
                self.instances.get(&page).cloned().ok_or_else(stale)?
            }
            _ => return Err(PluginFailure::protocol()),
        };
        let data = ctx.json_parse(encoded).map_err(|_| budget.failure(ctx))?;
        let value = handler
            .call::<_, Promise>((data,))
            .and_then(|p| p.finish::<rquickjs::Value>())
            .map_err(|_| budget.failure(ctx))?;
        while ctx.execute_pending_job() {
            if budget.interrupted() {
                return Err(budget.failure(ctx));
            }
        }
        let json = ctx
            .json_stringify(value)
            .map_err(|_| budget.failure(ctx))?
            .ok_or_else(PluginFailure::protocol)?
            .to_string()
            .map_err(|_| PluginFailure::protocol())?;
        if json.len() > UI_LIMIT {
            return Err(PluginFailure::new("limit_exceeded", "标准页批次过大"));
        }
        let result = serde_json::from_str(&json).map_err(|_| PluginFailure::protocol())?;
        if opening {
            self.instances.insert(page, handler);
        }
        Ok(result)
    }
}
