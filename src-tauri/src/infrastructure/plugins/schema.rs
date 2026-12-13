use base64::{Engine, engine::general_purpose::STANDARD};
use ring::{digest, signature};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, fmt::Write};

pub const CATALOG_LIMIT: usize = 2 * 1024 * 1024;
// Legacy `DECLARATION` packages ship the whole declaration as one document, so
// their cap is the package size, not the `.bmplugin` manifest's limit.
pub const PACKAGE_LIMIT: usize = 64 * 1024;

#[derive(Clone, Deserialize, Serialize)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Catalog {
    schema_version: u8,
    pub revision: u64,
    pub expires_at: u64,
    pub authors: Vec<Author>,
    pub plugins: Vec<Entry>,
    #[serde(default)]
    pub revoked: Vec<Revocation>,
}

#[derive(Clone, Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct Author {
    id: String,
    name: String,
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    homepage: Option<String>,
}

impl Author {
    pub(super) fn id(&self) -> &str {
        &self.id
    }

    pub(super) fn valid(&self) -> bool {
        valid_segment(&self.id)
            && valid_text(&self.name, 120)
            && bounded_text(&self.description, 600)
            && self.homepage.as_ref().is_none_or(|url| valid_homepage(url))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[cfg_attr(all(test, desktop), serde(rename = "PluginManifestEntry"))]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub id: String,
    name: String,
    description: String,
    author: String,
    category: Category,
    keywords: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default)]
    screenshots: Vec<String>,
    pub releases: Vec<Release>,
}

