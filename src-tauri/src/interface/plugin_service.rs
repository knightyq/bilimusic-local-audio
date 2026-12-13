use super::{
    plugin_io::{main_window, open_authorized_url, protected_client},
    plugin_platform::{Instance, PluginHost},
};
use crate::{
    infrastructure::{
        database::{Database, account_session},
        plugins::{PluginRegistry, ServiceAuth, ServiceDescriptor},
    },
    plugin_runtime::PluginFailure,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Method, Url, header::HeaderValue};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, atomic::Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, State, WebviewWindow};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Mutex as AsyncMutex,
};

const RESPONSE_LIMIT: usize = 512 * 1024;
const REQUEST_LIMIT: usize = 64 * 1024;
const AUTH_TIMEOUT: Duration = Duration::from_secs(48);
const MAX_CONNECTIONS: usize = 200;
const MAX_REQUESTS_PER_MINUTE: usize = 90;

#[derive(Default)]
pub struct PluginServices {
    handles: Mutex<HashMap<String, Binding>>,
    gates: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    requests: Mutex<HashMap<String, VecDeque<Instant>>>,
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    credentials: Mutex<HashMap<String, Saved>>,
}

#[derive(Clone, PartialEq, Eq)]
struct Binding {
    instance: String,
    account: String,
    provider: String,
    key: String,
    authority: String,
}

#[derive(Clone)]
struct Profile {
    id: String,
    session: String,
}

