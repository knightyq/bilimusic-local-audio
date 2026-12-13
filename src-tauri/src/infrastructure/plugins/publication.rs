use super::executable_package::DesktopCatalog;
use super::schema::{CATALOG_LIMIT, verify_catalog, verify_current_catalog, verify_envelope};
use super::{PluginError, PluginRegistry, VerifiedCatalog, read_limited, time_now, write_atomic};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::future::{join, join_all};
use serde::Deserialize;

const LEGACY: &str = "catalog.json";
const CURRENT: &str = "catalog-v2.json";
const DESKTOP: &str = "catalog-v3.json";
const TRUST: &str = "trust.json";
const TRUST_LIMIT: usize = 4096;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Format {
    Legacy,
    Current,
}

#[derive(Deserialize, serde::Serialize)]
struct DesktopCheckpoint {
    catalog: String,
    trust: Option<String>,
}

const DESKTOP_CHECKPOINT: &str = "catalog-v3-checkpoint.json";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrustStatement {
    schema_version: u8,
    epoch: u64,
    public_key: String,
}

struct Trust {
    epoch: u64,
    key: [u8; 32],
    envelope: Vec<u8>,
}

impl Trust {
    fn verify(bytes: Vec<u8>, root: &[u8; 32]) -> Option<Self> {
        let statement: TrustStatement =
            serde_json::from_slice(&verify_envelope(&bytes, root)?).ok()?;
        let key: [u8; 32] = STANDARD
            .decode(statement.public_key)
            .ok()?
            .try_into()
            .ok()?;
        (statement.schema_version == 1
            && (1..=MAX_SAFE_INTEGER).contains(&statement.epoch)
            && &key != root)
            .then_some(Self {
                epoch: statement.epoch,
                key,
                envelope: bytes,
            })
    }
}

#[derive(Default)]
struct CachedPublication {
    trust: Option<Trust>,
    catalog: Option<VerifiedCatalog>,
    requires_recovery: bool,
}

impl PluginRegistry {
    pub(super) fn cached_catalog(&self) -> Option<VerifiedCatalog> {
        if self.requires_executable_packages() {
            return None;
        }
        self.cached_publication().catalog
    }

    fn cached_publication(&self) -> CachedPublication {
        let trust_path = self.path.join(TRUST);
        // A damaged or downgraded cache cannot reactivate the legacy key.
        let requires_recovery = trust_path.exists();
        let trust = self
            .recovery_key
            .as_ref()
            .and_then(|root| Trust::verify(read_limited(&trust_path, TRUST_LIMIT)?, root));
        let current = if requires_recovery && trust.is_none() {
            None
        } else {
            read_limited(&self.path.join(CURRENT), CATALOG_LIMIT)
                .and_then(|bytes| self.verify_publication(&bytes, Format::Current, trust.as_ref()))
        };
        let legacy = (!requires_recovery)
            .then(|| self.path.join(LEGACY))
            .and_then(|path| read_limited(&path, CATALOG_LIMIT))
            .and_then(|bytes| self.verify_publication(&bytes, Format::Legacy, None));
        let catalog = match (legacy, current) {
            (Some(legacy), Some(current)) if !advances_catalog(Some(&legacy), &current) => {
                Some(legacy)
            }
            (_, Some(current)) => Some(current),
            (legacy, None) => legacy,
        };
        CachedPublication {
            trust,
            catalog,
            requires_recovery,
        }
    }

    fn verify_publication(
        &self,
        bytes: &[u8],
        format: Format,
        trust: Option<&Trust>,
    ) -> Option<VerifiedCatalog> {
        let key = trust.map(|trust| &trust.key).or(self.key.as_ref())?;
        let (catalog, payload) = match format {
            Format::Legacy if trust.is_none() => verify_catalog(bytes, key)?,
            Format::Legacy => return None,
            Format::Current => {
                verify_current_catalog(bytes, key, trust.map_or(0, |trust| trust.epoch))?
            }
        };
        Some(VerifiedCatalog {
            catalog,
            payload,
            format,
        })
    }

