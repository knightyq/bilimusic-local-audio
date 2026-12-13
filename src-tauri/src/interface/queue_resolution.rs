//! Resolve stable queue occurrences with the same package, account and playback
//! identity on every platform. A successful lookup never starts the driver.
use super::{
    error::CommandError,
    plugin_platform::{self, PluginHost},
    queue_ranker::rank,
};
use crate::infrastructure::{
    database::{Database, account_session},
    plugins::{ExecutablePlugin, PluginRegistry, providers},
    providers::bilibili::{BilibiliProvider, RequestPriority},
    repositories::song_recognition::SongRecognitionRepository,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::{
    sync::{Semaphore, oneshot},
    time::{Instant, sleep},
};

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Target {
    pub session: String,
    pub queue_id: String,
    pub entry_id: String,
    pub binding_version: i64,
    pub prefetch: bool,
}

fn stale() -> CommandError {
    CommandError::new("stale_context", "队列、来源或账号已更新", false)
}
fn unavailable() -> CommandError {
    CommandError::new("source_unavailable", "未找到可播放的视频", false)
}
fn snapshot(c: &rusqlite::Connection, t: &Target) -> Result<(Value, Value), CommandError> {
    if account_session(c).map_err(CommandError::database)? != t.session {
        return Err(stale());
    }
    let (body,source):(String,String)=c.query_row(
        "SELECT e.row_json,s.snapshot FROM local_queue_entries e JOIN local_queue_sources s ON e.source_id=s.source_id JOIN local_queue_head h ON h.singleton=1 WHERE h.queue_id=?1 AND e.entry_id=?2 AND e.binding_version=?3 AND e.binding_status!='ready'",
        rusqlite::params![t.queue_id,t.entry_id,t.binding_version],|r|Ok((r.get(0)?,r.get(1)?))
    ).map_err(|_|stale())?;
    let row: Value = serde_json::from_str(&body).map_err(|_| stale())?;
    if row["hidden"] == true {
        return Err(stale());
    }
    Ok((row, serde_json::from_str(&source).map_err(|_| stale())?))
}
fn scope(app: &AppHandle, t: &Target) -> Result<(Value, Value), CommandError> {
    let db = app.state::<Database>();
    let c = db.0.lock().map_err(CommandError::database)?;
    snapshot(&c, t)
}
fn allowed(plugin: &ExecutablePlugin) -> bool {
    plugin.grants.iter().any(|grant| {
        grant.name == "catalog.search"
            && grant.scope.as_ref().is_none_or(|s| {
                [("kinds", "video"), ("providers", "bilibili")]
                    .iter()
                    .all(|(k, v)| {
                        s.get(*k).is_none_or(|items| {
                            items
                                .as_array()
                                .is_some_and(|list| list.iter().any(|i| i == *v))
                        })
                    })
            })
    }) && providers::permits(
        &plugin.grants,
        "extensions.provide",
        "bilimusic.content.browse",
        None,
    )
}

struct Lookup<'a> {
    app: &'a AppHandle,
    target: &'a Target,
    plugin: &'a ExecutablePlugin,
    origin: Value,
    row: Value,
}
impl Lookup<'_> {
    async fn provider(
        &self,
        method: &str,
        id: Option<&str>,
        input: Value,
    ) -> Result<Value, CommandError> {
        let contract = format!("bilimusic.content.{method}");
        let declaration = self
            .plugin
            .manifest
            .contributes
            .get("providers")
            .and_then(Value::as_array)
            .and_then(|providers| {
                providers.iter().find(|p| {
                    p["contract"] == contract
                        && p["version"] == 1
                        && id.is_none_or(|id| p["id"] == id)
                })
            })
            .ok_or_else(stale)?;
        let payload = json!({"contract":contract,"version":1,"digest":self.plugin.digest,"id":declaration["id"],"method":method,"input":input});
        let host = self.app.state::<PluginHost>();
        plugin_platform::call_provider(
            self.app,
            &host,
            self.plugin,
            None,
            true,
            self.target.session.clone(),
            payload,
        )
        .await
        .map_err(|err| {
            let transient = matches!(
                err.code.as_str(),
                "timeout" | "network_error" | "rate_limited"
            );
            let mut error = CommandError::new("queue_provider", "歌曲来源暂时无法使用", transient);
            error.retry_at = err.retry_at_ms;
            error
        })
    }
    async fn content(&self) -> Result<Value, CommandError> {
        let mut entry = self.row["content"].clone();
        if entry.is_null() {
            let mut query = self.origin["query"].clone();
            query["listRevision"] = self.origin["listRevision"].clone();
            query["entries"] = json!([self.row["sourceEntryId"]]);
            query["limit"] = json!(1);
            let page = self.provider("browse", None, query).await?;
            if page["listRevision"] != self.origin["listRevision"]
                || page["directory"] != self.origin["query"]["directory"]
            {
                return Err(stale());
            }
            entry = page["items"][0].clone();
        }
        if entry["sourceEntryId"] != self.row["sourceEntryId"] {
            return Err(stale());
        }
        rank(json!({"op":"entry","entry":entry})).await
    }
    async fn attempt(&self) -> Result<Value, CommandError> {
        let mut entry = self.content().await?;
        let mut source = entry["playback"].clone();
        if source["kind"] == "resolve" {
            let purpose = if self.target.prefetch {
                "prefetch"
            } else {
                "play"
            };
            let query = json!({"sourceEntryId":entry["sourceEntryId"],"directory":self.origin["query"]["directory"],"listRevision":self.origin["listRevision"],"purpose":purpose});
            let raw = self
                .provider("resolve", source["resolver"].as_str(), query)
                .await?;
            source = rank(json!({"op":"resolver","result":raw})).await?;
        }
        let track = match source["kind"].as_str() {
            Some("match") => self.search(source).await?,
            Some("source") => {
                let detail = self
                    .detail(
                        source["source"]["videoId"]
                            .as_str()
                            .ok_or_else(unavailable)?,
                    )
                    .await?;
                rank(json!({"op":"direct","details":[detail],"source":source["source"]})).await?
            }
            Some("track") => return Ok(json!({"ref":source["track"]})),
            _ => return Err(unavailable()),
        };
        if !track.is_object() {
            return Err(unavailable());
        }
        if let Some(item) = entry.as_object_mut() {
            item.remove("artwork");
        }
        Ok(json!({"track":track,"content":entry}))
    }
    async fn detail(&self, bvid: &str) -> Result<Value, CommandError> {
        if bvid.len() != 12
            || !bvid.starts_with("BV")
            || !bvid.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return Err(unavailable());
        }
        pace(&DETAIL, 500).await;
        scope(self.app, self.target)?;
        let priority = if self.target.prefetch {
            RequestPriority::Background
        } else {
            RequestPriority::Foreground
        };
        let detail = self
            .app
            .state::<BilibiliProvider>()
            .video_parts_with_priority(bvid, priority)
            .await
            .map_err(CommandError::bilibili)?;
        if detail.bvid != bvid {
            return Err(unavailable());
        }
        Ok(json!(detail))
    }
    async fn search(&self, input: Value) -> Result<Value, CommandError> {
        let affinities = {
            let db = self.app.state::<Database>();
            let c = db.0.lock().map_err(CommandError::database)?;
            snapshot(&c, self.target)?;
            SongRecognitionRepository::uploader_affinities(&c).map_err(CommandError::database)?
        };
        let keywords = rank(json!({"op":"keywords","input":input})).await?;
        let mut details = Vec::new();
        let mut seen = HashSet::new();
        let mut best = Value::Null;
        for term in keywords.as_array().ok_or_else(unavailable)? {
            pace(&SEARCH, 3000).await;
            scope(self.app, self.target)?;
            let page = self
                .app
                .state::<BilibiliProvider>()
                .search(term.as_str().ok_or_else(unavailable)?, 1, 20)
                .await
                .map_err(CommandError::bilibili)?;
            let list = rank(
                json!({"op":"shortlist","input":input,"items":page.items,"affinities":affinities}),
            )
            .await?;
            let mut inspected = 0;
            let mut evaluated = false;
            for hit in list.as_array().ok_or_else(unavailable)? {
                let id = hit["bvid"].as_str().ok_or_else(unavailable)?;
                if !seen.insert(id.to_owned()) {
                    continue;
                }
                inspected += 1;
                let detail = match self.detail(id).await {
                    Ok(detail) => detail,
                    Err(error) if matches!(error.code, "source_expired" | "source_unavailable") => {
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                details.push(json!({"detail":detail,"hit":hit}));
                evaluated = inspected >= 3 || (details.len() == 1 && hit["decisive"] == true);
                if evaluated {
                    best = rank(json!({"op":"choose","input":input,"details":details,"affinities":affinities})).await?;
                    if best["decisive"] == true {
                        return Ok(best["track"].take());
                    }
                    if inspected >= 3 && !best.is_null() {
                        break;
                    }
                }
            }
            // Always evaluate the final set, including when the last BV disappeared.
            if !evaluated {
                best = rank(
                    json!({"op":"choose","input":input,"details":details,"affinities":affinities}),
                )
                .await?;
            }
            if best["popular"] == true {
                break;
            }
        }
        Ok(best["track"].take())
    }
}
static SEARCH: Mutex<Option<Instant>> = Mutex::new(None);
static DETAIL: Mutex<Option<Instant>> = Mutex::new(None);
async fn pace(gate: &Mutex<Option<Instant>>, ms: u64) {
    loop {
        let wait = {
            let mut next = gate.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            if let Some(deadline) = *next
                && deadline > now
            {
                deadline - now
            } else {
                *next = Some(now + Duration::from_millis(ms));
                return;
            }
        };
        sleep(wait).await
    }
}

fn backoff(error: &CommandError, attempt: usize, now: u64) -> Option<Duration> {
    if !error.retryable {
        return None;
    }
    let ms = *[1000u64, 3000].get(attempt)?;
    Some(Duration::from_millis(
        ms.max(error.retry_at.unwrap_or(0).saturating_sub(now)),
    ))
}
static SLOTS: Semaphore = Semaphore::const_new(2);

async fn resolve_active(job: Lookup<'_>) -> Result<Value, CommandError> {
    let registry = job.app.state::<PluginRegistry>();
    for attempt in 0..=2 {
        let result = {
            let _lease = SLOTS.acquire().await.map_err(|_| stale())?;
            scope(job.app, job.target)?;
            job.attempt().await
        };
        {
            let _auth = registry
                .lock_active_executable(
                    &job.plugin.manifest.id,
                    &job.plugin.digest,
                    &job.plugin.grants,
                )
                .await
                .ok_or_else(stale)?;
            let (_, origin) = scope(job.app, job.target)?;
            if origin != job.origin {
                return Err(stale());
            }
        }
        let error = match result {
            Ok(value) => return Ok(value),
            Err(err) => err,
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let Some(delay) = backoff(&error, attempt, now) else {
            return Err(error);
        };
        sleep(delay).await;
    }
    Err(unavailable())
}
pub(crate) async fn resolve(app: &AppHandle, target: &Target) -> Result<Value, CommandError> {
    let registry = app.state::<PluginRegistry>();
    let host = app.state::<PluginHost>();
    let mut generation = host.generation();
    let mut permissions = registry.desktop_authority_changes();
    if host.safe_mode(app).map_err(|_| stale())? {
        return Err(stale());
    }
    let (row, origin) = scope(app, target)?;
    let plugin = registry
        .active_executable(origin["plugin"].as_str().ok_or_else(stale)?)
        .await
        .ok_or_else(stale)?;
    if origin["digest"] != plugin.digest || !allowed(&plugin) {
        return Err(stale());
    }
    let job = Lookup {
        app,
        plugin: &plugin,
        row,
        origin,
        target,
    };
    tokio::select! {
        biased;
        _=generation.changed()=>Err(stale()),
        _=permissions.changed()=>Err(stale()),
        outcome=resolve_active(job)=>outcome
    }
}

#[derive(Default)]
pub struct Tasks(Mutex<HashMap<String, oneshot::Sender<()>>>);
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn playback_queue_resolve(
    window: WebviewWindow,
    target: Target,
    ticket: String,
) -> Result<Value, CommandError> {
    plugin_platform::main_window(&window).map_err(|_| stale())?;
    let tasks = window.state::<Tasks>();
    let (tx, rx) = oneshot::channel();
    {
        let mut running = tasks.0.lock().map_err(|_| stale())?;
        if ticket.len() > 80 || running.len() >= 16 || running.contains_key(&ticket) {
            return Err(stale());
        }
        running.insert(ticket.clone(), tx);
    }
    let result = tokio::select! {
        biased;
        _=rx=>Err(stale()),
        outcome=resolve(window.app_handle(),&target)=>outcome
    };
    tasks.0.lock().map_err(|_| stale())?.remove(&ticket);
    result
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn playback_queue_cancel(window: WebviewWindow, ticket: String) -> Result<(), CommandError> {
    plugin_platform::main_window(&window).map_err(|_| stale())?;
    if let Some(task) = window
        .state::<Tasks>()
        .0
        .lock()
        .map_err(|_| stale())?
        .remove(&ticket)
    {
        let _ = task.send(());
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queue_target_checks_session_instance_entry_and_version() {
        use crate::infrastructure::playback_queue::{Commit, commit};
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        let session = account_session(&db).unwrap();
        let q = json!({"queueId":"q","revision":1,"sources":{"origin":{"plugin":"fixture","digest":"package"}},"entries":[{"queueEntryId":"a","sourceEntryId":"song","sourceId":"origin","bindingVersion":3,"status":"pending"}]});
        commit(
            &mut db,
            &session,
            Commit {
                expected: None,
                document: Some(q),
                checkpoint: json!({"current":"a"}),
                legacy: None,
            },
        )
        .unwrap()
        .unwrap();
        let target = Target {
            session,
            queue_id: "q".into(),
            entry_id: "a".into(),
            binding_version: 3,
            prefetch: false,
        };
        assert_eq!(snapshot(&db, &target).unwrap().1["plugin"], "fixture");
        for invalid in [
            Target {
                session: "other".into(),
                ..target.clone()
            },
            Target {
                queue_id: "new".into(),
                ..target.clone()
            },
            Target {
                entry_id: "b".into(),
                ..target.clone()
            },
            Target {
                binding_version: 2,
                ..target
            },
        ] {
            assert_eq!(snapshot(&db, &invalid).unwrap_err().code, "stale_context");
        }
    }
    #[test]
    fn retry_budget_honors_cooldown_and_permanent_errors() {
        let mut temporary = CommandError::provider("network");
        assert_eq!(backoff(&temporary, 0, 10), Some(Duration::from_secs(1)));
        assert_eq!(backoff(&temporary, 1, 10), Some(Duration::from_secs(3)));
        temporary.retry_at = Some(92000);
        assert_eq!(backoff(&temporary, 0, 2000), Some(Duration::from_secs(90)));
        assert_eq!(backoff(&temporary, 2, 10), None);
        assert_eq!(backoff(&unavailable(), 0, 10), None);
        assert_eq!(backoff(&stale(), 0, 10), None);
    }
}