#[derive(Clone, Deserialize, Serialize)]
struct Saved {
    authority: String,
    credential: Credential,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Credential {
    Key {
        key: String,
    },
    OAuth {
        access: String,
        refresh: Option<String>,
        expires: Option<u64>,
    },
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct ConnectionInfo {
    provider: String,
    label: String,
    kind: &'static str,
    #[serde(rename = "promptLabel", skip_serializing_if = "Option::is_none")]
    prompt_label: Option<String>,
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct NativeConnection {
    reference: String,
    provider: String,
    label: String,
    #[serde(rename = "storageKey")]
    storage_key: String,
}

fn err(code: &str, message: &str) -> PluginFailure {
    PluginFailure::new(code, message)
}

fn denied() -> PluginFailure {
    err("permission_denied", "此服务不在插件获准范围内")
}
fn stale() -> PluginFailure {
    err("stale_context", "插件实例或账号已变更，请重试")
}
fn invalid() -> PluginFailure {
    err("invalid_argument", "服务参数无效")
}
fn upstream() -> PluginFailure {
    err("upstream_error", "服务暂时不可用")
}
fn auth_required() -> PluginFailure {
    err("auth_required", "请重新连接对应服务")
}
fn storage_error() -> PluginFailure {
    err("internal", "无法访问系统凭据库")
}
fn timed_out() -> PluginFailure {
    err("timeout", "连接服务超时，请重试")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn profile(db: &Database) -> Result<Profile, PluginFailure> {
    let connection = db.0.lock().map_err(|_| storage_error())?;
    let id = std::fs::read_to_string(db.1.join("active-profile")).unwrap_or_default();
    let session = account_session(&connection).map_err(|_| storage_error())?;
    Ok(Profile { id, session })
}

fn ensure_scope(db: &Database, owner: &Instance, expected: &Profile) -> Result<(), PluginFailure> {
    if owner.owner.active.load(Ordering::Acquire) && profile(db)?.session == expected.session {
        Ok(())
    } else {
        Err(stale())
    }
}

fn binding(owner: &Instance, current: &Profile, descriptor: &ServiceDescriptor) -> Binding {
    let material = format!("{}\0{}\0{}", owner.owner.id, descriptor.id, current.id);
    Binding {
        instance: owner.owner.instance.clone(),
        account: current.session.clone(),
        provider: descriptor.id.clone(),
        key: URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, material.as_bytes()).as_ref()),
        authority: descriptor.authority_digest(),
    }
}

impl PluginServices {
    fn gate(&self, key: &str) -> Result<Arc<AsyncMutex<()>>, PluginFailure> {
        let mut gates = self.gates.lock().map_err(|_| storage_error())?;
        if gates.len() >= MAX_CONNECTIONS {
            gates.retain(|_, gate| Arc::strong_count(gate) > 1);
        }
        Ok(gates.entry(key.to_owned()).or_default().clone())
    }

    fn check_budget(&self, key: &str) -> Result<(), PluginFailure> {
        let mut windows = self.requests.lock().map_err(|_| storage_error())?;
        let minute_ago = Instant::now() - Duration::from_secs(60);
        if windows.len() >= MAX_CONNECTIONS {
            windows.retain(|_, window| window.back().is_some_and(|used| *used > minute_ago));
        }
        let window = windows.entry(key.to_owned()).or_default();
        while window.front().is_some_and(|used| *used <= minute_ago) {
            window.pop_front();
        }
        if let Some(first) = window
            .front()
            .filter(|_| window.len() >= MAX_REQUESTS_PER_MINUTE)
        {
            let mut failure = err("rate_limited", "插件服务请求过于频繁");
            failure.retry_at_ms =
                Some(now_ms() + 60_000 - first.elapsed().as_millis().min(60_000) as u64);
            return Err(failure);
        }
        window.push_back(Instant::now());
        Ok(())
    }

    fn reference(
        &self,
        target: Binding,
        descriptor: &ServiceDescriptor,
    ) -> Result<NativeConnection, PluginFailure> {
        let storage_key = target.key.clone();
        let mut handles = self.handles.lock().map_err(|_| storage_error())?;
        handles.retain(|_, handle| {
            handle.account == target.account && (handle.key != target.key || *handle == target)
        });
        let reference =
            if let Some((existing, _)) = handles.iter().find(|(_, handle)| **handle == target) {
                existing.clone()
            } else {
                if handles.len() >= MAX_CONNECTIONS {
                    return Err(err("limit_exceeded", "插件服务连接过多"));
                }
                let reference = uuid::Uuid::new_v4().to_string();
                handles.insert(reference.clone(), target);
                reference
            };
        Ok(NativeConnection {
            reference,
            provider: descriptor.id.clone(),
            label: descriptor.label.clone(),
            storage_key,
        })
    }

    fn check_reference(&self, reference: &str, expected: &Binding) -> Result<(), PluginFailure> {
        self.handles
            .lock()
            .map_err(|_| storage_error())?
            .get(reference)
            .filter(|stored| *stored == expected)
            .map(|_| ())
            .ok_or_else(stale)
    }

    fn resolve_reference(&self, reference: &str) -> Result<Binding, PluginFailure> {
        self.handles
            .lock()
            .map_err(|_| storage_error())?
            .get(reference)
            .cloned()
            .ok_or_else(stale)
    }

    fn read(
        &self,
        _app: &tauri::AppHandle,
        target: &Binding,
    ) -> Result<Option<Credential>, PluginFailure> {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "windows"))]
        let saved: Option<Saved> = match keyring::Entry::new("app.bilimusic.plugins", &target.key)
            .map_err(|_| storage_error())?
            .get_password()
        {
            Ok(value) => Some(serde_json::from_str(&value).map_err(|_| storage_error())?),
            Err(keyring::Error::NoEntry) => None,
            Err(_) => return Err(storage_error()),
        };
        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        let saved = self
            .credentials
            .lock()
            .map_err(|_| storage_error())?
            .get(&target.key)
            .cloned();
        #[cfg(target_os = "android")]
        let saved: Option<Saved> =
            tauri_plugin_android_player::extension_secret(_app, &target.key, None, false)
                .map_err(|_| storage_error())?
                .map(|value| serde_json::from_str(&value).map_err(|_| storage_error()))
                .transpose()?;
        #[cfg(target_env = "ohos")]
        let saved: Option<Saved> = tauri_plugin_ohos_player::secret(_app, &target.key, None, false)
            .map_err(|_| storage_error())?
            .map(|value| serde_json::from_str(&value).map_err(|_| storage_error()))
            .transpose()?;
        Ok(saved
            .filter(|item| item.authority == target.authority)
            .map(|item| item.credential))
    }

    fn store(
        &self,
        _app: &tauri::AppHandle,
        target: &Binding,
        credential: Credential,
    ) -> Result<(), PluginFailure> {
        let value = Saved {
            authority: target.authority.clone(),
            credential,
        };
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "windows"))]
        {
            let value = serde_json::to_string(&value).map_err(|_| storage_error())?;
            keyring::Entry::new("app.bilimusic.plugins", &target.key)
                .map_err(|_| storage_error())?
                .set_password(&value)
                .map_err(|_| storage_error())?;
        }
        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        self.credentials
            .lock()
            .map_err(|_| storage_error())?
            .insert(target.key.clone(), value);
        #[cfg(target_os = "android")]
        {
            let value = serde_json::to_string(&value).map_err(|_| storage_error())?;
            tauri_plugin_android_player::extension_secret(_app, &target.key, Some(&value), false)
                .map_err(|_| storage_error())?;
        }
        #[cfg(target_env = "ohos")]
        {
            let value = serde_json::to_string(&value).map_err(|_| storage_error())?;
            tauri_plugin_ohos_player::secret(_app, &target.key, Some(&value), false)
                .map_err(|_| storage_error())?;
        }
        Ok(())
    }

    fn remove(&self, _app: &tauri::AppHandle, target: &Binding) -> Result<(), PluginFailure> {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "windows"))]
        match keyring::Entry::new("app.bilimusic.plugins", &target.key)
            .map_err(|_| storage_error())?
            .delete_credential()
        {
            Ok(()) | Err(keyring::Error::NoEntry) => (),
            Err(_) => return Err(storage_error()),
        }
        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        self.credentials
            .lock()
            .map_err(|_| storage_error())?
            .remove(&target.key);
        #[cfg(target_os = "android")]
        tauri_plugin_android_player::extension_secret(_app, &target.key, None, true)
            .map_err(|_| storage_error())?;
        #[cfg(target_env = "ohos")]
        tauri_plugin_ohos_player::secret(_app, &target.key, None, true)
            .map_err(|_| storage_error())?;
        self.handles
            .lock()
            .map_err(|_| storage_error())?
            .retain(|_, item| item.key != target.key);
        Ok(())
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_account_info(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    instance: String,
    provider: String,
) -> Result<ConnectionInfo, PluginFailure> {
    main_window(&window)?;
    let owner = host.page_owner(&instance).await?;
    let descriptor = registry
        .authorized_service(&owner.owner.id, &provider)
        .await
        .ok_or_else(denied)?;
    let (kind, prompt_label) = match descriptor.auth {
        ServiceAuth::ApiKey { prompt_label, .. } => ("api-key", Some(prompt_label)),
        ServiceAuth::Oauth2Pkce { .. } => ("oauth2-pkce", None),
    };
    Ok(ConnectionInfo {
        provider,
        label: descriptor.label,
        kind,
        prompt_label,
    })
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_account_list(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    services: State<'_, PluginServices>,
    db: State<'_, Database>,
    instance: String,
    provider: String,
) -> Result<Vec<NativeConnection>, PluginFailure> {
    main_window(&window)?;
    let owner = host.page_owner(&instance).await?;
    let current = profile(&db)?;
    let descriptor = registry
        .authorized_service(&owner.owner.id, &provider)
        .await
        .ok_or_else(denied)?;
    ensure_scope(&db, &owner, &current)?;
    let target = binding(&owner, &current, &descriptor);
    if services.read(window.app_handle(), &target)?.is_none() {
        return Ok(Vec::new());
    }
    Ok(vec![services.reference(target, &descriptor)?])
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_account_connect(
    window: WebviewWindow,
    instance: String,
    provider: String,
    api_key: Option<String>,
) -> Result<NativeConnection, PluginFailure> {
    main_window(&window)?;
    let host = window.state::<PluginHost>();
    let registry = window.state::<PluginRegistry>();
    let services = window.state::<PluginServices>();
    let db = window.state::<Database>();
    let owner = host.page_owner(&instance).await?;
    let current = profile(&db)?;
    let descriptor = registry
        .authorized_service(&owner.owner.id, &provider)
        .await
        .ok_or_else(denied)?;
    let target = binding(&owner, &current, &descriptor);
    services.check_budget(&target.key)?;
    let gate = services.gate(&target.key)?;
    let _guard = gate
        .try_lock()
        .map_err(|_| err("busy", "此服务正在处理另一项操作"))?;
    ensure_scope(&db, &owner, &current)?;
    let credential = match &descriptor.auth {
        ServiceAuth::ApiKey { .. } => {
            let key = api_key
                .filter(|value| acceptable_token(value))
                .ok_or_else(invalid)?;
            Credential::Key { key }
        }
        ServiceAuth::Oauth2Pkce {
            authorize_url,
            token_url,
            client_id,
            scopes,
        } => {
            if api_key.is_some() {
                return Err(invalid());
            }
            oauth(&window, authorize_url, token_url, client_id, scopes).await?
        }
    };
    let latest = registry
        .authorized_service(&owner.owner.id, &provider)
        .await
        .ok_or_else(denied)?;
    ensure_scope(&db, &owner, &current)?;
    if latest.authority_digest() != target.authority {
        return Err(stale());
    }
    services.store(window.app_handle(), &target, credential)?;
    services.reference(target, &latest)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_account_disconnect(
    window: WebviewWindow,
    host: State<'_, PluginHost>,
    registry: State<'_, PluginRegistry>,
    services: State<'_, PluginServices>,
    db: State<'_, Database>,
    instance: String,
    connection: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let owner = host.page_owner(&instance).await?;
    let current = profile(&db)?;
    let target = services.resolve_reference(&connection)?;
    let descriptor = registry
        .authorized_service(&owner.owner.id, &target.provider)
        .await
        .ok_or_else(denied)?;
    let expected = binding(&owner, &current, &descriptor);
    services.check_reference(&connection, &expected)?;
    let gate = services.gate(&expected.key)?;
    let _guard = gate.lock().await;
    ensure_scope(&db, &owner, &current)?;
    services.check_reference(&connection, &expected)?;
    services.remove(window.app_handle(), &expected)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_account_request(
    window: WebviewWindow,
    instance: String,
    route: String,
    connection: Option<String>,
    params: Option<Map<String, Value>>,
    query: Option<Map<String, Value>>,
    body: Option<Value>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let host = window.state::<PluginHost>();
    let registry = window.state::<PluginRegistry>();
    let services = window.state::<PluginServices>();
    let db = window.state::<Database>();
    let owner = host.page_owner(&instance).await?;
    let current = profile(&db)?;
    let (descriptor, endpoint) = registry
        .authorized_service_route(&owner.owner.id, &route)
        .await
        .ok_or_else(denied)?;
    let target = binding(&owner, &current, &descriptor);
    services.check_budget(&target.key)?;
    let gate = services.gate(&target.key)?;
    let _guard = gate.lock().await;
    ensure_scope(&db, &owner, &current)?;
    let method = Method::from_bytes(endpoint.method.as_bytes()).map_err(|_| invalid())?;
    let url = endpoint
        .request_url(&params.unwrap_or_default(), &query.unwrap_or_default())
        .ok_or_else(invalid)?;
    let client = protected_client(&url).await?;
    let mut request = client.request(method.clone(), url);
    if let Some(body) = body {
        if method == Method::GET
            || !body
                .as_object()
                .is_some_and(|fields| fields.keys().all(|name| endpoint.parameters.contains(name)))
            || serde_json::to_vec(&body).map_err(|_| invalid())?.len() > REQUEST_LIMIT
        {
            return Err(invalid());
        }
        request = request.json(&body);
    }
    if let Some(reference) = &connection {
        services.check_reference(reference, &target)?;
        let mut credential = services
            .read(window.app_handle(), &target)?
            .ok_or_else(auth_required)?;
        if let Credential::OAuth { expires, .. } = &credential
            && expires.is_some_and(|expiry| expiry <= now_ms().saturating_add(30_000))
        {
            credential = refresh(&descriptor.auth, credential).await?;
            let (latest, _) = registry
                .authorized_service_route(&owner.owner.id, &route)
                .await
                .ok_or_else(denied)?;
            ensure_scope(&db, &owner, &current)?;
            if latest.authority_digest() != target.authority {
                return Err(stale());
            }
            services.check_reference(reference, &target)?;
            services.store(window.app_handle(), &target, credential.clone())?;
        }
        request = match (&descriptor.auth, credential) {
            (ServiceAuth::ApiKey { header, .. }, Credential::Key { key }) => {
                let value = if header.eq_ignore_ascii_case("authorization") {
                    format!("Bearer {key}")
                } else {
                    key
                };
                let mut value = HeaderValue::from_str(&value).map_err(|_| auth_required())?;
                value.set_sensitive(true);
                request.header(header, value)
            }
            (ServiceAuth::Oauth2Pkce { .. }, Credential::OAuth { access, .. }) => {
                request.bearer_auth(access)
            }
            _ => return Err(auth_required()),
        };
    } else if !endpoint.guest {
        return Err(auth_required());
    }
    let (latest, _) = registry
        .authorized_service_route(&owner.owner.id, &route)
        .await
        .ok_or_else(denied)?;
    ensure_scope(&db, &owner, &current)?;
    if latest.authority_digest() != target.authority {
        return Err(stale());
    }
    let response = request.send().await.map_err(|_| upstream())?;
    let status = response.status().as_u16();
    let raw = checked_json(response, RESPONSE_LIMIT).await?;
    let (latest, _) = registry
        .authorized_service_route(&owner.owner.id, &route)
        .await
        .ok_or_else(denied)?;
    ensure_scope(&db, &owner, &current)?;
    if latest.authority_digest() != target.authority {
        return Err(stale());
    }
    Ok(json!({"status": status, "data": endpoint.filter_response(&raw)}))
}

fn acceptable_token(value: &str) -> bool {
    !value.is_empty() && value.len() <= 8192 && value.bytes().all(|part| (33..127).contains(&part))
}

fn random_secret() -> Result<String, PluginFailure> {
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| storage_error())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

async fn oauth(
    window: &WebviewWindow,
    authorize_url: &str,
    token_url: &str,
    client_id: &str,
    scopes: &[String],
) -> Result<Credential, PluginFailure> {
    let mut authorize = Url::parse(authorize_url).map_err(|_| denied())?;
    protected_client(&authorize).await?;
    let token_url = Url::parse(token_url).map_err(|_| denied())?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| upstream())?;
    let verifier = random_secret()?;
    let state = random_secret()?;
    let redirect_uri = format!(
        "http://127.0.0.1:{}/callback",
        listener.local_addr().map_err(|_| upstream())?.port()
    );
    let challenge =
        URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, verifier.as_bytes()).as_ref());
    let scope = scopes.join(" ");
    {
        let mut pairs = authorize.query_pairs_mut();
        pairs
            .append_pair("response_type", "code")
            .append_pair("client_id", client_id)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("state", &state);
        if !scope.is_empty() {
            pairs.append_pair("scope", &scope);
        }
    }
    open_authorized_url(window, &authorize).await?;
    let code = tokio::time::timeout(AUTH_TIMEOUT, callback(listener, &state))
        .await
        .map_err(|_| timed_out())??;
    token_exchange(
        token_url,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", client_id),
            ("redirect_uri", &redirect_uri),
            ("code", &code),
            ("code_verifier", &verifier),
        ],
        None,
    )
    .await
}