    pub(super) async fn refresh_publication(
        &self,
    ) -> Result<(Option<VerifiedCatalog>, bool), PluginError> {
        if self.requires_executable_packages() {
            return match self.refresh_desktop_v4().await {
                Ok(online) => Ok((None, online)),
                Err(PluginError::Unconfigured) => Ok((None, false)),
                Err(error) => Err(error),
            };
        }
        if self.uses_desktop_v4() {
            let (legacy, desktop) = join(
                self.refresh_original_publication(false),
                self.refresh_desktop_v4(),
            )
            .await;
            let online = desktop.unwrap_or(false);
            return match legacy {
                Ok((catalog, declarations_online)) => Ok((catalog, online || declarations_online)),
                Err(_) if online => Ok((self.cached_catalog(), true)),
                Err(error) => Err(error),
            };
        }
        self.refresh_original_publication(true).await
    }

    async fn refresh_original_publication(
        &self,
        refresh_desktop: bool,
    ) -> Result<(Option<VerifiedCatalog>, bool), PluginError> {
        let cached = self.cached_publication();
        if self.key.is_none() && !self.has_pinned_desktop_key() {
            return Ok((cached.catalog, false));
        }
        let prior_epoch = cached.trust.as_ref().map_or(0, |trust| trust.epoch);
        let desktop_prior = if refresh_desktop {
            self.desktop_publication_predecessor(cached.trust.as_ref())?
        } else {
            None
        };
        let trust = self.refresh_trust(cached.trust).await?;
        let epoch = trust.as_ref().map_or(0, |trust| trust.epoch);
        let changed_epoch = epoch > prior_epoch;
        let declarations_available =
            self.key.is_some() && (!cached.requires_recovery || trust.is_some());
        if !declarations_available && !self.has_pinned_desktop_key() {
            return Ok((None, false));
        }
        let prior = if changed_epoch { None } else { cached.catalog };
        if let Some(trust) = trust.as_ref().filter(|_| changed_epoch) {
            // Commit the new trust before looking for a catalog. Losing one
            // origin or a restart between the two requests cannot revive a retired key.
            write_atomic(&self.path.join(TRUST), &trust.envelope)
                .map_err(|_| PluginError::Storage)?;
        }

        let responses = async {
            if !declarations_available {
                return Vec::new();
            }
            join_all(self.origins.iter().map(|origin| async move {
                let current = self.fetch(origin, CURRENT, CATALOG_LIMIT);
                let legacy = async {
                    if epoch == 0 {
                        self.fetch(origin, LEGACY, CATALOG_LIMIT).await
                    } else {
                        None
                    }
                };
                join(current, legacy).await
            }))
            .await
        };

        let (responses, desktop) = join(responses, async {
            if refresh_desktop {
                self.refresh_desktop_publication(trust.as_ref(), desktop_prior)
                    .await
            } else {
                Ok(false)
            }
        })
        .await;
        let desktop_online = desktop?;
        let now = time_now();
        let mut selected: Option<(VerifiedCatalog, Vec<u8>)> = None;
        for (current, legacy) in responses {
            for (format, bytes) in [(Format::Current, current), (Format::Legacy, legacy)] {
                let Some(bytes) = bytes else { continue };
                let Some(candidate) = self.verify_publication(&bytes, format, trust.as_ref())
                else {
                    continue;
                };
                if candidate.catalog.expires_at <= now
                    || !advances_catalog(prior.as_ref(), &candidate)
                {
                    continue;
                }
                if selected.as_ref().is_none_or(|(accepted, _)| {
                    advances_catalog(Some(accepted), &candidate)
                        && (candidate.catalog.revision > accepted.catalog.revision
                            || (candidate.format == Format::Current
                                && accepted.format == Format::Legacy))
                }) {
                    selected = Some((candidate, bytes));
                }
            }
        }
        let Some((catalog, bytes)) = selected else {
            return Ok((prior, desktop_online));
        };
        if prior
            .as_ref()
            .is_none_or(|previous| previous.payload != catalog.payload)
        {
            let name = match catalog.format {
                Format::Current => CURRENT,
                Format::Legacy => LEGACY,
            };
            write_atomic(&self.path.join(name), &bytes).map_err(|_| PluginError::Storage)?;
        }
        Ok((Some(catalog), true))
    }

