//! The co-installable Android edition uses its own public GitHub Releases.
use super::{
    Channel, DownloadPackage, MAX_PACKAGE_BYTES, UpdateRelease, android_version_code,
    compare_release_for_build,
};
use serde::Deserialize;
use std::time::Duration;

pub(super) const RELEASES_PAGE: &str = "https://github.com/knightyq/bilimusic-local-audio/releases";
const RELEASES_API: &str =
    "https://api.github.com/repos/knightyq/bilimusic-local-audio/releases?per_page=20";
const MAX_RESPONSE_BYTES: usize = 512 * 1024;

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    body: Option<String>,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: u64,
    digest: Option<String>,
    browser_download_url: String,
}

pub(in crate::infrastructure) fn display_version(version: &str, build: u32) -> String {
    if build > 1 {
        format!("{version}.{:02}", build - 1)
    } else {
        version.to_owned()
    }
}

fn tag_version(tag: &str) -> Option<(&str, u32, u64)> {
    let text = tag.strip_prefix('v')?;
    if !text.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    let (version, build) = match text.split('.').count() {
        3 => (text, 1),
        4 => {
            let (base, suffix) = text.rsplit_once('.')?;
            let revision = suffix.parse::<u32>().ok()?;
            if suffix.len() != 2 || !(1..=49).contains(&revision) {
                return None;
            }
            (base, revision + 1)
        }
        _ => return None,
    };
    let code = android_version_code(version, build).filter(|code| *code > 0)?;
    Some((version, build, code))
}

fn asset_name(version: &str, build: u32) -> String {
    format!("Bilimusic-fix-{}-arm64.apk", display_version(version, build))
}

fn asset_url(version: &str, build: u32) -> String {
    format!(
        "{RELEASES_PAGE}/download/v{}/{}",
        display_version(version, build),
        asset_name(version, build)
    )
}

pub(in crate::infrastructure) fn browser_asset_url(
    release: &UpdateRelease,
    installed: &semver::Version,
) -> Option<String> {
    (release.available
        && release.platform.as_deref() == Some("android")
        && release.size.is_some()
        && compare_release_for_build(
            &release.version,
            release.build,
            installed,
            release.current_build,
        )
        .is_some_and(|order| order.is_gt()))
    .then(|| asset_url(&release.version, release.build))
}

pub(in crate::infrastructure) fn allowed_asset(url: &str, package: &DownloadPackage) -> bool {
    url == asset_url(&package.version, package.build)
}

pub(in crate::infrastructure) fn allowed_redirect(url: &url::Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
        )
}

