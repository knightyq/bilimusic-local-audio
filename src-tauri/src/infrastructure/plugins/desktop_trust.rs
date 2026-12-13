use super::{
    PluginError, PluginRegistry,
    executable_package::DesktopCatalog,
    read_limited,
    schema::{CATALOG_LIMIT, sha256, verify_envelope},
    time_now, write_atomic,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const TRUST: &str = "trust-desktop.json";
const CATALOG: &str = "catalog-v4.json";
const STATE: &str = "desktop-trust-state.json";
const TRUST_LIMIT: usize = 4096;
const STATE_LIMIT: usize = 2 * CATALOG_LIMIT + 4 * TRUST_LIMIT;
const SNAPSHOT_LIFETIME: u64 = 90 * 24 * 60 * 60;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const CLOCK_DRIFT_SECONDS: u64 = 30;

pub(super) struct TrustClock {
    start: Instant,
    base_ms: AtomicU64,
}

impl Default for TrustClock {
    fn default() -> Self {
        let start = Instant::now();
        Self {
            start,
            base_ms: AtomicU64::new(Self::wall_ms()),
        }
    }
}

impl TrustClock {
    fn wall_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |time| time.as_millis() as u64)
    }

    pub(super) fn now(&self, floor: u64) -> u64 {
        self.time(floor).as_secs()
    }

    fn time(&self, floor: u64) -> Duration {
        let wall_ms = Self::wall_ms().max(floor.saturating_mul(1000));
        Duration::from_millis(self.observe(wall_ms, self.start.elapsed().as_millis() as u64))
    }

    fn observe(&self, wall_ms: u64, elapsed_ms: u64) -> u64 {
        let base_ms = wall_ms.saturating_sub(elapsed_ms);
        let previous = self.base_ms.fetch_max(base_ms, Ordering::Relaxed);
        base_ms.max(previous).saturating_add(elapsed_ms)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Statement {
    schema_version: u8,
    purpose: String,
    epoch: u64,
    key_id: String,
    public_key: String,
    not_before: u64,
    expires_at: u64,
}

struct Trust {
    statement: Statement,
    key: [u8; 32],
    envelope: Vec<u8>,
    payload_digest: String,
}

impl Trust {
    fn verify(envelope: Vec<u8>, root: &[u8; 32]) -> Option<Self> {
        let payload = verify_envelope(&envelope, root)?;
        let statement: Statement = serde_json::from_slice(&payload).ok()?;
        let key: [u8; 32] = STANDARD
            .decode(&statement.public_key)
            .ok()?
            .try_into()
            .ok()?;
        (statement.schema_version == 1
            && statement.purpose == "desktop-plugins"
            && (1..=MAX_SAFE_INTEGER).contains(&statement.epoch)
            && statement.key_id == sha256(&key)
            && statement.not_before > 0
            && statement.expires_at > statement.not_before
            && statement.expires_at <= MAX_SAFE_INTEGER
            && &key != root)
            .then(|| Self {
                statement,
                key,
                envelope,
                payload_digest: sha256(&payload),
            })
    }

    fn epoch(&self) -> u64 {
        self.statement.epoch
    }

    fn eligible(&self, now: u64) -> bool {
        self.statement.not_before <= now
    }
}

struct Accepted {
    catalog: DesktopCatalog,
    catalog_bytes: Vec<u8>,
    signing_trust: Vec<u8>,
    epoch: u64,
    digest: String,
}

impl Accepted {
    fn verify(catalog_bytes: Vec<u8>, trust: &Trust) -> Option<Self> {
        let (catalog, payload) = DesktopCatalog::verify_v4(
            &catalog_bytes,
            &trust.key,
            trust.epoch(),
            &trust.statement.key_id,
            SNAPSHOT_LIFETIME,
        )?;
        let issued = catalog.issued_at()?;
        (issued >= trust.statement.not_before && catalog.expires_at <= trust.statement.expires_at)
            .then(|| Self {
                catalog,
                catalog_bytes,
                signing_trust: trust.envelope.clone(),
                epoch: trust.epoch(),
                digest: sha256(&payload),
            })
    }

    fn position(&self) -> (u64, u64) {
        (self.epoch, self.catalog.revision)
    }

    fn advances(&self, prior: &Self) -> bool {
        self.position() >= prior.position()
            && (self.position() != prior.position() || self.digest == prior.digest)
            && self.catalog.preserves_releases(&prior.catalog)
    }
}

struct State {
    active: Trust,
    prior: Option<Accepted>,
    conflicted: bool,
    observed_at: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stored {
    trust: String,
    predecessor: Option<Proof>,
    conflicted: bool,
    observed_at: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Proof {
    trust: String,
    catalog: String,
    epoch: u64,
    revision: u64,
    digest: String,
}

impl State {
    fn decode(bytes: &[u8], root: &[u8; 32]) -> Option<Self> {
        let stored: Stored = serde_json::from_slice(bytes).ok()?;
        let active = Trust::verify(STANDARD.decode(stored.trust).ok()?, root)?;
        let prior = match stored.predecessor {
            Some(proof) => {
                let trust = Trust::verify(STANDARD.decode(proof.trust).ok()?, root)?;
                let from_same_trust = trust.payload_digest == active.payload_digest;
                let accepted = Accepted::verify(STANDARD.decode(proof.catalog).ok()?, &trust)?;
                if accepted.position() != (proof.epoch, proof.revision)
                    || accepted.digest != proof.digest
                    || accepted.epoch > active.epoch()
                    || (accepted.epoch == active.epoch() && !from_same_trust)
                {
                    return None;
                }
                Some(accepted)
            }
            None => None,
        };
        (stored.observed_at <= MAX_SAFE_INTEGER).then_some(Self {
            active,
            prior,
            conflicted: stored.conflicted,
            observed_at: stored.observed_at,
        })
    }

    fn encode(&self) -> Result<Vec<u8>, PluginError> {
        serde_json::to_vec(&Stored {
            trust: STANDARD.encode(&self.active.envelope),
            predecessor: self.prior.as_ref().map(|item| Proof {
                trust: STANDARD.encode(&item.signing_trust),
                catalog: STANDARD.encode(&item.catalog_bytes),
                epoch: item.epoch,
                revision: item.catalog.revision,
                digest: item.digest.clone(),
            }),
            conflicted: self.conflicted,
            observed_at: self.observed_at,
        })
        .map_err(|_| PluginError::Storage)
    }

    fn usable(&self, now: u64) -> Option<&Accepted> {
        let now = now.max(self.observed_at);
        let prior = self.prior.as_ref()?;
        (!self.conflicted
            && self.active.statement.not_before <= now
            && prior.epoch == self.active.epoch()
            && prior
                .catalog
                .issued_at()
                .is_some_and(|issued| issued <= now)
            && prior.catalog.expires_at > now)
            .then_some(prior)
    }
}

impl PluginRegistry {
    pub(super) fn uses_desktop_v4(&self) -> bool {
        self.desktop_v4_required || self.desktop_recovery_key.is_some()
    }

    fn desktop_trust_state(&self, root: &[u8; 32]) -> Result<Option<State>, PluginError> {
        let path = self.path.join(STATE);
        match path.try_exists() {
            Ok(false) => Ok(None),
            Ok(true) => read_limited(&path, STATE_LIMIT)
                .and_then(|bytes| State::decode(&bytes, root))
                .map(Some)
                .ok_or(PluginError::Storage),
            Err(_) => Err(PluginError::Storage),
        }
    }

    fn store_desktop_trust(&self, state: &State) -> Result<(), PluginError> {
        let bytes = state.encode()?;
        write_atomic(&self.path.join(STATE), &bytes).map_err(|_| PluginError::Storage)?;
        self.clear_verified_packages();
        self.desktop_authority.send_replace(());
        Ok(())
    }

    pub(super) fn cached_desktop_v4(&self) -> Option<DesktopCatalog> {
        if self.desktop_memory_fence.lock().ok()?.is_some() {
            return None;
        }
        let state = self
            .desktop_trust_state(self.desktop_recovery_key.as_ref()?)
            .ok()??;
        state
            .usable(self.desktop_clock.now(state.observed_at))
            .map(|accepted| accepted.catalog.clone())
    }

    pub(crate) fn executable_authority_time(&self) -> Option<Duration> {
        if self.uses_desktop_v4() {
            Some(self.desktop_clock.time(0))
        } else {
            SystemTime::now().duration_since(UNIX_EPOCH).ok()
        }
    }

    pub(crate) async fn remember_desktop_expiry(&self) {
        let Some(root) = self.desktop_recovery_key.as_ref() else {
            return;
        };
        let _guard = self.operations.lock().await;
        let Ok(Some(mut state)) = self.desktop_trust_state(root) else {
            return;
        };
        let Some(prior) = &state.prior else {
            return;
        };
        let deadline = prior.catalog.expires_at;
        let now = self.desktop_clock.now(state.observed_at);
        if state.observed_at < deadline && now >= deadline {
            state.observed_at = now;
            let _ = self.store_desktop_trust(&state);
        }
    }

    pub(super) fn desktop_v4_issue(&self) -> Option<&'static str> {
        if !self.uses_desktop_v4() {
            return None;
        }
        if self
            .desktop_memory_fence
            .lock()
            .is_ok_and(|fence| fence.is_some())
        {
            return Some("trustChanged");
        }
        let Some(root) = self.desktop_recovery_key.as_ref() else {
            return Some("invalid");
        };
        let state = match self.desktop_trust_state(root) {
            Ok(Some(state)) => state,
            Ok(None) => return Some("unavailable"),
            Err(_) => return Some("invalid"),
        };
        let now = self.desktop_clock.now(state.observed_at);
        if state.usable(now).is_some() {
            return None;
        }
        if state.conflicted {
            return Some("invalid");
        }
        if state
            .prior
            .as_ref()
            .is_none_or(|accepted| accepted.epoch != state.active.epoch())
        {
            return Some("trustChanged");
        }
        if now.saturating_sub(time_now()) >= CLOCK_DRIFT_SECONDS {
            return Some("clockMismatch");
        }
        Some("expired")
    }

    pub(super) async fn refresh_desktop_v4(&self) -> Result<bool, PluginError> {
        let root = self
            .desktop_recovery_key
            .as_ref()
            .ok_or(PluginError::Unconfigured)?;
        let previous = self.desktop_trust_state(root)?;
        let previous_epoch = previous.as_ref().map(|state| state.active.epoch());
        let previously_conflicted = previous.as_ref().is_some_and(|state| state.conflicted);
        let now = self
            .desktop_clock
            .now(previous.as_ref().map_or(0, |previous| previous.observed_at));
        let mut statements: Vec<_> = join_all(self.origins.iter().map(|origin| async move {
            let bytes = self.fetch(origin, TRUST, TRUST_LIMIT).await?;
            let statement = Trust::verify(bytes, root).filter(|trust| trust.eligible(now))?;
            Some((origin, statement))
        }))
        .await
        .into_iter()
        .flatten()
        .collect();
        let observed: Vec<_> = statements
            .iter()
            .map(|(origin, trust)| (*origin, trust.payload_digest.clone()))
            .collect();
        let mut state = if let Some(state) = previous {
            state
        } else {
            let Some(latest) = statements
                .iter()
                .enumerate()
                .max_by_key(|(_, (_, trust))| trust.epoch())
                .map(|(index, _)| index)
            else {
                return Ok(false);
            };
            State {
                active: statements.swap_remove(latest).1,
                prior: None,
                conflicted: false,
                observed_at: now,
            }
        };
        statements.sort_unstable_by_key(|(_, trust)| std::cmp::Reverse(trust.epoch()));
        for (_, statement) in statements {
            match statement.epoch().cmp(&state.active.epoch()) {
                std::cmp::Ordering::Greater => {
                    state.active = statement;
                    state.conflicted = false;
                }
                std::cmp::Ordering::Equal
                    if statement.payload_digest != state.active.payload_digest =>
                {
                    state.conflicted = true;
                }
                _ => {}
            }
        }
        state.observed_at = now;
        // Publish the epoch fence before waiting on a matching catalog.
        {
            let mut fence = self
                .desktop_memory_fence
                .lock()
                .map_err(|_| PluginError::Storage)?;
            if let Some((required_epoch, conflicted)) = *fence {
                if state.active.epoch() < required_epoch {
                    return Ok(false);
                }
                state.conflicted |= state.active.epoch() == required_epoch && conflicted;
            }
            let result = self.store_desktop_trust(&state);
            if previous_epoch.is_some_and(|epoch| state.active.epoch() > epoch)
                || (state.conflicted && !previously_conflicted)
            {
                self.desktop_epoch_changes
                    .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                self.clear_verified_packages();
                self.desktop_authority.send_replace(());
                if result.is_err() {
                    *fence = Some((state.active.epoch(), state.conflicted));
                }
            }
            result?;
            *fence = None;
        }
        if state.conflicted || now >= state.active.statement.expires_at {
            return Ok(false);
        }
        let legacy = if state.prior.is_none() && !self.requires_executable_packages() {
            self.v3_publication_floor()?
        } else {
            None
        };
        let bytes = join_all(
            observed
                .iter()
                .filter(|(_, digest)| digest == &state.active.payload_digest)
                .map(|(origin, _)| self.fetch(origin, CATALOG, CATALOG_LIMIT)),
        )
        .await;
        let now = self.desktop_clock.now(state.observed_at);
        let candidates: Vec<_> = bytes
            .into_iter()
            .flatten()
            .filter_map(|catalog| Accepted::verify(catalog, &state.active))
            .filter(|candidate| {
                candidate.catalog.expires_at > now
                    && candidate
                        .catalog
                        .issued_at()
                        .is_some_and(|issued| issued <= now)
                    && state
                        .prior
                        .as_ref()
                        .is_none_or(|previous| candidate.advances(previous))
                    && legacy
                        .as_ref()
                        .is_none_or(|previous| candidate.catalog.preserves_releases(previous))
            })
            .collect();
        let Some(top) = candidates.iter().map(Accepted::position).max() else {
            return Ok(false);
        };
        let mut newest = candidates
            .into_iter()
            .filter(|candidate| candidate.position() == top);
        let Some(chosen) = newest.next() else {
            return Ok(false);
        };
        if newest.any(|candidate| candidate.digest != chosen.digest) {
            return Ok(false);
        }
        state.observed_at = now;
        state.prior = Some(chosen);
        self.store_desktop_trust(&state)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::{Accepted, AtomicU64, DesktopCatalog, Instant, STANDARD, Trust, TrustClock};
    use base64::Engine;

    #[test]
    #[ignore = "requires a generated v4 directory and its recovery public key"]
    fn published_v4_directory_is_compatible_with_0_5_0() {
        let directory = std::path::PathBuf::from(
            std::env::var_os("BILIMUSIC_TEST_V4_DIRECTORY").expect("generated v4 directory"),
        );
        let root: [u8; 32] = STANDARD
            .decode(std::env::var("BILIMUSIC_TEST_V4_ROOT").expect("base64 recovery public key"))
            .expect("base64 recovery public key")
            .try_into()
            .expect("Ed25519 recovery public key");
        let trust = Trust::verify(
            std::fs::read(directory.join("trust-desktop.json")).expect("v4 trust envelope"),
            &root,
        )
        .expect("authorized signing key");
        let accepted = Accepted::verify(
            std::fs::read(directory.join("catalog-v4.json")).expect("signed v4 catalog"),
            &trust,
        )
        .expect("0.5.0 strict v4 client must verify and deserialize the publication");
        assert!(!accepted.catalog.plugins.is_empty());

        let index: serde_json::Value = serde_json::from_slice(
            &std::fs::read(directory.join("index-v4.json")).expect("website index"),
        )
        .expect("valid website index");
        assert!(
            serde_json::from_value::<DesktopCatalog>(index).is_err(),
            "the extended website index must exercise the strict parser boundary"
        );
    }

    #[test]
    fn clock_progresses_after_wall_time_rollback() {
        let clock = TrustClock {
            start: Instant::now(),
            base_ms: AtomicU64::new(10_000),
        };
        assert_eq!(clock.observe(10_500, 500), 10_500);
        assert_eq!(clock.observe(8_000, 1_000), 11_000);
        assert_eq!(clock.observe(15_000, 1_250), 15_000);
        assert_eq!(clock.observe(13_000, 2_000), 15_750);
    }
}