    async fn refresh_trust(&self, cached: Option<Trust>) -> Result<Option<Trust>, PluginError> {
        let Some(root) = self.recovery_key.as_ref() else {
            return Ok(cached);
        };
        let mut statements: Vec<_> = join_all(
            self.origins
                .iter()
                .map(|origin| self.fetch(origin, TRUST, TRUST_LIMIT)),
        )
        .await
        .into_iter()
        .flatten()
        .filter_map(|bytes| Trust::verify(bytes, root))
        .collect();
        statements.extend(cached);
        let Some(latest) = statements.iter().map(|statement| statement.epoch).max() else {
            return Ok(None);
        };
        let mut active = statements
            .into_iter()
            .filter(|statement| statement.epoch == latest);
        let selected = active.next().ok_or(PluginError::Unavailable)?;
        if active.any(|statement| statement.key != selected.key) {
            return Err(PluginError::Unavailable);
        }
        Ok(Some(selected))
    }
}

impl PluginRegistry {
    pub(super) fn cached_desktop_catalog(&self) -> Option<DesktopCatalog> {
        if self.uses_desktop_v4() {
            return self.cached_desktop_v4();
        }
        let cached = self.cached_publication();
        if cached.requires_recovery && cached.trust.is_none() && !self.has_pinned_desktop_key() {
            return None;
        }
        let current = self.verify_cached_desktop(cached.trust.as_ref())?;
        if let Some((prior, payload)) = self.read_desktop_checkpoint().ok()?
            && (!current.0.advances(&prior)
                || (current.0.revision == prior.revision && current.1 != payload))
        {
            return None;
        }
        Some(current.0)
    }

    pub(super) fn v3_publication_floor(&self) -> Result<Option<DesktopCatalog>, PluginError> {
        let cached = self.cached_publication();
        self.desktop_publication_predecessor(cached.trust.as_ref())
            .map(|previous| previous.map(|(catalog, _)| catalog.into_executable_projection()))
    }

    fn verify_cached_desktop(&self, trust: Option<&Trust>) -> Option<(DesktopCatalog, Vec<u8>)> {
        if !self.platform.is_desktop() {
            return None;
        }
        let (key, epoch) = self.desktop_verifier(trust)?;
        DesktopCatalog::verify(
            &read_limited(&self.path.join(DESKTOP), CATALOG_LIMIT)?,
            key,
            epoch,
        )
    }

