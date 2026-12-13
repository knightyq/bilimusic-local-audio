use super::*;
use std::io::Cursor;

pub(super) const ID: &str = "demo.chapter-editor";

pub(super) fn desktop_version(
    version: &str,
    permissions: Value,
    script: &str,
    files: &mut Files,
) -> Value {
    executable_version(
        version,
        permissions,
        script,
        json!(["macos", "windows"]),
        files,
    )
}

pub(super) fn executable_version(
    version: &str,
    permissions: Value,
    script: &str,
    platforms: Value,
    files: &mut Files,
) -> Value {
    named_executable(
        ID,
        version,
        permissions,
        script,
        platforms,
        json!([]),
        files,
    )
}

fn named_executable(
    id: &str,
    version: &str,
    permissions: Value,
    script: &str,
    platforms: Value,
    dependencies: Value,
    files: &mut Files,
) -> Value {
    let mut description = json!({
        "format": "bmplugin/1", "version": version, "hostApiVersion": if dependencies == json!([]) {1} else {2},
        "minAppVersion": "0.4.7", "platforms": platforms, "permissions": permissions,
    });
    if dependencies != json!([]) {
        description["dependencies"] = dependencies;
    }
    let mut manifest = description.clone();
    manifest["id"] = json!(id);
    manifest["entry"] = json!("code/main.js");
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    writer.start_file("manifest.json", options).unwrap();
    writer
        .write_all(&serde_json::to_vec(&manifest).unwrap())
        .unwrap();
    writer.start_file("code/main.js", options).unwrap();
    writer.write_all(script.as_bytes()).unwrap();
    let bytes = writer.finish().unwrap().into_inner();
    let mut release = description;
    let hash = super::schema::sha256(&bytes);
    release["size"] = json!(bytes.len());
    release["sha256"] = json!(hash);
    release["changelog"] = json!(["Test release"]);
    files.insert(
        format!("/plugin-registry/packages/{id}/{version}/{hash}.bmplugin"),
        bytes,
    );
    release
}

pub(super) fn with_desktop_catalog(
    signing: &SigningKey,
    revision: u64,
    releases: Vec<Value>,
    revoked: Vec<Value>,
    mut files: Files,
) -> Files {
    let mut catalog = catalog(
        revision,
        expires_later(),
        vec![plugin(ID, "tool", releases)],
        revoked,
    );
    catalog["schemaVersion"] = json!(3);
    catalog["signingEpoch"] = json!(0);
    files.insert(
        "/plugin-registry/catalog-v3.json".to_owned(),
        signing.envelope(&catalog),
    );
    files
}

#[test]
fn runtime_without_v4_root_rejects_verified_v3_cache_and_mirror() {
    run(async {
        let key = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let host = Host::start(with_desktop_catalog(&key, 1, vec![release], vec![], files)).await;
        let mut registry = directory.client_for(Platform::Macos, &key, vec![host.url.clone()]);
        registry.desktop_key = Some(key.public_key());
        assert!(registry.refresh().await.unwrap().desktop_catalog.is_some());
        let requests = host.requests().len();

        registry.require_v4(None);
        assert!(registry.cached_desktop_catalog().is_none());
        let snapshot = registry.refresh().await.unwrap();
        assert!(matches!(snapshot.status, Status::Unconfigured));
        assert!(!snapshot.executable_host);
        assert!(snapshot.desktop_catalog.is_none());
        assert_eq!(host.requests().len(), requests);
        assert!(
            registry
                .install_executable(ID, Version::new(1, 0, 0), vec![])
                .await
                .is_err()
        );
    });
}

