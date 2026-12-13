use super::*;
use axum::{Router, extract::State, http::StatusCode};
use ring::{
    digest,
    rand::SystemRandom,
    signature::{Ed25519KeyPair, KeyPair},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex as SyncMutex},
};
use tokio::{net::TcpListener, task::JoinHandle};

#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    all(target_os = "linux", not(target_env = "ohos"))
))]
mod desktop_tests;
#[cfg(desktop)]
mod desktop_trust_tests;
mod integrity_tests;
mod publication_tests;
mod statistics_tests;

type Files = HashMap<String, Vec<u8>>;

struct TemporaryRegistry(PathBuf);

impl TemporaryRegistry {
    fn new() -> Self {
        let directory =
            std::env::temp_dir().join(format!("bilimusic-plugins-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        Self(directory)
    }

    fn client(&self, signing: &SigningKey, origins: Vec<Url>) -> PluginRegistry {
        self.client_for(Platform::Android, signing, origins)
    }

    fn client_for(
        &self,
        platform: Platform,
        signing: &SigningKey,
        origins: Vec<Url>,
    ) -> PluginRegistry {
        PluginRegistry::with_sources(
            self.0.clone(),
            Version::new(0, 4, 7),
            platform,
            Some(signing.public_key()),
            origins,
        )
    }
}

impl Drop for TemporaryRegistry {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn web_view_detection_retries_until_the_active_engine_reports_a_version() {
    run(async {
        let directory = TemporaryRegistry::new();
        let registry = directory.client_for(Platform::Harmony, &SigningKey::new(), vec![]);

        registry.detect_web_view(async { None }).await;
        registry
            .detect_web_view(async { Some("unknown".into()) })
            .await;
        assert_eq!(registry.current_web_view_version(), None);

        registry
            .detect_web_view(async { Some("7.0.0.105".into()) })
            .await;
        assert_eq!(registry.current_web_view_version(), Some("7.0.0.105"));
        registry
            .detect_web_view(async { panic!("version already cached") })
            .await;
    });
}

struct SigningKey(Ed25519KeyPair);

impl SigningKey {
    fn new() -> Self {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        Self(Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap())
    }

    fn public_key(&self) -> [u8; 32] {
        self.0.public_key().as_ref().try_into().unwrap()
    }

    fn envelope(&self, catalog: &Value) -> Vec<u8> {
        let payload = serde_json::to_vec(catalog).unwrap();
        serde_json::to_vec(&json!({
            "payload": STANDARD.encode(&payload),
            "signature": STANDARD.encode(self.0.sign(&payload).as_ref())
        }))
        .unwrap()
    }
}

#[derive(Default)]
struct Routes {
    files: Files,
    requests: Vec<String>,
}

struct Host {
    url: Url,
    routes: Arc<SyncMutex<Routes>>,
    task: Option<JoinHandle<()>>,
}

impl Host {
    async fn start(files: Files) -> Self {
        async fn handle(
            State(routes): State<Arc<SyncMutex<Routes>>>,
            uri: axum::http::Uri,
        ) -> (StatusCode, Vec<u8>) {
            let mut routes = routes.lock().unwrap();
            routes.requests.push(uri.path().to_owned());
            match routes.files.get(uri.path()) {
                Some(bytes) => (StatusCode::OK, bytes.clone()),
                None => (StatusCode::NOT_FOUND, Vec::new()),
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!(
            "http://{}/plugin-registry/",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let routes = Arc::new(SyncMutex::new(Routes {
            files,
            ..Routes::default()
        }));
        let router = Router::new()
            .fallback(handle)
            .with_state(Arc::clone(&routes));
        let task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        Self {
            url,
            routes,
            task: Some(task),
        }
    }

    fn publish(&self, files: Files) {
        self.routes.lock().unwrap().files = files;
    }

    fn requests(&self) -> Vec<String> {
        self.routes.lock().unwrap().requests.clone()
    }

    async fn stop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
            let _ = task.await;
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

fn run(test: impl Future<Output = ()>) {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(test);
}

fn catalog(revision: u64, expires_at: u64, plugins: Vec<Value>, revoked: Vec<Value>) -> Value {
    json!({
        "schemaVersion": 1,
        "revision": revision,
        "expiresAt": expires_at,
        "authors": [
            {"id": "bilimusic", "name": "BiliMusic", "description": "Official add-ons"},
            {"id": "demo", "name": "Demo", "description": "Community themes"}
        ],
        "plugins": plugins,
        "revoked": revoked
    })
}

fn expires_later() -> u64 {
    time_now() + 3600
}

fn publication(signing: &SigningKey, catalog: &Value, mut files: Files) -> Files {
    files.insert(
        "/plugin-registry/catalog.json".to_owned(),
        signing.envelope(catalog),
    );
    files
}

fn ranked_package(version: &str) -> Value {
    json!({
        "schemaVersion": 1,
        "id": "bilimusic.bili",
        "version": version,
        "contribution": {"kind": "rankedList", "provider": "bilibili"}
    })
}

fn theme_package(id: &str, accent: &str) -> Value {
    json!({
        "schemaVersion": 1,
        "id": id,
        "version": "1.0.0",
        "contribution": {"kind": "theme", "tokens": {"accent": accent}}
    })
}

fn package_release(id: &str, package: &Value, files: &mut Files) -> Value {
    let bytes = serde_json::to_vec(package).unwrap();
    let sha256: String = digest::digest(&digest::SHA256, &bytes)
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let version = package["version"].as_str().unwrap();
    let release = json!({
        "version": version,
        "minAppVersion": "0.4.7",
        "platforms": ["macos", "android"],
        "permissions": [],
        "changelog": ["Initial version"],
        "sha256": sha256,
        "size": bytes.len()
    });
    files.insert(
        format!("/plugin-registry/packages/{id}/{version}/{sha256}.json"),
        bytes,
    );
    release
}

fn plugin(id: &str, category: &str, releases: Vec<Value>) -> Value {
    let (author, name) = id.split_once('.').unwrap();
    json!({
        "id": id,
        "name": name,
        "description": "A test plugin",
        "author": author,
        "category": category,
        "keywords": [],
        "releases": releases
    })
}

#[cfg(feature = "external-desktop-plugins")]
#[test]
fn optional_desktop_runtime_does_not_retire_mobile_declarations() {
    run(async {
        let signing = SigningKey::new();
        let mut files = Files::new();
        let id = "bilimusic.bili";
        let release = package_release(id, &ranked_package("1.0.0"), &mut files);
        let publication_data = catalog(
            1,
            expires_later(),
            vec![plugin(id, "hot-search", vec![release])],
            vec![],
        );
        let host = Host::start(publication(&signing, &publication_data, files)).await;
        let desktop_directory = TemporaryRegistry::new();
        let desktop =
            desktop_directory.client_for(Platform::Macos, &signing, vec![host.url.clone()]);
        let mobile_directory = TemporaryRegistry::new();
        let mobile = mobile_directory.client(&signing, vec![host.url.clone()]);
        desktop.refresh().await.unwrap();
        mobile.refresh().await.unwrap();
        assert!(matches!(
            desktop.install(id, Version::new(1, 0, 0)).await,
            Err(PluginError::Incompatible)
        ));
        assert!(
            mobile
                .install(id, Version::new(1, 0, 0))
                .await
                .unwrap()
                .installed[0]
                .compatible
        );
    });
}

#[test]
fn signed_catalog_and_package_fall_back_to_mirror_and_remain_available_offline() {
    run(async {
        let directory = TemporaryRegistry::new();
        let signing = SigningKey::new();
        let mut files = Files::new();
        let id = "bilimusic.bili";
        let release = package_release(id, &ranked_package("1.0.0"), &mut files);
        let package_path = files.keys().next().unwrap().clone();
        let catalog = catalog(
            1,
            expires_later(),
            vec![plugin(id, "hot-search", vec![release])],
            vec![],
        );
        let invalid_signature = SigningKey::new();
        let mut primary =
            Host::start(publication(&invalid_signature, &catalog, Files::new())).await;
        let mut mirror = Host::start(publication(&signing, &catalog, files)).await;
        let origins = vec![primary.url.clone(), mirror.url.clone()];
        let registry = directory.client(&signing, origins.clone());

        let catalog = registry.refresh().await.unwrap();
        assert!(matches!(catalog.status, Status::Online));
        assert_eq!(catalog.catalog.unwrap().revision, 1);
        let installed = registry.install(id, Version::new(1, 0, 0)).await.unwrap();
        assert_eq!(installed.installed[0].installed.package.id, id);
        assert!(installed.installed[0].installed.enabled);
        for source in [&primary, &mirror] {
            let requests = source.requests();
            assert_eq!(requests.len(), 3);
            assert!(requests.contains(&"/plugin-registry/catalog.json".to_owned()));
            assert!(requests.contains(&"/plugin-registry/catalog-v2.json".to_owned()));
            assert_eq!(requests.last(), Some(&package_path));
        }

        primary.stop().await;
        assert!(matches!(
            registry.refresh().await.unwrap().status,
            Status::Online
        ));
        mirror.stop().await;
        let reopened = directory.client(&signing, origins);
        let offline = reopened.refresh().await.unwrap();
        assert!(matches!(offline.status, Status::Cached));
        assert_eq!(offline.installed.len(), 1);
        assert!(offline.installed[0].trusted);
        fs::write(reopened.path.join("catalog.json"), b"invalid on disk").unwrap();
        assert!(!reopened.snapshot().await.installed[0].trusted);
        assert!(matches!(
            reopened.set_enabled(id, true).await,
            Err(PluginError::Unavailable)
        ));
        assert!(reopened.uninstall(id).await.unwrap().installed.is_empty());
    });
}

#[test]
fn downloads_must_match_declared_size_hash_and_manifest_identity() {
    run(async {
        let directory = TemporaryRegistry::new();
        let signing = SigningKey::new();
        let mut files = Files::new();
        let id = "bilimusic.bili";
        let release = package_release(id, &ranked_package("1.0.0"), &mut files);
        let path = files.keys().next().unwrap().clone();
        let mut incorrect_size = files.remove(&path).unwrap();
        incorrect_size.push(b' ');
        files.insert(path.clone(), incorrect_size.clone());
        incorrect_size.pop();
        incorrect_size[0] = b' ';
        let document = catalog(
            1,
            expires_later(),
            vec![plugin(id, "hot-search", vec![release.clone()])],
            vec![],
        );
        let primary = Host::start(publication(&signing, &document, files)).await;
        let mirror = Host::start(Files::from([(path, incorrect_size)])).await;
        let registry = directory.client(&signing, vec![primary.url.clone(), mirror.url.clone()]);
        registry.refresh().await.unwrap();
        assert!(matches!(
            registry.install(id, Version::new(1, 0, 0)).await,
            Err(PluginError::InvalidPackage)
        ));
        assert!(registry.snapshot().await.installed.is_empty());

        // A package with valid bytes and hash must still identify the requested plugin.
        let mut files = Files::new();
        let wrong_id = "demo.orange";
        let mismatched =
            package_release(wrong_id, &theme_package("demo.blue", "#df7726"), &mut files);
        let document = catalog(
            2,
            expires_later(),
            vec![
                plugin(id, "hot-search", vec![release]),
                plugin(wrong_id, "theme", vec![mismatched.clone()]),
            ],
            vec![],
        );
        primary.publish(publication(&signing, &document, files));
        registry.refresh().await.unwrap();
        assert!(matches!(
            registry.install(wrong_id, Version::new(1, 0, 0)).await,
            Err(PluginError::InvalidPackage)
        ));

        let invalid = plugin("demo../orange", "theme", vec![mismatched]);
        let document = catalog(3, expires_later(), vec![invalid], vec![]);
        primary.publish(publication(&signing, &document, Files::new()));
        assert_eq!(
            registry.refresh().await.unwrap().catalog.unwrap().revision,
            2
        );
    });
}

#[test]
fn catalog_rejects_expiry_conflicting_revisions_rollback_and_removed_revocations() {
    run(async {
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let id = "bilimusic.bili";
        let release = package_release(id, &ranked_package("1.0.0"), &mut files);
        let entries = vec![plugin(id, "hot-search", vec![release])];
        let expired = catalog(1, time_now().saturating_sub(1), entries.clone(), vec![]);
        let host = Host::start(publication(&signing, &expired, files.clone())).await;
        let registry = directory.client(&signing, vec![host.url.clone()]);
        assert!(matches!(
            registry.refresh().await.unwrap().status,
            Status::Unavailable
        ));
        fs::write(
            registry.path.join("catalog.json"),
            signing.envelope(&expired),
        )
        .unwrap();
        assert!(matches!(registry.snapshot().await.status, Status::Expired));
        assert!(matches!(
            registry.install(id, Version::new(1, 0, 0)).await,
            Err(PluginError::Expired)
        ));

        let active = catalog(2, expires_later(), entries.clone(), vec![]);
        host.publish(publication(&signing, &active, files.clone()));
        registry.refresh().await.unwrap();
        registry.install(id, Version::new(1, 0, 0)).await.unwrap();

        let mut conflicted_entries = entries.clone();
        conflicted_entries[0]["name"] = json!("Different metadata");
        let conflict = catalog(2, expires_later(), conflicted_entries, vec![]);
        host.publish(publication(&signing, &conflict, Files::new()));
        assert!(matches!(
            registry.refresh().await.unwrap().status,
            Status::Cached
        ));

        let revoked = catalog(
            3,
            expires_later(),
            entries.clone(),
            vec![json!({"id": id, "version": "1.0.0"})],
        );
        host.publish(publication(&signing, &revoked, files.clone()));
        assert!(registry.refresh().await.unwrap().installed[0].revoked);
        assert!(matches!(
            registry.set_enabled(id, true).await,
            Err(PluginError::Revoked)
        ));
        assert!(matches!(
            registry.install(id, Version::new(1, 0, 0)).await,
            Err(PluginError::Revoked)
        ));

        for invalid in [active, catalog(4, expires_later(), entries, vec![])] {
            host.publish(publication(&signing, &invalid, files.clone()));
            let retained = registry.refresh().await.unwrap();
            assert!(matches!(retained.status, Status::Cached));
            assert_eq!(retained.catalog.unwrap().revision, 3);
            assert!(retained.installed[0].revoked);
        }
    });
}

#[test]
fn update_preserves_disabled_state_and_failed_download_preserves_installed_version() {
    run(async {
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut previous_files = Files::new();
        let id = "bilimusic.bili";
        let release = package_release(id, &ranked_package("1.0.0"), &mut previous_files);
        let first = catalog(
            1,
            expires_later(),
            vec![plugin(id, "hot-search", vec![release.clone()])],
            vec![],
        );
        let mut updated_files = previous_files.clone();
        let update = package_release(id, &ranked_package("1.1.0"), &mut updated_files);
        let mut too_new = package_release(id, &ranked_package("2.0.0"), &mut updated_files);
        too_new["minAppVersion"] = json!("1.0.0");
        let second = catalog(
            2,
            expires_later(),
            vec![plugin(id, "hot-search", vec![too_new, update, release])],
            vec![],
        );
        let host = Host::start(publication(&signing, &first, previous_files)).await;
        let registry = directory.client(&signing, vec![host.url.clone()]);
        registry.refresh().await.unwrap();
        registry.install(id, Version::new(1, 0, 0)).await.unwrap();
        registry.set_enabled(id, false).await.unwrap();

        host.publish(publication(&signing, &second, Files::new()));
        registry.refresh().await.unwrap();
        assert!(matches!(
            registry.install(id, Version::new(2, 0, 0)).await,
            Err(PluginError::Incompatible)
        ));
        assert!(matches!(
            registry.install(id, Version::new(1, 1, 0)).await,
            Err(PluginError::InvalidPackage)
        ));
        let previous = registry.snapshot().await;
        assert_eq!(
            previous.installed[0].installed.package.version,
            Version::new(1, 0, 0)
        );
        assert!(!previous.installed[0].installed.enabled);

        host.publish(publication(&signing, &second, updated_files));
        let updated = registry.install(id, Version::new(1, 1, 0)).await.unwrap();
        assert_eq!(
            updated.installed[0].installed.package.version,
            Version::new(1, 1, 0)
        );
        assert!(!updated.installed[0].installed.enabled);
        assert!(matches!(
            registry.install(id, Version::new(1, 0, 0)).await,
            Err(PluginError::AlreadyInstalled)
        ));
    });
}

#[test]
fn only_one_theme_is_active_at_a_time() {
    run(async {
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let packages = [("demo.orange", "#df7726"), ("demo.blue", "#004488")];
        let entries = packages.map(|(id, color)| {
            let release = package_release(id, &theme_package(id, color), &mut files);
            plugin(id, "theme", vec![release])
        });
        let document = catalog(1, expires_later(), entries.into(), vec![]);
        let host = Host::start(publication(&signing, &document, files)).await;
        let registry = directory.client(&signing, vec![host.url.clone()]);
        registry.refresh().await.unwrap();
        registry
            .install(packages[0].0, Version::new(1, 0, 0))
            .await
            .unwrap();
        let active = registry
            .install(packages[1].0, Version::new(1, 0, 0))
            .await
            .unwrap();
        assert_eq!(active.installed.len(), 2);
        assert!(!active.installed[0].installed.enabled);
        assert!(active.installed[1].installed.enabled);
        let active = registry.set_enabled(packages[0].0, true).await.unwrap();
        assert!(active.installed[0].installed.enabled);
        assert!(!active.installed[1].installed.enabled);
    });
}

#[test]
fn a_revoked_release_can_be_replaced_with_a_compatible_older_release() {
    run(async {
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let id = "bilimusic.bili";
        let older = package_release(id, &ranked_package("1.0.0"), &mut files);
        let newer = package_release(id, &ranked_package("1.1.0"), &mut files);
        let entries = vec![plugin(id, "hot-search", vec![older, newer])];
        let initial = catalog(1, expires_later(), entries.clone(), vec![]);
        let host = Host::start(publication(&signing, &initial, files.clone())).await;
        let registry = directory.client(&signing, vec![host.url.clone()]);
        registry.refresh().await.unwrap();
        registry.install(id, Version::new(1, 1, 0)).await.unwrap();
        assert!(matches!(
            registry.install(id, Version::new(1, 0, 0)).await,
            Err(PluginError::AlreadyInstalled)
        ));

        let replacement = catalog(
            2,
            expires_later(),
            entries,
            vec![json!({"id": id, "version": "1.1.0"})],
        );
        host.publish(publication(&signing, &replacement, files));
        assert!(registry.refresh().await.unwrap().installed[0].revoked);
        let installed = registry.install(id, Version::new(1, 0, 0)).await.unwrap();
        assert!(installed.installed[0].trusted);
        assert!(!installed.installed[0].revoked);
        assert!(!installed.installed[0].installed.enabled);
        assert_eq!(
            installed.installed[0].installed.package.version,
            Version::new(1, 0, 0)
        );
    });
}

#[test]
fn uninstalling_without_keeping_private_data_purges_blob_storage() {
    run(async {
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let blob_root = directory.0.join("plugin-blobs");
        let storage = blob::BlobStorage::at(&blob_root);
        let registry = directory
            .client(&signing, vec![])
            .with_private_blobs(storage.clone());
        registry
            .uninstall_with_data("demo.plugin", false)
            .await
            .unwrap();
        assert!(!blob_root.exists());
        storage.initialize().unwrap();
        let sample = |key: &'static str, bytes: &'static [u8]| blob::BlobWrite {
            key,
            bytes,
            content_type: None,
            expected: None,
            cache: false,
        };
        storage
            .put("demo.plugin", None, None, sample("kept", b"one"))
            .unwrap();
        storage
            .put("other.plugin", None, None, sample("kept", b"two"))
            .unwrap();

        let held = storage.open_read("demo.plugin", "kept").unwrap().unwrap();
        let other = storage.open_read("other.plugin", "kept").unwrap().unwrap();
        // Keeping private data leaves Blob objects in place for a reinstall.
        registry
            .uninstall_with_data("demo.plugin", true)
            .await
            .unwrap();
        assert!(
            storage
                .get("demo.plugin", "kept", 0, None)
                .unwrap()
                .is_some()
        );

        assert_eq!(
            storage
                .read_lease("demo.plugin", &held.id, 0, None)
                .unwrap(),
            b"one"
        );
        // Clearing private data removes only that plugin's Blob objects.
        registry
            .uninstall_with_data("demo.plugin", false)
            .await
            .unwrap();
        assert!(
            storage
                .get("demo.plugin", "kept", 0, None)
                .unwrap()
                .is_none()
        );
        assert!(
            storage
                .get("other.plugin", "kept", 0, None)
                .unwrap()
                .is_some()
        );
        assert!(!blob_root.join("data").join("demo.plugin").exists());
        assert!(matches!(
            storage.read_lease("demo.plugin", &held.id, 0, None),
            Err(blob::BlobError::NotFound)
        ));
        assert_eq!(
            storage
                .read_lease("other.plugin", &other.id, 0, None)
                .unwrap(),
            b"two"
        );
    });
}
