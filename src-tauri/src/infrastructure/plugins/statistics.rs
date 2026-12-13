use super::{Installed, PluginError, PluginRegistry, bounded_response};
use semver::Version;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::{BTreeMap, HashSet, VecDeque};
use uuid::Uuid;

const MAX_PENDING_DOWNLOADS: usize = 256;
const DOWNLOAD_BATCH: usize = 20;
const STATS_LIMIT: usize = 1024 * 1024;
const POST_LIMIT: usize = 64 * 1024;

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct RegistryState {
    pub installed: Vec<Installed>,
    pending_downloads: VecDeque<DownloadReceipt>,
    ratings: BTreeMap<String, LocalRating>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum StoredState {
    Current(RegistryState),
    Legacy(Vec<Installed>),
}

impl From<StoredState> for RegistryState {
    fn from(state: StoredState) -> Self {
        match state {
            StoredState::Current(state) => state,
            StoredState::Legacy(installed) => Self {
                installed,
                ..Self::default()
            },
        }
    }
}

impl RegistryState {
    pub(super) fn record_download(&mut self, id: &str, version: Version) {
        if self.pending_downloads.len() >= MAX_PENDING_DOWNLOADS {
            let excess = self.pending_downloads.len() + 1 - MAX_PENDING_DOWNLOADS;
            self.pending_downloads.drain(..excess);
        }
        self.pending_downloads.push_back(DownloadReceipt {
            id: id.to_owned(),
            version,
            receipt_id: Uuid::new_v4().to_string(),
        });
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadReceipt {
    id: String,
    version: Version,
    receipt_id: String,
}

#[derive(Serialize)]
struct SubmitDownloads<'a> {
    receipts: &'a [DownloadReceipt],
}

#[derive(Deserialize)]
struct AcknowledgedDownloads {
    accepted: Vec<String>,
}

#[derive(Deserialize, Serialize)]
struct LocalRating {
    key: String,
    score: Option<u8>,
}

#[derive(Serialize)]
struct SubmitRating<'a> {
    id: &'a str,
    score: u8,
    key: &'a str,
}

#[derive(Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
struct RatingSummary {
    average: f64,
    count: u64,
}

#[derive(Default, Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
struct PublicStats {
    counts: BTreeMap<String, u64>,
    ratings: BTreeMap<String, RatingSummary>,
    available: bool,
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct MarketStats {
    #[serde(flatten)]
    public: PublicStats,
    my_ratings: BTreeMap<String, u8>,
}

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct Rated {
    #[serde(flatten)]
    summary: RatingSummary,
    score: u8,
}

impl PluginRegistry {
    pub async fn market_stats(&self) -> MarketStats {
        let _stats_guard = self.statistics_operations.lock().await;
        self.deliver_downloads().await;
        let public = self.public_statistics().await.unwrap_or_default();
        let _state_guard = self.operations.lock().await;
        let my_ratings = self
            .read_state()
            .ratings
            .into_iter()
            .filter_map(|(id, vote)| vote.score.map(|score| (id, score)))
            .collect();
        MarketStats { public, my_ratings }
    }

    async fn public_statistics(&self) -> Option<PublicStats> {
        let address = self
            .statistics_origin
            .as_ref()?
            .join("plugin-download-stats")
            .ok()?;
        let request = self
            .client()?
            .get(address)
            .header(reqwest::header::CACHE_CONTROL, "no-cache");
        read_json(request, STATS_LIMIT).await
    }

    async fn deliver_downloads(&self) {
        let origin = match &self.statistics_origin {
            Some(origin) => origin,
            None => return,
        };
        let receipts: Vec<_> = {
            let _state_guard = self.operations.lock().await;
            self.read_state()
                .pending_downloads
                .into_iter()
                .take(DOWNLOAD_BATCH)
                .collect()
        };
        if receipts.is_empty() {
            return;
        }

        let Ok(address) = origin.join("plugin-downloads") else {
            return;
        };
        let Some(client) = self.client() else {
            return;
        };
        let request = client.post(address).json(&SubmitDownloads {
            receipts: &receipts,
        });
        let Some(acknowledged) = read_json::<AcknowledgedDownloads>(request, POST_LIMIT).await
        else {
            return;
        };
        let accepted: HashSet<_> = acknowledged.accepted.iter().map(String::as_str).collect();
        let sent: HashSet<_> = receipts
            .iter()
            .map(|receipt| receipt.receipt_id.as_str())
            .collect();
        let _state_guard = self.operations.lock().await;
        let mut state = self.read_state();
        let mut retry = VecDeque::new();
        let previous_len = state.pending_downloads.len();
        state.pending_downloads.retain(|receipt| {
            if !sent.contains(receipt.receipt_id.as_str()) {
                return true;
            }
            if !accepted.contains(receipt.receipt_id.as_str()) {
                retry.push_back(receipt.clone());
            }
            false
        });
        let advanced = !state.pending_downloads.is_empty() && !retry.is_empty();
        state.pending_downloads.append(&mut retry);
        if advanced || state.pending_downloads.len() != previous_len {
            // If saving fails, the next retry sends the same receipt UUIDs.
            let _ = self.save_state(&state);
        }
    }

    pub async fn rate(&self, id: &str, score: u8) -> Result<Rated, PluginError> {
        if !(1..=5).contains(&score) {
            return Err(PluginError::InvalidRating);
        }
        let _stats_guard = self.statistics_operations.lock().await;
        let key = {
            let _state_guard = self.operations.lock().await;
            let mut state = self.read_state();
            let desktop = self.check_desktop_rating(id)?;
            if !desktop {
                let installed = state
                    .installed
                    .iter()
                    .find(|plugin| plugin.package.id == id)
                    .ok_or(PluginError::NotInstalled)?;
                let catalog = self
                    .cached_catalog()
                    .ok_or(PluginError::Unavailable)?
                    .catalog;
                if catalog.is_revoked(id, &installed.package.version) {
                    return Err(PluginError::Revoked);
                }
                if !installed.trusted_by(&catalog) {
                    return Err(PluginError::InvalidPackage);
                }
                if !installed.compatible(&catalog, self.platform, &self.version) {
                    return Err(PluginError::Incompatible);
                }
            }
            match state.ratings.get(id) {
                Some(vote) => vote.key.clone(),
                None => {
                    let key = Uuid::new_v4().to_string();
                    state.ratings.insert(
                        id.to_owned(),
                        LocalRating {
                            key: key.clone(),
                            score: None,
                        },
                    );
                    self.save_state(&state)?;
                    key
                }
            }
        };

        let address = self
            .statistics_origin
            .as_ref()
            .and_then(|origin| origin.join("plugin-ratings").ok())
            .ok_or(PluginError::RatingUnavailable)?;
        let client = self.client().ok_or(PluginError::RatingUnavailable)?;
        let request = client.post(address).json(&SubmitRating {
            id,
            score,
            key: &key,
        });
        let summary = read_json::<RatingSummary>(request, POST_LIMIT)
            .await
            .filter(|summary| summary.count > 0 && (1.0..=5.0).contains(&summary.average))
            .ok_or(PluginError::RatingUnavailable)?;

        let _state_guard = self.operations.lock().await;
        let mut state = self.read_state();
        let vote = state
            .ratings
            .get_mut(id)
            .filter(|vote| vote.key == key)
            .ok_or(PluginError::Storage)?;
        vote.score = Some(score);
        self.save_state(&state)?;
        Ok(Rated { summary, score })
    }
}

async fn read_json<T: DeserializeOwned>(
    request: reqwest::RequestBuilder,
    limit: usize,
) -> Option<T> {
    let response = request.send().await.ok()?;
    let bytes = bounded_response(response, limit).await?;
    serde_json::from_slice(&bytes).ok()
}
