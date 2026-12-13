//! Matching an Android local file changes only the local library's artwork override.
use super::account::check_account_session;
use super::error::CommandError;
use crate::infrastructure::{
    database::Database,
    repositories::library::{LibraryRepository, LocalAudioTrack, TrackRecord},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{io::Cursor, time::Duration};
use tauri::{AppHandle, State};
use tokio::time::{Instant, sleep_until};

const COVER_SIDE: u32 = 600;
const MAX_INPUT: usize = 5 * 1024 * 1024;
const MAX_JPEG: usize = 192 * 1024;
static NEXT_SEARCH: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);

#[derive(Deserialize)]
struct Details {
    tracks: Vec<LocalAudioTrack>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum MatchResult {
    Matched { track: Box<TrackRecord> },
    Existing,
    NotFound,
    Changed,
}

#[derive(Deserialize)]
struct SearchResult {
    #[serde(default)]
    recordings: Vec<Recording>,
}

#[derive(Deserialize)]
struct Recording {
    title: String,
    #[serde(default, rename = "artist-credit")]
    credit: Vec<Credit>,
    #[serde(default)]
    releases: Vec<Release>,
}

#[derive(Deserialize)]
struct Credit {
    name: String,
    #[serde(default)]
    joinphrase: String,
}

#[derive(Deserialize)]
struct Release {
    id: String,
    title: String,
    status: Option<String>,
}

fn normalized(value: &str) -> String {
    value.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

fn phrase(value: &str) -> String {
    let mut text = String::from("\"");
    for c in value.chars().take(160) {
        if matches!(c, '\\' | '"') {
            text.push('\\');
        }
        text.push(if c.is_control() { ' ' } else { c });
    }
    text.push('"');
    text
}

fn release_candidates(result: SearchResult, title: &str, artist: &str, album: Option<&str>) -> Vec<uuid::Uuid> {
    let title = normalized(title);
    let artist = normalized(artist);
    let album = album.map(normalized).filter(|s| !s.is_empty());
    let mut releases = Vec::new();
    for recording in result.recordings {
        let credit: String = recording.credit.iter().flat_map(|part| [part.name.as_str(), part.joinphrase.as_str()]).collect();
        if title.is_empty() || artist.is_empty() || normalized(&recording.title) != title || normalized(&credit) != artist {
            continue;
        }
        for release in recording.releases {
            let album_match = album.as_ref().is_some_and(|s| *s == normalized(&release.title));
            if album.is_some() && !album_match {
                continue;
            }
            let official = release.status.as_deref() == Some("Official");
            let Ok(candidate) = uuid::Uuid::parse_str(&release.id) else { continue };
            if !releases.iter().any(|(id, _)| *id == candidate) {
                releases.push((candidate, official));
            }
        }
    }
    releases.sort_by_key(|(_, official)| !official);
    releases.into_iter().take(3).map(|(id, _)| id).collect()
}

fn network_error(error: reqwest::Error) -> CommandError {
    CommandError::provider(format!("封面服务请求失败：{}", error.without_url()))
}

async fn bounded_body(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, CommandError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(CommandError::validation("封面服务返回的文件过大"));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn encode_cover(bytes: &[u8]) -> Option<String> {
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(80 * 1024 * 1024);
    reader.limits(limits);
    let decoded = reader.decode().ok()?;
    if decoded.width() < COVER_SIDE || decoded.height() < COVER_SIDE {
        return None;
    }
    let cover = decoded.resize_to_fill(COVER_SIDE, COVER_SIDE, image::imageops::FilterType::Lanczos3).to_rgb8();
    for quality in [84, 72, 60] {
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, quality).encode_image(&cover).ok()?;
        if jpeg.len() <= MAX_JPEG {
            return Some(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)));
        }
    }
    None
}

async fn lookup(title: &str, artist: &str, album: Option<&str>) -> Result<Option<String>, CommandError> {
    let query = format!("recording:{} AND artist:{}{}", phrase(title), phrase(artist), album.map_or_else(String::new, |name| format!(" AND release:{}", phrase(name))));
    let client = reqwest::Client::builder()
        .https_only(true)
        .user_agent(concat!("Bilimusic-fix/", env!("CARGO_PKG_VERSION"), " (https://github.com/knightyq/bilimusic-local-audio)"))
        .timeout(Duration::from_secs(12))
        .build().map_err(network_error)?;
    // MusicBrainz allows no more than one request per second per application.
    {
        let mut next = NEXT_SEARCH.lock().await;
        if let Some(deadline) = *next { sleep_until(deadline).await; }
        *next = Some(Instant::now() + Duration::from_millis(1100));
    }
    let response = client.get("https://musicbrainz.org/ws/2/recording/")
        .query(&[("query", query.as_str()), ("limit", "12"), ("fmt", "json")])
        .send().await.map_err(network_error)?.error_for_status().map_err(network_error)?;
    let result = serde_json::from_slice(&bounded_body(response, 512 * 1024).await?).map_err(CommandError::provider)?;
    for release in release_candidates(result, title, artist, album) {
        let response = client.get(format!("https://coverartarchive.org/release/{release}/front-1200"))
            .send().await.map_err(network_error)?;
        if response.status() == reqwest::StatusCode::NOT_FOUND { continue; }
        let response = response.error_for_status().map_err(network_error)?;
        let bytes = match bounded_body(response, MAX_INPUT).await {
            Ok(bytes) => bytes,
            Err(error) if error.code == "invalid_input" => continue,
            Err(error) => return Err(error),
        };
        if let Some(cover) = tokio::task::spawn_blocking(move || encode_cover(&bytes)).await.map_err(CommandError::provider)? {
            return Ok(Some(cover));
        }
    }
    Ok(None)
}

