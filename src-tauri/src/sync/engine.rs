//! Shared v2 executor. Network IO never holds a database lock; all local views and intents
//! are committed together through one versioned remote protocol.
use super::{
    Config, Database, Outcome,
    actor::Lease,
    causal::{self, Cell, Document, Domain, Register},
    migration::Genesis,
    model::{Conflict, Snapshot},
    outbox,
    projection::{self, Facts, View},
    protocol_v2::{self, Head},
    publication, storage,
    transport::Secret,
    upgrade_merge,
    v2_net::Client,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
type Docs = BTreeMap<Domain, Document>;
#[cfg(test)]
tokio::task_local! { pub(super) static BEFORE_PROJECT: Box<dyn Fn(&Database)>; }
fn check_current(
    c: &Connection,
    cfg: &Config,
    expected: &View,
    session: &str,
) -> Result<(), String> {
    if crate::infrastructure::database::account_session(c).map_err(err)? != session {
        return Err("同步账号会话已变更".into());
    }
    if projection::capture(c, &cfg.uid, cfg.history)? != *expected {
        return Err("同步期间本机资料已变化，已保留最新修改，请重试".into());
    }
    Ok(())
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Selected {
    token: String,
    choices: Facts,
}
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct CandidateOption {
    pub cell: Cell,
    pub label: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct ConflictMenu {
    pub token: String,
    pub options: BTreeMap<String, Vec<CandidateOption>>,
}
pub fn validate_resolution(value: &str) -> bool {
    matches!(value, "local" | "remote")
        || (value.len() <= 8 * 1024 * 1024
            && serde_json::from_str::<Selected>(value)
                .is_ok_and(|s| causal::valid_hash(&s.token) && s.choices.len() <= 150_000))
}
fn save_menu(
    c: &Connection,
    target: &str,
    proof: &str,
    current: &View,
    docs: &Docs,
    conflicts: &[Conflict],
    causal: bool,
) -> Result<(), String> {
    let mut options = BTreeMap::new();
    for conflict in conflicts {
        let key = causal::key(&conflict.key, &conflict.field);
        let local = match conflict.field.as_str() {
            "__record" => current
                .snapshot
                .records
                .get(&conflict.key)
                .map(|r| Cell::Value(serde_json::to_value(r).unwrap()))
                .unwrap_or(Cell::Missing),
            "__parent" => Cell::Value(conflict.local.clone()),
            "__present" => Cell::Value(current.snapshot.records.contains_key(&conflict.key).into()),
            _ => current.facts.get(&key).cloned().unwrap_or(Cell::Missing),
        };
        let can_restore_parent = !causal
            || conflict.field != "__parent"
            || conflict
                .local
                .as_str()
                .is_some_and(|parent| parent_recoverable(&docs[&Domain::Library], current, parent));
        let mut cells = Vec::new();
        if can_restore_parent {
            cells.push((local.clone(), "本机".to_owned()));
        }
        let register = docs[&Domain::Library].registers.get(&key);
        if let Some(reg) = register {
            for candidate in &reg.values {
                if !cells.iter().any(|(cell, _)| cell == &candidate.cell) {
                    let label = format!("云端 {}", cells.len());
                    cells.push((candidate.cell.clone(), label));
                }
            }
        }
        if conflict.field == "__present" {
            // A delete can be concurrent with a FIELD edit, while the existence
            // register itself only contains false. Recovery is still a real choice.
            for present in [true, false] {
                let cell = Cell::Value(present.into());
                if !cells.iter().any(|(existing, _)| existing == &cell) {
                    cells.push((cell, "云端".into()));
                }
            }
        }
        let remote = if conflict.remote.is_null() {
            Cell::Missing
        } else {
            Cell::Value(conflict.remote.clone())
        };
        if register.is_none() && !cells.iter().any(|(cell, _)| cell == &remote) {
            cells.push((remote, "云端".into()));
        }
        options.insert(
            key,
            cells
                .into_iter()
                .map(|(cell, label)| CandidateOption { cell, label })
                .collect(),
        );
    }
    put(c, target, "conflict-proof", &proof)?;
    put(
        c,
        target,
        "conflict-menu",
        &ConflictMenu {
            token: proof.into(),
            options,
        },
    )
}
fn selected(
    c: &Connection,
    target: &str,
    proof: &str,
    value: Option<&Selected>,
    conflicts: &[Conflict],
) -> Result<Option<Facts>, String> {
    let Some(input) = value.filter(|s| s.token == proof) else {
        return Ok(None);
    };
    let menu: ConflictMenu = get(c, target, "conflict-menu")?.ok_or("请先预览同步冲突")?;
    if menu.token != proof {
        return Ok(None);
    }
    if input.choices.len() != conflicts.len() {
        return Err("请为每项冲突选择保留内容".into());
    }
    for conflict in conflicts {
        let key = causal::key(&conflict.key, &conflict.field);
        let choice = input.choices.get(&key).ok_or("尚有冲突未选择")?;
        if menu
            .options
            .get(&key)
            .is_none_or(|values| !values.iter().any(|v| &v.cell == choice))
        {
            return Err("冲突候选已变化，请重新预览".into());
        }
    }
    Ok(Some(input.choices.clone()))
}
const LIBRARY_DOMAINS: [Domain; 2] = [Domain::Library, Domain::Progress];
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
#[derive(Clone, Serialize, Deserialize)]
struct Runtime {
    instance: String,
    genesis: Genesis,
    joined: bool,
    bootstrap: bool,
    anchor: Snapshot,
    // Older V2 devices can have a first join in flight with this captured baseline.
    old_base: Option<Snapshot>,
    observed: View,
    contexts: BTreeMap<Domain, BTreeMap<String, Register>>,
    needs_seed: BTreeSet<Domain>,
    #[serde(default)]
    retained_history_resumes: BTreeMap<String, Option<String>>,
}
pub(super) fn get<T: DeserializeOwned>(
    c: &Connection,
    target: &str,
    key: &str,
) -> Result<Option<T>, String> {
    c.query_row(
        "SELECT json FROM sync_v2_state WHERE target=?1 AND key=?2",
        params![target, key],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(err)?
    .map(|s| serde_json::from_str(&s).map_err(|_| "新版同步本机状态损坏".into()))
    .transpose()
}
pub(super) fn put<T: Serialize>(
    c: &Connection,
    target: &str,
    key: &str,
    value: &T,
) -> Result<(), String> {
    c.execute("INSERT INTO sync_v2_state VALUES(?1,?2,?3) ON CONFLICT(target,key) DO UPDATE SET json=excluded.json",params![target,key,serde_json::to_string(value).map_err(err)?]).map_err(err)?;
    Ok(())
}
fn with<T>(
    db: &Database,
    cfg: &Config,
    f: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    let c = db.0.lock().map_err(|_| "数据库正忙")?;
    super::active(db, &cfg.uid)?;
    f(&c)
}
pub(super) fn bind_target(c: &Connection, cfg: &Config, target: &str) -> Result<(), String> {
    // Freeze the scheduler namespace before migration replaces the legacy device ID.
    let tx = c.unchecked_transaction().map_err(err)?;
    c.execute(
        "INSERT OR IGNORE INTO sync_info VALUES('scheduler_binding',?1)",
        [&cfg.device_id],
    )
    .map_err(err)?;
    c.execute("INSERT INTO sync_info VALUES('active_target',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [target]).map_err(err)?;
    tx.commit().map_err(err)
}
pub(super) fn installation(root: &Path) -> Result<String, String> {
    use std::io::Write;
    let path = root.join("sync-installation");
    match std::fs::read_to_string(&path) {
        Ok(id) if uuid::Uuid::parse_str(&id).is_ok() => Ok(id),
        Ok(_) => Err("同步安装身份损坏，本机资料已保留".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let id = uuid::Uuid::new_v4().to_string();
            match std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&path)
            {
                Ok(mut file) => {
                    file.write_all(id.as_bytes()).map_err(err)?;
                    file.sync_all().map_err(err)?;
                    Ok(id)
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => installation(root),
                Err(e) => Err(err(e)),
            }
        }
        Err(e) => Err(err(e)),
    }
}
fn lease(db: &Database, target: &str, state: &Runtime) -> Result<Lease, String> {
    let install = installation(&db.1)?;
    Lease::open(
        &db.1
            .join("sync-v2")
            .join(target)
            .join(format!("{install}-{}", state.instance)),
        &state.instance,
    )
}
fn docs(c: &Connection, target: &str) -> Result<Docs, String> {
    LIBRARY_DOMAINS
        .into_iter()
        .map(|d| outbox::confirmed(c, target, d).map(|doc| (d, doc)))
        .collect()
}
fn overlays(c: &Connection, target: &str) -> Result<Docs, String> {
    LIBRARY_DOMAINS
        .into_iter()
        .map(|d| outbox::overlay(c, target, d).map(|doc| (d, doc)))
        .collect()
}
pub(super) async fn heads(
    net: &Client<'_>,
    g: &Genesis,
    known: &BTreeMap<String, Head>,
) -> Result<BTreeMap<String, Head>, String> {
    let (names, _) = net.list(&format!("sync-v2/{}/control/", g.vault)).await?;
    let actors: BTreeSet<_> = names
        .into_iter()
        .filter(|n| uuid::Uuid::parse_str(n).is_ok())
        .collect();
    if known.keys().any(|a| !actors.contains(a)) {
        return Err("已确认的同步设备提交暂不可见，已保留本机数据".into());
    }
    // A vault with many historic actors may need more than one request window.
    // Resume only an unfinished discovery with the identical confirmed baseline;
    // never treat this checkpoint as an indefinitely fresh directory cache.
    let fingerprint = super::causal::hash(&serde_json::to_vec(&(g, known)).map_err(err)?);
    let mut partial: BTreeMap<String, Option<Head>> = net
        .discovery_checkpoint(&fingerprint)
        .and_then(|body| serde_json::from_slice(&body).ok())
        .unwrap_or_default();
    let mut result = BTreeMap::new();
    for actor in actors {
        let old = known.get(&actor);
        let head = if let Some(head) = partial.get(&actor) {
            head.clone()
        } else {
            match protocol_v2::discover(
                net,
                &g.uid,
                &g.vault,
                &g.seed,
                &actor,
                old.map_or(0, |h| h.generation),
            )
            .await
            {
                Ok(head) => head,
                Err(error) => {
                    if let Ok(body) = serde_json::to_vec(&partial) {
                        net.save_discovery_checkpoint(&fingerprint, body);
                    }
                    return Err(error);
                }
            }
        };
        let candidate = head.clone();
        if head.is_none() && old.is_some() {
            net.clear_discovery_checkpoint();
            return Err("已确认提交暂不可见，保留本机水位".into());
        }
        if let Some(head) = head {
            head.filename()?;
            if head.actor != actor
                || head.uid != g.uid
                || head.vault != g.vault
                || head.seed != g.seed
                || old.is_some_and(|old| head.generation < old.generation)
            {
                net.clear_discovery_checkpoint();
                return Err("同步发现断点身份或水位无效".into());
            }
            if old.is_some_and(|h| h.generation == head.generation && h != &head) {
                net.clear_discovery_checkpoint();
                return Err("同步提交身份发生分叉".into());
            }
            if old.is_some_and(|h| {
                h.domains.iter().any(|(d, previous)| {
                    head.domains
                        .get(d)
                        .is_none_or(|next| next.self_seq < previous.self_seq)
                })
            }) {
                net.clear_discovery_checkpoint();
                return Err("同步提交的数据域覆盖水位发生回退".into());
            }
            result.insert(actor.clone(), head);
        }
        partial.insert(actor, candidate);
        if partial.len().is_multiple_of(16)
            && let Ok(body) = serde_json::to_vec(&partial)
        {
            net.save_discovery_checkpoint(&fingerprint, body);
        }
    }
    net.clear_discovery_checkpoint();
    Ok(result)
}
pub(super) async fn receive_domain(
    net: &Client<'_>,
    mut doc: Document,
    heads: &BTreeMap<String, Head>,
    known: &BTreeMap<String, Head>,
) -> Result<Document, String> {
    let d = doc.scope.domain;
    let mut pending = Vec::new();
    for head in heads.values() {
        let Some(domain) = head
            .domains
            .get(&d)
            .filter(|v| known.get(&head.actor).and_then(|h| h.domains.get(&d)) != Some(*v))
        else {
            continue;
        };
        let plan = protocol_v2::load_receive(net, &doc, &head.actor, &domain.manifest_hash).await?;
        if plan.through != domain.self_seq {
            return Err("同步提交与清单覆盖水位不符".into());
        }
        doc.join(&plan.checkpoint)?;
        pending.extend(plan.batches);
    }
    // A writer's tail may depend on a PREFIX of another writer whose own later
    // operations depend back on it. Retain verified prefixes within this exchange;
    // commit nothing to SQLite unless every advertised tail is covered.
    while !pending.is_empty() {
        let before = pending.len();
        let mut remaining = Vec::new();
        for batch in pending {
            match doc.apply(&batch) {
                Ok(_) => {}
                Err(e) if e.contains("因果依赖尚未完整接收") => remaining.push(batch),
                Err(e) if e.contains("增量序列存在缺口") => remaining.push(batch),
                Err(e) => return Err(e),
            }
        }
        if remaining.len() == before {
            return Err("同步提交的因果依赖尚未完整可见，请稍后重试".into());
        }
        pending = remaining;
    }
    Ok(doc)
}

async fn read_anchor(net: &Client<'_>, g: &Genesis) -> Result<Snapshot, String> {
    let root = format!("sync-v2/{}/bootstrap/", g.vault);
    let (files, _) = net.list(&root).await?;
    let mut combined: Docs = LIBRARY_DOMAINS
        .into_iter()
        .map(|d| (d, Document::empty(g.scope(d))))
        .collect();
    let mut found = false;
    for name in files {
        let Some(hash) = name
            .strip_suffix(".json.gz")
            .filter(|s| causal::valid_hash(s))
        else {
            continue;
        };
        let obj = net
            .get(&format!("{root}{name}"))
            .await?
            .ok_or("迁移原始材料暂不可见")?;
        let input: Docs = protocol_v2::decode(
            &obj.body,
            &protocol_v2::ObjectRef {
                hash: hash.into(),
                bytes: obj.body.len() as u64,
                first_seq: 0,
                last_seq: 0,
            },
        )?;
        for (d, doc) in input {
            if !LIBRARY_DOMAINS.contains(&d) || doc.scope != g.scope(d) {
                return Err("迁移原始材料身份无效".into());
            }
            combined.get_mut(&d).unwrap().join(&doc)?;
        }
        found = true;
    }
    if !found {
        return Err("迁移原始材料暂不可见，请重试".into());
    }
    projection::snapshot(
        &combined[&Domain::Library],
        &combined[&Domain::Progress],
        true,
    )
}
fn fingerprint(
    state: &Runtime,
    current: &View,
    remote: &Docs,
    session: &str,
) -> Result<String, String> {
    Ok(causal::hash(
        &serde_json::to_vec(&(
            &state.genesis,
            &state.anchor,
            &state.old_base,
            current,
            remote,
            session,
        ))
        .map_err(err)?,
    ))
}
fn conflict_value(cell: Option<&Cell>) -> Value {
    match cell {
        Some(Cell::Value(v)) => v.clone(),
        _ => Value::Null,
    }
}
fn causal_conflicts(doc: &Document, current: &View) -> Result<Vec<Conflict>, String> {
    let (_, keys) = doc.materialize()?;
    let mut result = Vec::new();
    for key in keys {
        let (entity, field): (String, String) = serde_json::from_str(&key).map_err(err)?;
        if entity.starts_with("favorite:")
            || field == "__order"
            || upgrade_merge::automatic_field(&field)
            || doc.scope.domain == Domain::Progress
        {
            continue;
        }
        let local = current.facts.get(&key);
        let reg = &doc.registers[&key];
        let remote = reg
            .values
            .iter()
            .find(|v| Some(&v.cell) != local)
            .or_else(|| reg.values.first());
        result.push(Conflict {
            key: entity,
            field,
            local: conflict_value(local),
            remote: conflict_value(remote.map(|v| &v.cell)),
        });
    }
    Ok(result)
}
fn existence(doc: &Document) -> Result<BTreeSet<String>, String> {
    let mut set = BTreeSet::new();
    for (key, reg) in &doc.registers {
        let (entity, field): (String, String) = serde_json::from_str(key).map_err(err)?;
        if field == "__present"
            && reg
                .values
                .iter()
                .any(|v| v.cell == Cell::Value(false.into()))
        {
            set.insert(entity);
        }
    }
    Ok(set)
}
fn relation_conflicts(doc: &Document) -> Result<Vec<Conflict>, String> {
    let rows = projection::rows(doc)?;
    let mut conflicts = vec![];
    for (entity, row) in &rows {
        let parent = if entity.starts_with("item:") {
            row.get("playlistId")
                .and_then(Value::as_str)
                .map(|v| format!("playlist:{v}"))
        } else if entity.starts_with("collection:") {
            row.get("folderId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|v| format!("collectionFolder:{v}"))
        } else {
            None
        };
        if let Some(parent) = parent.filter(|p| !rows.contains_key(p)) {
            conflicts.push(Conflict {
                key: entity.clone(),
                field: "__parent".into(),
                local: Value::String(parent),
                remote: Value::Null,
            });
        }
    }
    Ok(conflicts)
}
fn recovery_record(doc: &Document, current: &View, entity: &str) -> Option<super::model::Record> {
    current.snapshot.records.get(entity).cloned().or_else(|| {
        doc.registers
            .get(&causal::key(entity, "__record"))?
            .values
            .iter()
            .find_map(|v| match &v.cell {
                Cell::Value(value) => serde_json::from_value(value.clone()).ok(),
                Cell::Missing => None,
            })
    })
}
fn parent_recoverable(doc: &Document, current: &View, entity: &str) -> bool {
    doc.registers
        .get(&causal::key(entity, "name"))
        .and_then(|r| r.values.first())
        .is_some_and(|v| match &v.cell {
            Cell::Value(value) => value.as_str().is_some_and(|s| !s.trim().is_empty()),
            Cell::Missing => false,
        })
        || recovery_record(doc, current, entity)
            .is_some_and(|record| !super::model::text(&record, "name").trim().is_empty())
}
fn resolve(
    doc: &Document,
    current: &View,
    side: &str,
    selected: Option<&Facts>,
) -> Result<Facts, String> {
    let mut changes = Facts::new();
    for c in causal_conflicts(doc, current)? {
        let key = causal::key(&c.key, &c.field);
        let register = &doc.registers[&key];
        let own = current
            .facts
            .get(&key)
            .cloned()
            .unwrap_or(if c.field == "__present" {
                Cell::Value(false.into())
            } else {
                Cell::Missing
            });
        let chosen = if let Some(cell) = selected.and_then(|s| s.get(&key)) {
            cell.clone()
        } else if side == "local" {
            own.clone()
        } else if c.field == "__present" {
            Cell::Value((own != Cell::Value(true.into())).into())
        } else {
            register
                .values
                .iter()
                .find(|v| v.cell != own)
                .or_else(|| register.values.first())
                .map(|v| v.cell.clone())
                .unwrap_or(Cell::Missing)
        };
        changes.insert(key, chosen);
    }
    for c in relation_conflicts(doc)? {
        let keep = selected
            .and_then(|s| s.get(&causal::key(&c.key, &c.field)))
            .map_or(side == "local", |v| *v == Cell::Value(c.local.clone()));
        if keep {
            let parent = c.local.as_str().ok_or("恢复引用无效")?;
            let present = causal::key(parent, "__present");
            if !parent_recoverable(doc, current, parent) {
                return Err("缺少父记录恢复材料，请保留云端删除或从备份恢复".into());
            }
            if changes.get(&present) == Some(&Cell::Value(false.into())) {
                return Err("恢复成员时，请同时保留它所属的歌单或文件夹".into());
            }
            changes.insert(present, Cell::Value(true.into()));
        } else {
            changes.insert(causal::key(&c.key, "__present"), Cell::Value(false.into()));
        }
    }
    let restored: Vec<String> = changes
        .iter()
        .filter_map(|(key, value)| {
            let (entity, field): (String, String) = serde_json::from_str(key).ok()?;
            (field == "__present" && value == &Cell::Value(true.into())).then_some(entity)
        })
        .collect();
    for entity in restored {
        let recovery = recovery_record(doc, current, &entity);
        if let Some(record) = recovery {
            for (field, value) in record.fields {
                let key = causal::key(&entity, &field);
                if !changes.contains_key(&key)
                    && doc
                        .registers
                        .get(&key)
                        .is_none_or(|r| !r.values.iter().any(|v| matches!(v.cell, Cell::Value(_))))
                {
                    changes.insert(key, Cell::Value(value));
                }
            }
        }
    }
    Ok(changes)
}
fn enqueue(
    c: &Connection,
    target: &str,
    d: Domain,
    lease: &mut Lease,
    changes: Facts,
    context: Option<&BTreeMap<String, Register>>,
) -> Result<(), String> {
    if changes.is_empty() {
        return Ok(());
    }
    outbox::mutate_in_transaction(c, target, d, lease, context, |_| Ok(((), changes)))
}

fn collect_retained_resume_edits(
    c: &Connection,
    state: &Runtime,
    changes: &mut Facts,
) -> Result<(), String> {
    let Some(progress) = state.contexts.get(&Domain::Progress) else {
        return Ok(());
    };
    let tracks = projection::hidden_history_tracks(progress);
    let retained = storage::retained_track_checkpoints(c, &tracks)?;
    for (id, checkpoint) in retained {
        let last_local = state
            .retained_history_resumes
            .get(&id)
            .and_then(Option::as_ref);
        if last_local != Some(&checkpoint)
            && projection::hidden_history_resume(progress, &id)
                .and_then(super::model::parse_track_position)
                .map(|p| p.0)
                < super::model::parse_track_position(&checkpoint).map(|p| p.0)
        {
            changes.insert(
                causal::key(&format!("history:{id}"), "resume"),
                Cell::Value(checkpoint.into()),
            );
        }
    }
    Ok(())
}

fn capture_edits(
    c: &Connection,
    cfg: &Config,
    target: &str,
    state: &mut Runtime,
    lease: &mut Lease,
) -> Result<(), String> {
    if !state.joined {
        return Ok(());
    }
    let current = projection::capture(c, &cfg.uid, cfg.history)?;
    let import_mirrors =
        crate::infrastructure::repositories::imported_entries::MirrorCapture::new(c, target)?;
    let mut progress_changes = if cfg.history {
        projection::delta(&state.observed.facts, &current.facts, Domain::Progress)?
    } else {
        Facts::new()
    };
    if cfg.history {
        // A new history without a checkpoint must supersede a resume from a deleted
        // playback. An unchanged PLAY event can still send a resume without reopening it.
        let progress = state.contexts.get(&Domain::Progress);
        for (entity, record) in &current.snapshot.records {
            if record.kind == "history"
                && !state.observed.snapshot.records.contains_key(entity)
                && progress.is_some_and(|registers| {
                    projection::history_resume(registers, super::model::text(record, "trackId"))
                        .is_some()
                })
            {
                let resume = causal::key(entity, "resume");
                progress_changes.entry(resume).or_insert(Cell::Missing);
            }
        }
        collect_retained_resume_edits(c, state, &mut progress_changes)?;
    }
    for d in LIBRARY_DOMAINS {
        if d == Domain::Progress && !cfg.history {
            continue;
        }
        let mut changes = if d == Domain::Progress {
            std::mem::take(&mut progress_changes)
        } else {
            projection::delta(&state.observed.facts, &current.facts, d)?
        };
        changes.retain(|key, value| {
            let Ok((entity, field)) = serde_json::from_str::<(String, String)>(key) else {
                return true;
            };
            if d == Domain::Library && !import_mirrors.allow_item(&entity) {
                return false;
            }
            if d == Domain::Library
                && let Some(id) = entity.strip_prefix("track:")
                && !state.observed.snapshot.records.contains_key(&entity)
                && import_mirrors.remote_track(id)
                && current.snapshot.records.get(&entity).is_some_and(|r| {
                    [
                        "overrideTitle",
                        "overrideArtist",
                        "overrideAlbum",
                        "overrideCover",
                    ]
                    .iter()
                    .all(|k| r.fields.get(*k).is_none_or(serde_json::Value::is_null))
                })
            {
                return false;
            }
            // The top-200 query is a bounded local VIEW, not an explicit global
            // deletion. An offline device may have just played the aged-out song.
            if d == Domain::Progress
                && entity.starts_with("history:")
                && field == "__present"
                && value == &Cell::Value(false.into())
            {
                return false;
            }
            if d == Domain::Library && !current.snapshot.records.contains_key(&entity) {
                // Dropping the last LOCAL reference is not a global deletion of song
                // metadata: another device/domain can concurrently add a reference.
                // Unreferenced facts stay hidden by snapshot.compact. An explicit
                // lyric reset still deletes its selection when the track is visible.
                if entity.starts_with("track:") {
                    return false;
                }
                if let Some(id) = entity.strip_prefix("lyric:") {
                    return current
                        .snapshot
                        .records
                        .contains_key(&format!("track:{id}"));
                }
            }
            true
        });
        if d == Domain::Library {
            // An imported mirror may suppress its own track facts. An actual
            // like, playlist addition, or play still needs that identity.
            let refs: BTreeSet<_> = changes
                .iter()
                .chain(&progress_changes)
                .filter(|(_, cell)| **cell == Cell::Value(true.into()))
                .filter_map(|(key, _)| {
                    let (entity, field) = serde_json::from_str::<(String, String)>(key).ok()?;
                    if field != "__present" {
                        return None;
                    }
                    let row = current.snapshot.records.get(&entity)?;
                    let id = super::model::text(row, "trackId");
                    (!id.is_empty()).then(|| format!("track:{id}"))
                })
                .collect();
            for entity in refs {
                let present = causal::key(&entity, "__present");
                let known = state
                    .contexts
                    .get(&d)
                    .and_then(|context| context.get(&present))
                    .is_some_and(|register| {
                        !register.values.is_empty()
                            && register
                                .values
                                .iter()
                                .all(|v| v.cell == Cell::Value(true.into()))
                    });
                if changes.contains_key(&present) || known {
                    continue;
                }
                changes.insert(present, Cell::Value(true.into()));
                for field in ["id", "bvid", "cid"] {
                    let key = causal::key(&entity, field);
                    if let Some(value) = current.facts.get(&key) {
                        changes.insert(key, value.clone());
                    }
                }
            }
        }
        enqueue(c, target, d, lease, changes, state.contexts.get(&d))?;
        // Only locally assigned fields advance the displayed context before a successful receive.
        if let Some(batch) = outbox::pending(c, target, d)?.last() {
            let context = state.contexts.entry(d).or_default();
            for (key, reg) in &batch.registers {
                context.insert(key.clone(), reg.clone());
            }
        }
    }
    state.observed = current;
    crate::infrastructure::repositories::imported_entries::acknowledge_core(c, target)?;
    put(c, target, "runtime", state)
}
async fn publish(
    db: &Database,
    cfg: &Config,
    target: &str,
    net: &Client<'_>,
    state: &mut Runtime,
    lease: &mut Lease,
) -> Result<(), String> {
    if state.bootstrap {
        let input: Docs = with(db, cfg, |c| {
            get(c, target, "anchor-docs")?.ok_or("迁移原始备份缺失".into())
        })?;
        let bytes = protocol_v2::encode(&input)?;
        let root = format!("sync-v2/{}/bootstrap/", state.genesis.vault);
        for path in [
            "sync-v2/".to_owned(),
            format!("sync-v2/{}/", state.genesis.vault),
            root.clone(),
        ] {
            net.mkdir(&path).await?;
        }
        let path = format!("{root}{}.json.gz", causal::hash(&bytes));
        net.put(&path, bytes.clone()).await?;
        if net.get(&path).await?.is_none_or(|o| o.body != bytes) {
            return Err("迁移原始备份尚未确认".into());
        }
    }
    if let Some(p) = with(db, cfg, |c| publication::pending(c, target, lease.actor()))? {
        p.publish(net).await?;
        with(db, cfg, |c| publication::acknowledge(c, target, &p))?;
    }
    for d in LIBRARY_DOMAINS {
        let plan = with(db, cfg, |c| {
            let head = publication::committed(c, target, lease.actor())?;
            let generation = head
                .as_ref()
                .map_or(0, |h| h.generation)
                .checked_add(1)
                .ok_or("提交代耗尽")?;
            let other = head.as_ref().map(|h| h.domains.clone()).unwrap_or_default();
            let confirmed = outbox::confirmed(c, target, d)?;
            let overlay = outbox::overlay(c, target, d)?;
            let queue = outbox::pending(c, target, d)?;
            let previous = publication::manifest(c, target, lease.actor(), d)?;
            let p = if !queue.is_empty() {
                protocol_v2::build(
                    &confirmed,
                    &overlay,
                    &queue,
                    previous.as_ref(),
                    lease.actor(),
                    generation,
                    other,
                )?
            } else if state.needs_seed.contains(&d)
                && head.as_ref().is_none_or(|h| !h.domains.contains_key(&d))
            {
                Some(protocol_v2::bootstrap_checkpoint(
                    &confirmed,
                    lease.actor(),
                    generation,
                    other,
                )?)
            } else {
                None
            };
            if let Some(p) = &p {
                publication::save(c, target, lease, p)?;
            }
            Ok(p)
        })?;
        if let Some(p) = plan {
            p.publish(net).await?;
            with(db, cfg, |c| publication::acknowledge(c, target, &p))?;
        }
        state.needs_seed.remove(&d);
        with(db, cfg, |c| put(c, target, "runtime", state))?;
    }
    if state.bootstrap {
        state.genesis.publish(net).await?;
        state.bootstrap = false;
        with(db, cfg, |c| put(c, target, "runtime", state))?;
    }
    Ok(())
}
/// Publish only explicitly removed history entities. Capture unsynced edits before
/// editing the baseline so the next projection cannot discard them.
pub(super) fn remove_history_cloud(
    db: &Database,
    cfg: &Config,
    target: &str,
    ids: &[String],
    session: &str,
) -> Result<usize, String> {
    let mut runtime: Runtime = with(db, cfg, |c| get::<Runtime>(c, target, "runtime"))?
        .filter(|runtime| runtime.joined)
        .ok_or("本机尚未加入同步库，请先完成一次同步")?;
    let mut lease = lease(db, target, &runtime)?;
    with(db, cfg, |c| {
        let tx = c.unchecked_transaction().map_err(err)?;
        super::history_delete::check_session(&tx, session)?;
        let entities = super::history_delete::syncable_rows(&tx, ids)?;
        if !entities.is_empty() {
            capture_edits(&tx, cfg, target, &mut runtime, &mut lease)?;
        }
        let removed = super::history_delete::remove_rows(&tx, ids)?;
        if !entities.is_empty() {
            let now: String = tx
                .query_row("SELECT strftime('%Y-%m-%d %H:%M:%f','now')", [], |r| {
                    r.get(0)
                })
                .map_err(err)?;
            let mut changes = Facts::new();
            for (entity, played_at) in &entities {
                changes.insert(causal::key(entity, "__present"), Cell::Value(false.into()));
                changes.insert(
                    projection::history_cutoff_key(entity),
                    Cell::Value(played_at.max(&now).clone().into()),
                );
                let id = entity.strip_prefix("history:").ok_or("播放记录键无效")?;
                runtime.retained_history_resumes.insert(id.to_owned(), None);
            }
            enqueue(
                &tx,
                target,
                Domain::Progress,
                &mut lease,
                changes,
                runtime.contexts.get(&Domain::Progress),
            )?;
            if let Some(batch) = outbox::pending(&tx, target, Domain::Progress)?.last() {
                let context = runtime.contexts.entry(Domain::Progress).or_default();
                for (key, register) in &batch.registers {
                    context.insert(key.clone(), register.clone());
                }
            }
            // A replay before the next sync is a fresh addition, including its newer
            // position. Advance only the baseline for the records actually removed.
            for entity in entities.keys() {
                if let Some(record) = runtime.observed.snapshot.records.remove(entity) {
                    runtime
                        .observed
                        .facts
                        .remove(&causal::key(entity, "__present"));
                    for field in record.fields.keys() {
                        runtime.observed.facts.remove(&causal::key(entity, field));
                    }
                }
            }
            put(&tx, target, "runtime", &runtime)?;
        }
        tx.commit().map_err(err)?;
        Ok(removed)
    })
}
fn outcome(view: &View, conflicts: Vec<Conflict>, changed: bool) -> Outcome {
    Outcome {
        skipped: false,
        conflicts,
        visibility_error: None,
        import_error: None,
        chapters_error: None,
        favorite_order_error: None,
        records: view.snapshot.records.len(),
        bytes: serde_json::to_vec(view).map_or(0, |v| v.len()),
        changed,
    }
}
/// Connection preview validates the target without creating any remote data.
pub async fn probe(cfg: &Config, secret: &Secret) -> Result<(), String> {
    let net = Client::new(cfg, secret)?;
    let g = Genesis::for_config(cfg)?;
    let remote = heads(&net, &g, &BTreeMap::new()).await?;
    if !remote
        .values()
        .any(|h| h.domains.contains_key(&Domain::Library))
    {
        net.verify_base().await?;
        if g.exists(&net).await? {
            return Err("新版同步库提交暂不可见".into());
        }
    }
    Ok(())
}
pub async fn sync(
    db: &Database,
    cfg: &Config,
    secret: &Secret,
    resolution: Option<&str>,
    preview: bool,
) -> Result<Outcome, String> {
    let target = storage::target_key(&cfg.provider, &cfg.uid, &cfg.url, &secret.username)?;
    with(db, cfg, |c| bind_target(c, cfg, &target))?;
    let net = Client::cached(cfg, secret, db.1.join("sync-v2-cache").join(&target));
    let net = net?;
    let mut state: Option<Runtime> = with(db, cfg, |c| get(c, &target, "runtime"))?;
    let known: BTreeMap<String, Head> = with(db, cfg, |c| {
        Ok(get(c, &target, "heads")?.unwrap_or_default())
    })?;
    let g = Genesis::for_config(cfg)?;
    let mut lease_existing = if let Some(runtime) = state.as_mut() {
        Some(with(db, cfg, |c| {
            let tx = c.unchecked_transaction().map_err(err)?;
            let (lease, recovered) = super::recovery::ensure(
                c,
                &db.1,
                "sync-v2",
                &target,
                &mut runtime.instance,
                &LIBRARY_DOMAINS,
                &mut runtime.contexts,
            )?;
            if recovered {
                super::devices::init(c)?;
                c.execute("DELETE FROM sync_device_meta WHERE target=?1 AND key IN ('heartbeat','refreshed')", [&target]).map_err(err)?;
            }
            put(c, &target, "runtime", runtime)?;
            tx.commit().map_err(err)?;
            Ok(lease)
        })?)
    } else {
        None
    };
    if let (Some(runtime), Some(lease)) = (state.as_mut(), lease_existing.as_mut()) {
        if runtime.genesis != g {
            return Err("本机同步库身份不一致".into());
        }
        if !preview && runtime.joined {
            with(db, cfg, |c| {
                let tx = c.unchecked_transaction().map_err(err)?;
                capture_edits(c, cfg, &target, runtime, lease)?;
                tx.commit().map_err(err)
            })?;
            publish(db, cfg, &target, &net, runtime, lease).await?;
        }
    }
    let remote_heads = heads(&net, &g, &known).await?;
    if let Some(runtime) = &state
        && runtime.joined
        && remote_heads.is_empty()
    {
        return Err("新版云端提交暂不可见，已保留本机数据".into());
    }
    let mut remote = if state.is_some() {
        with(db, cfg, |c| docs(c, &target))?
    } else {
        LIBRARY_DOMAINS
            .into_iter()
            .map(|d| (d, Document::empty(g.scope(d))))
            .collect()
    };
    let has_library = remote_heads
        .values()
        .any(|h| h.domains.contains_key(&Domain::Library));
    if state.is_none() && !has_library {
        if g.exists(&net).await? {
            return Err("新版同步库数据暂不可见，请重试".into());
        }
    } else {
        for d in LIBRARY_DOMAINS {
            remote.insert(
                d,
                receive_domain(&net, remote[&d].clone(), &remote_heads, &known).await?,
            );
        }
    }
    // The first local target record is a durable migration receipt/backup, not a cloud write.
    if state.is_none() {
        let current = with(db, cfg, |c| projection::capture(c, &cfg.uid, cfg.history))?;
        let anchor = if !has_library {
            projection::snapshot(&remote[&Domain::Library], &remote[&Domain::Progress], true)?
        } else {
            read_anchor(&net, &g).await?
        };
        let runtime = Runtime {
            instance: uuid::Uuid::new_v4().to_string(),
            genesis: g.clone(),
            joined: false,
            bootstrap: !has_library,
            anchor,
            old_base: None,
            observed: current.clone(),
            contexts: BTreeMap::new(),
            needs_seed: if !has_library {
                LIBRARY_DOMAINS.into_iter().collect()
            } else {
                BTreeSet::new()
            },
            retained_history_resumes: BTreeMap::new(),
        };
        let lease = lease(db, &target, &runtime)?;
        with(db, cfg, |c| {
            let tx = c.unchecked_transaction().map_err(err)?;
            for doc in remote.values() {
                outbox::initialize(c, &target, &lease, doc)?;
            }
            put(c, &target, "upgrade-backup", &current)?;
            if runtime.bootstrap {
                put(c, &target, "anchor-docs", &remote)?;
            }
            put(c, &target, "runtime", &runtime)?;
            tx.commit().map_err(err)
        })?;
        lease_existing = Some(lease);
        state = Some(runtime);
    }
    let mut state = state.unwrap();
    let mut lease = lease_existing.unwrap();
    with(db, cfg, |c| {
        let tx = c.unchecked_transaction().map_err(err)?;
        // Capture edits made during network IO against the last actually displayed field contexts.
        if !preview {
            capture_edits(c, cfg, &target, &mut state, &mut lease)?;
        }
        for doc in remote.values() {
            let mut confirmed = outbox::confirmed(c, &target, doc.scope.domain)?;
            confirmed.join(doc)?;
            c.execute(
                "UPDATE sync_v2_documents SET confirmed=?3 WHERE target=?1 AND domain=?2",
                params![
                    target,
                    doc.scope.domain.name(),
                    serde_json::to_string(&confirmed).map_err(err)?
                ],
            )
            .map_err(err)?;
        }
        put(c, &target, "heads", &remote_heads)?;
        tx.commit().map_err(err)
    })?;
    let (current, session) = with(db, cfg, |c| {
        Ok((
            projection::capture(c, &cfg.uid, cfg.history)?,
            crate::infrastructure::database::account_session(c).map_err(err)?,
        ))
    })?;
    let mut all = with(db, cfg, |c| overlays(c, &target))?;
    let mut proof = fingerprint(&state, &current, &all, &session)?;
    let envelope = resolution
        .filter(|s| !matches!(*s, "local" | "remote"))
        .map(serde_json::from_str::<Selected>)
        .transpose()
        .map_err(|_| "冲突选择格式无效")?;
    let previous_proof: Option<String> = with(db, cfg, |c| get(c, &target, "conflict-proof"))?;
    let choice = resolution.filter(|side| {
        matches!(*side, "local" | "remote") && previous_proof.as_deref() == Some(&proof)
    });
    let mut conflicts = causal_conflicts(&all[&Domain::Library], &current)?;
    conflicts.extend(relation_conflicts(&all[&Domain::Library])?);
    let had_causal_conflicts = !conflicts.is_empty();
    if !conflicts.is_empty() {
        let selections = with(db, cfg, |c| {
            selected(c, &target, &proof, envelope.as_ref(), &conflicts)
        })?;
        with(db, cfg, |c| {
            save_menu(c, &target, &proof, &current, &all, &conflicts, true)
        })?;
        if preview || (choice.is_none() && selections.is_none()) {
            return Ok(outcome(&current, conflicts, false));
        }
        let changes = resolve(
            &all[&Domain::Library],
            &current,
            choice.unwrap_or("remote"),
            selections.as_ref(),
        )?;
        with(db, cfg, |c| {
            let tx = c.unchecked_transaction().map_err(err)?;
            check_current(c, cfg, &current, &session)?;
            enqueue(c, &target, Domain::Library, &mut lease, changes, None)?;
            let docs = overlays(c, &target)?;
            if !relation_conflicts(&docs[&Domain::Library])?.is_empty() {
                return Err("恢复成员时，请同时保留它所属的歌单或文件夹".into());
            }
            projection::snapshot(
                &docs[&Domain::Library],
                &docs[&Domain::Progress],
                cfg.history,
            )?;
            tx.commit().map_err(err)
        })?;
        all = with(db, cfg, |c| overlays(c, &target))?;
        proof = fingerprint(&state, &current, &all, &session)?;
    }
    if !state.joined {
        let snapshot =
            projection::snapshot(&all[&Domain::Library], &all[&Domain::Progress], cfg.history)?;
        let mut anchor = state.anchor.clone();
        let mut previous = state.old_base.clone();
        if !cfg.history {
            anchor.compact(false);
            if let Some(b) = &mut previous {
                b.compact(false);
            }
        }
        let mut deleted = existence(&all[&Domain::Library])?;
        if cfg.history {
            deleted.extend(
                existence(&all[&Domain::Progress])?
                    .into_iter()
                    .filter(|entity| entity.starts_with("history:")),
            );
        }
        // A legacy track tombstone can coexist with a live reference. The
        // derived identity in the snapshot does not undo that causal fact.
        deleted.retain(|entity| {
            !(entity.starts_with("track:") || entity.starts_with("history:"))
                || !snapshot.records.contains_key(entity)
        });
        let p = upgrade_merge::prepare_automatic(
            &g.scope(Domain::Library),
            &anchor,
            previous.as_ref(),
            &current.snapshot,
            &snapshot,
            &deleted,
            None,
        )?;
        let join_choice = if had_causal_conflicts { None } else { choice };
        let conflicts: Vec<_> = p
            .conflicts()
            .iter()
            .map(|c| Conflict {
                key: c.entity.clone(),
                field: c.field.clone(),
                local: conflict_value(Some(&c.local)),
                remote: conflict_value(Some(&c.remote)),
            })
            .collect();
        let selections = if had_causal_conflicts {
            None
        } else {
            with(db, cfg, |c| {
                selected(c, &target, &proof, envelope.as_ref(), &conflicts)
            })?
        };
        with(db, cfg, |c| {
            save_menu(c, &target, &proof, &current, &all, &conflicts, false)
        })?;
        if preview || (!conflicts.is_empty() && join_choice.is_none() && selections.is_none()) {
            return Ok(outcome(&current, conflicts, false));
        }
        let decisions = if join_choice.is_some() || selections.is_some() {
            Some(
                p.decisions(
                    p.conflicts()
                        .iter()
                        .map(|c| {
                            let side = selections
                                .as_ref()
                                .and_then(|s| s.get(&c.id))
                                .map_or(join_choice == Some("local"), |v| *v == c.local);
                            (
                                c.id.clone(),
                                if side {
                                    upgrade_merge::Choice::Local
                                } else {
                                    upgrade_merge::Choice::Remote
                                },
                            )
                        })
                        .collect(),
                ),
            )
        } else {
            None
        };
        let plan = upgrade_merge::prepare_automatic(
            &g.scope(Domain::Library),
            &anchor,
            previous.as_ref(),
            &current.snapshot,
            &snapshot,
            &deleted,
            decisions.as_ref(),
        )?;
        let remote_rows = projection::rows(&all[&Domain::Library])?;
        let mut extra = Facts::new();
        for (key, value) in &current.facts {
            let (entity, field): (String, String) = serde_json::from_str(key).map_err(err)?;
            if field != "creatorNote" && field != "__order" {
                continue;
            }
            if !plan.merged().records.contains_key(&entity) {
                continue;
            }
            let remote_value = remote_rows
                .get(&entity)
                .and_then(|r| r.get(&field))
                .cloned()
                .map(Cell::Value);
            if remote_value.as_ref() == Some(value) {
                continue;
            }
            let take_local = selections
                .as_ref()
                .and_then(|s| s.get(key))
                .map_or(join_choice == Some("local"), |v| v == value);
            if remote_value.is_none() || take_local {
                extra.insert(key.clone(), value.clone());
            }
        }
        let changes = plan.changes()?;
        with(db, cfg, |c| {
            let tx = c.unchecked_transaction().map_err(err)?;
            check_current(c, cfg, &current, &session)?;
            for d in LIBRARY_DOMAINS {
                let filtered = changes
                    .iter()
                    .filter_map(|(k, v)| {
                        let (e, _): (String, String) = serde_json::from_str(k).ok()?;
                        (projection::domain_of(e.split(':').next().unwrap_or_default()) == d)
                            .then_some((k.clone(), v.clone()))
                    })
                    .collect();
                enqueue(c, &target, d, &mut lease, filtered, None)?;
            }
            enqueue(c, &target, Domain::Library, &mut lease, extra, None)?;
            put(c, &target, "runtime", &state)?;
            tx.commit().map_err(err)
        })?;
        all = with(db, cfg, |c| overlays(c, &target))?;
    } else if preview {
        return Ok(outcome(&current, vec![], false));
    }
    #[cfg(test)]
    let _ = BEFORE_PROJECT.try_with(|hook| hook(db));
    let after = with(db, cfg, |c| {
        let tx = c.unchecked_transaction().map_err(err)?;
        check_current(c, cfg, &current, &session)?;
        let after = projection::apply(
            c,
            &all[&Domain::Library],
            &all[&Domain::Progress],
            cfg.history,
        )?;
        state.joined = true;
        state.observed = after.clone();
        state.contexts = all
            .iter()
            .map(|(d, doc)| (*d, doc.registers.clone()))
            .collect();
        if cfg.history {
            let progress = &all[&Domain::Progress].registers;
            let hidden = projection::hidden_history_tracks(progress);
            let retained: BTreeMap<_, _> = storage::retained_track_checkpoints(c, &hidden)?
                .into_iter()
                .map(|(id, checkpoint)| (id, Some(checkpoint)))
                .collect();
            let mut cleared = Facts::new();
            for id in hidden {
                // Let merged library membership protect checkpoints from a delete on
                // a device that has not yet received the surviving reference.
                if state.retained_history_resumes.contains_key(&id)
                    && !retained.contains_key(&id)
                    && !storage::has_retained_track_reference(c, &id)?
                    && projection::hidden_history_resume(progress, &id).is_some()
                {
                    cleared.insert(
                        causal::key(&format!("history:{id}"), "resume"),
                        Cell::Missing,
                    );
                }
            }
            let changed = !cleared.is_empty();
            enqueue(
                c,
                &target,
                Domain::Progress,
                &mut lease,
                cleared,
                Some(progress),
            )?;
            if changed && let Some(batch) = outbox::pending(c, &target, Domain::Progress)?.last() {
                let context = state.contexts.entry(Domain::Progress).or_default();
                context.extend(batch.registers.clone());
            }
            state.retained_history_resumes = retained;
        }
        put(c, &target, "runtime", &state)?;
        let mut saved = super::config_from_connection(c)?.unwrap_or_else(|| cfg.clone());
        saved.initialized = true;
        saved.device_id = lease.actor().into();
        c.execute("INSERT INTO sync_settings(id,json) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET json=excluded.json",[serde_json::to_string(&saved).map_err(err)?]).map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(after)
    })?;
    net.parents().await?;
    publish(db, cfg, &target, &net, &mut state, &mut lease).await?;
    let check_area_session = |c: &Connection| {
        let active = super::config_from_connection(c)?.ok_or("同步连接已改变")?;
        if crate::infrastructure::database::account_session(c).map_err(err)? != session {
            return Err("同步账号会话已变更".to_string());
        }
        if active.provider != cfg.provider || active.url != cfg.url || active.uid != cfg.uid {
            return Err("同步连接已改变".into());
        }
        Ok(())
    };
    with(db, cfg, check_area_session)?;
    let visibility_result = super::visibility::exchange(db, cfg, secret, lease.actor()).await;
    let visibility_error = visibility_result.as_ref().err().cloned();
    with(db, cfg, |c| {
        check_area_session(c)?;
        put(c, &target, "visibility-error", &visibility_error)
    })?;
    let import_result = super::import_entries::exchange(db, cfg, secret, lease.actor()).await;
    let import_error = import_result.as_ref().err().cloned();
    // Share control directory discovery across all optional register extensions.
    let (chapters_result, favorite_order_result, playlist_order_result) =
        super::v2_net::discovery_round(async {
            let chapters = super::chapters::exchange(
                db,
                cfg,
                secret,
                lease.actor(),
                &session,
                &after.snapshot,
            )
            .await;
            let songs = super::chapter_songs::exchange(
                db,
                cfg,
                secret,
                lease.actor(),
                &session,
                &after.snapshot,
            )
            .await;
            let chapters = chapters.and_then(|changed| songs.map(|updated| changed || updated));
            let favorite_order =
                super::favorite_order::exchange(db, cfg, secret, lease.actor(), &session).await;
            let playlist_order = super::playlist_order::exchange(
                db,
                cfg,
                secret,
                lease.actor(),
                &session,
                &after.snapshot,
            )
            .await;
            (chapters, favorite_order, playlist_order)
        })
        .await;
    let chapters_error = chapters_result.as_ref().err().cloned();
    // Keep the existing status field so clients continue to see optional order failures.
    let order_errors: Vec<_> = [
        ("我喜欢的排序", &favorite_order_result),
        ("导入歌单排序", &playlist_order_result),
    ]
    .into_iter()
    .filter_map(|(label, result)| {
        result
            .as_ref()
            .err()
            .map(|message| format!("{label}同步失败（{message}）"))
    })
    .collect();
    let favorite_order_error = (!order_errors.is_empty()).then(|| order_errors.join("。"));
    with(db, cfg, |c| {
        check_area_session(c)?;
        let tx = c.unchecked_transaction().map_err(err)?;
        put(c, &target, "import-error", &import_error)?;
        put(c, &target, "chapters-error", &chapters_error)?;
        put(c, &target, "favorite-order-error", &favorite_order_error)?;
        c.execute("INSERT INTO sync_info(key,value) VALUES(?1,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[format!("last_success:{target}")]).map_err(err)?;
        tx.commit().map_err(err)
    })?;
    let mut result = outcome(
        &after,
        vec![],
        after != current
            || visibility_result.unwrap_or(false)
            || import_result.unwrap_or(false)
            || chapters_result.unwrap_or(false)
            || favorite_order_result.unwrap_or(false)
            || playlist_order_result.unwrap_or(false),
    );
    result.visibility_error = visibility_error;
    result.import_error = import_error;
    result.chapters_error = chapters_error;
    result.favorite_order_error = favorite_order_error;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    const LIST: &str = "00000000-0000-4000-8000-000000000001";
    #[tokio::test]
    async fn fresh_nutstore_account_previews_read_only_then_initializes_and_restores() {
        let (mut cfg, secret, store, server) = super::super::test_dav::server().await;
        cfg.initialized = false;
        store.lock().unwrap().dirs.retain(|d| d == "/dav/");
        probe(&cfg, &secret)
            .await
            .expect("first connection must accept missing Nutstore ancestors");
        {
            let s = store.lock().unwrap();
            assert_eq!(s.dirs.len(), 1);
            assert!(s.files.is_empty());
            assert!(
                s.requests
                    .iter()
                    .all(|(m, _)| matches!(m.as_str(), "GET" | "PROPFIND"))
            );
        }
        let a = device(&cfg);
        change(
            &a,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','first playlist')"),
        );
        sync(&a, &cfg, &secret, None, true).await.unwrap();
        assert!(store.lock().unwrap().files.is_empty());
        assert!(store.lock().unwrap().dirs.iter().all(|d| d == "/dav/"));
        assert!(run(&a, &cfg, &secret).await.conflicts.is_empty());
        let b = device(&cfg);
        assert!(run(&b, &cfg, &secret).await.conflicts.is_empty());
        assert_eq!(value(&b, "name"), "first playlist");
        for d in [a, b] {
            std::fs::remove_dir_all(d.1).unwrap();
        }
        server.abort();
    }
    fn device(cfg: &Config) -> Database {
        let dir = std::env::temp_dir().join(format!("v2-executor-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("active-profile"), &cfg.uid).unwrap();
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute(
            "INSERT INTO sync_settings VALUES(1,?1)",
            [serde_json::to_string(cfg).unwrap()],
        )
        .unwrap();
        Database(std::sync::Mutex::new(c), dir)
    }
    fn change(db: &Database, sql: &str) {
        db.0.lock().unwrap().execute_batch(sql).unwrap();
    }
    async fn run(db: &Database, cfg: &Config, secret: &Secret) -> Outcome {
        sync(db, cfg, secret, None, false).await.unwrap()
    }
    fn value(db: &Database, column: &str) -> String {
        db.0.lock()
            .unwrap()
            .query_row(
                &format!("SELECT {column} FROM playlists WHERE id=?1"),
                [LIST],
                |r| r.get(0),
            )
            .unwrap()
    }
    #[tokio::test]
    async fn favorites_join_add_wins_and_later_unlike_propagates_without_prompts() {
        let (cfg, secret, _store, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        let b = device(&cfg);
        for db in [&a, &b] {
            change(
                db,
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','song');INSERT INTO favorites(track_id) VALUES('bilibili:BV123:1');",
            );
        }
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        change(&a, "DELETE FROM favorites");
        run(&a, &cfg, &secret).await;
        // Upgrading an old local database with a like must not require a choice.
        let c = device(&cfg);
        change(
            &c,
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','song');INSERT INTO favorites(track_id) VALUES('bilibili:BV123:1');",
        );
        for db in [&c, &a, &b] {
            assert!(run(db, &cfg, &secret).await.conflicts.is_empty());
        }
        let count = |db: &Database| {
            db.0.lock()
                .unwrap()
                .query_row("SELECT COUNT(*) FROM favorites", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(count(&a), 1);
        assert_eq!(count(&b), 1);
        // A normal cancellation AFTER seeing the like still removes it everywhere.
        change(&b, "DELETE FROM favorites");
        for db in [&b, &a, &c] {
            assert!(run(db, &cfg, &secret).await.conflicts.is_empty());
            assert_eq!(count(db), 0);
        }
        server.abort();
        for db in [&a, &b, &c] {
            std::fs::remove_dir_all(&db.1).unwrap();
        }
    }
    #[tokio::test]
    async fn large_library_sort_preferences_are_sparse_and_concurrent_changes_converge() {
        use crate::interface::list_preferences::{self, Preference};
        let (cfg, secret, _store, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        let b = device(&cfg);
        {
            let c = a.0.lock().unwrap();
            let tx = c.unchecked_transaction().unwrap();
            for list in 0..15 {
                c.execute(
                    "INSERT INTO playlists(id,name) VALUES(?1,?2)",
                    params![
                        format!("00000000-0000-4000-8000-{list:012}"),
                        format!("List {list}")
                    ],
                )
                .unwrap();
            }
            for cid in 1..=500 {
                let id = format!("bilibili:BVsort{cid}:{cid}");
                c.execute(
                    "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili',?2,?3)",
                    params![id, format!("BVsort{cid}"), cid],
                )
                .unwrap();
                c.execute(
                    "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'song')",
                    [&id],
                )
                .unwrap();
                for list in 0..15 {
                    c.execute("INSERT INTO playlist_items(playlist_id,track_id,position) VALUES(?1,?2,?3)",params![format!("00000000-0000-4000-8000-{list:012}"),id,cid]).unwrap();
                }
            }
            tx.commit().unwrap();
        }
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        let entity = "playlist:00000000-0000-4000-8000-000000000000";
        let before = with(&a, &cfg, |c| projection::capture(c, &cfg.uid, false)).unwrap();
        list_preferences::save(
            &a.0.lock().unwrap(),
            &[Preference {
                entity: entity.into(),
                display_rank: Some("10000000000000000000".into()),
                sort_rule: Some("name:asc".into()),
            }],
        )
        .unwrap();
        let after = with(&a, &cfg, |c| projection::capture(c, &cfg.uid, false)).unwrap();
        let edits = after
            .facts
            .iter()
            .filter(|(k, v)| before.facts.get(*k) != Some(*v))
            .collect::<Vec<_>>();
        assert_eq!(edits.len(), 2);
        assert!(edits.iter().all(|(key, _)| !key.contains("position")));
        let (outcome, usage) = super::super::traffic::capture(run(&a, &cfg, &secret)).await;
        assert!(outcome.conflicts.is_empty());
        assert!(
            usage.uploaded_bytes < 32_000,
            "one sort change uploaded {} bytes",
            usage.uploaded_bytes
        );
        eprintln!(
            "15 playlists × 500 items: sort change uploaded {} bytes",
            usage.uploaded_bytes
        );
        list_preferences::save(
            &b.0.lock().unwrap(),
            &[Preference {
                entity: entity.into(),
                display_rank: None,
                sort_rule: Some("date:desc".into()),
            }],
        )
        .unwrap();
        for d in [&b, &a, &b, &a] {
            assert!(run(d, &cfg, &secret).await.conflicts.is_empty());
        }
        let read = |d: &Database| {
            d.0.lock()
                .unwrap()
                .query_row(
                    "SELECT sort_rule FROM list_preferences WHERE entity=?1",
                    [entity],
                    |r| r.get::<_, String>(0),
                )
                .unwrap()
        };
        assert_eq!(read(&a), read(&b));
        for d in [&a, &b] {
            assert_eq!(
                d.0.lock()
                    .unwrap()
                    .query_row(
                        "SELECT COUNT(*) FROM playlist_items WHERE position BETWEEN 1 AND 500",
                        [],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                7500
            );
        }
        server.abort();
        std::fs::remove_dir_all(a.1).unwrap();
        std::fs::remove_dir_all(b.1).unwrap();
    }
    #[tokio::test]
    async fn real_executor_bootstraps_joins_and_merges_offline_fields_without_upload_echo() {
        let (cfg, secret, store, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','initial')"),
        );
        assert!(run(&a, &cfg, &secret).await.conflicts.is_empty());
        assert!(run(&b, &cfg, &secret).await.conflicts.is_empty());
        assert_eq!(value(&b, "name"), "initial");
        change(&a, "UPDATE playlists SET name='A name'");
        change(&b, "UPDATE playlists SET description='B description'");
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        run(&a, &cfg, &secret).await;
        assert_eq!(value(&a, "description"), "B description");
        assert_eq!(value(&b, "name"), "A name");
        let before = store.lock().unwrap().files.len();
        run(&b, &cfg, &secret).await;
        run(&a, &cfg, &secret).await;
        assert_eq!(store.lock().unwrap().files.len(), before);
        server.abort();
        std::fs::remove_dir_all(a.1).unwrap();
        std::fs::remove_dir_all(b.1).unwrap();
    }
    #[tokio::test]
    async fn real_executor_auto_merges_small_edits_but_confirms_delete_vs_edit() {
        let (cfg, secret, _, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','initial')"),
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        change(&a, "UPDATE playlists SET name='A choice'");
        change(&b, "UPDATE playlists SET name='B choice'");
        run(&a, &cfg, &secret).await;
        assert!(run(&b, &cfg, &secret).await.conflicts.is_empty());
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        assert_eq!(value(&a, "name"), value(&b, "name"));
        assert!(["A choice", "B choice"].contains(&value(&a, "name").as_str()));
        // Ordinary offline edits must also expose delete-vs-edit, even without a new presence=true.
        change(&a, "DELETE FROM playlists");
        change(&b, "UPDATE playlists SET name='edited while offline'");
        run(&a, &cfg, &secret).await;
        assert!(
            run(&b, &cfg, &secret)
                .await
                .conflicts
                .iter()
                .any(|c| c.field == "__present")
        );
        assert!(
            sync(&b, &cfg, &secret, Some("local"), false)
                .await
                .unwrap()
                .conflicts
                .is_empty()
        );
        run(&a, &cfg, &secret).await;
        assert_eq!(value(&a, "name"), "edited while offline");
        server.abort();
        std::fs::remove_dir_all(a.1).unwrap();
        std::fs::remove_dir_all(b.1).unwrap();
    }
    fn target(cfg: &Config, secret: &Secret) -> String {
        storage::target_key(&cfg.provider, &cfg.uid, &cfg.url, &secret.username).unwrap()
    }
    fn menu(db: &Database, cfg: &Config, secret: &Secret) -> ConflictMenu {
        get(&db.0.lock().unwrap(), &target(cfg, secret), "conflict-menu")
            .unwrap()
            .unwrap()
    }
    fn all_local(menu: &ConflictMenu) -> String {
        serde_json::to_string(&Selected {
            token: menu.token.clone(),
            choices: menu
                .options
                .iter()
                .map(|(k, v)| (k.clone(), v[0].cell.clone()))
                .collect(),
        })
        .unwrap()
    }
    fn copy_database(from: &Database, cfg: &Config) -> Database {
        let copy = device(cfg);
        let path = copy.1.join("copied.sqlite");
        from.0
            .lock()
            .unwrap()
            .execute("VACUUM INTO ?1", [path.to_str().unwrap()])
            .unwrap();
        *copy.0.lock().unwrap() = Connection::open(path).unwrap();
        copy
    }
    #[tokio::test]
    async fn three_concurrent_metadata_candidates_converge_automatically_and_remain_archived() {
        let (cfg, secret, _, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        let b = device(&cfg);
        let c = device(&cfg);
        change(
            &a,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','initial')"),
        );
        for d in [&a, &b, &c] {
            run(d, &cfg, &secret).await;
        }
        change(
            &a,
            "UPDATE playlists SET name='A',description='A description'",
        );
        change(
            &b,
            "UPDATE playlists SET name='B',description='B description'",
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        change(
            &c,
            "UPDATE playlists SET name='C',description='C description'",
        );
        for d in [&c, &b, &a, &c, &b] {
            assert!(run(d, &cfg, &secret).await.conflicts.is_empty());
        }
        for d in [&a, &b, &c] {
            assert_eq!(value(d, "name"), value(&a, "name"));
            assert_eq!(value(d, "description"), value(&a, "description"));
        }
        // All concurrent source candidates stay recoverable in the causal archive.
        let docs = with(&a, &cfg, |conn| overlays(conn, &target(&cfg, &secret))).unwrap();
        let reg =
            &docs[&Domain::Library].registers[&causal::key(&format!("playlist:{LIST}"), "name")];
        assert_eq!(reg.values.len(), 3);
        for d in [a, b, c] {
            std::fs::remove_dir_all(d.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn bootstrap_ignores_v1_cloud_files_and_old_sqlite_baselines() {
        let (cfg, secret, store, server) = super::super::test_dav::server().await;
        let local = device(&cfg);
        let cold = device(&cfg);
        change(
            &local,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','local playlist')"),
        );
        let target = target(&cfg, &secret);
        change(
            &local,
            &format!(
                "INSERT INTO sync_base VALUES('webdav','old');
                 INSERT INTO sync_target_base VALUES('{target}','old');"
            ),
        );
        let v1_root = "/dav/BiliMusic-sync-v1/42/";
        let old_file = format!("{v1_root}{}.json", uuid::Uuid::new_v4());
        let old_link = format!("{v1_root}linked-folders-v1/{}.json", uuid::Uuid::new_v4());
        {
            let mut remote = store.lock().unwrap();
            for path in [&old_file, &old_link] {
                remote
                    .files
                    .insert(path.clone(), (b"old format".to_vec(), 1_700_000_000));
            }
        }

        probe(&cfg, &secret).await.unwrap();
        assert!(run(&local, &cfg, &secret).await.conflicts.is_empty());
        assert!(run(&cold, &cfg, &secret).await.conflicts.is_empty());
        assert_eq!(value(&cold, "name"), "local playlist");
        {
            let remote = store.lock().unwrap();
            assert_eq!(remote.files[&old_file].0, b"old format");
            assert_eq!(remote.files[&old_link].0, b"old format");
            assert!(remote.requests.iter().all(|(method, path)| {
                !path.starts_with(v1_root)
                    || path.contains("/sync-v2/")
                    || (method == "MKCOL" && path == v1_root)
            }));
        }
        for db in [local, cold] {
            std::fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }

    #[tokio::test]
    async fn v2_bootstrap_with_captured_legacy_dots_can_resume_and_restore() {
        let (cfg, secret, store, server) = super::super::test_dav::server().await;
        let upgrading = device(&cfg);
        let cold = device(&cfg);
        change(
            &upgrading,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','Migrated playlist')"),
        );
        let target = target(&cfg, &secret);
        let genesis = Genesis::for_config(&cfg).unwrap();

        // Model a persisted V2 first join prepared by a client that captured a V1 source.
        // This V2 document is published and received by the same production paths as newer data.
        sync(&upgrading, &cfg, &secret, None, true).await.unwrap();
        with(&upgrading, &cfg, |c| {
            let snapshot = storage::export(c, &cfg.uid, false)?;
            let actor = "legacy:00000000-0000-4000-8000-000000000011".to_owned();
            let dot = causal::Dot {
                actor: actor.clone(),
                seq: 7,
            };
            let mut docs: Docs = get(c, &target, "anchor-docs")?.unwrap();
            let library = docs.get_mut(&Domain::Library).unwrap();
            assert_eq!(library.scope, genesis.scope(Domain::Library));
            for (field, cell) in projection::facts(&snapshot, Domain::Library) {
                let seen = causal::Context(BTreeMap::from([(actor.clone(), vec![(1, dot.seq)])]));
                let candidate = causal::Candidate {
                    dot: dot.clone(),
                    cell,
                };
                library.registers.insert(
                    field,
                    Register {
                        seen,
                        values: vec![candidate],
                    },
                );
            }
            c.execute(
                "UPDATE sync_v2_documents SET confirmed=?1 WHERE target=?2 AND domain='library'",
                params![serde_json::to_string(&library).unwrap(), target],
            )
            .unwrap();
            let mut runtime: Runtime = get(c, &target, "runtime")?.unwrap();
            runtime.anchor = snapshot.clone();
            runtime.old_base = Some(snapshot);
            put(c, &target, "runtime", &runtime)?;
            put(c, &target, "anchor-docs", &docs)
        })
        .unwrap();
        store.lock().unwrap().fail_head_once = true;
        assert!(sync(&upgrading, &cfg, &secret, None, false).await.is_err());
        assert!(run(&upgrading, &cfg, &secret).await.conflicts.is_empty());
        assert!(run(&cold, &cfg, &secret).await.conflicts.is_empty());
        assert_eq!(value(&cold, "name"), "Migrated playlist");

        let library = with(&cold, &cfg, |c| {
            outbox::confirmed(c, &target, Domain::Library)
        })
        .unwrap();
        assert!(
            library.registers[&causal::key(&format!("playlist:{LIST}"), "name")]
                .seen
                .0
                .contains_key("legacy:00000000-0000-4000-8000-000000000011")
        );
        for db in [upgrading, cold] {
            std::fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn copied_database_and_lost_reply_rotate_writer_and_preserve_pending_intentions() {
        let (cfg, secret, store, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        change(
            &a,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','initial')"),
        );
        run(&a, &cfg, &secret).await;
        change(&a, "UPDATE playlists SET name='pending'");
        store.lock().unwrap().fail_head_once = true;
        assert!(sync(&a, &cfg, &secret, None, false).await.is_err());
        let b = copy_database(&a, &cfg);
        let old: Runtime = get(&a.0.lock().unwrap(), &target(&cfg, &secret), "runtime")
            .unwrap()
            .unwrap();
        let old_actor = lease(&a, &target(&cfg, &secret), &old)
            .unwrap()
            .actor()
            .to_owned();
        change(&b, "UPDATE playlists SET description='copied device'");
        assert!(run(&b, &cfg, &secret).await.conflicts.is_empty());
        run(&a, &cfg, &secret).await;
        assert_eq!(value(&a, "name"), "pending");
        assert_eq!(value(&a, "description"), "copied device");
        let new: Runtime = get(&b.0.lock().unwrap(), &target(&cfg, &secret), "runtime")
            .unwrap()
            .unwrap();
        assert_ne!(
            old_actor,
            lease(&b, &target(&cfg, &secret), &new).unwrap().actor()
        );
        // External watermark survives database rollback; the original also rotates safely.
        let snapshot = a.1.join("before-rollback.sqlite");
        a.0.lock()
            .unwrap()
            .execute("VACUUM INTO ?1", [snapshot.to_str().unwrap()])
            .unwrap();
        change(&a, "UPDATE playlists SET description='after snapshot'");
        run(&a, &cfg, &secret).await;
        *a.0.lock().unwrap() = Connection::open(&snapshot).unwrap();
        assert!(run(&a, &cfg, &secret).await.conflicts.is_empty());
        assert_eq!(value(&a, "description"), "after snapshot");
        // Both devices now own on-disk connections: `a` was swapped to
        // before-rollback.sqlite and `b` holds copied.sqlite. Windows refuses to
        // remove a directory while a file inside it is still open, so release the
        // connections before deleting; `sync` keeps no background clones of them.
        let dirs = [a.1.clone(), b.1.clone()];
        drop(a);
        drop(b);
        for dir in dirs {
            std::fs::remove_dir_all(dir).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn concurrent_bootstrap_uses_one_vault_and_preserves_both_initial_libraries() {
        let (cfg, secret, _, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','one')"),
        );
        change(
            &b,
            "INSERT INTO playlists(id,name) VALUES('00000000-0000-4000-8000-000000000002','two')",
        );
        // Freeze both bootstrap receipts before either writer publishes.
        assert!(
            sync(&a, &cfg, &secret, None, true)
                .await
                .unwrap()
                .conflicts
                .is_empty()
        );
        assert!(
            sync(&b, &cfg, &secret, None, true)
                .await
                .unwrap()
                .conflicts
                .is_empty()
        );
        let (ra, rb) = tokio::join!(
            sync(&a, &cfg, &secret, None, false),
            sync(&b, &cfg, &secret, None, false)
        );
        assert!(ra.unwrap().conflicts.is_empty());
        assert!(rb.unwrap().conflicts.is_empty());
        for d in [&a, &b] {
            run(d, &cfg, &secret).await;
            assert_eq!(
                d.0.lock()
                    .unwrap()
                    .query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                2
            );
        }
        for d in [a, b] {
            std::fs::remove_dir_all(d.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn a_new_play_publishes_identity_even_if_the_imported_mirror_is_filtered() {
        const ID: &str = "bilibili:BVmirror:18";
        let (mut cfg, secret, _, server) = super::super::test_dav::server().await;
        cfg.history = true;
        let a = device(&cfg);
        run(&a, &cfg, &secret).await;
        change(
            &a,
            &format!(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('{ID}','bilibili','BVmirror',18);
             INSERT INTO tracks(id,source_item_id,title) VALUES('{ID}','{ID}','Source title');
             INSERT INTO playlists(id,name) VALUES('{LIST}','Imported');
             INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('{LIST}','{ID}',0);
             INSERT INTO imported_entry_owned(playlist_id,track_id) VALUES('{LIST}','{ID}');
             INSERT INTO play_history(track_id,played_at) VALUES('{ID}','2026-01-01 00:00:00');"
        ),
        );
        run(&a, &cfg, &secret).await;
        let b = device(&cfg);
        assert!(run(&b, &cfg, &secret).await.conflicts.is_empty());
        let target = target(&cfg, &secret);
        with(&b, &cfg, |c| {
            let library = projection::rows(&outbox::confirmed(c, &target, Domain::Library)?)?;
            let progress = projection::rows(&outbox::confirmed(c, &target, Domain::Progress)?)?;
            assert!(!library.contains_key(&format!("item:{LIST}|{ID}")));
            assert_eq!(library[&format!("track:{ID}")]["cid"], 18);
            assert!(progress.contains_key(&format!("history:{ID}")));
            Ok(())
        })
        .unwrap();
        for db in [a, b] {
            std::fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn missing_library_track_does_not_block_other_devices_or_erase_user_metadata() {
        const ID: &str = "bilibili:BVmissing:18";
        let (mut cfg, secret, _, server) = super::super::test_dav::server().await;
        cfg.history = true;
        let a = device(&cfg);
        change(&a, &format!(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('{ID}','bilibili','BVmissing',18);
             INSERT INTO tracks(id,source_item_id,title) VALUES('{ID}','{ID}','Source title');
             INSERT INTO playlists(id,name) VALUES('{LIST}','Playlist');
             INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('{LIST}','{ID}',4);
             INSERT INTO favorites(track_id) VALUES('{ID}');
             INSERT INTO play_history(track_id,played_at) VALUES('{ID}','2026-01-01 00:00:00');
             INSERT INTO playback_positions(track_id,seconds,observed_at) VALUES('{ID}',20,200);
             INSERT INTO metadata_overrides(track_id,title) VALUES('{ID}','Manual title');"
        ));
        run(&a, &cfg, &secret).await;

        // Older writers could tombstone a track when it left their own view.
        let target = target(&cfg, &secret);
        let state: Runtime =
            with(&a, &cfg, |c| get(c, &target, "runtime").map(Option::unwrap)).unwrap();
        let mut actor = lease(&a, &target, &state).unwrap();
        let present = causal::key(&format!("track:{ID}"), "__present");
        with(&a, &cfg, |c| {
            let tx = c.unchecked_transaction().map_err(err)?;
            enqueue(
                &tx,
                &target,
                Domain::Library,
                &mut actor,
                Facts::from([(present.clone(), Cell::Value(false.into()))]),
                None,
            )?;
            tx.commit().map_err(err)
        })
        .unwrap();
        assert!(run(&a, &cfg, &secret).await.conflicts.is_empty());
        let title =
            a.0.lock()
                .unwrap()
                .query_row("SELECT title FROM metadata_overrides", [], |r| {
                    r.get::<_, String>(0)
                })
                .unwrap();
        assert_eq!(title, "Manual title");

        let b = device(&cfg);
        assert!(run(&b, &cfg, &secret).await.conflicts.is_empty());
        with(&b, &cfg, |c| {
            let snapshot = storage::export(c, &cfg.uid, true)?;
            assert!(snapshot.records.contains_key(&format!("favorite:{ID}")));
            assert_eq!(
                snapshot.records[&format!("item:{LIST}|{ID}")].fields["position"],
                4
            );
            assert_eq!(
                snapshot.records[&format!("history:{ID}")].fields["resume"],
                "200:20000"
            );
            let doc = outbox::confirmed(c, &target, Domain::Library)?;
            assert_eq!(
                doc.registers[&present].values[0].cell,
                Cell::Value(false.into())
            );
            Ok(())
        })
        .unwrap();

        change(&b, "DELETE FROM favorites");
        assert!(run(&b, &cfg, &secret).await.conflicts.is_empty());
        assert!(run(&a, &cfg, &secret).await.conflicts.is_empty());
        assert!(
            !storage::export(&a.0.lock().unwrap(), &cfg.uid, true)
                .unwrap()
                .records
                .contains_key(&format!("favorite:{ID}"))
        );
        for db in [a, b] {
            std::fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }
    #[test]
    fn local_history_delete_is_guarded_by_the_account_session_and_keeps_favorite_positions() {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track');
             INSERT INTO favorites(track_id) VALUES('bilibili:BV123:1');
             INSERT INTO play_history(track_id) VALUES('bilibili:BV123:1');
             INSERT INTO playback_positions(track_id,seconds,observed_at) VALUES('bilibili:BV123:1',20,200);",
        )
        .unwrap();
        let count = |sql: &str| c.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        let session = crate::infrastructure::database::account_session(&c).unwrap();
        assert_eq!(
            super::super::history_delete::remove_local(
                &c,
                &["bilibili:BV123:1".into()],
                "another",
                None
            )
            .unwrap_err(),
            "账号已切换，请重试"
        );
        assert_eq!(count("SELECT COUNT(*) FROM play_history"), 1);
        assert_eq!(
            super::super::history_delete::remove_local(
                &c,
                &["bilibili:BV123:1".into()],
                &session,
                None
            )
            .unwrap(),
            1
        );
        assert_eq!(count("SELECT COUNT(*) FROM play_history"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM playback_positions"), 1);
    }
    #[tokio::test]
    async fn recent_history_delete_propagates_without_losing_unsent_library_and_progress() {
        const ID: &str = "bilibili:BV123:1";
        let (mut cfg, secret, _, server) = super::super::test_dav::server().await;
        cfg.history = true;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1); INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track'); INSERT INTO play_history(track_id) VALUES('bilibili:BV123:1');",
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        let histories = |db: &Database| {
            db.0.lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM play_history WHERE track_id=?1",
                    [ID],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap()
        };
        assert_eq!(histories(&b), 1);
        change(
            &a,
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BVother:1','bilibili','BVother',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BVother:1','bilibili:BVother:1','Other');
             INSERT INTO favorites(track_id) VALUES('bilibili:BVother:1');
             INSERT INTO play_history(track_id) VALUES('bilibili:BVother:1');",
        );
        let session = {
            let c = a.0.lock().unwrap();
            crate::infrastructure::database::account_session(&c).unwrap()
        };
        let target =
            storage::target_key(&cfg.provider, &cfg.uid, &cfg.url, &secret.username).unwrap();
        assert_eq!(
            remove_history_cloud(&a, &cfg, &target, &[ID.into()], &session).unwrap(),
            1
        );
        // The tombstone only travels with the next sync, so the other device still has it.
        assert_eq!(histories(&b), 1);
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        assert_eq!(histories(&a), 0);
        assert_eq!(histories(&b), 0);
        for db in [&a, &b] {
            let c = db.0.lock().unwrap();
            let persisted: bool = c
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM favorites WHERE track_id='bilibili:BVother:1')
                     AND EXISTS(SELECT 1 FROM play_history WHERE track_id='bilibili:BVother:1')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(persisted);
        }
        // An unjoined device without causal proof cannot silently resurrect a history
        // entry that the vault already tombstoned.
        let unjoined = device(&cfg);
        change(
            &unjoined,
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track');
             INSERT INTO play_history(track_id,played_at) VALUES('bilibili:BV123:1','2020-01-01 00:00:00');",
        );
        let preview = run(&unjoined, &cfg, &secret).await;
        assert!(
            preview
                .conflicts
                .iter()
                .any(|conflict| conflict.key == "history:bilibili:BV123:1"
                    && conflict.field == "__record")
        );
        let settled = sync(&unjoined, &cfg, &secret, Some("remote"), false)
            .await
            .unwrap();
        assert!(settled.conflicts.is_empty());
        assert_eq!(histories(&unjoined), 0);
        assert_eq!(histories(&b), 0);
        for db in [a, b, unjoined] {
            std::fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn history_delete_before_the_next_sync_keeps_a_fresh_replay() {
        const ID: &str = "bilibili:BV123:1";
        let (mut cfg, secret, _, server) = super::super::test_dav::server().await;
        cfg.history = true;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track');
             INSERT INTO play_history(track_id) VALUES('bilibili:BV123:1');
             INSERT INTO playback_positions VALUES('bilibili:BV123:1',30,300);",
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        let session = {
            let c = a.0.lock().unwrap();
            crate::infrastructure::database::account_session(&c).unwrap()
        };
        let target =
            storage::target_key(&cfg.provider, &cfg.uid, &cfg.url, &secret.username).unwrap();
        remove_history_cloud(&a, &cfg, &target, &[ID.into()], &session).unwrap();
        change(
            &a,
            "INSERT INTO play_history(track_id) VALUES('bilibili:BV123:1');",
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        let histories = |db: &Database| {
            db.0.lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(DISTINCT track_id) FROM play_history",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap()
        };
        assert_eq!(histories(&a), 1);
        assert_eq!(histories(&b), 1);
        for db in [&a, &b] {
            assert_eq!(recent_resume(db, ID), 0.0);
        }
        for db in [a, b] {
            std::fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }

    fn recent_resume(db: &Database, id: &str) -> f64 {
        use crate::infrastructure::repositories::library::LibraryRepository;
        LibraryRepository::playback_position(&db.0.lock().unwrap(), id).unwrap()
    }

    #[tokio::test]
    async fn retained_resume_stays_shared_without_reviving_deleted_recent_history() {
        use crate::infrastructure::repositories::library::LibraryRepository;
        const ID: &str = "bilibili:BV123:1";
        let (mut cfg, secret, _, server) = super::super::test_dav::server().await;
        cfg.history = true;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track');
             INSERT INTO play_history(track_id) VALUES('bilibili:BV123:1');
             INSERT INTO playback_positions VALUES('bilibili:BV123:1',30,300);",
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        assert_eq!(recent_resume(&b, ID), 30.0);
        // B's favorite has reached the vault, but A hasn't received it yet.
        LibraryRepository::set_favorite(&b.0.lock().unwrap(), ID, true).unwrap();
        run(&b, &cfg, &secret).await;
        let session = {
            let c = a.0.lock().unwrap();
            LibraryRepository::save_playback_position(&c, ID, 90.0, 900).unwrap();
            crate::infrastructure::database::account_session(&c).unwrap()
        };
        let target = target(&cfg, &secret);
        remove_history_cloud(&a, &cfg, &target, &[ID.into()], &session).unwrap();
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        assert_eq!(recent_resume(&b, ID), 90.0);
        LibraryRepository::save_playback_position(&b.0.lock().unwrap(), ID, 120.0, 1200).unwrap();
        run(&b, &cfg, &secret).await;
        run(&a, &cfg, &secret).await;
        assert_eq!(recent_resume(&a, ID), 120.0);
        for db in [&a, &b] {
            assert_eq!(
                db.0.lock()
                    .unwrap()
                    .query_row("SELECT COUNT(*) FROM play_history", [], |r| r
                        .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
        LibraryRepository::set_favorite(&b.0.lock().unwrap(), ID, false).unwrap();
        run(&b, &cfg, &secret).await;
        run(&a, &cfg, &secret).await;
        LibraryRepository::set_favorite(&a.0.lock().unwrap(), ID, true).unwrap();
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        assert_eq!(recent_resume(&a, ID), 0.0);
        assert_eq!(recent_resume(&b, ID), 0.0);
        for db in [a, b] {
            std::fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }

    #[tokio::test]
    async fn real_replay_from_unaware_device_survives_deletion_in_either_exchange_order() {
        const ID: &str = "bilibili:BV123:1";
        for delete_first in [false, true] {
            let (mut cfg, secret, _, server) = super::super::test_dav::server().await;
            cfg.history = true;
            let a = device(&cfg);
            let b = device(&cfg);
            change(
            &a,
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track');
             INSERT INTO play_history(track_id,played_at) VALUES('bilibili:BV123:1','2020-01-01 00:00:00.000');
             INSERT INTO playback_positions VALUES('bilibili:BV123:1',30,300);",
        );
            run(&a, &cfg, &secret).await;
            run(&b, &cfg, &secret).await;
            let session =
                crate::infrastructure::database::account_session(&a.0.lock().unwrap()).unwrap();
            remove_history_cloud(&a, &cfg, &target(&cfg, &secret), &[ID.into()], &session).unwrap();
            change(
                &b,
                "INSERT INTO play_history(track_id,played_at)
               VALUES('bilibili:BV123:1',strftime('%Y-%m-%d %H:%M:%f','now','+1 minute'));
             UPDATE playback_positions SET seconds=90,
               observed_at=CAST(ROUND(unixepoch('now','subsec','+1 minute') * 1000) AS INTEGER)
               WHERE track_id='bilibili:BV123:1';",
            );
            let order = if delete_first {
                [&a, &b, &a]
            } else {
                [&b, &a, &b]
            };
            for db in order {
                assert!(run(db, &cfg, &secret).await.conflicts.is_empty());
            }
            for db in [&a, &b] {
                assert_eq!(recent_resume(db, ID), 90.0);
            }
            for db in [a, b] {
                std::fs::remove_dir_all(db.1).unwrap();
            }
            server.abort();
        }
    }

    #[tokio::test]
    async fn replay_after_observing_deletion_keeps_its_own_checkpoint_with_clock_skew() {
        const ID: &str = "bilibili:BV123:1";
        let (mut cfg, secret, _, server) = super::super::test_dav::server().await;
        cfg.history = true;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track');
             INSERT INTO play_history(track_id) VALUES('bilibili:BV123:1');
             INSERT INTO playback_positions VALUES('bilibili:BV123:1',30,300);",
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        let session =
            crate::infrastructure::database::account_session(&a.0.lock().unwrap()).unwrap();
        remove_history_cloud(&a, &cfg, &target(&cfg, &secret), &[ID.into()], &session).unwrap();
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        assert_eq!(recent_resume(&b, ID), 0.0);
        change(
            &b,
            "INSERT INTO play_history(track_id,played_at) VALUES('bilibili:BV123:1','2020-01-01 00:00:00.000');
             INSERT INTO playback_positions VALUES('bilibili:BV123:1',90,1577836800010);",
        );
        run(&b, &cfg, &secret).await;
        run(&a, &cfg, &secret).await;
        assert_eq!(recent_resume(&a, ID), 90.0);
        assert_eq!(recent_resume(&b, ID), 90.0);
        for db in [a, b] {
            std::fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn history_scope_toggle_is_not_a_remote_delete_and_corrupt_objects_never_replace_sql() {
        let (mut cfg, secret, store, server) = super::super::test_dav::server().await;
        cfg.history = true;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1); INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track'); INSERT INTO play_history(track_id) VALUES('bilibili:BV123:1'); INSERT INTO playback_positions(track_id,seconds,observed_at) VALUES('bilibili:BV123:1',20,200);",
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        let mut disabled = cfg.clone();
        disabled.history = false;
        run(&a, &disabled, &secret).await;
        run(&b, &cfg, &secret).await;
        assert_eq!(
            b.0.lock()
                .unwrap()
                .query_row("SELECT seconds FROM playback_positions", [], |r| r
                    .get::<_, f64>(0))
                .unwrap(),
            20.0
        );
        run(&a, &cfg, &secret).await;
        // A new cold client must not commit even a partially validated incoming library.
        change(
            &a,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','remote')"),
        );
        run(&a, &cfg, &secret).await;
        let cold = device(&cfg);
        change(
            &cold,
            "INSERT INTO playlists(id,name) VALUES('00000000-0000-4000-8000-000000000002','local retained')",
        );
        let object = store
            .lock()
            .unwrap()
            .files
            .keys()
            .find(|p| p.contains("/objects/") && p.ends_with(".json.gz"))
            .unwrap()
            .clone();
        store.lock().unwrap().files.get_mut(&object).unwrap().0 = b"corrupted".to_vec();
        assert!(sync(&cold, &cfg, &secret, None, false).await.is_err());
        assert_eq!(
            cold.0
                .lock()
                .unwrap()
                .query_row("SELECT name FROM playlists", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "local retained"
        );
        for d in [a, b, cold] {
            std::fs::remove_dir_all(d.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn import_error_is_reported_separately_and_retry_preserves_core_sync() {
        let (cfg, secret, _, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        let b = device(&cfg);
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        let target = target(&cfg, &secret);
        with(&a, &cfg, |c| {
            c.execute(
                "INSERT INTO imported_entry_heads(target,actor,generation,hash) VALUES(?1,?2,1,?3)",
                params![target, uuid::Uuid::new_v4().to_string(), "a".repeat(64)],
            )
            .map_err(err)?;
            c.execute(
                "INSERT INTO playlists(id,name) VALUES(?1,'core still syncs')",
                [LIST],
            )
            .map_err(err)?;
            Ok(())
        })
        .unwrap();

        let partial = run(&a, &cfg, &secret).await;
        assert!(partial.conflicts.is_empty());
        assert!(
            partial
                .import_error
                .as_deref()
                .unwrap()
                .contains("暂不可见")
        );
        assert!(partial.visibility_error.is_none());
        let last: String = with(&a, &cfg, |c| {
            assert_eq!(
                super::super::sync_area_error(c, "import-error")?,
                partial.import_error
            );
            c.query_row(
                "SELECT value FROM sync_info WHERE key=?1",
                [format!("last_success:{target}")],
                |r| r.get(0),
            )
            .map_err(err)
        })
        .unwrap();
        assert!(!last.is_empty());
        run(&b, &cfg, &secret).await;
        assert_eq!(value(&b, "name"), "core still syncs");

        change(&a, "DELETE FROM imported_entry_heads");
        assert!(run(&a, &cfg, &secret).await.import_error.is_none());
        assert!(
            with(&a, &cfg, |c| super::super::sync_area_error(
                c,
                "import-error"
            ))
            .unwrap()
            .is_none()
        );
        for db in [a, b] {
            std::fs::remove_dir_all(db.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn orphan_without_parent_data_offers_only_removal_and_can_resume_sync() {
        let (cfg, secret, _, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        run(&a, &cfg, &secret).await;
        let target = target(&cfg, &secret);
        let row = format!("item:{LIST}|bilibili:BV123:1");
        let state: Runtime =
            with(&a, &cfg, |c| get(c, &target, "runtime").map(Option::unwrap)).unwrap();
        let mut actor = lease(&a, &target, &state).unwrap();
        with(&a, &cfg, |c| {
            let tx = c.unchecked_transaction().map_err(err)?;
            let changes = [
                ("__present", Value::from(true)),
                ("playlistId", Value::from(LIST)),
                ("trackId", Value::from("bilibili:BV123:1")),
                ("position", Value::from(0)),
            ]
            .into_iter()
            .map(|(field, value)| (causal::key(&row, field), Cell::Value(value)))
            .collect();
            enqueue(&tx, &target, Domain::Library, &mut actor, changes, None)?;
            tx.commit().map_err(err)
        })
        .unwrap();
        assert_eq!(run(&a, &cfg, &secret).await.conflicts.len(), 1);
        let menu = menu(&a, &cfg, &secret);
        let key = causal::key(&row, "__parent");
        assert_eq!(menu.options[&key].len(), 1);
        assert_eq!(menu.options[&key][0].cell, Cell::Missing);
        let selected = serde_json::to_string(&Selected {
            token: menu.token,
            choices: Facts::from([(key, Cell::Missing)]),
        })
        .unwrap();
        assert!(
            sync(&a, &cfg, &secret, Some(&selected), false)
                .await
                .unwrap()
                .conflicts
                .is_empty()
        );
        assert!(run(&a, &cfg, &secret).await.conflicts.is_empty());
        std::fs::remove_dir_all(a.1).unwrap();
        server.abort();
    }
    #[tokio::test]
    async fn orphan_member_edit_requires_parent_recovery_instead_of_silent_loss() {
        let (cfg, secret, _, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','parent')"),
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        change(&a, "DELETE FROM playlists");
        change(
            &b,
            &format!(
                "INSERT INTO source_items(id,provider,bvid,cid) VALUES('bilibili:BV123:1','bilibili','BV123',1); INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV123:1','bilibili:BV123:1','Track'); INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('{LIST}','bilibili:BV123:1',0)"
            ),
        );
        run(&a, &cfg, &secret).await;
        let outcome = run(&b, &cfg, &secret).await;
        assert!(outcome.conflicts.iter().any(|c| c.field == "__parent"));
        let choice = all_local(&menu(&b, &cfg, &secret));
        assert!(
            sync(&b, &cfg, &secret, Some(&choice), false)
                .await
                .unwrap()
                .conflicts
                .is_empty()
        );
        run(&a, &cfg, &secret).await;
        for d in [&a, &b] {
            assert_eq!(value(d, "name"), "parent");
            assert_eq!(
                d.0.lock()
                    .unwrap()
                    .query_row("SELECT COUNT(*) FROM playlist_items", [], |r| r
                        .get::<_, i64>(0))
                    .unwrap(),
                1
            );
        }
        for d in [a, b] {
            std::fs::remove_dir_all(d.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn repeated_edits_bound_head_markers_and_skip_confirmed_directory_creation() {
        let (cfg, secret, store, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        change(
            &a,
            &format!("INSERT INTO playlists(id,name) VALUES('{LIST}','initial')"),
        );
        run(&a, &cfg, &secret).await;
        store.lock().unwrap().requests.clear();
        for i in 0..34 {
            change(
                &a,
                &format!("UPDATE playlists SET description='change {i}'"),
            );
            assert!(run(&a, &cfg, &secret).await.conflicts.is_empty());
        }
        assert!(
            store
                .lock()
                .unwrap()
                .requests
                .iter()
                .all(|(method, _)| method != "MKCOL")
        );
        let marker_count = store
            .lock()
            .unwrap()
            .files
            .keys()
            .filter(|p| p.contains("/control/"))
            .count();
        assert!(marker_count < 24, "obsolete marker count: {marker_count}");
        let b = device(&cfg);
        assert!(run(&b, &cfg, &secret).await.conflicts.is_empty());
        assert_eq!(value(&b, "description"), "change 33");
        // A server-side directory removal invalidates cached mkdir confirmations on 409.
        store
            .lock()
            .unwrap()
            .dirs
            .retain(|d| !d.contains("/objects/"));
        change(&a, "UPDATE playlists SET description='directory recovery'");
        assert!(run(&a, &cfg, &secret).await.conflicts.is_empty());
        for d in [a, b] {
            std::fs::remove_dir_all(d.1).unwrap();
        }
        server.abort();
    }
    #[tokio::test]
    async fn notes_and_order_are_replicated_without_received_echo_or_history_side_effects() {
        let (cfg, secret, store, server) = super::super::test_dav::server().await;
        let a = device(&cfg);
        let b = device(&cfg);
        change(
            &a,
            &format!(
                "INSERT INTO collection_folders(id,name,scope) VALUES('{LIST}','UP','creators'); INSERT INTO collections(bvid,folder_id) VALUES('up:123','{LIST}'); INSERT INTO creator_notes VALUES('up:123','original'); INSERT INTO playlists(id,name,created_at) VALUES('{LIST}','older','2025-01-01 00:00:00'); INSERT INTO playlists(id,name,created_at) VALUES('00000000-0000-4000-8000-000000000002','newer','2026-01-01 00:00:00')"
            ),
        );
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        change(&a, "UPDATE creator_notes SET note='changed note'");
        change(&b, "UPDATE collection_folders SET name='B folder'");
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        run(&a, &cfg, &secret).await;
        let order = |db: &Database| {
            let c = db.0.lock().unwrap();
            let mut q = c
                .prepare("SELECT id FROM playlists ORDER BY created_at DESC,rowid DESC")
                .unwrap();
            q.query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(order(&a), order(&b));
        assert!(order(&a)[0].ends_with("0002"));
        for d in [&a, &b] {
            assert_eq!(
                d.0.lock()
                    .unwrap()
                    .query_row("SELECT note FROM creator_notes", [], |r| r
                        .get::<_, String>(0))
                    .unwrap(),
                "changed note"
            );
            assert_eq!(
                d.0.lock()
                    .unwrap()
                    .query_row("SELECT name FROM collection_folders", [], |r| r
                        .get::<_, String>(0))
                    .unwrap(),
                "B folder"
            );
        }
        change(&a, "UPDATE creator_notes SET note=''");
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        assert_eq!(
            b.0.lock()
                .unwrap()
                .query_row("SELECT note FROM creator_notes", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            ""
        );
        store.lock().unwrap().requests.clear();
        run(&a, &cfg, &secret).await;
        run(&b, &cfg, &secret).await;
        assert!(
            store
                .lock()
                .unwrap()
                .requests
                .iter()
                .all(|(m, _)| m != "PUT")
        );
        for d in [a, b] {
            std::fs::remove_dir_all(d.1).unwrap();
        }
        server.abort();
    }
}
