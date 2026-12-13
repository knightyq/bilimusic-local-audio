//! Evaluate the same pure ranking functions used by playlist import. No plugin
//! code, module loader, host calls, network or application globals enter this VM.
use super::error::CommandError;
use rquickjs::{Context, Function, Runtime};
use serde_json::Value;
use std::time::{Duration, Instant};

const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/queue-ranker.js"));
fn invalid() -> CommandError {
    CommandError::validation("无法识别播放来源")
}

type Job = (
    Value,
    tokio::sync::oneshot::Sender<Result<Value, CommandError>>,
);
fn worker(queue: std::sync::mpsc::Receiver<Job>) {
    while let Ok(first) = queue.recv() {
        let Ok(runtime) = Runtime::new() else { break };
        runtime.set_memory_limit(64 * 1024 * 1024);
        runtime.set_max_stack_size(1024 * 1024);
        let Ok(context) = Context::full(&runtime) else {
            break;
        };
        let mut start = true;
        let mut job = first;
        loop {
            let (input, reply) = job;
            if !reply.is_closed() {
                let end = Instant::now() + Duration::from_secs(3);
                runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() > end)));
                let result = context
                    .with(|ctx| -> rquickjs::Result<String> {
                        if start {
                            ctx.eval::<(), _>(BUNDLE)?;
                            start = false;
                        }
                        let rank: Function = ctx.globals().get("queueRank")?;
                        rank.call((input.to_string(),))
                    })
                    .map_err(|_| invalid())
                    .and_then(|body| serde_json::from_str(&body).map_err(|_| invalid()));
                let failed = result.is_err();
                let _ = reply.send(result);
                if failed {
                    break;
                }
            }
            // Keep only the channel after an idle interval. QuickJS never leaves
            // this thread and never shares a context with provider code.
            let Ok(next) = queue.recv_timeout(Duration::from_secs(30)) else {
                break;
            };
            job = next;
        }
    }
}
pub(super) async fn rank(input: Value) -> Result<Value, CommandError> {
    static TX: std::sync::OnceLock<Option<std::sync::mpsc::SyncSender<Job>>> =
        std::sync::OnceLock::new();
    let sender = TX
        .get_or_init(|| {
            let (tx, rx) = std::sync::mpsc::sync_channel(4);
            std::thread::Builder::new()
                .name("queue-ranking".into())
                .stack_size(4 * 1024 * 1024)
                .spawn(move || worker(rx))
                .ok()
                .map(|_| tx)
        })
        .as_ref()
        .ok_or_else(invalid)?;
    let (reply, outcome) = tokio::sync::oneshot::channel();
    sender.try_send((input, reply)).map_err(|_| invalid())?;
    outcome.await.map_err(|_| invalid())?
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[tokio::test]
    async fn shared_policy_and_no_ambient_authority() {
        assert_eq!(
            rank(json!({"op":"policy"})).await.unwrap(),
            json!([3000, 500])
        );
        let song = json!({"title":"晴天","artists":["周杰伦"],"durationMs":269000});
        let hit = json!({"bvid":"BV1234567890","title":"周杰伦 - 晴天","durationSeconds":269,"uploaderName":"周杰伦","playCount":80000});
        let cover = json!({"bvid":"BV0000000001","title":"周杰伦 - 晴天 (翻唱)","durationSeconds":269,"uploaderName":"其他","playCount":9000000});
        let list = rank(json!({"op":"shortlist","input":song,"items":[cover,hit]}))
            .await
            .unwrap();
        assert_eq!(list[0]["bvid"], hit["bvid"]);
        assert_eq!(list[0]["decisive"], true);
        let mut detail = hit.clone();
        detail["parts"] = json!([{"title":"晴天","page":1,"cid":101,"durationSeconds":269}]);
        let result =
            rank(json!({"op":"choose","input":song,"details":[{"detail":detail,"hit":list[0]}]}))
                .await
                .unwrap();
        assert_eq!(result["decisive"], true);
        assert_eq!(result["track"]["id"], "bilibili:BV1234567890:101");
        assert!(
            rank(json!({"op":"resolver","result":{"kind":"source","source":{"provider":"bad"}}}))
                .await
                .is_err()
        );
    }
}
