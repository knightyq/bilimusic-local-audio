use serde::{Deserialize, Serialize};
#[cfg(any(all(desktop, not(target_env = "ohos")), target_os = "android", test))]
use std::cmp::Ordering;
use std::{collections::HashSet, time::Duration};
pub const DOWNLOAD_PAGE: &str = "https://bilimusic.cn/#download";
pub const RELEASE_NOTES_PAGE: &str = "https://bilimusic.cn/#changelog";
const UPDATE_API: &str = "https://bilimusic.cn/api/v1/updates/";
pub(super) mod fix_releases;

pub fn is_fix_edition(identifier: &str) -> bool {
    identifier == "app.bilimusic.fix"
}

pub fn download_page(identifier: &str) -> &'static str {
    if is_fix_edition(identifier) {
        fix_releases::RELEASES_PAGE
    } else {
        DOWNLOAD_PAGE
    }
}

pub fn release_notes_page(identifier: &str) -> &'static str {
    if is_fix_edition(identifier) {
        fix_releases::RELEASES_PAGE
    } else {
        RELEASE_NOTES_PAGE
    }
}

pub fn endpoint(platform: Option<&str>, kind: &str) -> String {
    format!(
        "https://bilimusic.cn/api/v1/{kind}?platform={}&version={}&build={}",
        platform.unwrap_or("unknown"),
        env!("CARGO_PKG_VERSION"),
        current_build()
    )
}
const MAX_MANIFEST_BYTES: usize = 128 * 1024;
pub const MAX_PACKAGE_BYTES: u64 = 256 * 1024 * 1024;
#[derive(Deserialize)]
struct Manifest {
    version: String,
    platforms: Vec<Platform>,
    #[serde(default, rename = "updateNotes")]
    update_notes: serde_json::Value,
}
#[derive(Deserialize)]
struct Platform {
    id: String,
    status: String,
    version: Option<String>,
    #[serde(default)]
    build: u32,
    file: Option<String>,
    size: Option<u64>,
    sha256: Option<String>,
    #[serde(default)]
    channels: Vec<Channel>,
}
#[derive(Clone, Deserialize, Debug)]
pub struct Channel {
    // Present in the published manifest schema; this client selects channels by
    // URL and has no use for the identifier yet.
    #[allow(dead_code)]
    pub id: Option<String>,
    pub url: Option<String>,
}
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct UpdateRelease {
    pub version: String,
    pub build: u32,
    pub current_build: u32,
    pub available: bool,
    pub installable: bool,
    pub request_id: Option<String>,
    pub platform: Option<String>,
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub update_notes: Vec<String>,
}
#[derive(Clone, Debug)]
pub struct DownloadPackage {
    pub version: String,
    // Only the Android installer derives the APK version code from the build
    // number; desktop updates use the updater plugin's manifest instead.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub build: u32,
    pub platform: String,
    // Kept because the signed manifest names the asset; the download URL
    // already carries the same name, so nothing reads it back today.
    #[allow(dead_code)]
    pub file: String,
    pub size: u64,
    pub sha256: String,
    pub channels: Vec<Channel>,
}
pub fn allowed_download(url: &str) -> bool {
    url.starts_with(UPDATE_API)
        && url::Url::parse(url).is_ok_and(|u| {
            u.as_str() == url
                && !url.contains('\\')
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none()
        })
}
pub fn current_build() -> u32 {
    env!("BILIMUSIC_BUILD_NUMBER")
        .parse()
        .expect("build script validated the build number")
}

#[cfg(any(all(desktop, not(target_env = "ohos")), target_os = "android", test))]
pub fn compare_release(version: &str, build: u32, current: &semver::Version) -> Option<Ordering> {
    compare_release_for_build(version, build, current, current_build())
}

#[cfg(any(all(desktop, not(target_env = "ohos")), target_os = "android", test))]
fn compare_release_for_build(
    version: &str,
    build: u32,
    current: &semver::Version,
    current_build: u32,
) -> Option<Ordering> {
    Some(
        version
            .parse::<semver::Version>()
            .ok()?
            .cmp_precedence(current)
            .then_with(|| build.cmp(&current_build)),
    )
}