fn notes(body: &str) -> Vec<String> {
    body.lines()
        .map(str::trim)
        .filter_map(|line| line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")))
        .map(|line| {
            line.chars()
                .filter(|ch| !ch.is_control())
                .take(160)
                .collect::<String>()
        })
        .filter(|line| !line.trim().is_empty())
        .take(16)
        .collect()
}

fn parse_selection(
    bytes: &[u8],
    current_version: &str,
    current_build: u32,
) -> Result<(UpdateRelease, Option<DownloadPackage>), String> {
    let releases: Vec<Release> =
        serde_json::from_slice(bytes).map_err(|_| "修改版更新信息格式异常")?;
    let latest = releases
        .iter()
        .filter(|release| !release.draft && !release.prerelease)
        .filter_map(|release| {
            let (version, build, code) = tag_version(&release.tag_name)?;
            let name = asset_name(version, build);
            let url = asset_url(version, build);
            let asset = release.assets.iter().find(|asset| {
                asset.state == "uploaded"
                    && asset.name == name
                    && asset.browser_download_url == url
                    && (1..=MAX_PACKAGE_BYTES).contains(&asset.size)
            })?;
            Some((code, version, build, release, asset))
        })
        .max_by_key(|(code, ..)| *code);
    let mut result = UpdateRelease {
        version: current_version.to_owned(),
        build: current_build,
        current_build,
        // A successful check with no compatible release means no update.
        available: true,
        installable: false,
        request_id: None,
        platform: Some("android".into()),
        size: None,
        update_notes: Vec::new(),
    };
    let Some((_, version, build, release, asset)) = latest else {
        return Ok((result, None));
    };
    result.version = version.to_owned();
    result.build = build;
    result.size = Some(asset.size);
    result.update_notes = release.body.as_deref().map(notes).unwrap_or_default();
    // A digest is required for the in-app installer. Browser downloads use the
    // same matched release asset.
    let package = asset
        .digest
        .as_deref()
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .map(|hash| DownloadPackage {
            version: result.version.clone(),
            build,
            platform: "android".into(),
            file: asset.name.clone(),
            size: asset.size,
            sha256: hash.to_owned(),
            channels: vec![Channel {
                id: Some("github".into()),
                url: Some(asset.browser_download_url.clone()),
            }],
        });
    Ok((result, package))
}

pub(in crate::infrastructure) async fn fetch_selection(
    current_version: &str,
    current_build: u32,
) -> Result<(UpdateRelease, Option<DownloadPackage>), String> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .user_agent("Bilimusic-fix update check")
        .build()
        .map_err(|_| "无法初始化更新检查")?;
    let mut response = client
        .get(RELEASES_API)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "无法连接修改版发布页，请检查 GitHub 网络后重试")?;
    if !response.status().is_success() {
        return Err("无法读取修改版发布信息，请稍后重试".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "更新信息读取失败")? {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err("更新信息过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    parse_selection(&bytes, current_version, current_build)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn release(version: &str, build: u32) -> Value {
        json!({
            "tag_name": format!("v{}", display_version(version, build)),
            "draft": false,
            "prerelease": false,
            "body": "## 更新\n\n- 测试更新",
            "assets": [{
                "state": "uploaded",
                "name": asset_name(version, build),
                "browser_download_url": asset_url(version, build),
                "size": 1024,
                "digest": format!("sha256:{}", "ab".repeat(32))
            }]
        })
    }

    fn select(releases: Vec<Value>) -> (UpdateRelease, Option<DownloadPackage>) {
        parse_selection(&serde_json::to_vec(&releases).unwrap(), "0.6.1", 2).unwrap()
    }

    #[test]
    fn tag_suffix_matches_installer_version_and_build_order() {
        assert_eq!(tag_version("v0.6.1.01"), Some(("0.6.1", 2, 60101)));
        assert_eq!(tag_version("v0.6.1.10"), Some(("0.6.1", 11, 60110)));
        assert_eq!(tag_version("v0.6.2"), Some(("0.6.2", 1, 60200)));
        for bad in [
            "v0.6.1.1",
            "v0.6.1.00",
            "v0.6.1.50",
            "v0.6.1-preview.1",
            "v0.6.1+meta",
            "v0.06.1.01",
            "v0.6.1/evil",
        ] {
            assert_eq!(tag_version(bad), None);
        }
    }

    #[test]
    fn selects_highest_compatible_stable_release_not_first_entry() {
        let mut prerelease = release("0.7.0", 2);
        prerelease["prerelease"] = json!(true);
        let mut draft = release("0.8.0", 2);
        draft["draft"] = json!(true);
        let mut wrong_asset = release("0.9.0", 2);
        wrong_asset["assets"][0]["name"] = json!("BiliMusic-Android.apk");
        let (result, package) = select(vec![
            release("0.6.1", 2),
            release("0.6.1", 3),
            prerelease,
            draft,
            wrong_asset,
        ]);
        let package = package.unwrap();
        assert_eq!(
            (result.version.as_str(), result.build, result.current_build),
            ("0.6.1", 3, 2)
        );
        assert_eq!(result.update_notes, ["测试更新"]);
        assert!(allowed_asset(
            package.channels[0].url.as_deref().unwrap(),
            &package
        ));
        assert_eq!(display_version(&package.version, package.build), "0.6.1.02");
    }

    #[test]
    fn missing_digest_is_manual_only_and_cross_repo_urls_are_rejected() {
        let installed = "0.6.1".parse().unwrap();
        let mut release = release("0.6.2", 2);
        release["assets"][0]["digest"] = Value::Null;
        let (manual, package) = select(vec![release.clone()]);
        assert_eq!(manual.version, "0.6.2");
        assert!(package.is_none());
        assert_eq!(
            browser_asset_url(&manual, &installed).as_deref(),
            Some("https://github.com/knightyq/bilimusic-local-audio/releases/download/v0.6.2.01/Bilimusic-fix-0.6.2.01-arm64.apk")
        );
        release["assets"][0]["browser_download_url"] = json!(
            "https://github.com/licpp/BiliMusic-Desktop/releases/download/v0.6.2.01/Bilimusic-fix-0.6.2.01-arm64.apk"
        );
        let (current, package) = select(vec![release]);
        assert_eq!((current.version.as_str(), current.build), ("0.6.1", 2));
        assert!(package.is_none());
        assert!(browser_asset_url(&current, &installed).is_none());
    }

    #[test]
    fn the_browser_only_opens_an_apk_newer_than_the_installed_revision() {
        let installed = "0.6.1".parse().unwrap();
        let (same, _) = select(vec![release("0.6.1", 2)]);
        assert!(browser_asset_url(&same, &installed).is_none());
        let (newer, _) = select(vec![release("0.6.1", 3)]);
        assert_eq!(
            browser_asset_url(&newer, &installed).as_deref(),
            Some("https://github.com/knightyq/bilimusic-local-audio/releases/download/v0.6.1.02/Bilimusic-fix-0.6.1.02-arm64.apk")
        );
        let newer_installed = "0.6.2".parse().unwrap();
        assert!(browser_asset_url(&newer, &newer_installed).is_none());
    }

    #[test]
    fn redirects_are_limited_to_github_release_storage() {
        for (url, allowed) in [
            ("https://release-assets.githubusercontent.com/file?signature=value", true),
            ("https://objects.githubusercontent.com/file", true),
            ("http://release-assets.githubusercontent.com/file", false),
            ("https://release-assets.githubusercontent.com.example.test/file", false),
            ("https://other@objects.githubusercontent.com/file", false),
            ("https://objects.githubusercontent.com:8443/file", false),
        ] {
            assert_eq!(allowed_redirect(&url::Url::parse(url).unwrap()), allowed);
        }
    }
}