#[test]
fn desktop_publisher_pin_is_independent_of_legacy_signatures_and_recovery() {
    run(async {
        let legacy_key = SigningKey::new();
        let desktop_key = SigningKey::new();
        let recovery_key = SigningKey::new();
        let recovered_key = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut packages = Files::new();
        let legacy_release =
            package_release("bilimusic.bili", &ranked_package("1.0.0"), &mut packages);
        let mut legacy = catalog(
            5,
            expires_later(),
            vec![plugin("bilimusic.bili", "hot-search", vec![legacy_release])],
            vec![],
        );
        let desktop_release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut packages,
        );
        let mut files = publication(&legacy_key, &legacy, packages.clone());
        let mut wrong_current = legacy.clone();
        wrong_current["schemaVersion"] = json!(2);
        wrong_current["signingEpoch"] = json!(0);
        wrong_current["revision"] = json!(6);
        wrong_current["plugins"] = json!([{"hostApiVersion": 1, "entry": legacy["plugins"][0]}]);
        files.insert(
            "/plugin-registry/catalog-v2.json".into(),
            desktop_key.envelope(&wrong_current),
        );
        let host = Host::start(with_desktop_catalog(
            &legacy_key,
            9,
            vec![desktop_release.clone()],
            vec![],
            files.clone(),
        ))
        .await;
        let mut registry =
            directory.client_for(Platform::Macos, &legacy_key, vec![host.url.clone()]);
        registry.desktop_key = Some(desktop_key.public_key());
        registry.recovery_key = Some(recovery_key.public_key());

        let snapshot = registry.refresh().await.unwrap();
        assert_eq!(snapshot.catalog.unwrap().revision, 5);
        assert!(snapshot.desktop_catalog.is_none());

        host.publish(with_desktop_catalog(
            &desktop_key,
            2,
            vec![desktop_release.clone()],
            vec![],
            files.clone(),
        ));
        let snapshot = registry.refresh().await.unwrap();
        assert_eq!(snapshot.catalog.unwrap().revision, 5);
        assert_eq!(snapshot.desktop_catalog.unwrap().revision, 2);
        registry
            .install_executable(ID, Version::new(1, 0, 0), vec![])
            .await
            .unwrap();

        let mut wrong_desktop = catalog(
            3,
            expires_later(),
            vec![plugin(ID, "tool", vec![desktop_release])],
            vec![],
        );
        wrong_desktop["schemaVersion"] = json!(3);
        wrong_desktop["signingEpoch"] = json!(1);
        files.insert(
            "/plugin-registry/catalog-v3.json".into(),
            recovered_key.envelope(&wrong_desktop),
        );
        files.insert(
            "/plugin-registry/trust.json".into(),
            recovery_key.envelope(&json!({
                "schemaVersion": 1, "epoch": 1,
                "publicKey": STANDARD.encode(recovered_key.public_key())
            })),
        );
        legacy["schemaVersion"] = json!(2);
        legacy["signingEpoch"] = json!(1);
        legacy["revision"] = json!(1);
        legacy["plugins"] = json!([{"hostApiVersion": 1, "entry": legacy["plugins"][0]}]);
        files.insert(
            "/plugin-registry/catalog-v2.json".into(),
            recovered_key.envelope(&legacy),
        );
        host.publish(files);
        let snapshot = registry.refresh().await.unwrap();
        assert_eq!(snapshot.catalog.unwrap().revision, 1);
        assert_eq!(snapshot.desktop_catalog.unwrap().revision, 2);
        assert!(registry.active_executable(ID).await.is_some());
    });
}