pub fn platform_id(os: &str, arch: &str, large: bool) -> Option<&'static str> {
    match (os, arch) {
        ("android", "aarch64") => Some(if large { "android-large" } else { "android" }),
        ("android", "arm") if large => Some("android-large-armv7"),
        ("ios", "aarch64") => Some("ios"),
        ("ohos", "aarch64") => Some("ohos"),
        ("macos", "aarch64") => Some("mac"),
        ("macos", "x86_64") => Some("mac-intel"),
        ("windows", "x86_64") => Some("windows"),
        ("windows", "aarch64") => Some("windows-arm64"),
        _ => None,
    }
}

fn applicable_notes(
    notes: &serde_json::Value,
    platform: &str,
    current: (&str, u32),
    target: (&str, u32),
) -> Vec<String> {
    let (Ok(installed), Ok(available), Some(groups)) = (
        current.0.parse::<semver::Version>(),
        target.0.parse::<semver::Version>(),
        notes.as_array(),
    ) else {
        return Vec::new();
    };
    let mut applicable = groups
        .iter()
        .take(32)
        .filter_map(|group| {
            let version: semver::Version = group.get("version")?.as_str()?.parse().ok()?;
            let build = group.get("builds")?.get(platform)?.as_u64()?;
            if !(1..=50).contains(&build) || !version.pre.is_empty() || !version.build.is_empty() {
                return None;
            }
            let build = build as u32;
            let since_installed = version
                .cmp_precedence(&installed)
                .then(build.cmp(&current.1));
            let through_target = version
                .cmp_precedence(&available)
                .then(build.cmp(&target.1));
            if !since_installed.is_gt() || through_target.is_gt() {
                return None;
            }
            Some((version, build, group.get("changes")?.as_array()?))
        })
        .collect::<Vec<_>>();
    applicable.sort_by(|a, b| b.0.cmp_precedence(&a.0).then(b.1.cmp(&a.1)));
    let mut seen = HashSet::new();
    applicable
        .into_iter()
        .flat_map(|(_, _, changes)| changes.iter().take(12))
        .filter_map(|change| {
            let id = change.get("id")?.as_str()?;
            let text = change.get("text")?.as_str()?.trim();
            (!id.is_empty()
                && id.len() <= 128
                && !text.is_empty()
                && text.chars().count() <= 160
                && !text.chars().any(char::is_control)
                && seen.insert(id))
            .then(|| text.to_owned())
        })
        .take(16)
        .collect()
}