async fn refresh(auth: &ServiceAuth, old: Credential) -> Result<Credential, PluginFailure> {
    let ServiceAuth::Oauth2Pkce {
        token_url,
        client_id,
        ..
    } = auth
    else {
        return Err(auth_required());
    };
    let Credential::OAuth {
        refresh: Some(refresh),
        ..
    } = old
    else {
        return Err(auth_required());
    };
    let url = Url::parse(token_url).map_err(|_| denied())?;
    token_exchange(
        url,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", client_id),
            ("refresh_token", &refresh),
        ],
        Some(&refresh),
    )
    .await
}

async fn token_exchange(
    url: Url,
    payload: &[(&str, &str)],
    refresh: Option<&str>,
) -> Result<Credential, PluginFailure> {
    let client = protected_client(&url).await?;
    let response = client
        .post(url)
        .form(payload)
        .send()
        .await
        .map_err(|_| upstream())?;
    if response.status().is_client_error() && response.status().as_u16() != 429 {
        return Err(auth_required());
    }
    let value = checked_json(response, 32_768).await?;
    parse_tokens(&value, refresh)
}

fn parse_tokens(raw: &Value, previous_refresh: Option<&str>) -> Result<Credential, PluginFailure> {
    if !raw["token_type"]
        .as_str()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("bearer"))
    {
        return Err(auth_required());
    }
    let access = raw["access_token"]
        .as_str()
        .filter(|token| acceptable_token(token))
        .ok_or_else(auth_required)?;
    let refresh = match raw.get("refresh_token") {
        Some(value) => Some(
            value
                .as_str()
                .filter(|token| acceptable_token(token))
                .ok_or_else(auth_required)?,
        ),
        None => previous_refresh,
    };
    let expires = raw["expires_in"]
        .as_u64()
        .or_else(|| raw["expires_in"].as_str()?.parse().ok())
        .map(|seconds| now_ms() + seconds.min(31 * 24 * 60 * 60) * 1000);
    Ok(Credential::OAuth {
        access: access.into(),
        refresh: refresh.map(str::to_owned),
        expires,
    })
}

