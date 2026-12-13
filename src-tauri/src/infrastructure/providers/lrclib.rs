use super::domestic_music::{self, MusicLyrics, MusicSong};
use crate::domain::lyrics::has_lrc_timing;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use thiserror::Error;

const API_ORIGIN: &str = "https://lrclib.net";

#[derive(Debug, Error)]
pub enum LyricsProviderError {
    #[error("歌词服务连接失败，请稍后重试或手动导入歌词")]
    Network(#[from] reqwest::Error),
    #[error("歌词服务暂时不可用，请稍后重试或手动导入歌词")]
    Unavailable,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct LyricCandidate {
    #[serde(default = "default_provider")]
    pub provider: String,
    pub id: i64,
    #[serde(default)]
    pub track_name: String,
    #[serde(default)]
    pub artist_name: String,
    #[serde(default)]
    pub album_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artwork_url: Option<String>,
    #[serde(default)]
    pub duration: f64,
    #[serde(default)]
    pub instrumental: bool,
    pub plain_lyrics: Option<String>,
    pub synced_lyrics: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translated_lyrics: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub romanized_lyrics: Option<String>,
}

impl LyricCandidate {
    pub fn normalize_domestic_timing(&mut self) {
        if matches!(self.provider.as_str(), "netease" | "qq")
            && self
                .synced_lyrics
                .as_deref()
                .is_some_and(|raw| !has_lrc_timing(raw))
        {
            let original = self.synced_lyrics.take();
            if self.plain_lyrics.is_none() {
                self.plain_lyrics = original;
            }
        }
    }
}

fn default_provider() -> String {
    "lrclib".into()
}

#[derive(Debug)]
pub struct LyricSearchOutcome {
    pub candidates: Vec<LyricCandidate>,
    pub unavailable_sources: Vec<&'static str>,
}

impl LyricSearchOutcome {
    pub fn complete(&self) -> bool {
        self.unavailable_sources.is_empty()
    }

    pub fn warning(&self) -> Option<String> {
        (!self.complete()).then(|| {
            format!(
                "{}歌词请求失败，请稍后重新搜索",
                self.unavailable_sources.join("、")
            )
        })
    }
}

pub struct LrclibProvider {
    client: Client,
    api_origin: String,
    fallback_origin: String,
    qq_origin: String,
    qq_lyric_origin: String,
    retry_delay: Duration,
}

impl LrclibProvider {
    pub fn new() -> Result<Self, reqwest::Error> {
        Ok(Self {
            client: Client::builder()
                .connect_timeout(Duration::from_secs(3))
                .timeout(Duration::from_secs(6))
                .user_agent("Mozilla/5.0 BiliMusic/0.2.8")
                .build()?,
            api_origin: API_ORIGIN.into(),
            fallback_origin: "https://music.163.com".into(),
            qq_origin: "https://u.y.qq.com".into(),
            qq_lyric_origin: "https://u.y.qq.com".into(),
            retry_delay: Duration::from_millis(400),
        })
    }

    pub async fn selected(
        &self,
        provider: &str,
        id: i64,
    ) -> Result<Option<LyricCandidate>, LyricsProviderError> {
        if id <= 0 {
            return Ok(None);
        }
        if provider == "lrclib" {
            let response = self
                .client
                .get(format!("{}/api/get/{id}", self.api_origin))
                .send()
                .await?;
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                return Ok(None);
            }
            return Ok(Some(response.error_for_status()?.json().await?));
        }
        let lyrics = match provider {
            "netease" => {
                domestic_music::netease_lyrics(&self.client, &self.fallback_origin, id).await
            }
            "qq" => domestic_music::qq_lyrics(&self.client, &self.qq_lyric_origin, id).await,
            _ => return Ok(None),
        }
        .map_err(|_| LyricsProviderError::Unavailable)?;
        Ok(domestic_candidate(provider, id, lyrics, None))
    }

    pub async fn search(
        &self,
        title: &str,
        artist: Option<&str>,
    ) -> Result<LyricSearchOutcome, LyricsProviderError> {
        // Working sources still return results, but a missing source is not an
        // empty catalog result and must not become a complete search cache.
        let budget = Duration::from_secs(8);
        let (primary, netease, qq) = tokio::join!(
            tokio::time::timeout(budget, self.search_primary(title, artist)),
            tokio::time::timeout(budget, self.search_fallback(title, artist)),
            tokio::time::timeout(budget, self.search_domestic("qq", title, artist))
        );
        let mut outcome = LyricSearchOutcome {
            candidates: vec![],
            unavailable_sources: vec![],
        };
        let mut available = false;
        for (source, result) in [("LRCLIB", primary), ("网易云", netease), ("QQ 音乐", qq)] {
            match result {
                Ok(Ok(found)) => {
                    available = true;
                    outcome.candidates.extend(found);
                }
                _ => outcome.unavailable_sources.push(source),
            }
        }
        if !available {
            return Err(LyricsProviderError::Unavailable);
        }
        Ok(outcome)
    }

    async fn search_primary(
        &self,
        title: &str,
        artist: Option<&str>,
    ) -> Result<Vec<LyricCandidate>, LyricsProviderError> {
        let mut url = Url::parse(&format!("{}/api/search", self.api_origin)).expect("lyrics URL");
        if let Some(artist) = artist.filter(|value| !value.trim().is_empty()) {
            url.query_pairs_mut()
                .append_pair("track_name", title)
                .append_pair("artist_name", artist);
        } else {
            url.query_pairs_mut().append_pair("q", title);
        }
        let mut primary_failure = None;
        for attempt in 0..3 {
            match self
                .client
                .get(url.clone())
                .send()
                .await
                .and_then(reqwest::Response::error_for_status)
            {
                Ok(response) => match response.json::<Vec<LyricCandidate>>().await {
                    Ok(results) if !results.is_empty() => return Ok(results),
                    Ok(_) => break,
                    Err(error) => {
                        primary_failure = Some(error);
                        break;
                    }
                },
                Err(error) => {
                    let retryable = error.is_timeout()
                        || error.is_connect()
                        || error.status().is_some_and(|status| {
                            status.is_server_error()
                                || status == reqwest::StatusCode::TOO_MANY_REQUESTS
                        });
                    primary_failure = Some(error);
                    if !retryable || attempt == 2 {
                        break;
                    }
                    tokio::time::sleep(self.retry_delay * (attempt + 1)).await;
                }
            }
        }
        match primary_failure {
            Some(error) => Err(LyricsProviderError::Network(error)),
            None => Ok(vec![]),
        }
    }

    async fn search_fallback(
        &self,
        title: &str,
        artist: Option<&str>,
    ) -> Result<Vec<LyricCandidate>, LyricsProviderError> {
        self.search_domestic("netease", title, artist).await
    }
    async fn search_domestic(
        &self,
        provider: &str,
        title: &str,
        artist: Option<&str>,
    ) -> Result<Vec<LyricCandidate>, LyricsProviderError> {
        let keyword = format!("{} {}", title.trim(), artist.unwrap_or("").trim());
        let songs = if provider == "netease" {
            domestic_music::search_netease(
                &self.client,
                &self.fallback_origin,
                keyword.trim(),
                8,
                false,
            )
            .await
        } else {
            domestic_music::search_qq(&self.client, &self.qq_origin, keyword.trim(), 8).await
        }
        .map_err(|_| LyricsProviderError::Unavailable)?;
        let responses = futures_util::future::join_all(songs.into_iter().map(|song| async move {
            let result = if provider == "netease" {
                domestic_music::netease_lyrics(&self.client, &self.fallback_origin, song.id).await
            } else {
                domestic_music::qq_lyrics(&self.client, &self.qq_lyric_origin, song.id).await
            };
            result.map(|lyrics| domestic_candidate(provider, song.id, lyrics, Some(song)))
        }))
        .await;
        let mut candidates = vec![];
        let mut failed = false;
        for result in responses {
            match result {
                Ok(Some(candidate)) => candidates.push(candidate),
                Ok(None) => {}
                Err(_) => failed = true,
            }
        }
        if candidates.is_empty() && failed {
            return Err(LyricsProviderError::Unavailable);
        }
        Ok(candidates)
    }
}
fn domestic_candidate(
    provider: &str,
    id: i64,
    lyrics: MusicLyrics,
    song: Option<MusicSong>,
) -> Option<LyricCandidate> {
    let original = lyrics.original.filter(|s| !s.trim().is_empty())?;
    let mut candidate = LyricCandidate {
        provider: provider.into(),
        id,
        track_name: song.as_ref().map(|s| s.name.clone()).unwrap_or_default(),
        artist_name: song.as_ref().map(|s| s.artist.clone()).unwrap_or_default(),
        album_name: song
            .as_ref()
            .and_then(|s| s.album.clone())
            .unwrap_or_default(),
        artwork_url: song.as_ref().and_then(|s| s.cover.clone()),
        duration: song.as_ref().map(|s| s.duration).unwrap_or_default(),
        instrumental: false,
        plain_lyrics: None,
        synced_lyrics: Some(original),
        translated_lyrics: lyrics.translated,
        romanized_lyrics: lyrics.romanized,
    };
    candidate.normalize_domestic_timing();
    Some(candidate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        http::StatusCode,
        routing::{get, post},
    };
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    #[test]
    fn netease_text_without_timestamps_is_readable_and_not_marked_as_synced() {
        let raw = "作词：测试\n示例第一行\r\n示例第二行";
        let candidate = domestic_candidate(
            "netease",
            1,
            MusicLyrics {
                original: Some(raw.into()),
                ..MusicLyrics::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(candidate.plain_lyrics.as_deref(), Some(raw));
        assert!(candidate.synced_lyrics.is_none());

        let mut cached: LyricCandidate = serde_json::from_value(serde_json::json!({
            "provider": "netease", "id": 1, "syncedLyrics": raw
        }))
        .unwrap();
        cached.normalize_domestic_timing();
        assert_eq!(cached.plain_lyrics, candidate.plain_lyrics);
        assert_eq!(cached.synced_lyrics, candidate.synced_lyrics);
    }

    async fn fixture(
        failures: usize,
        fallback: bool,
        qq: bool,
    ) -> (
        LrclibProvider,
        Arc<AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        let count = Arc::new(AtomicUsize::new(0));
        let attempts = count.clone();
        let mut router = Router::new().route("/api/search", get(move || {
            let attempts = attempts.clone();
            async move {
                if attempts.fetch_add(1, Ordering::SeqCst) < failures { (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({}))) }
                else { (StatusCode::OK, Json(serde_json::json!([{"id":1,"trackName":"test","syncedLyrics":"[00:01.00]test line"}]))) }
            }
        }));
        if fallback {
            router = router.route("/api/search/get/web", get(|| async { Json(serde_json::json!({"code":200,"result":{"songs":[{"id":2,"name":"test","duration":120000,"artists":[{"name":"artist"}],"album":{"name":"album"}}]}})) }))
                .route("/api/song/lyric", get(|| async { Json(serde_json::json!({"code":200,"lrc":{"lyric":"[00:01.00]fallback test line"},"tlyric":{"lyric":"[00:01.00]translated line"},"romalrc":{"lyric":"[00:01.00]romanized line"}})) }));
        }
        if qq {
            router=router.route("/cgi-bin/musics.fcg",post(||async{Json(serde_json::json!({"code":0,"music.search.SearchCgiService":{"code":0,"data":{"body":{"song":{"list":[{"id":3,"name":"test","interval":120,"singer":[{"name":"artist"}],"album":{"name":"album","mid":"abc123"}}]}}}}}))}))
                .route("/cgi-bin/musicu.fcg",get(||async{Json(serde_json::json!({"code":0,"req":{"code":0,"data":{"lyric":"[00:01.00]QQ line","trans":"[00:01.00]translated line"}}}))}));
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut provider = LrclibProvider::new().unwrap();
        provider.api_origin = origin.clone();
        provider.fallback_origin = origin.clone();
        provider.qq_origin = origin.clone();
        provider.qq_lyric_origin = origin;
        provider.retry_delay = Duration::ZERO;
        (provider, count, server)
    }

    #[tokio::test]
    async fn failed_netease_is_reported_even_when_other_sources_work() {
        let (provider, _, server) = fixture(0, false, true).await;
        let result = provider.search("底色", None).await.unwrap();
        assert_eq!(result.unavailable_sources, vec!["网易云"]);
        assert!(!result.complete());
        assert!(result.warning().unwrap().contains("网易云歌词请求失败"));
        assert!(result.candidates.iter().any(|c| c.provider == "qq"));
        server.abort();
    }

    #[tokio::test]
    async fn complete_search_can_be_cached_without_a_warning() {
        let (provider, _, server) = fixture(0, true, true).await;
        let result = provider.search("底色", None).await.unwrap();
        assert!(result.complete());
        assert!(result.warning().is_none());
        assert_eq!(result.candidates.len(), 3);
        server.abort();
    }

    #[tokio::test]
    async fn empty_primary_does_not_hide_a_domestic_search_failure() {
        let router =
            Router::new().route("/api/search", get(|| async { Json(serde_json::json!([])) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut provider = LrclibProvider::new().unwrap();
        provider.api_origin = origin.clone();
        provider.fallback_origin = origin.clone();
        provider.qq_origin = origin;
        let result = provider.search("底色", None).await.unwrap();
        assert!(result.candidates.is_empty());
        assert_eq!(result.unavailable_sources, vec!["网易云", "QQ 音乐"]);
        assert!(!result.complete());
        assert!(result.warning().is_some());
        server.abort();
    }

    #[tokio::test]
    async fn successful_empty_netease_catalog_is_not_a_service_failure() {
        let router = Router::new()
            .route("/api/search", get(|| async { Json(serde_json::json!([])) }))
            .route("/api/search/get/web", get(|| async { Json(serde_json::json!({"code":200,"result":{"songs":[]}})) }))
            .route("/cgi-bin/musics.fcg", post(|| async { Json(serde_json::json!({"code":0,"music.search.SearchCgiService":{"code":0,"data":{"body":{"song":{"list":[]}}}}})) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut provider = LrclibProvider::new().unwrap();
        provider.api_origin = origin.clone();
        provider.fallback_origin = origin.clone();
        provider.qq_origin = origin;
        let result = provider.search("不存在的歌词", None).await.unwrap();
        assert!(result.candidates.is_empty());
        assert!(result.complete());
        assert!(result.warning().is_none());
        server.abort();
    }

    #[tokio::test]
    async fn retries_temporary_503_before_returning_results() {
        let (provider, count, server) = fixture(1, false, false).await;
        let results = provider.search("test", None).await.unwrap().candidates;
        assert_eq!(count.load(Ordering::SeqCst), 2);
        assert_eq!(results[0].provider, "lrclib");
        server.abort();
    }

    #[tokio::test]
    async fn switches_provider_when_primary_stays_unavailable() {
        let (provider, count, server) = fixture(usize::MAX, true, false).await;
        let results = provider.search("test", None).await.unwrap().candidates;
        assert_eq!(count.load(Ordering::SeqCst), 3);
        assert_eq!(results[0].provider, "netease");
        assert_eq!(results[0].duration, 120.0);
        assert!(results[0].synced_lyrics.is_some());
        server.abort();
    }

    #[tokio::test]
    async fn all_services_down_returns_actionable_message_without_raw_url() {
        let (provider, count, server) = fixture(usize::MAX, false, false).await;
        let message = provider.search("test", None).await.unwrap_err().to_string();
        assert_eq!(count.load(Ordering::SeqCst), 3);
        assert!(message.contains("手动导入"));
        assert!(!message.contains("http"));
        server.abort();
    }

    #[tokio::test]
    async fn qq_fallback_and_domestic_supplements_restore_by_provider_id() {
        let (provider, _, server) = fixture(usize::MAX, false, true).await;
        let results = provider
            .search("test", Some("artist"))
            .await
            .unwrap()
            .candidates;
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].provider, "qq");
        assert_eq!(
            results[0].translated_lyrics.as_deref(),
            Some("[00:01.00]translated line")
        );
        let restored = provider.selected("qq", 3).await.unwrap().unwrap();
        assert_eq!(restored.translated_lyrics, results[0].translated_lyrics);
        server.abort();
        let (provider, _, server) = fixture(0, true, false).await;
        let selected = provider.selected("netease", 2).await.unwrap().unwrap();
        assert!(selected.translated_lyrics.is_some());
        assert!(selected.romanized_lyrics.is_some());
        server.abort();
    }

    #[tokio::test]
    #[ignore = "requires live domestic music catalog and lyric access"]
    async fn live_domestic_lyrics_have_translation_and_romanization() {
        fn times(text: &str) -> Vec<f64> {
            text.lines()
                .filter_map(|line| {
                    let stamp = line.strip_prefix('[')?.split_once(']')?.0;
                    let (minutes, seconds) = stamp.split_once(':')?;
                    Some(
                        minutes.parse::<f64>().ok()? * 60000.0
                            + seconds.parse::<f64>().ok()? * 1000.0,
                    )
                })
                .collect()
        }
        let provider = LrclibProvider::new().unwrap();
        for source in ["netease", "qq"] {
            let results = provider
                .search_domestic(source, "Lemon", Some("米津玄師"))
                .await
                .unwrap();
            let candidate = results
                .iter()
                .find(|v| v.track_name == "Lemon" && v.translated_lyrics.is_some())
                .expect("original and translated lyrics");
            assert!(
                candidate
                    .synced_lyrics
                    .as_ref()
                    .is_some_and(|s| s.contains('['))
            );
            assert!(candidate.romanized_lyrics.is_some());
            let original = times(candidate.synced_lyrics.as_ref().unwrap());
            for supplement in [&candidate.translated_lyrics, &candidate.romanized_lyrics] {
                let extra = times(supplement.as_ref().unwrap());
                let aligned = extra
                    .iter()
                    .filter(|t| original.iter().any(|o| (o - *t).abs() <= 120.0))
                    .count();
                assert!(
                    aligned >= extra.len() / 2 && aligned >= 8,
                    "supplement timestamps align with original lyrics"
                );
            }
            println!(
                "{source}: id={}, translated={}, romanized={}, word_timed={}",
                candidate.id,
                candidate.translated_lyrics.is_some(),
                candidate.romanized_lyrics.is_some(),
                candidate
                    .synced_lyrics
                    .as_ref()
                    .is_some_and(|text| text.contains('<'))
            );
        }
    }

    #[tokio::test]
    #[ignore = "requires live NetEase network access"]
    async fn live_fallback_returns_chinese_lyrics() {
        let provider = LrclibProvider::new().unwrap();
        let results = provider
            .search_fallback("人间", Some("王菲"))
            .await
            .unwrap();
        assert!(
            results
                .iter()
                .any(|candidate| candidate.synced_lyrics.is_some())
        );
        assert!(
            results
                .iter()
                .all(|candidate| candidate.provider == "netease")
        );
    }

    #[tokio::test]
    #[ignore = "requires live LRCLIB network access"]
    async fn live_search_returns_synced_candidates() {
        let provider = super::LrclibProvider::new().unwrap();
        let results = provider
            .search("Yesterday", Some("The Beatles"))
            .await
            .unwrap()
            .candidates;
        assert!(
            results
                .iter()
                .any(|candidate| candidate.synced_lyrics.is_some())
        );
    }
}