fn parse_selection(
    bytes: &[u8],
    platform: Option<&'static str>,
) -> Result<(UpdateRelease, Option<DownloadPackage>), String> {
    let manifest: Manifest =
        serde_json::from_slice(bytes).map_err(|_| "更新版本信息异常，请稍后重试")?;
    let selected = manifest
        .platforms
        .into_iter()
        .find(|p| Some(p.id.as_str()) == platform && p.status == "available");
    let version = selected
        .as_ref()
        .and_then(|p| p.version.clone())
        .unwrap_or(manifest.version);
    version
        .parse::<semver::Version>()
        .map_err(|_| "更新版本号无效")?;
    let build = selected.as_ref().map_or(0, |p| p.build);
    if build > 50 {
        return Err("更新构建号无效".into());
    }
    let available = selected.as_ref().is_some_and(|p| {
        p.channels
            .iter()
            .any(|c| c.url.as_deref().is_some_and(allowed_download))
    });
    let update_notes = if let Some(platform) = platform.filter(|_| available) {
        applicable_notes(
            &manifest.update_notes,
            platform,
            (env!("CARGO_PKG_VERSION"), current_build()),
            (&version, build),
        )
    } else {
        Vec::new()
    };
    let mut release = UpdateRelease {
        version: version.clone(),
        build,
        current_build: current_build(),
        available,
        installable: false,
        request_id: None,
        platform: platform.map(str::to_owned),
        size: None,
        update_notes,
    };
    let package = selected.and_then(|p| {
        let (file, size, sha256) = (p.file?, p.size?, p.sha256?);
        let valid = file.ends_with(".apk")
            && file
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            && size > 0
            && size <= MAX_PACKAGE_BYTES
            && sha256.len() == 64
            && sha256.bytes().all(|b| b.is_ascii_hexdigit())
            && p.channels.iter().any(|c| {
                c.url
                    .as_deref()
                    .is_some_and(|u| allowed_download(u) && u.ends_with(&format!("/{file}")))
            });
        if !valid {
            return None;
        }
        let mut channels: Vec<_> = p
            .channels
            .into_iter()
            .filter(|c| {
                c.url
                    .as_deref()
                    .is_some_and(|u| allowed_download(u) && u.ends_with(&format!("/{file}")))
            })
            .collect();
        channels.truncate(4);
        Some(DownloadPackage {
            version,
            build,
            platform: p.id,
            file,
            size,
            sha256,
            channels,
        })
    });
    release.size = package.as_ref().map(|p| p.size);
    Ok((release, package))
}
#[cfg(test)]
pub fn parse_manifest(bytes: &[u8], os: &str, arch: &str) -> Result<UpdateRelease, String> {
    parse_selection(bytes, platform_id(os, arch, false)).map(|s| s.0)
}
pub async fn fetch_selection(
    platform: Option<&'static str>,
) -> Result<(UpdateRelease, Option<DownloadPackage>), String> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(5))
        .user_agent("BiliMusic update check")
        .build()
        .map_err(|_| "无法初始化更新检查")?;
    let mut response = client
        .get(endpoint(platform, "releases"))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| "无法获取更新信息，请稍后重试")?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "更新信息读取失败")? {
        if bytes.len() + chunk.len() > MAX_MANIFEST_BYTES {
            return Err("更新信息过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    parse_selection(&bytes, platform)
}

pub fn installed_platform(large: bool) -> Option<&'static str> {
    let arch = std::env::consts::ARCH;
    if cfg!(target_env = "ohos") {
        return platform_id("ohos", arch, large);
    }
    if cfg!(all(target_os = "linux", not(target_env = "ohos"))) {
        return match (arch, std::env::var_os("APPIMAGE").is_some()) {
            ("x86_64", true) => Some("linux-x64-appimage"),
            ("x86_64", false) => Some("linux-x64-deb"),
            ("aarch64", true) => Some("linux-arm64-appimage"),
            ("aarch64", false) => Some("linux-arm64-deb"),
            _ => None,
        };
    }
    platform_id(std::env::consts::OS, arch, large)
}

#[cfg(all(desktop, not(target_env = "ohos")))]
pub fn desktop_target(platform: &str) -> Option<&'static str> {
    match platform {
        "mac" => Some("darwin-aarch64"),
        "mac-intel" => Some("darwin-x86_64"),
        "windows" => Some("windows-x86_64"),
        "windows-arm64" => Some("windows-aarch64"),
        _ => None,
    }
}

#[cfg(all(desktop, not(target_env = "ohos")))]
pub fn desktop_build(feed: &serde_json::Value, target: &str) -> Option<u32> {
    let entry = feed.get("platforms")?.get(target)?;
    match entry.get("build") {
        None => Some(0),
        Some(build) => build
            .as_u64()
            .filter(|n| *n > 0 && *n <= 50)
            .map(|n| n as u32),
    }
}

#[cfg(all(desktop, not(target_env = "ohos")))]
pub fn desktop_matches_catalog(
    catalog: &Result<(UpdateRelease, Option<DownloadPackage>), String>,
    version: &str,
    build: u32,
) -> bool {
    match catalog {
        Ok((release, _)) if release.available => {
            release.version == version && release.build == build
        }
        _ => build == 0,
    }
}