async fn checked_json(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<Value, PluginFailure> {
    let status = response.status().as_u16();
    if status == 429 {
        let mut failure = err("rate_limited", "服务暂时限制请求");
        failure.retry_at_ms = response
            .headers()
            .get("retry-after")
            .and_then(|header| header.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .map(|seconds| now_ms() + seconds.min(3600) * 1000);
        return Err(failure);
    }
    if matches!(status, 401 | 403) {
        return Err(auth_required());
    }
    if !(200..300).contains(&status) {
        return Err(upstream());
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| upstream())? {
        if data.len() + chunk.len() > limit {
            return Err(err("limit_exceeded", "服务响应过大"));
        }
        data.extend_from_slice(&chunk);
    }
    if data.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&data).map_err(|_| upstream())
}

async fn callback(listener: TcpListener, state: &str) -> Result<String, PluginFailure> {
    for _ in 0..16 {
        let (mut stream, _) = listener.accept().await.map_err(|_| upstream())?;
        let value = tokio::time::timeout(Duration::from_secs(2), http_request(&mut stream))
            .await
            .ok()
            .flatten()
            .and_then(|target| parse_callback(&target, state));
        let (status, message) = match &value {
            Some(Ok(_)) => ("200 OK", "已收到授权结果，请返回 BiliMusic。"),
            Some(Err(_)) => ("400 Bad Request", "授权未完成，请返回 BiliMusic。"),
            None => ("404 Not Found", "请求无效。"),
        };
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{message}",
            message.len()
        );
        let _ = tokio::time::timeout(
            Duration::from_millis(100),
            stream.write_all(response.as_bytes()),
        )
        .await;
        if let Some(result) = value {
            return result;
        }
    }
    Err(auth_required())
}