#[test]
fn desktop_publisher_pin_keeps_the_earlier_revision_and_revocations() {
    run(async {
        let legacy_key = SigningKey::new();
        let desktop_key = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut packages = Files::new();
        let release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut packages,
        );
        let revoked = vec![json!({"id": ID, "version": "1.0.0"})];
        let host = Host::start(with_desktop_catalog(
            &legacy_key,
            5,
            vec![release.clone()],
            revoked.clone(),
            packages.clone(),
        ))
        .await;
        let legacy_client =
            directory.client_for(Platform::Macos, &legacy_key, vec![host.url.clone()]);
        let snapshot = legacy_client.refresh().await.unwrap();
        assert_eq!(snapshot.desktop_catalog.unwrap().revision, 5);

        let mut pinned_client =
            directory.client_for(Platform::Macos, &legacy_key, vec![host.url.clone()]);
        pinned_client.desktop_key = Some(desktop_key.public_key());
        assert!(pinned_client.snapshot().await.desktop_catalog.is_none());
        for (revision, revocations) in [(4, revoked.clone()), (6, vec![])] {
            host.publish(with_desktop_catalog(
                &desktop_key,
                revision,
                vec![release.clone()],
                revocations,
                packages.clone(),
            ));
            let snapshot = pinned_client.refresh().await.unwrap();
            assert!(snapshot.desktop_catalog.is_none());
        }
        host.publish(with_desktop_catalog(
            &desktop_key,
            6,
            vec![release],
            revoked,
            packages,
        ));
        let snapshot = pinned_client.refresh().await.unwrap();
        assert_eq!(snapshot.desktop_catalog.unwrap().revision, 6);
        assert!(matches!(snapshot.status, Status::Online));
        assert!(snapshot.catalog.is_none());
        assert!(matches!(
            pinned_client
                .install_executable(ID, Version::new(1, 0, 0), vec![])
                .await,
            Err(PluginError::Revoked)
        ));

        // The pinned key alone can refresh the desktop stream.
        pinned_client.refresh().await.unwrap();
        let mut desktop_only =
            directory.client_for(Platform::Macos, &legacy_key, vec![host.url.clone()]);
        desktop_only.key = None;
        desktop_only.desktop_key = Some(desktop_key.public_key());
        let snapshot = desktop_only.refresh().await.unwrap();
        assert_eq!(snapshot.desktop_catalog.unwrap().revision, 6);
        assert!(matches!(snapshot.status, Status::Online));
    });
}