pub fn android_version_code(version: &str, build: u32) -> Option<u64> {
    if !(1..=50).contains(&build) {
        return None;
    }
    let v = version.parse::<semver::Version>().ok()?;
    if !v.pre.is_empty() || v.minor > 99 || v.patch > 99 {
        return None;
    }
    let code = v
        .major
        .checked_mul(1_000_000)?
        .checked_add(v.minor * 10_000 + v.patch * 100 + u64::from(build - 1))?;
    (code <= 2_100_000_000).then_some(code)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn update_routes_use_installed_version_and_only_official_urls() {
        let route = endpoint(Some("android-large"), "releases");
        assert_eq!(
            route,
            format!(
                "https://bilimusic.cn/api/v1/releases?platform=android-large&version={}&build={}",
                env!("CARGO_PKG_VERSION"),
                current_build()
            )
        );
        assert!(allowed_download(&format!(
            "{UPDATE_API}android-large/0.6.1/1/releases/abc/0/a.apk"
        )));
        assert!(!allowed_download(
            "https://outside.test/api/v1/updates/a.apk"
        ));
    }
    #[test]
    fn same_version_update_is_selected_only_for_the_built_platform() {
        let local = "0.4.0".parse().unwrap();
        let previous = "0.3.7".parse().unwrap();
        let current = current_build();
        let patch = if current == 50 {
            current - 1
        } else {
            current + 1
        };
        let data = serde_json::json!({"version":"0.4.0","platforms":[
            {"id":"android","status":"available","build":patch,"file":"phone.apk","size":10,"sha256":"a".repeat(64),
                "channels":[{"url":"https://bilimusic.cn/api/v1/updates/v0.4.0/phone.apk"}]},
            {"id":"android-large","status":"available","build":current,
                "channels":[{"url":"https://bilimusic.cn/api/v1/updates/v0.4.0/large.apk"}]}
        ]});
        let raw = serde_json::to_vec(&data).unwrap();
        let (phone, apk) = parse_selection(&raw, Some("android")).unwrap();
        let (large, _) = parse_selection(&raw, Some("android-large")).unwrap();
        assert_eq!(
            compare_release(&phone.version, 1, &previous),
            Some(Ordering::Greater)
        );
        assert_eq!(
            compare_release(&phone.version, phone.build, &local),
            Some(patch.cmp(&current))
        );
        assert_eq!(
            compare_release(&large.version, large.build, &local),
            Some(Ordering::Equal)
        );
        assert_eq!(compare_release("0.4.0", 0, &local), Some(Ordering::Less));
        assert_eq!(compare_release("0.4.1", 1, &local), Some(Ordering::Greater));
        assert_eq!(
            android_version_code(&phone.version, apk.unwrap().build),
            Some(40_000 + u64::from(patch - 1))
        );
        assert_eq!(android_version_code("0.3.7", 0), None);
    }

    #[cfg(all(desktop, not(target_env = "ohos")))]
    #[test]
    fn desktop_installer_must_agree_with_the_catalog() {
        let catalog = serde_json::json!({"version":"0.4.0","platforms":[
            {"id":"mac-intel","status":"available","build":2,
                "channels":[{"url":"https://bilimusic.cn/api/v1/updates/v0.4.0/mac-intel.dmg"}]}
        ]});
        let selected = parse_selection(&serde_json::to_vec(&catalog).unwrap(), Some("mac-intel"));
        let feed = serde_json::json!({"version":"0.4.0","platforms":{
            "darwin-aarch64":{"build":1}, "darwin-x86_64":{"build":2}, "windows-x86_64":{}
        }});
        assert_eq!(desktop_build(&feed, "windows-x86_64"), Some(0));
        assert_eq!(
            desktop_build(&feed, desktop_target("mac-intel").unwrap()),
            Some(2)
        );
        assert!(desktop_matches_catalog(&selected, "0.4.0", 2));
        assert!(!desktop_matches_catalog(&selected, "0.4.0", 1));
        assert!(!desktop_matches_catalog(&selected, "0.3.7", 2));
        assert_eq!(desktop_build(&feed, "windows-aarch64"), None);
    }
    #[test]
    fn legacy_manifest_keeps_manual_download_and_rejects_unsafe_assets() {
        let mut data = serde_json::json!({"version":"0.3.8","platforms":[{"id":"android","status":"available","channels":[{"id":"secondary","url":"https://bilimusic.cn/api/v1/updates/backup/v0.3.8/phone.apk"}]}]});
        let (release, package) =
            parse_selection(&serde_json::to_vec(&data).unwrap(), Some("android")).unwrap();
        assert!(release.available);
        assert!(!release.installable);
        assert!(package.is_none());
        for (file, size, hash) in [
            ("phone.apk", 0, "a".repeat(64)),
            ("phone.apk", MAX_PACKAGE_BYTES + 1, "a".repeat(64)),
            ("../phone.apk", 12, "a".repeat(64)),
            ("phone.apk", 12, "invalid".into()),
        ] {
            data["platforms"][0]["file"] = serde_json::json!(file);
            data["platforms"][0]["size"] = serde_json::json!(size);
            data["platforms"][0]["sha256"] = serde_json::json!(hash);
            assert!(
                parse_selection(&serde_json::to_vec(&data).unwrap(), Some("android"))
                    .unwrap()
                    .1
                    .is_none()
            );
        }
        for invalid in [
            "https://bilimusic.cn/api/v1/updates/v/a.apk?token=x",
            "https://bilimusic.cn/api/v1/updates/v/../../evil.apk",
            "https://bilimusic.cn/api/v1/updates/backup/v/a.apk#fragment",
        ] {
            assert!(!allowed_download(invalid));
        }
    }
    #[test]
    fn platform_and_integrity_guards() {
        let data = serde_json::json!({"version":"0.3.9","platforms":[{"id":"android-large","version":"0.3.8","status":"available","file":"large.apk","size":10,"sha256":"a".repeat(64),"channels":[{"id":"primary","url":"https://bilimusic.cn/api/v1/updates/v0.3.8/large.apk"}]}]});
        let bytes = serde_json::to_vec(&data).unwrap();
        let (release, package) = parse_selection(&bytes, Some("android-large")).unwrap();
        assert_eq!(release.version, "0.3.8");
        assert!(package.is_some());
        assert!(
            !parse_selection(&bytes, Some("android"))
                .unwrap()
                .0
                .available
        );
        assert!(
            !parse_manifest(&bytes, "windows", "aarch64")
                .unwrap()
                .available
        );
        for url in [
            "https://evil.test/app.apk",
            "https://bilimusic.cn.evil.test/licpp/BiliMusic-Desktop/releases/download/v/x.apk",
            "http://bilimusic.cn/api/v1/updates/v/x.apk",
        ] {
            assert!(!allowed_download(url))
        }
        let mut broken = data.clone();
        broken["platforms"][0]["sha256"] = serde_json::json!("bad");
        assert!(
            parse_selection(&serde_json::to_vec(&broken).unwrap(), Some("android-large"),)
                .unwrap()
                .1
                .is_none()
        );
        assert!(parse_manifest(b"<html>ICP</html>", "macos", "aarch64").is_err());
    }
    #[test]
    fn armv7_updates_never_offer_an_arm64_package() {
        let package = |id: &str| serde_json::json!({"id":id,"status":"available","file":format!("{id}.apk"),"size":10,"sha256":"a".repeat(64),"channels":[{"id":"primary","url":format!("https://bilimusic.cn/api/v1/updates/v0.3.5/{id}.apk")} ]});
        let only64 = serde_json::json!({"version":"0.3.5","platforms":[package("android-large")]});
        let (_, selected) = parse_selection(
            &serde_json::to_vec(&only64).unwrap(),
            Some("android-large-armv7"),
        )
        .unwrap();
        assert!(selected.is_none());
        let both = serde_json::json!({"version":"0.3.5","platforms":[package("android-large"),package("android-large-armv7")]});
        let bytes = serde_json::to_vec(&both).unwrap();
        for (arch, expected) in [("arm", "android-large-armv7"), ("aarch64", "android-large")] {
            assert_eq!(
                parse_selection(&bytes, platform_id("android", arch, true))
                    .unwrap()
                    .1
                    .unwrap()
                    .platform,
                expected
            );
        }
        assert!(
            parse_selection(&bytes, platform_id("android", "arm", false))
                .unwrap()
                .1
                .is_none()
        );
    }

    fn verify_universal_car_update(manifest: &[u8], apk: &[u8]) {
        use super::super::update_install::verify_download;

        let current = "0.5.0".parse().unwrap();
        let mut selections = Vec::new();
        for (arch, id) in [("aarch64", "android-large"), ("arm", "android-large-armv7")] {
            let (release, package) =
                parse_selection(manifest, platform_id("android", arch, true)).unwrap();
            let package = package.expect("car updater must accept the installer metadata");
            assert!(release.available);
            assert_eq!(release.platform.as_deref(), Some(id));
            assert_eq!((release.version.as_str(), release.build), ("0.5.0", 4));
            assert_eq!(release.size, Some(apk.len() as u64));
            assert!(package.file.ends_with("_Android_LargeScreen_universal.apk"));
            assert_eq!(
                android_version_code(&package.version, package.build),
                Some(50003)
            );
            for installed_build in [1, 2, 3] {
                assert_eq!(
                    compare_release_for_build(
                        &release.version,
                        release.build,
                        &current,
                        installed_build
                    ),
                    Some(Ordering::Greater)
                );
            }
            assert_eq!(
                compare_release_for_build(&release.version, release.build, &current, 4),
                Some(Ordering::Equal)
            );
            assert!(verify_download(apk, &package).is_ok());
            assert!(verify_download(&apk[..apk.len() - 1], &package).is_err());
            selections.push((package.file, package.size, package.sha256));
        }
        assert_eq!(selections[0], selections[1]);
    }

    #[test]
    fn universal_car_build_4_updates_old_universal_and_both_split_clients() {
        let file = "BiliMusic_0.5.0_build4-car_Android_LargeScreen_universal.apk";
        let apk = b"abc";
        let mut platforms = vec![];
        for id in ["android-large", "android-large-armv7"] {
            platforms.push(serde_json::json!({
                "id": id,
                "status": "available",
                "build": 4,
                "file": file,
                "size": apk.len(),
                "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
                "channels": [
                    {"id": "primary", "url": format!("https://bilimusic.cn/api/v1/updates/v0.5.0/{file}")},
                    {"id": "secondary", "url": format!("https://bilimusic.cn/api/v1/updates/backup/v0.5.0/{file}")}
                ]
            }));
        }
        let manifest = serde_json::to_vec(&serde_json::json!({
            "version": "0.5.0",
            "platforms": platforms
        }))
        .unwrap();
        verify_universal_car_update(&manifest, apk);
    }

    #[test]
    #[ignore = "requires BILIMUSIC_QA_CAR_MANIFEST and BILIMUSIC_QA_CAR_APK from a local build"]
    fn local_universal_car_candidate_passes_update_and_download_checks() {
        let read = |key| std::fs::read(std::env::var_os(key).expect(key)).expect(key);
        verify_universal_car_update(
            &read("BILIMUSIC_QA_CAR_MANIFEST"),
            &read("BILIMUSIC_QA_CAR_APK"),
        );
    }

    #[test]
    fn update_notes_follow_the_selected_platform_and_build_range() {
        let notes = serde_json::json!([
            {"version":"0.4.6","builds":{"android":2},"changes":[{"id":"installed","text":"已经安装"}]},
            {"version":"0.4.6","builds":{"android":3},"changes":[{"id":"shared","text":"较早修复"}]},
            {"version":"0.4.6","builds":{"android-large":4,"android-large-armv7":4},"changes":[{"id":"car","text":"车机修复"}]},
            {"version":"0.4.7","builds":{"android":1},"changes":[{"id":"shared","text":"新版本修复"},{"id":false,"text":"格式无效"}]},
            {"version":"0.4.7","builds":{"android":2},"changes":[{"id":"future","text":"高于已选目标"}]},
            {"version":false,"builds":{"android":3},"changes":[]}
        ]);
        assert_eq!(
            applicable_notes(&notes, "android", ("0.4.6", 2), ("0.4.7", 1)),
            ["新版本修复"]
        );
        assert_eq!(
            applicable_notes(&notes, "android", ("0.4.6", 2), ("0.4.6", 4)),
            ["较早修复"]
        );
        assert!(applicable_notes(&notes, "android", ("0.4.6", 3), ("0.4.6", 3)).is_empty());
        for platform in ["android-large", "android-large-armv7"] {
            assert_eq!(
                applicable_notes(&notes, platform, ("0.4.6", 2), ("0.4.6", 4)),
                ["车机修复"]
            );
        }
        assert!(
            applicable_notes(
                &serde_json::Value::Bool(false),
                "android",
                ("0.4.6", 1),
                ("0.4.6", 2)
            )
            .is_empty()
        );
    }
}