fn title_artist<'a>(title: &'a str, artist: Option<&'a str>) -> Option<(&'a str, &'a str)> {
    if let Some(artist) = artist.map(str::trim).filter(|s| !s.is_empty() && !matches!(*s, "未知歌手" | "歌手未知")) {
        return Some((title, artist));
    }
    let (artist, title) = title.split_once(" - ")?;
    Some((title.trim(), artist.trim()))
}

#[tauri::command]
pub async fn local_audio_match_cover(
    app: AppHandle,
    database: State<'_, Database>,
    uri: String,
    missing_only: bool,
    expected_account_session: String,
) -> Result<MatchResult, CommandError> {
    {
        let connection = database.0.lock().map_err(CommandError::database)?;
        check_account_session(&connection, &expected_account_session)?;
    }
    let Details { tracks } = serde_json::from_value(tauri_plugin_android_player::local_audio(
        &app, "local_audio_details", json!({"singleTrack": true, "selection": [uri]}),
    ).await.map_err(CommandError::provider)?).map_err(CommandError::provider)?;
    let Some(track) = tracks.into_iter().next() else { return Ok(MatchResult::NotFound); };
    let previous = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        check_account_session(&connection, &expected_account_session)?;
        LibraryRepository::metadata_overrides(&connection, &track.id).map_err(CommandError::database)?
            .map(|metadata| metadata.values).unwrap_or_default()
    };
    if missing_only && previous[3].as_deref().or(track.cover_url.as_deref()).is_some_and(|s| !s.trim().is_empty()) {
        return Ok(MatchResult::Existing);
    }
    let Some((title, artist)) = title_artist(previous[0].as_deref().unwrap_or(&track.title), previous[1].as_deref().or(track.artist.as_deref())) else { return Ok(MatchResult::NotFound); };
    if normalized(title).is_empty() || normalized(artist).is_empty() { return Ok(MatchResult::NotFound); }
    let album = previous[2].as_deref().or(track.album.as_deref()).map(str::trim).filter(|s| !s.is_empty());
    let Some(cover) = lookup(title, artist, album).await? else { return Ok(MatchResult::NotFound); };
    let mut connection = database.0.lock().map_err(CommandError::database)?;
    check_account_session(&connection, &expected_account_session)?;
    let tx = connection.transaction().map_err(CommandError::database)?;
    let current = LibraryRepository::metadata_overrides(&tx, &track.id).map_err(CommandError::database)?
        .map(|metadata| metadata.values).unwrap_or_default();
    if current != previous { return Ok(MatchResult::Changed); }
    LibraryRepository::upsert_local_audio(&tx, &track).map_err(CommandError::database)?;
    tx.execute(
        "INSERT INTO metadata_overrides(track_id,cover_url,source) VALUES(?1,?2,'auto')
         ON CONFLICT(track_id) DO UPDATE SET cover_url=excluded.cover_url,updated_at=CURRENT_TIMESTAMP",
        rusqlite::params![track.id, cover],
    ).map_err(CommandError::database)?;
    let saved = LibraryRepository::get(&tx, &track.id).map_err(CommandError::database)?
        .ok_or_else(|| CommandError::validation("找不到已匹配的本地歌曲"))?;
    tx.commit().map_err(CommandError::database)?;
    Ok(MatchResult::Matched { track: Box::new(saved) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_wrong_artist_and_prefers_an_exact_album() {
        let input = serde_json::from_value(json!({"recordings":[
            {"title":"S.O.N.G", "artist-credit":[{"name":"Other"}], "releases":[{"id":"11111111-1111-1111-1111-111111111111", "title":"Album"}]},
            {"title":"Song", "artist-credit":[{"name":"Artist"}], "releases":[
                {"id":"22222222-2222-2222-2222-222222222222", "title":"Remix"},
                {"id":"33333333-3333-3333-3333-333333333333", "title":"Album", "status":"Official"}]}
        ]})).unwrap();
        assert_eq!(release_candidates(input, "song", "artist", Some("album")), [uuid::Uuid::parse_str("33333333-3333-3333-3333-333333333333").unwrap()]);
    }
}