    fn desktop_verifier<'a>(&'a self, trust: Option<&'a Trust>) -> Option<(&'a [u8; 32], u64)> {
        self.desktop_key
            .as_ref()
            .map(|key| (key, 0))
            .or_else(|| self.previous_desktop_verifier(trust))
    }

    fn previous_desktop_verifier<'a>(
        &'a self,
        trust: Option<&'a Trust>,
    ) -> Option<(&'a [u8; 32], u64)> {
        trust
            .map(|trust| (&trust.key, trust.epoch))
            .or_else(|| self.key.as_ref().map(|key| (key, 0)))
    }

    fn read_desktop_checkpoint(&self) -> Result<Option<(DesktopCatalog, Vec<u8>)>, PluginError> {
        let path = self.path.join(DESKTOP_CHECKPOINT);
        if !path.exists() {
            return Ok(None);
        }
        let bytes = read_limited(&path, CATALOG_LIMIT * 2).ok_or(PluginError::Storage)?;
        let checkpoint: DesktopCheckpoint =
            serde_json::from_slice(&bytes).map_err(|_| PluginError::Storage)?;
        let catalog = STANDARD
            .decode(checkpoint.catalog)
            .map_err(|_| PluginError::Storage)?;
        if checkpoint.trust.is_none()
            && let Some(key) = self.desktop_key.as_ref()
            && let Some(verified) = DesktopCatalog::verify(&catalog, key, 0)
        {
            return Ok(Some(verified));
        }
        // A previously verified desktop checkpoint still sets the minimum
        // revision and revocations when a build introduces its own V3 key.
        let trust = match checkpoint.trust {
            Some(bytes) => Some(
                Trust::verify(
                    STANDARD.decode(bytes).map_err(|_| PluginError::Storage)?,
                    self.recovery_key.as_ref().ok_or(PluginError::Storage)?,
                )
                .ok_or(PluginError::Storage)?,
            ),
            None => None,
        };
        let (key, epoch) = self
            .previous_desktop_verifier(trust.as_ref())
            .ok_or(PluginError::Storage)?;
        DesktopCatalog::verify(&catalog, key, epoch)
            .map(Some)
            .ok_or(PluginError::Storage)
    }

    fn desktop_publication_predecessor(
        &self,
        trust: Option<&Trust>,
    ) -> Result<Option<(DesktopCatalog, Vec<u8>)>, PluginError> {
        if !self.platform.is_desktop() {
            return Ok(None);
        }
        let checkpoint = self.read_desktop_checkpoint()?;
        let Some(bytes) = read_limited(&self.path.join(DESKTOP), CATALOG_LIMIT) else {
            return Ok(checkpoint);
        };
        let current_trust = if self.has_pinned_desktop_key() {
            None
        } else {
            trust
        };
        let candidate = self
            .desktop_verifier(trust)
            .and_then(|(key, epoch)| DesktopCatalog::verify(&bytes, key, epoch))
            .map(|candidate| (candidate, current_trust))
            .or_else(|| {
                if !self.has_pinned_desktop_key() {
                    return None;
                }
                let (key, epoch) = self.previous_desktop_verifier(trust)?;
                DesktopCatalog::verify(&bytes, key, epoch).map(|candidate| (candidate, trust))
            });
        let Some((candidate, checkpoint_trust)) = candidate else {
            return Ok(checkpoint);
        };
        if checkpoint.as_ref().is_some_and(|(prior, payload)| {
            !candidate.0.advances(prior)
                || candidate.0.revision == prior.revision && &candidate.1 != payload
        }) {
            return Ok(checkpoint);
        }
        if checkpoint
            .as_ref()
            .is_some_and(|(_, payload)| payload == &candidate.1)
        {
            return Ok(Some(candidate));
        }
        let saved = DesktopCheckpoint {
            catalog: STANDARD.encode(bytes),
            trust: checkpoint_trust.map(|statement| STANDARD.encode(&statement.envelope)),
        };
        let bytes = serde_json::to_vec(&saved).map_err(|_| PluginError::Storage)?;
        write_atomic(&self.path.join(DESKTOP_CHECKPOINT), &bytes)
            .map_err(|_| PluginError::Storage)?;
        Ok(Some(candidate))
    }

    async fn refresh_desktop_publication(
        &self,
        trust: Option<&Trust>,
        prior: Option<(DesktopCatalog, Vec<u8>)>,
    ) -> Result<bool, PluginError> {
        if !self.platform.is_desktop() {
            return Ok(false);
        }
        let Some((key, epoch)) = self.desktop_verifier(trust) else {
            return Ok(false);
        };
        let now = time_now();
        let mut candidates = Vec::new();
        for bytes in join_all(
            self.origins
                .iter()
                .map(|origin| self.fetch(origin, DESKTOP, CATALOG_LIMIT)),
        )
        .await
        .into_iter()
        .flatten()
        {
            let Some((catalog, payload)) = DesktopCatalog::verify(&bytes, key, epoch) else {
                continue;
            };
            if catalog.expires_at > now
                && prior.as_ref().is_none_or(|(before, raw)| {
                    catalog.advances(before)
                        && (catalog.revision > before.revision || &payload == raw)
                })
            {
                candidates.push((catalog, payload, bytes));
            }
        }
        let Some(revision) = candidates
            .iter()
            .map(|(catalog, _, _)| catalog.revision)
            .max()
        else {
            return Ok(false);
        };
        let mut latest = candidates
            .into_iter()
            .filter(|(catalog, _, _)| catalog.revision == revision);
        let Some((_, payload, bytes)) = latest.next() else {
            return Ok(false);
        };
        if latest.any(|(_, other, _)| other != payload) {
            return Ok(false);
        }
        if self
            .verify_cached_desktop(trust)
            .is_none_or(|(_, before)| before != payload)
        {
            write_atomic(&self.path.join(DESKTOP), &bytes).map_err(|_| PluginError::Storage)?;
            self.clear_verified_packages();
            self.desktop_authority.send_replace(());
        }
        Ok(true)
    }
}

fn advances_catalog(previous: Option<&VerifiedCatalog>, candidate: &VerifiedCatalog) -> bool {
    previous.is_none_or(|previous| {
        match candidate.catalog.revision.cmp(&previous.catalog.revision) {
            std::cmp::Ordering::Less => false,
            std::cmp::Ordering::Equal if previous.format == candidate.format => {
                candidate.payload == previous.payload
            }
            std::cmp::Ordering::Equal => {
                candidate.format == Format::Current
                    && serde_json::to_vec(&candidate.catalog).ok()
                        == serde_json::to_vec(&previous.catalog).ok()
            }
            std::cmp::Ordering::Greater => previous
                .catalog
                .revoked
                .iter()
                .all(|entry| candidate.catalog.revoked.contains(entry)),
        }
    })
}