impl Entry {
    pub(super) fn can_run_as_declaration(&self, platform: Platform) -> bool {
        !cfg!(feature = "external-desktop-plugins")
            || !platform.is_desktop()
            || self.category == Category::Theme
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
enum Category {
    HotSearch,
    Recommendation,
    Theme,
}

#[derive(Clone, Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Release {
    pub version: Version,
    min_app_version: Version,
    platforms: Vec<Platform>,
    permissions: Vec<Permission>,
    changelog: Vec<String>,
    pub sha256: String,
    pub size: usize,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Macos,
    Windows,
    Linux,
    Ios,
    Android,
    Car,
    Harmony,
}

impl Platform {
    pub(super) fn is_desktop(self) -> bool {
        matches!(self, Self::Macos | Self::Windows | Self::Linux)
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
enum Permission {
    RecommendationAccount,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct Revocation {
    pub id: String,
    pub version: Version,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Package {
    schema_version: u8,
    pub id: String,
    pub version: Version,
    pub contribution: Contribution,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Contribution {
    RankedList { provider: Provider },
    Recommendation { provider: Provider },
    Theme { tokens: ThemeTokens },
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Bilibili,
    Netease,
    Qq,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct ThemeTokens {
    accent: String,
}

impl Release {
    pub fn compatible(&self, platform: Platform, version: &Version) -> bool {
        self.platforms.contains(&platform) && self.min_app_version.cmp_precedence(version).is_le()
    }

    #[cfg(test)]
    pub fn path(&self, id: &str) -> String {
        format!("packages/{id}/{}/{}.json", self.version, self.sha256)
    }
}

impl Catalog {
    pub fn is_revoked(&self, id: &str, version: &Version) -> bool {
        self.revoked
            .iter()
            .any(|entry| entry.id == id && &entry.version == version)
    }

    fn valid(&self) -> bool {
        let authors: HashSet<&str> = self.authors.iter().map(Author::id).collect();
        self.schema_version == 1
            && (1..=9_007_199_254_740_991).contains(&self.revision)
            && (1..=9_007_199_254_740_991).contains(&self.expires_at)
            && self.authors.len() == authors.len()
            && self.authors.iter().all(Author::valid)
            && self
                .plugins
                .iter()
                .map(|plugin| &plugin.id)
                .collect::<HashSet<_>>()
                .len()
                == self.plugins.len()
            && self.plugins.iter().all(|entry| entry.valid(&authors))
            && self.revoked.iter().collect::<HashSet<_>>().len() == self.revoked.len()
            && self
                .revoked
                .iter()
                .all(|entry| valid_id(&entry.id) && stable_version(&entry.version))
    }
}

impl Entry {
    fn valid(&self, authors: &HashSet<&str>) -> bool {
        valid_id(&self.id)
            && self
                .id
                .split_once('.')
                .is_some_and(|(prefix, _)| prefix == self.author)
            && authors.contains(self.author.as_str())
            && valid_text(&self.name, 120)
            && valid_text(&self.description, 1000)
            && self.keywords.len() <= 20
            && self.keywords.iter().all(|word| valid_text(word, 80))
            && self.icon.as_ref().is_none_or(|asset| valid_asset(asset))
            && self.screenshots.len() <= 8
            && self.screenshots.iter().all(|asset| valid_asset(asset))
            && !self.releases.is_empty()
            && self
                .releases
                .iter()
                .map(|release| &release.version)
                .collect::<HashSet<_>>()
                .len()
                == self.releases.len()
            && self
                .releases
                .iter()
                .all(|release| release.valid(self.category))
    }
}

impl Release {
    fn valid(&self, category: Category) -> bool {
        stable_version(&self.version)
            && stable_version(&self.min_app_version)
            && !self.platforms.is_empty()
            && self.platforms.iter().collect::<HashSet<_>>().len() == self.platforms.len()
            && self.permissions.as_slice() == category.permissions()
            && self.changelog.len() <= 20
            && self.changelog.iter().all(|note| valid_text(note, 300))
            && lower_hex(&self.sha256, 64)
            && (1..=PACKAGE_LIMIT).contains(&self.size)
    }
}

impl Category {
    fn permissions(self) -> &'static [Permission] {
        match self {
            Self::Recommendation => &[Permission::RecommendationAccount],
            Self::HotSearch | Self::Theme => &[],
        }
    }
}

impl Package {
    fn category(&self) -> Category {
        match self.contribution {
            Contribution::RankedList { .. } => Category::HotSearch,
            Contribution::Recommendation { .. } => Category::Recommendation,
            Contribution::Theme { .. } => Category::Theme,
        }
    }

    pub fn valid(&self) -> bool {
        self.schema_version == 1
            && valid_id(&self.id)
            && stable_version(&self.version)
            && match &self.contribution {
                Contribution::RankedList { .. } | Contribution::Recommendation { .. } => true,
                Contribution::Theme { tokens } => {
                    tokens.accent.strip_prefix('#').is_some_and(|hex| {
                        hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
                    })
                }
            }
    }
}

pub fn verify_catalog(bytes: &[u8], key: &[u8; 32]) -> Option<(Catalog, Vec<u8>)> {
    let raw = verify_envelope(bytes, key)?;
    let catalog: Catalog = serde_json::from_slice(&raw).ok()?;
    catalog.valid().then_some((catalog, raw))
}

pub(super) fn verify_envelope(bytes: &[u8], key: &[u8; 32]) -> Option<Vec<u8>> {
    let envelope: Envelope = serde_json::from_slice(bytes).ok()?;
    let raw = STANDARD.decode(envelope.payload).ok()?;
    let signature = STANDARD.decode(envelope.signature).ok()?;
    signature::UnparsedPublicKey::new(&signature::ED25519, key)
        .verify(&raw, &signature)
        .ok()?;
    Some(raw)
}

pub(super) fn verify_current_catalog(
    bytes: &[u8],
    key: &[u8; 32],
    epoch: u64,
) -> Option<(Catalog, Vec<u8>)> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Publication {
        schema_version: u8,
        signing_epoch: u64,
        revision: u64,
        expires_at: u64,
        authors: Vec<Author>,
        plugins: Vec<PublishedPlugin>,
        revoked: Vec<Revocation>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct PublishedPlugin {
        host_api_version: u64,
        entry: serde_json::Value,
    }

    let raw = verify_envelope(bytes, key)?;
    let publication: Publication = serde_json::from_slice(&raw).ok()?;
    if publication.schema_version != 2 || publication.signing_epoch != epoch {
        return None;
    }
    let mut entries = Vec::new();
    for plugin in publication.plugins {
        match plugin.host_api_version {
            0 | 9_007_199_254_740_992.. => return None,
            1 => entries.push(serde_json::from_value(plugin.entry).ok()?),
            _ => {}
        }
    }
    let catalog = Catalog {
        schema_version: 1,
        revision: publication.revision,
        expires_at: publication.expires_at,
        authors: publication.authors,
        plugins: entries,
        revoked: publication.revoked,
    };
    catalog.valid().then_some((catalog, raw))
}

pub fn verify_package(bytes: &[u8], entry: &Entry, release: &Release) -> Option<Package> {
    if bytes.len() != release.size || sha256(bytes) != release.sha256 {
        return None;
    }
    let package: Package = serde_json::from_slice(bytes).ok()?;
    (package.valid()
        && package.id == entry.id
        && package.version == release.version
        && package.category() == entry.category)
        .then_some(package)
}

pub(super) fn sha256(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(64);
    for byte in digest::digest(&digest::SHA256, bytes).as_ref() {
        let _ = write!(output, "{byte:02x}");
    }
    output
}

pub(crate) fn valid_id(value: &str) -> bool {
    value
        .split_once('.')
        .is_some_and(|(author, name)| valid_segment(author) && valid_segment(name))
}

fn valid_segment(value: &str) -> bool {
    (1..=48).contains(&value.len())
        && value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && value
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub(crate) fn stable_version(version: &Version) -> bool {
    version.pre.is_empty()
        && version.build.is_empty()
        && [version.major, version.minor, version.patch]
            .iter()
            .all(|value| *value <= 999_999_999)
}

pub(super) fn lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn bounded_text(value: &str, max: usize) -> bool {
    value.chars().count() <= max && !value.chars().any(char::is_control)
}

pub(super) fn valid_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && bounded_text(value, max)
}

fn valid_homepage(value: &str) -> bool {
    value.len() <= 400
        && url::Url::parse(value).is_ok_and(|url| {
            url.scheme() == "https"
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
        })
}

pub(super) fn valid_asset(value: &str) -> bool {
    let Some(path) = value.strip_prefix("assets/") else {
        return false;
    };
    value.len() <= 240
        && path.split('/').all(|segment| {
            !segment.is_empty()
                && !segment.starts_with('.')
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        })
        && [".png", ".jpg", ".jpeg", ".webp"]
            .iter()
            .any(|extension| path.ends_with(extension))
}