#[test]
fn signed_desktop_activation_grants_update_and_rollback_are_local() {
    run(async {
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let one = Version::new(1, 0, 0);
        let two = Version::new(2, 0, 0);
        let v1 = desktop_version(
            "1.0.0",
            json!([{"name": "chapters.read"}]),
            "export function activate() {return 1}",
            &mut files,
        );
        let v2 = desktop_version(
            "2.0.0",
            json!([{"name": "chapters.read"}, {"name": "clipboard.read", "platforms": ["windows"]}, {"name": "chapters.write"}]),
            "export function activate() {return 2}",
            &mut files,
        );
        let host = Host::start(with_desktop_catalog(
            &signing,
            1,
            vec![v2.clone(), v1.clone()],
            vec![],
            files.clone(),
        ))
        .await;
        let registry = directory.client_for(Platform::Macos, &signing, vec![host.url.clone()]);

        registry.refresh().await.unwrap();
        assert!(matches!(
            registry.install_executable(ID, one.clone(), vec![]).await,
            Err(PluginError::PermissionRequired)
        ));
        registry
            .install_executable(
                ID,
                one.clone(),
                vec![Grant {
                    name: "chapters.read".into(),
                    scope: None,
                }],
            )
            .await
            .unwrap();
        assert_eq!(registry.active_executables().await[0].manifest.version, one);
        assert!(matches!(
            registry.install_executable(ID, two.clone(), vec![]).await,
            Err(PluginError::PermissionRequired)
        ));
        assert_eq!(registry.active_executables().await[0].manifest.version, one);

        registry
            .install_executable(
                ID,
                two.clone(),
                vec![Grant {
                    name: "chapters.write".into(),
                    scope: None,
                }],
            )
            .await
            .unwrap();
        let active = registry.active_executables().await;
        assert_eq!(active[0].manifest.version, two);
        assert_eq!(
            active[0].asset("code/main.js").unwrap(),
            b"export function activate() {return 2}"
        );
        assert!(
            !active[0]
                .grants
                .iter()
                .any(|permission| permission.name == "clipboard.read")
        );
        assert!(registry.snapshot().await.installed.is_empty());

        let linux = PluginRegistry::with_sources(
            directory.0.clone(),
            Version::new(0, 4, 7),
            Platform::Linux,
            Some(signing.public_key()),
            vec![],
        );
        assert!(linux.active_executables().await.is_empty());
        registry.rollback_executable(ID).await.unwrap();
        assert_eq!(registry.active_executables().await[0].manifest.version, one);
        assert!(matches!(
            registry.rollback_executable(ID).await,
            Err(PluginError::PermissionRequired)
        ));
        // Reinstall the same release after rollback. Neither the discarded
        // permission nor an asset with the same name may survive the switch.
        assert!(matches!(
            registry.install_executable(ID, two.clone(), vec![]).await,
            Err(PluginError::PermissionRequired)
        ));
        registry
            .install_executable(
                ID,
                two.clone(),
                vec![Grant {
                    name: "chapters.write".into(),
                    scope: None,
                }],
            )
            .await
            .unwrap();
        let reopened = directory.client_for(Platform::Macos, &signing, vec![]);
        let installed = reopened.active_executable(ID).await.unwrap();
        assert_eq!(installed.manifest.version, two);
        assert_eq!(
            installed.asset("code/main.js").unwrap(),
            b"export function activate() {return 2}"
        );
        registry.rollback_executable(ID).await.unwrap();
        let rolled_back = registry.active_executable(ID).await.unwrap();
        assert_eq!(rolled_back.manifest.version, one);
        assert_eq!(
            rolled_back.asset("code/main.js").unwrap(),
            b"export function activate() {return 1}"
        );
        registry
            .revoke_executable_permission(ID, "chapters.read")
            .await
            .unwrap();
        assert!(registry.active_executables().await.is_empty());
        registry
            .grant_executable_permission(
                ID,
                Grant {
                    name: "chapters.read".into(),
                    scope: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(registry.active_executables().await.len(), 1);

        host.publish(with_desktop_catalog(
            &signing,
            2,
            vec![v2, v1],
            vec![json!({"id": ID, "version": "1.0.0"})],
            files,
        ));
        registry.refresh().await.unwrap();
        assert!(registry.active_executables().await.is_empty());
        assert!(matches!(
            registry.set_enabled(ID, true).await,
            Err(PluginError::Revoked)
        ));
    });
}

#[test]
fn signed_executable_is_rechecked_on_reopen() {
    run(async {
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let digest = release["sha256"].as_str().unwrap().to_owned();
        let host = Host::start(with_desktop_catalog(
            &signing,
            1,
            vec![release],
            vec![],
            files,
        ))
        .await;
        let registry = directory.client_for(Platform::Macos, &signing, vec![host.url.clone()]);
        registry.refresh().await.unwrap();
        registry
            .install_executable(ID, Version::new(1, 0, 0), vec![])
            .await
            .unwrap();
        let first = registry.active_executable(ID).await.unwrap();
        assert!(first.shares_assets(&registry.active_executable(ID).await.unwrap()));
        registry.clear_verified_packages();
        assert!(!first.shares_assets(&registry.active_executable(ID).await.unwrap()));
        assert!(!registry.page_acceleration(Some(false)).unwrap());
        let cold = registry.active_executable(ID).await.unwrap();
        assert!(!cold.shares_assets(&registry.active_executable(ID).await.unwrap()));
        let another = directory.client_for(Platform::Macos, &signing, vec![host.url.clone()]);
        assert!(!another.page_acceleration(None).unwrap());
        assert!(registry.page_acceleration(Some(true)).unwrap());
        assert_eq!(registry.active_executables().await.len(), 1);
        let file = directory
            .0
            .join("desktop-packages")
            .join(format!("{digest}.bmplugin"));
        let mut bytes = fs::read(&file).unwrap();
        bytes[0] ^= 1;
        fs::write(file, bytes).unwrap();
        assert!(registry.active_executables().await.is_empty());
        let reopened = directory.client_for(Platform::Macos, &signing, vec![host.url.clone()]);
        assert!(!serde_json::to_value(reopened.snapshot().await).unwrap()["desktopInstalled"][0]["trusted"].as_bool().unwrap());
        reopened
            .install_executable(ID, Version::new(1, 0, 0), vec![])
            .await
            .unwrap();
        assert_eq!(reopened.active_executables().await.len(), 1);
        reopened.uninstall(ID).await.unwrap();
        assert!(reopened.active_executables().await.is_empty());
    });
}

#[test]
fn desktop_key_rotation_preserves_revocations_after_a_restart() {
    run(async {
        let first = SigningKey::new();
        let recovered = SigningKey::new();
        let root = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let one = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let two = desktop_version(
            "2.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let newest = Version::new(2, 0, 0);
        let revoked = vec![json!({"id": ID, "version": "1.0.0"})];
        let host = Host::start(with_desktop_catalog(
            &first,
            1,
            vec![two.clone(), one.clone()],
            revoked.clone(),
            files.clone(),
        ))
        .await;
        let mut registry = directory.client_for(Platform::Macos, &first, vec![host.url.clone()]);
        registry.recovery_key = Some(root.public_key());
        registry.refresh().await.unwrap();
        registry
            .install_executable(ID, newest.clone(), vec![])
            .await
            .unwrap();

        let trust = root.envelope(&json!({"schemaVersion": 1, "epoch": 1, "publicKey": STANDARD.encode(recovered.public_key())}));
        files.insert("/plugin-registry/trust.json".into(), trust);
        host.publish(files.clone());
        registry.refresh().await.unwrap();
        assert!(registry.active_executables().await.is_empty());
        drop(registry);

        let mut reopened = directory.client_for(Platform::Macos, &first, vec![host.url.clone()]);
        reopened.recovery_key = Some(root.public_key());
        let rotated = |revocations| {
            let mut next = files.clone();
            let mut body = catalog(
                2,
                expires_later(),
                vec![plugin(ID, "tool", vec![two.clone(), one.clone()])],
                revocations,
            );
            body["schemaVersion"] = json!(3);
            body["signingEpoch"] = json!(1);
            next.insert(
                "/plugin-registry/catalog-v3.json".into(),
                recovered.envelope(&body),
            );
            next
        };
        host.publish(rotated(vec![]));
        reopened.refresh().await.unwrap();
        assert!(reopened.active_executables().await.is_empty());
        host.publish(rotated(revoked));
        reopened.refresh().await.unwrap();
        assert_eq!(
            reopened.active_executables().await[0].manifest.version,
            newest
        );
        assert!(matches!(
            reopened
                .install_executable(ID, Version::new(1, 0, 0), vec![])
                .await,
            Err(PluginError::Revoked)
        ));
    });
}

fn value_patch(key: &str, value: Value) -> super::super::StoragePatch {
    super::super::StoragePatch {
        set: [(key.to_owned(), value)].into(),
        ..Default::default()
    }
}

async fn read_value(
    registry: &PluginRegistry,
    plugin: &super::super::ExecutablePlugin,
    key: &str,
) -> Option<Value> {
    registry
        .access_private(
            ID,
            &plugin.digest,
            &plugin.grants,
            || Ok(()),
            |storage| {
                Ok(storage
                    .get("device", &[key.to_owned()])?
                    .into_iter()
                    .next()
                    .map(|entry| entry.row.value))
            },
        )
        .await
        .unwrap()
}

#[test]
fn candidate_failure_retries_concurrent_storage_and_preserves_rollback_snapshot() {
    run(async {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let v1 = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let v2 = desktop_version(
            "2.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let host = Host::start(with_desktop_catalog(
            &signing,
            1,
            vec![v2, v1],
            vec![],
            files,
        ))
        .await;
        let registry = directory.client_for(Platform::Macos, &signing, vec![host.url.clone()]);
        registry.refresh().await.unwrap();
        let old_version = Version::new(1, 0, 0);
        let new_version = Version::new(2, 0, 0);
        registry
            .install_executable(ID, old_version.clone(), vec![])
            .await
            .unwrap();
        let old = registry.active_executable(ID).await.unwrap();
        registry
            .access_private(
                ID,
                &old.digest,
                &old.grants,
                || Ok(()),
                |storage| storage.apply("device", value_patch("count", json!(1))),
            )
            .await
            .unwrap();

        let failed = registry
            .install_executable_prepared(
                ID,
                new_version.clone(),
                vec![],
                Default::default(),
                |_, _, mut storage| async move {
                    storage.apply("device", value_patch("count", json!(99)))?;
                    Err(PluginError::Preparation)
                },
                || Ok(()),
            )
            .await;
        assert!(matches!(failed, Err(PluginError::Preparation)));
        let reopened = directory.client_for(Platform::Macos, &signing, vec![host.url.clone()]);
        assert_eq!(
            reopened
                .active_executable(ID)
                .await
                .unwrap()
                .manifest
                .version,
            old_version
        );
        assert_eq!(read_value(&reopened, &old, "count").await, Some(json!(1)));

        let attempts = AtomicUsize::new(0);
        let retry = |_: super::super::ExecutablePlugin,
                     previous: Option<Version>,
                     mut storage: super::super::PrivateStorage| {
            let attempts = &attempts;
            let old = &old;
            let registry = &registry;
            let old_version = &old_version;
            async move {
                assert_eq!(previous.as_ref(), Some(old_version));
                if attempts.fetch_add(1, Ordering::Relaxed) == 0 {
                    registry
                        .access_private(
                            ID,
                            &old.digest,
                            &old.grants,
                            || Ok(()),
                            |live| live.apply("device", value_patch("count", json!(7))),
                        )
                        .await?;
                }
                let old = storage.get("device", &["count".into()])?;
                let value = old[0].row.value.as_u64().unwrap();
                storage.apply("device", value_patch("count", json!(value * 10)))?;
                Ok(storage)
            }
        };
        registry
            .install_executable_prepared(
                ID,
                new_version.clone(),
                vec![],
                Default::default(),
                retry,
                || Ok(()),
            )
            .await
            .unwrap();
        assert_eq!(attempts.load(Ordering::Relaxed), 2);
        assert!(matches!(
            registry
                .access_private(
                    ID,
                    &old.digest,
                    &old.grants,
                    || Ok(()),
                    |storage| { storage.apply("device", value_patch("count", json!(999))) }
                )
                .await,
            Err(PluginError::StaleContext)
        ));
        let activated = registry.active_executable(ID).await.unwrap();
        assert_eq!(activated.manifest.version, new_version);
        assert_eq!(
            read_value(&registry, &activated, "count").await,
            Some(json!(70))
        );

        assert!(
            registry
                .recover_executable(ID, &activated.digest, &activated.grants, || None::<()>)
                .await
                .is_none()
        );
        assert_eq!(
            registry
                .active_executable(ID)
                .await
                .unwrap()
                .manifest
                .version,
            new_version
        );
        let restored = registry
            .recover_executable(ID, &activated.digest, &activated.grants, || Some(()))
            .await
            .unwrap();
        assert_eq!(restored.manifest.version, old_version);
        let reopened = directory.client_for(Platform::Macos, &signing, vec![]);
        assert_eq!(
            read_value(&reopened, &restored, "count").await,
            Some(json!(7))
        );
        assert!(
            reopened
                .recover_executable(ID, &restored.digest, &restored.grants, || Some(()))
                .await
                .is_none()
        );
    });
}

#[test]
fn legacy_storage_import_restarts_and_uninstall_can_retain_or_remove_private_data() {
    run(async {
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let release = desktop_version(
            "1.0.0",
            json!([]),
            "export function activate() {}",
            &mut files,
        );
        let host = Host::start(with_desktop_catalog(
            &signing,
            1,
            vec![release],
            vec![],
            files,
        ))
        .await;
        let registry = directory.client_for(Platform::Macos, &signing, vec![host.url.clone()]);
        registry.refresh().await.unwrap();
        let version = Version::new(1, 0, 0);
        let legacy = serde_json::from_value(
            json!({"device":{"format":{"value":"old","revision":"legacy-id"}}}),
        )
        .unwrap();
        registry
            .install_executable_prepared(
                ID,
                version.clone(),
                vec![],
                legacy,
                |_, _, storage| async move {
                    assert_eq!(
                        storage.get("device", &["format".into()])?[0].row.value,
                        json!("old")
                    );
                    Ok(storage)
                },
                || Ok(()),
            )
            .await
            .unwrap();
        let old = registry.active_executable(ID).await.unwrap();
        assert_eq!(
            read_value(&registry, &old, "format").await,
            Some(json!("old"))
        );
        registry.uninstall_with_data(ID, true).await.unwrap();
        assert!(registry.active_executable(ID).await.is_none());
        registry
            .install_executable_prepared(
                ID,
                version.clone(),
                vec![],
                Default::default(),
                |_, previous, storage| async move {
                    assert_eq!(previous, Some(Version::new(1, 0, 0)));
                    Ok(storage)
                },
                || Ok(()),
            )
            .await
            .unwrap();
        let restored = registry.active_executable(ID).await.unwrap();
        assert_eq!(
            read_value(&registry, &restored, "format").await,
            Some(json!("old"))
        );
        registry.uninstall_with_data(ID, false).await.unwrap();
        registry
            .install_executable_prepared(
                ID,
                version,
                vec![],
                Default::default(),
                |_, previous, storage| async move {
                    assert_eq!(previous, None);
                    Ok(storage)
                },
                || Ok(()),
            )
            .await
            .unwrap();
        let fresh = registry.active_executable(ID).await.unwrap();
        assert_eq!(read_value(&registry, &fresh, "format").await, None);
    });
}

#[test]
fn install_plan_checks_constraints_optional_choices_and_commits_all_or_none() {
    run(async {
        const BASE: &str = "demo.library";
        const EXTRA: &str = "demo.extra";
        const CYCLE: &str = "demo.cycle";
        const CONFLICT: &str = "demo.conflict";
        let signing = SigningKey::new();
        let directory = TemporaryRegistry::new();
        let mut files = Files::new();
        let mut fixture = |id, version, permissions, dependencies| {
            named_executable(
                id,
                version,
                permissions,
                "export function activate() {}",
                json!(["macos"]),
                dependencies,
                &mut files,
            )
        };
        let root = fixture(
            ID,
            "1.0.0",
            json!([]),
            json!([
                {"id":BASE,"range":"^1.0.0"}, {"id":EXTRA,"range":"^1.0.0","optional":true}
            ]),
        );
        let expanded = fixture(
            ID,
            "1.1.0",
            json!([{"name":"chapters.read"}]),
            json!([{"id":BASE,"range":"^1.0.0"}]),
        );
        let base = fixture(BASE, "1.0.0", json!([]), json!([]));
        let newest_base = fixture(BASE, "1.1.0", json!([]), json!([]));
        let incompatible_base = fixture(BASE, "2.0.0", json!([]), json!([]));
        let extra = fixture(EXTRA, "1.0.0", json!([]), json!([]));
        let cycle = fixture(
            CYCLE,
            "1.0.0",
            json!([]),
            json!([{"id":CONFLICT,"range":"^2"}]),
        );
        let conflict = fixture(
            CONFLICT,
            "2.0.0",
            json!([]),
            json!([{"id":CYCLE,"range":"^1"}]),
        );
        let bad_range = fixture(EXTRA, "2.0.0", json!([]), json!([{"id":BASE,"range":"^3"}]));
        let mut snapshot = catalog(
            1,
            expires_later(),
            vec![
                plugin(ID, "tool", vec![expanded, root]),
                plugin(BASE, "tool", vec![incompatible_base, newest_base, base]),
                plugin(EXTRA, "tool", vec![bad_range, extra]),
                plugin(CYCLE, "tool", vec![cycle]),
                plugin(CONFLICT, "tool", vec![conflict]),
            ],
            vec![],
        );
        snapshot["schemaVersion"] = json!(3);
        snapshot["signingEpoch"] = json!(0);
        files.insert(
            "/plugin-registry/catalog-v3.json".into(),
            signing.envelope(&snapshot),
        );
        let origin = Host::start(files).await;
        let registry = directory.client_for(Platform::Macos, &signing, vec![origin.url.clone()]);
        registry.refresh().await.unwrap();
        let one = Version::new(1, 0, 0);
        let omitted = [EXTRA.to_owned()].into();
        let none = Default::default();

        let cycle = registry
            .preview_install_plan(CYCLE, &one, &none, "first", || Ok(()))
            .await;
        assert!(
            matches!(cycle, Err(PluginError::DependencyConflict(path)) if path.contains(CYCLE) && path.contains(CONFLICT))
        );
        assert!(matches!(
            registry.preview_install_plan(EXTRA, &Version::new(2, 0, 0), &none, "first", || Ok(())).await,
            Err(PluginError::DependencyConflict(path)) if path.contains(BASE) && path.contains("^3")
        ));
        assert!(matches!(
            registry.install_executable(ID, one.clone(), vec![]).await,
            Err(PluginError::DependencyPlanRequired)
        ));
        let all = registry
            .preview_install_plan(ID, &one, &none, "first", || Ok(()))
            .await
            .unwrap();
        assert_eq!(all.packages.len(), 3);
        assert!(
            all.packages
                .iter()
                .any(|item| item.id == EXTRA && !item.required)
        );
        let selected = registry
            .preview_install_plan(ID, &one, &omitted, "first", || Ok(()))
            .await
            .unwrap();
        assert_eq!(selected.packages.len(), 2);
        assert!(
            selected.packages.iter().any(|item| item.id == BASE
                && item.required
                && item.version == Version::new(1, 1, 0))
        );

        let consent = || crate::infrastructure::plugins::PlanConsent {
            id: selected.id.clone(),
            target: ID.to_owned(),
            version: one.clone(),
            omitted: omitted.clone(),
            grants: Default::default(),
        };
        let unchanged = |_, _, storage| async move { Ok(storage) };
        let reject_base = |package: ExecutablePlugin, _, storage| async move {
            if package.manifest.id == BASE {
                Err(PluginError::Preparation)
            } else {
                Ok(storage)
            }
        };
        let fail = registry
            .apply_install_plan(consent(), "first", reject_base, || Ok(()))
            .await;
        assert!(matches!(fail, Err(PluginError::Preparation)));
        assert!(registry.active_executables().await.is_empty());
        let interrupted = registry
            .apply_install_plan(consent(), "first", unchanged, || {
                use std::sync::atomic::{AtomicUsize, Ordering};
                static CHECKS: AtomicUsize = AtomicUsize::new(0);
                if CHECKS.fetch_add(1, Ordering::Relaxed) == 0 {
                    Ok(())
                } else {
                    Err(PluginError::StaleContext)
                }
            })
            .await;
        assert!(matches!(interrupted, Err(PluginError::StaleContext)));
        assert!(registry.active_executables().await.is_empty());
        assert!(matches!(
            registry
                .apply_install_plan(consent(), "other account", unchanged, || Ok(()))
                .await,
            Err(PluginError::StaleContext)
        ));

        registry
            .apply_install_plan(consent(), "first", unchanged, || Ok(()))
            .await
            .unwrap();
        assert!(registry.active_executable(ID).await.is_some());
        assert!(registry.active_executable(BASE).await.is_some());
        assert!(registry.active_executable(EXTRA).await.is_none());
        assert!(matches!(
            registry.set_enabled(BASE, false).await,
            Err(PluginError::DependencyInUse(_))
        ));
        assert!(matches!(
            registry.uninstall(BASE).await,
            Err(PluginError::DependencyInUse(_))
        ));
        assert!(matches!(
            registry
                .install_executable(BASE, Version::new(2, 0, 0), vec![])
                .await,
            Err(PluginError::DependencyInUse(_))
        ));

        let version = Version::new(1, 1, 0);
        let upgrade = registry
            .preview_install_plan(ID, &version, &none, "first", || Ok(()))
            .await
            .unwrap();
        assert!(
            upgrade
                .packages
                .iter()
                .any(|item| item.id == BASE && item.already_active)
        );
        assert!(
            upgrade.packages[0]
                .permissions
                .iter()
                .any(|permission| permission.name == "chapters.read")
        );
        let upgrade = |grants| crate::infrastructure::plugins::PlanConsent {
            id: upgrade.id.clone(),
            target: ID.to_owned(),
            version: version.clone(),
            omitted: Default::default(),
            grants,
        };
        assert!(matches!(
            registry
                .apply_install_plan(upgrade(Default::default()), "first", unchanged, || Ok(()))
                .await,
            Err(PluginError::PermissionRequired)
        ));
        registry
            .apply_install_plan(
                upgrade(
                    [(
                        ID.to_owned(),
                        vec![Grant {
                            name: "chapters.read".into(),
                            scope: None,
                        }],
                    )]
                    .into(),
                ),
                "first",
                unchanged,
                || Ok(()),
            )
            .await
            .unwrap();
        assert_eq!(
            registry
                .active_executable(ID)
                .await
                .unwrap()
                .manifest
                .version,
            version
        );
    });
}