async fn http_request(stream: &mut TcpStream) -> Option<String> {
    let mut contents = Vec::new();
    let mut buffer = [0u8; 512];
    while contents.len() <= 8192 {
        let n = stream.read(&mut buffer).await.ok()?;
        if n == 0 {
            return None;
        }
        contents.extend_from_slice(&buffer[..n]);
        if let Some(line_end) = contents.windows(2).position(|line| line == b"\r\n") {
            let line = std::str::from_utf8(&contents[..line_end]).ok()?;
            let mut fields = line.split(' ');
            if fields.next() != Some("GET") {
                return None;
            }
            return Some(fields.next()?.to_owned());
        }
    }
    None
}

fn parse_callback(path: &str, expected: &str) -> Option<Result<String, PluginFailure>> {
    if !path.starts_with("/callback?") {
        return None;
    }
    let callback = Url::parse(&format!("http://127.0.0.1{path}")).ok()?;
    let mut state = None;
    let mut code = None;
    let mut denied = false;
    for (name, value) in callback.query_pairs() {
        match name.as_ref() {
            "state" if state.is_none() => state = Some(value),
            "code" if code.is_none() => code = Some(value),
            "error" => denied = true,
            "state" | "code" => return None,
            _ => (),
        }
    }
    if state.as_deref() != Some(expected) {
        return None;
    }
    if denied {
        return Some(Err(err("user_cancelled", "用户未完成所需授权")));
    }
    Some(
        code.filter(|value| acceptable_token(value))
            .map(|value| value.into_owned())
            .ok_or_else(auth_required),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_callback_requires_matching_nonduplicated_state_and_exact_path() {
        assert_eq!(
            parse_callback("/callback?state=expected&code=accepted", "expected")
                .unwrap()
                .unwrap(),
            "accepted"
        );
        assert!(parse_callback("/callback?state=wrong&code=accepted", "expected").is_none());
        assert!(
            parse_callback(
                "/callback?state=expected&state=expected&code=accepted",
                "expected"
            )
            .is_none()
        );
        assert!(
            parse_callback("/not-the-callback?state=expected&code=accepted", "expected").is_none()
        );
        assert_eq!(
            parse_callback("/callback?state=expected&error=access_denied", "expected")
                .unwrap()
                .unwrap_err()
                .code,
            "user_cancelled"
        );
    }

    #[test]
    fn token_exchange_preserves_oauth_refresh_token_and_checks_token_shape() {
        let payload = json!({"token_type":"BeArEr","access_token":"rotated","expires_in":315360000,"extra_secret":"discard"});
        assert!(
            matches!(parse_tokens(&payload, Some("refresh")), Ok(Credential::OAuth { access, refresh: Some(refresh), expires: Some(_) }) if access == "rotated" && refresh == "refresh")
        );
        assert!(
            parse_tokens(
                &json!({"token_type":"Bearer","access_token":"bad\r\nheader"}),
                None
            )
            .is_err()
        );
        assert!(
            parse_tokens(&json!({"token_type":"unknown","access_token":"safe"}), None).is_err()
        );
    }
}
