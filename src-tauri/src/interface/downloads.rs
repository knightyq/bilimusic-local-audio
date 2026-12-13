use super::error::CommandError;
use crate::infrastructure::database::Database;
use crate::infrastructure::providers::bilibili::{BilibiliProvider, valid_bvid};
use crate::infrastructure::repositories::downloads::{
    DownloadOptions, DownloadRecord, DownloadRepository, RemoveDownloadError, part_path,
};
use crate::infrastructure::repositories::library::{LibraryRepository, TrackRecord};
use crate::infrastructure::repositories::loudness::LoudnessRepository;
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{Manager, State};
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn downloads_list(
    database: State<'_, Database>,
) -> Result<Vec<DownloadRecord>, CommandError> {
    let mut records = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        DownloadRepository::list_with_tracks(&connection).map_err(CommandError::database)?
    };
    tokio::task::spawn_blocking(move || {
        for record in &mut records {
            record.check_file();
        }
        records
    })
    .await
    .map_err(CommandError::database)
}

#[derive(serde::Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
struct DownloadRemovalFailure {
    id: String,
    message: String,
}

#[derive(serde::Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct DownloadRemovalResult {
    failed: Vec<DownloadRemovalFailure>,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_remove_many(
    proxy: State<'_, crate::infrastructure::media_proxy::MediaProxy>,
    database: State<'_, Database>,
    download_ids: Vec<String>,
    expected_account_session: String,
) -> Result<DownloadRemovalResult, CommandError> {
    let connection = database.0.lock().map_err(CommandError::database)?;
    super::account::check_account_session(&connection, &expected_account_session)?;
    let result = remove_downloads(&connection, download_ids);
    let _ = crate::infrastructure::offline_subtitles::prune(
        &connection,
        proxy.cache().ok().map(|cache| cache.as_ref()),
    );
    Ok(result)
}

fn remove_downloads(connection: &rusqlite::Connection, ids: Vec<String>) -> DownloadRemovalResult {
    let mut seen = std::collections::HashSet::new();
    let failed = ids
        .into_iter()
        .filter(|id| seen.insert(id.clone()))
        .filter_map(|id| {
            let message = match DownloadRepository::remove(connection, &id).err()? {
                RemoveDownloadError::Database(error) => error.to_string(),
                RemoveDownloadError::InProgress => "文件正在下载，请完成后再删除".into(),
                RemoveDownloadError::FileUnavailable => {
                    "无法删除下载文件，请确认文件未被占用并重试".into()
                }
            };
            Some(DownloadRemovalFailure { id, message })
        })
        .collect();
    DownloadRemovalResult { failed }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn mobile_download_directory(app: tauri::AppHandle) -> Result<String, CommandError> {
    use tauri::Manager;
    let directory = app
        .path()
        .app_data_dir()
        .map_err(CommandError::database)?
        .join("downloads");
    std::fs::create_dir_all(&directory).map_err(CommandError::database)?;
    Ok(directory.to_string_lossy().into_owned())
}

#[cfg(any(target_os = "android", all(test, desktop)))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn android_download_destination(
    app: tauri::AppHandle,
    action: String,
) -> Result<serde_json::Value, CommandError> {
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, action);
        Err(CommandError::validation("UNSUPPORTED_PLATFORM"))
    }
    #[cfg(target_os = "android")]
    {
        tauri_plugin_android_player::download_destination(&app, &action)
            .await
            .map_err(CommandError::provider)
    }
}

// The system supplies this directory to the native host. Never take an export
// destination or a private source path from web content.
#[cfg(target_env = "ohos")]
async fn export_harmony_music(
    app: &tauri::AppHandle,
    database: &Database,
    session: &str,
    paths: Vec<std::path::PathBuf>,
) -> Result<(), CommandError> {
    let directory = tauri_plugin_ohos_player::download_directory(app)
        .await
        .map_err(CommandError::provider)?;
    for source in paths {
        {
            let connection = database.0.lock().map_err(CommandError::database)?;
            super::account::check_account_session(&connection, session)?;
        }
        let root = directory.clone();
        tokio::task::spawn_blocking(move || copy_public_download(&source, &root))
            .await
            .map_err(CommandError::database)?
            .map_err(|_| {
                CommandError::provider("保存到系统下载目录失败，请检查剩余空间后在下载列表重新导出")
            })?;
    }
    Ok(())
}

#[cfg(any(target_env = "ohos", test))]
fn copy_public_download(source: &std::path::Path, root: &std::path::Path) -> std::io::Result<()> {
    use std::fs::{File, OpenOptions};
    use std::io::{Error, ErrorKind, Read};
    let mut input = File::open(source)?;
    let name = source.file_name().ok_or(ErrorKind::InvalidInput)?;
    let mut path = root.join(name);
    for index in 1..=1000 {
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut output) => {
                let result = std::io::copy(&mut input, &mut output).and_then(|_| output.sync_all());
                if result.is_err() {
                    let _ = std::fs::remove_file(&path);
                }
                return result;
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                // A repeated export is a no-op only when the bytes actually match.
                let meta = path.symlink_metadata()?;
                if meta.is_file() && meta.len() == input.metadata()?.len() {
                    let mut current = File::open(&path)?;
                    let mut left = vec![0; 65536];
                    let mut right = vec![0; 65536];
                    loop {
                        let n = input.read(&mut left)?;
                        if n == 0 {
                            return Ok(());
                        }
                        if current.read_exact(&mut right[..n]).is_err() || left[..n] != right[..n] {
                            input = File::open(source)?;
                            break;
                        }
                    }
                }
                let stem = source.file_stem().unwrap_or(name).to_string_lossy();
                let ext = source
                    .extension()
                    .map(|x| format!(".{}", x.to_string_lossy()))
                    .unwrap_or_default();
                path = root.join(format!("{stem} ({index}){ext}"));
            }
            Err(e) => return Err(e),
        }
    }
    Err(Error::from(ErrorKind::AlreadyExists))
}

#[cfg(any(
    target_os = "android",
    target_os = "ios",
    target_env = "ohos",
    all(test, desktop)
))]
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn mobile_export_download(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    download_ids: Vec<String>,
    expected_account_session: String,
) -> Result<(), CommandError> {
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    {
        let _ = (app, database, download_ids, expected_account_session);
        Err(CommandError::validation("UNSUPPORTED_PLATFORM"))
    }
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    {
        use tauri::Manager;
        let directory = app
            .path()
            .app_data_dir()
            .map_err(CommandError::database)?
            .join("downloads")
            .canonicalize()
            .map_err(CommandError::database)?;
        let paths = {
            let connection = database.0.lock().map_err(CommandError::database)?;
            super::account::check_account_session(&connection, &expected_account_session)?;
            download_export_paths(&connection, &directory, &download_ids)?
        };
        #[cfg(target_env = "ohos")]
        return export_harmony_music(&app, &database, &expected_account_session, paths).await;
        #[cfg(target_os = "ios")]
        return tauri_plugin_ios_player::export_download(&app, &paths)
            .await
            .map_err(CommandError::database);
        #[cfg(target_os = "android")]
        {
            for path in paths {
                {
                    let connection = database.0.lock().map_err(CommandError::database)?;
                    super::account::check_account_session(&connection, &expected_account_session)?;
                }
                tauri_plugin_android_player::save_download_replacing(&app, &path)
                    .await
                    .map_err(CommandError::provider)?;
            }
            Ok(())
        }
    }
}

#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos", test))]
fn download_export_paths(
    connection: &rusqlite::Connection,
    directory: &std::path::Path,
    ids: &[String],
) -> Result<Vec<std::path::PathBuf>, CommandError> {
    use rusqlite::OptionalExtension;
    let mut paths = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut query = connection
        .prepare_cached("SELECT target_path FROM downloads WHERE id=?1 AND status='completed'")
        .map_err(CommandError::database)?;
    for id in ids {
        if !seen.insert(id) {
            continue;
        }
        let target: String = query
            .query_row([id], |row| row.get(0))
            .optional()
            .map_err(CommandError::database)?
            .ok_or_else(|| CommandError::validation("找不到已下载的歌曲"))?;
        let path = std::path::PathBuf::from(target)
            .canonicalize()
            .map_err(CommandError::database)?;
        if !path.starts_with(directory) || !path.is_file() {
            return Err(CommandError::validation("下载文件不可用"));
        }
        paths.push(path);
    }
    if paths.is_empty() {
        return Err(CommandError::validation("请选择要导出的下载"));
    }
    Ok(paths)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DownloadControl {
    Run,
    Pause,
    Cancel,
}

type DownloadKey = (String, String);

#[derive(Default)]
pub struct ActiveDownloads(Mutex<HashMap<DownloadKey, watch::Sender<DownloadControl>>>);

struct ActiveDownload<'a> {
    active: &'a ActiveDownloads,
    key: DownloadKey,
    signal: watch::Receiver<DownloadControl>,
}

impl ActiveDownload<'_> {
    async fn interrupt<T>(
        &mut self,
        future: impl std::future::Future<Output = T>,
    ) -> std::io::Result<T> {
        tokio::select! {
            biased;
            _ = self.signal.wait_for(|signal| *signal != DownloadControl::Run) =>
                Err(std::io::Error::from(std::io::ErrorKind::Interrupted)),
            value = future => Ok(value),
        }
    }

    fn retire(&self) {
        self.active.0.lock().unwrap().remove(&self.key);
    }
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DownloadOutcome {
    Completed,
    Skipped,
    Paused,
    Cancelled,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_pause(
    database: State<'_, Database>,
    active: State<'_, ActiveDownloads>,
    download_id: String,
    expected_account_session: String,
) -> Result<bool, CommandError> {
    control_download(
        &database,
        &active,
        download_id,
        expected_account_session,
        DownloadControl::Pause,
    )
    .await
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_cancel(
    database: State<'_, Database>,
    active: State<'_, ActiveDownloads>,
    download_id: String,
    expected_account_session: String,
) -> Result<bool, CommandError> {
    control_download(
        &database,
        &active,
        download_id,
        expected_account_session,
        DownloadControl::Cancel,
    )
    .await
}

async fn control_download(
    database: &Database,
    active: &ActiveDownloads,
    id: String,
    session: String,
    control: DownloadControl,
) -> Result<bool, CommandError> {
    let key = (session, id);
    let sender = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        super::account::check_account_session(&connection, &key.0)?;
        let sender = active.0.lock().unwrap().get(&key).cloned();
        if let Some(sender) = &sender {
            // Once requested, cancellation takes precedence over pausing.
            sender.send_modify(|signal| {
                if *signal != DownloadControl::Cancel {
                    *signal = control;
                }
            });
        } else {
            return match DownloadRepository::status(&connection, &key.1)
                .map_err(CommandError::database)?
                .as_deref()
            {
                Some("queued") if control == DownloadControl::Pause => {
                    DownloadRepository::pause(&connection, &key.1).map_err(CommandError::database)
                }
                Some("paused") if control == DownloadControl::Pause => Ok(true),
                Some("queued" | "paused") => {
                    DownloadRepository::remove(&connection, &key.1)
                        .map_err(|_| CommandError::validation("无法移除下载任务，请重试"))?;
                    Ok(true)
                }
                _ => Ok(false),
            };
        }
        sender
    };
    if let Some(sender) = sender {
        sender.closed().await;
    }
    let connection = database.0.lock().map_err(CommandError::database)?;
    super::account::check_account_session(&connection, &key.0)?;
    let status = DownloadRepository::status(&connection, &key.1).map_err(CommandError::database)?;
    Ok(match control {
        DownloadControl::Pause => status.as_deref() == Some("paused"),
        DownloadControl::Cancel => status.is_none(),
        DownloadControl::Run => false,
    })
}

/// Arguments for [`download_track_v2`].
///
/// Tauri deserializes command arguments one by one, so a parameter object is
/// the only way to keep this command readable without an arity suppression.
#[derive(serde::Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DownloadTrackRequest {
    pub expected_account_session: String,
    pub track_id: String,
    pub bvid: String,
    pub cid: i64,
    pub title: String,
    pub target_directory: String,
    pub skip_existing: Option<bool>,
    pub audio_id: Option<u32>,
    pub export_format: Option<String>,
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_track_v2(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    request: DownloadTrackRequest,
) -> Result<bool, CommandError> {
    let active = app.state::<ActiveDownloads>();
    run_download(
        &app,
        &database,
        &provider,
        &active,
        uuid::Uuid::new_v4().to_string(),
        request,
    )
    .await
    .map(|outcome| matches!(outcome, DownloadOutcome::Completed))
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn download_run(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    active: State<'_, ActiveDownloads>,
    download_id: String,
    request: DownloadTrackRequest,
) -> Result<DownloadOutcome, CommandError> {
    if !uuid::Uuid::parse_str(&download_id).is_ok_and(|id| id.to_string() == download_id) {
        return Err(CommandError::validation("无效的下载任务标识"));
    }
    run_download(&app, &database, &provider, &active, download_id, request).await
}

async fn run_download(
    app: &tauri::AppHandle,
    database: &Database,
    provider: &BilibiliProvider,
    active: &ActiveDownloads,
    download_id: String,
    request: DownloadTrackRequest,
) -> Result<DownloadOutcome, CommandError> {
    let DownloadTrackRequest {
        expected_account_session,
        track_id,
        bvid,
        cid,
        title,
        target_directory,
        skip_existing,
        audio_id,
        export_format,
    } = request;
    use crate::infrastructure::diagnostics::{Area, Outcome, Step, Trace};
    let expected_profile = {
        let connection = database.0.lock().map_err(CommandError::database)?;
        super::account::check_account_session(&connection, &expected_account_session)?;
        crate::interface::media::profile(database)
    };
    let mut trace = Trace::for_profile(app, expected_profile, Area::Download);
    trace.event.bvid = Some(bvid.clone());
    trace.event.cid = u64::try_from(cid).ok();
    trace.event.requested_quality = audio_id;
    let mut stage = Step::Destination;
    trace.emit(stage, Outcome::Started, None);
    let operation = async {
        if !valid_bvid(&bvid) || cid <= 0 || track_id != format!("bilibili:{bvid}:{cid}") {
            return Err(CommandError::validation("无效的下载歌曲标识"));
        }
        let directory = std::path::PathBuf::from(target_directory)
            .canonicalize()
            .map_err(|_| CommandError::validation("下载目录不存在或不可访问"))?;
        if !directory.is_dir() {
            return Err(CommandError::validation("下载位置不是目录"));
        }
        #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
        {
            let allowed = app
                .path()
                .app_data_dir()
                .map_err(CommandError::database)?
                .join("downloads")
                .canonicalize()
                .map_err(CommandError::database)?;
            if directory != allowed {
                return Err(CommandError::validation("移动端下载仅写入应用私有目录"));
            }
        }
        #[cfg(target_os = "android")]
        if !tauri_plugin_android_player::download_destination(&app, "status")
            .await
            .map_err(CommandError::provider)?
            .get("available")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            return Err(CommandError::validation("请先选择或重新授权下载目录"));
        }

        let requested_audio = audio_id.unwrap_or(0);
        if requested_audio > 40000 {
            return Err(CommandError::validation("不支持的下载音质"));
        }
        let export_format = export_format.as_deref().unwrap_or("auto");
        if !["auto", "original", "flac"].contains(&export_format) {
            return Err(CommandError::validation("不支持的下载格式"));
        }

        let (mut job, track, existing) = {
            let connection = database.0.lock().map_err(CommandError::database)?;
            super::account::check_account_session(&connection, &expected_account_session)?;
            let track = LibraryRepository::get(&connection, &track_id)
                .map_err(CommandError::database)?
                .ok_or_else(|| CommandError::validation("请先播放歌曲再下载"))?;
            let key = (expected_account_session.clone(), download_id.clone());
            if active.0.lock().unwrap().contains_key(&key) {
                return Err(CommandError::validation("这首歌曲已有下载任务"));
            }
            let duplicate: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM downloads WHERE track_id=?1 AND id<>?2
             AND status IN ('queued','downloading','paused'))",
                    [&track_id, &download_id],
                    |row| row.get(0),
                )
                .map_err(CommandError::database)?;
            if duplicate {
                return Err(CommandError::validation("这首歌曲已有下载任务"));
            }
            let existing = if skip_existing.unwrap_or(false) {
                DownloadRepository::existing_file(&connection, &track_id)
                    .map_err(CommandError::database)?
            } else {
                None
            };
            let options = DownloadOptions {
                directory: directory.to_string_lossy().into_owned(),
                audio_id: requested_audio,
                export_format: export_format.to_owned(),
                skip_existing: skip_existing.unwrap_or(false),
            };
            DownloadRepository::start(&connection, &download_id, &track_id, &options)
                .map_err(CommandError::database)?;
            let (sender, signal) = watch::channel(DownloadControl::Run);
            active.0.lock().unwrap().insert(key.clone(), sender);
            (
                ActiveDownload {
                    active,
                    key,
                    signal,
                },
                track,
                existing,
            )
        };
        let temporary = part_path(&directory, &download_id, false);
        let converted = part_path(&directory, &download_id, true);
        let result = async {
            #[cfg(target_env = "ohos")]
            if let Some(path) = existing.as_deref() {
                let source = std::fs::canonicalize(path).map_err(CommandError::database)?;
                if source.parent() != Some(directory.as_path()) || !source.is_file() {
                    return Err(CommandError::validation("下载文件不可用"));
                }
                stage = Step::Export;
                trace.emit(stage, Outcome::Started, None);
                export_harmony_music(app, database, &expected_account_session, vec![source])
                    .await?;
                return Ok(None);
            }
            #[cfg(not(any(target_os = "android", target_env = "ohos")))]
            if existing.is_some() {
                return Ok(None);
            }
            #[cfg(target_os = "android")]
            if let Some(path) = existing
                .as_deref()
                .map(std::path::Path::new)
                .filter(|path| path.parent() == Some(directory.as_path()))
            {
                trace.emit(stage, Outcome::Succeeded, None);
                stage = Step::Export;
                trace.emit(stage, Outcome::Started, None);
                tauri_plugin_android_player::restore_download(app, path)
                    .await
                    .map_err(CommandError::provider)?;
                return Ok(None);
            }
            trace.emit(stage, Outcome::Succeeded, None);
            stage = Step::Source;
            trace.emit(stage, Outcome::Started, None);
            let source = job
                .interrupt(provider.playback_source_with_quality(&bvid, cid, requested_audio))
                .await
                .map_err(CommandError::provider)?
                .map_err(CommandError::bilibili)?;
            let format = download_media_format(&source, requested_audio, export_format)?;
            let loudness = job
                .interrupt(provider.cached_loudness(&bvid, cid))
                .await
                .map_err(CommandError::provider)?;
            trace.event.actual_quality = Some(source.quality_id);
            trace.event.codec = Some(source.codecs.clone());
            let target = directory.join(download_filename(
                &title,
                &bvid,
                cid,
                &format.quality_tag,
                format.extension,
            ));

            trace.emit(stage, Outcome::Succeeded, None);
            stage = Step::Transfer;
            trace.emit(stage, Outcome::Started, None);
            let transfer: Result<i64, Box<dyn std::error::Error + Send + Sync>> = async {
                let client = reqwest::Client::builder()
                    .timeout(std::time::Duration::from_secs(600))
                    .user_agent("Mozilla/5.0 Resonance/0.1")
                    .build()?;
                let urls = std::iter::once(source.audio_url)
                    .chain(source.backup_urls)
                    .collect::<Vec<_>>();
                let (mut response, _) = job
                    .interrupt(crate::infrastructure::media_proxy::fetch_upstream(
                        &client, &urls, None,
                    ))
                    .await?
                    .map_err(std::io::Error::other)?;
                trace.event.http = Some(response.status().as_u16());
                let total = response.content_length().map(|value| value as i64);
                if let Ok(connection) = database.0.lock()
                    && super::account::check_account_session(&connection, &expected_account_session)
                        .is_ok()
                {
                    let _ = DownloadRepository::progress(&connection, &download_id, 0, total);
                }
                let mut file = tokio::fs::File::create(&temporary).await?;
                let mut received = 0_i64;
                let mut last_reported = 0_i64;
                while let Some(chunk) = job
                    .interrupt(response.chunk())
                    .await?
                    .map_err(reqwest::Error::without_url)?
                {
                    file.write_all(&chunk).await?;
                    received += chunk.len() as i64;
                    if received - last_reported >= 512 * 1024 {
                        let connection = database
                            .0
                            .lock()
                            .map_err(|_| std::io::Error::other("数据库正忙"))?;
                        if super::account::check_account_session(
                            &connection,
                            &expected_account_session,
                        )
                        .is_err()
                        {
                            return Err(std::io::Error::other("账号已变更").into());
                        }
                        DownloadRepository::progress(&connection, &download_id, received, total)?;
                        last_reported = received;
                    }
                }
                if received == 0 || total.is_some_and(|total| received != total) {
                    return Err(std::io::Error::other("音频下载不完整，请重新下载").into());
                }
                file.flush().await?;
                drop(file);
                trace.event.bytes = Some(received as u64);
                if format.extract_flac {
                    trace.emit(stage, Outcome::Succeeded, None);
                    stage = Step::Convert;
                    trace.emit(stage, Outcome::Started, None);
                    let input = temporary.clone();
                    let output = converted.clone();
                    received = tokio::task::spawn_blocking(move || {
                        crate::infrastructure::flac_export::export(&input, &output)
                    })
                    .await?? as i64;
                    write_download_tags(&converted, &format, &track, &title, &bvid, cid).await;
                } else {
                    write_download_tags(&temporary, &format, &track, &title, &bvid, cid).await;
                }

                Ok(received)
            }
            .await;
            let received =
                transfer.map_err(|error| CommandError::provider(format!("下载失败: {error}")))?;
            let output = if format.extract_flac {
                &converted
            } else {
                &temporary
            };

            {
                let connection = database.0.lock().map_err(CommandError::database)?;
                super::account::check_account_session(&connection, &expected_account_session)?;
                if *job.signal.borrow() != DownloadControl::Run {
                    return Ok(None);
                }
                // Serialize publication with pause/cancel and account changes.
                std::fs::rename(output, &target).map_err(CommandError::provider)?;
                DownloadRepository::set_target(
                    &connection,
                    &download_id,
                    &target.to_string_lossy(),
                )
                .map_err(CommandError::database)?;
                job.retire();
            }
            let received =
                std::fs::metadata(&target).map_or(received, |metadata| metadata.len() as i64);
            #[cfg(target_os = "android")]
            {
                trace.emit(stage, Outcome::Succeeded, None);
                stage = Step::Export;
                trace.emit(stage, Outcome::Started, None);
                tauri_plugin_android_player::save_download_replacing(app, &target)
                    .await
                    .map_err(CommandError::provider)?;
            }
            Ok::<_, CommandError>(Some((received, loudness)))
        }
        .await;
        let _ = tokio::fs::remove_file(&temporary).await;
        let _ = tokio::fs::remove_file(&converted).await;
        let connection = database.0.lock().map_err(CommandError::database)?;
        job.retire();
        super::account::check_account_session(&connection, &expected_account_session)?;
        match *job.signal.borrow() {
            DownloadControl::Pause => {
                DownloadRepository::pause(&connection, &download_id)
                    .map_err(CommandError::database)?;
                return Ok(DownloadOutcome::Paused);
            }
            DownloadControl::Cancel => {
                remove_unfinished(&connection, &download_id)?;
                return Ok(DownloadOutcome::Cancelled);
            }
            DownloadControl::Run => {}
        }
        match result {
            Ok(Some((received, loudness))) => {
                trace.emit(stage, Outcome::Succeeded, None);
                stage = Step::Database;
                trace.emit(stage, Outcome::Started, None);
                DownloadRepository::complete(&connection, &download_id, received)
                    .map_err(CommandError::database)?;
                if let Some(descriptor) = loudness.as_ref() {
                    let _ = LoudnessRepository::save_for_session(
                        &connection,
                        &expected_account_session,
                        descriptor,
                    );
                }
                Ok(DownloadOutcome::Completed)
            }
            Ok(None) => {
                remove_unfinished(&connection, &download_id)?;
                Ok(DownloadOutcome::Skipped)
            }
            Err(error) => {
                let _ = DownloadRepository::fail(&connection, &download_id, &error.message);
                Err(error)
            }
        }
    }
    .await;
    if matches!(operation, Ok(DownloadOutcome::Completed)) {
        crate::infrastructure::offline_media::schedule(
            app,
            track_id.clone(),
            bvid,
            cid,
            expected_account_session.clone(),
            None,
        );
        crate::infrastructure::lyric_sidecar::export(app, &track_id).await;
    }
    // Commit the offline copy first so a failed public export can be retried
    // from Downloads without downloading the song again.
    #[cfg(target_env = "ohos")]
    let operation = if matches!(operation, Ok(DownloadOutcome::Completed)) {
        trace.emit(stage, Outcome::Succeeded, None);
        stage = Step::Export;
        trace.emit(stage, Outcome::Started, None);
        mobile_export_download(
            app.clone(),
            app.state::<Database>(),
            vec![download_id],
            expected_account_session,
        )
        .await
        .map(|()| DownloadOutcome::Completed)
    } else {
        operation
    };
    match &operation {
        Ok(DownloadOutcome::Completed) => trace.emit(stage, Outcome::Succeeded, None),
        Ok(_) => trace.emit(stage, Outcome::Skipped, None),
        Err(error) => trace.emit(
            stage,
            Outcome::Failed,
            Some(match (stage, error.code) {
                (Step::Destination, "invalid_input") => "permission_denied",
                (Step::Convert, _) => "convert_failed",
                (Step::Export, _) => "export_failed",
                (Step::Transfer, _) => "transfer_failed",
                (_, code) => code,
            }),
        ),
    }
    operation
}

fn remove_unfinished(connection: &rusqlite::Connection, id: &str) -> Result<(), CommandError> {
    DownloadRepository::pause(connection, id).map_err(CommandError::database)?;
    DownloadRepository::remove(connection, id)
        .map_err(|_| CommandError::validation("无法移除下载任务，请重试"))
}

/// Deprecated flat-argument form of [`download_track_v2`], kept for plugin and
/// older frontend builds. New callers must use the `_v2` command.
#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
#[expect(
    clippy::too_many_arguments,
    reason = "deprecated flat IPC shim; use download_track_v2"
)]
pub async fn download_track(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    provider: State<'_, BilibiliProvider>,
    expected_account_session: String,
    track_id: String,
    bvid: String,
    cid: i64,
    title: String,
    target_directory: String,
    skip_existing: Option<bool>,
    audio_id: Option<u32>,
    export_format: Option<String>,
) -> Result<bool, CommandError> {
    eprintln!(
        "[deprecated] download_track is deprecated; use download_track_v2 with a request object"
    );
    download_track_v2(
        app,
        database,
        provider,
        DownloadTrackRequest {
            expected_account_session,
            track_id,
            bvid,
            cid,
            title,
            target_directory,
            skip_existing,
            audio_id,
            export_format,
        },
    )
    .await
}

/// Writes the embedded tag while the file still has its temporary name.
///
/// Tagging is best effort: the caller keeps the download when this fails, and
/// containers without a portable tag are skipped by `audio_tags`.
async fn write_download_tags(
    path: &std::path::Path,
    format: &DownloadMediaFormat,
    track: &TrackRecord,
    title: &str,
    bvid: &str,
    cid: i64,
) {
    if format.embedded_flac || !crate::infrastructure::audio_tags::supported(format.extension) {
        return;
    }
    let cover = download_cover(track.cover_url.as_deref()).await;
    let tags = crate::infrastructure::audio_tags::TrackTags {
        title: title.to_owned(),
        artist: track.artist.clone(),
        album: track.album.clone(),
        comment: Some(format!("BiliMusic · {bvid} · cid {cid}")),
        cover: cover.map(|data| crate::infrastructure::audio_tags::Cover { data }),
    };
    let path = path.to_path_buf();
    let extension = format.extension;
    let _ = tokio::task::spawn_blocking(move || {
        crate::infrastructure::audio_tags::write(&path, extension, &tags)
    })
    .await;
}

// Covers are optional decoration, so a slow or oversized image must not delay
// the download: both the request and the accepted bytes are capped.
const COVER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
const COVER_LIMIT: usize = 2 * 1024 * 1024;

async fn download_cover(url: Option<&str>) -> Option<Vec<u8>> {
    let client = reqwest::Client::builder()
        .timeout(COVER_TIMEOUT)
        .build()
        .ok()?;
    let mut response = client
        .get(url?)
        .header(reqwest::header::REFERER, "https://www.bilibili.com")
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let image = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("image/"));
    if !image {
        return None;
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if data.len() + chunk.len() > COVER_LIMIT {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    (!data.is_empty()).then_some(data)
}

struct DownloadMediaFormat {
    extension: &'static str,
    quality_tag: String,
    extract_flac: bool,
    /// FLAC kept inside an MP4 container. Rewriting that tag is not safe, so the
    /// download is left untagged instead of risking a damaged file.
    embedded_flac: bool,
}

fn download_media_format(
    source: &crate::infrastructure::providers::bilibili::PlaybackSource,
    requested_audio: u32,
    export_format: &str,
) -> Result<DownloadMediaFormat, CommandError> {
    if requested_audio != 0 && source.quality_id != requested_audio {
        return Err(CommandError::validation(
            "当前视频或账号无法获取所选音质，请重新选择",
        ));
    }
    let lossless = source.codecs.eq_ignore_ascii_case("flac");
    if export_format == "flac" && !lossless {
        return Err(CommandError::validation(
            "当前音源没有可用的无损音轨，请选择 AAC 或其他视频",
        ));
    }
    let original_extension = audio_download_extension(&source.mime_type, &source.codecs)
        .ok_or_else(|| CommandError::validation("这个音频格式暂不支持下载"))?;
    let extract_flac = lossless && original_extension == "m4a" && export_format != "original";
    let quality_tag = if original_extension == "mp4" {
        "Original".to_owned()
    } else if lossless {
        "HiRes".to_owned()
    } else {
        format!("AAC-{}k", (source.bandwidth + 500) / 1000)
    };
    Ok(DownloadMediaFormat {
        extension: if extract_flac {
            "flac"
        } else {
            original_extension
        },
        embedded_flac: lossless && original_extension == "m4a" && !extract_flac,
        quality_tag,
        extract_flac,
    })
}

// Preserve the source container. Bilibili Hi-Res is usually FLAC inside MP4:
// renaming those bytes to .flac or .mp3 does not convert the audio.
fn audio_download_extension(mime: &str, codecs: &str) -> Option<&'static str> {
    match mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "audio/mp4" | "application/mp4" => Some("m4a"),
        "video/mp4" => Some("mp4"),
        "audio/flac" | "audio/x-flac" => Some("flac"),
        "audio/aac" | "audio/x-aac" => Some("aac"),
        "audio/mpeg" => Some("mp3"),
        "" if codecs.starts_with("mp4a") || codecs.eq_ignore_ascii_case("flac") => Some("m4a"),
        _ => None,
    }
}

// Leave room within the 255-byte limit for Android MediaStore's pending prefix.
const MAX_DOWNLOAD_FILENAME_BYTES: usize = 235;

fn download_filename(
    title: &str,
    bvid: &str,
    cid: i64,
    quality_tag: &str,
    extension: &str,
) -> String {
    let suffix = format!("-{bvid}-{cid}-{quality_tag}.{extension}");
    let title = safe_filename(title, MAX_DOWNLOAD_FILENAME_BYTES - suffix.len());
    format!("{title}{suffix}")
}

fn safe_filename(title: &str, max_bytes: usize) -> String {
    let mut value = String::new();
    for character in title
        .chars()
        .filter(|character| {
            !matches!(
                character,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            ) && !character.is_control()
        })
        .take(80)
    {
        if value.len() + character.len_utf8() > max_bytes {
            break;
        }
        value.push(character);
    }
    let value = value.trim().trim_matches('.');
    if value.is_empty() {
        "未命名歌曲".into()
    } else {
        value.into()
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn removing_an_inactive_task_is_scoped_and_clears_queued_and_paused_records() {
        use super::{
            ActiveDownloads, Database, DownloadControl, DownloadRepository, control_download,
        };
        use crate::infrastructure::{database::account_session, migrations::migrate};
        use rusqlite::Connection;

        let connection = Connection::open_in_memory().unwrap();
        migrate(&connection).unwrap();
        connection.execute_batch(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVtest',1);
             INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','Track');",
        ).unwrap();
        for id in ["queued", "paused"] {
            DownloadRepository::create(&connection, id, "track", "/tmp/music.part").unwrap();
        }
        DownloadRepository::pause(&connection, "paused").unwrap();
        let session = account_session(&connection).unwrap();
        let database = Database(connection.into(), std::path::PathBuf::new());
        let active = ActiveDownloads::default();
        assert!(
            control_download(
                &database,
                &active,
                "queued".into(),
                "expired".into(),
                DownloadControl::Cancel
            )
            .await
            .is_err()
        );
        for id in ["queued", "paused"] {
            assert!(
                control_download(
                    &database,
                    &active,
                    id.into(),
                    session.clone(),
                    DownloadControl::Cancel
                )
                .await
                .unwrap()
            );
            assert!(
                DownloadRepository::status(&database.0.lock().unwrap(), id)
                    .unwrap()
                    .is_none()
            );
            assert!(
                !control_download(
                    &database,
                    &active,
                    id.into(),
                    session.clone(),
                    DownloadControl::Cancel
                )
                .await
                .unwrap()
            );
        }
    }

    #[test]
    fn removing_all_downloads_leaves_only_active_and_reports_its_id_once() {
        use super::{DownloadRepository, remove_downloads};
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        connection.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1); INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
        let path =
            std::env::temp_dir().join(format!("bilimusic-test-{}.m4a", uuid::Uuid::new_v4()));
        let missing = path.with_extension("missing");
        let active = path.with_extension("part");
        std::fs::write(&path, b"fixture").unwrap();
        for (id, target) in [
            ("saved", &path),
            ("failed", &missing),
            ("active", &active),
            ("missing", &missing),
        ] {
            DownloadRepository::create(&connection, id, "track", target.to_str().unwrap()).unwrap();
        }
        DownloadRepository::complete(&connection, "saved", 7).unwrap();
        DownloadRepository::complete(&connection, "missing", 7).unwrap();
        DownloadRepository::fail(&connection, "failed", "fixture").unwrap();
        DownloadRepository::progress(&connection, "active", 0, None).unwrap();

        let result = remove_downloads(
            &connection,
            ["active", "saved", "missing", "failed", "active"]
                .into_iter()
                .map(String::from)
                .collect(),
        );
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.failed[0].id, "active");
        assert!(!path.exists());
        let records = DownloadRepository::list(&connection).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, "active");
    }

    #[test]
    fn download_extension_preserves_the_container_even_for_lossless_audio() {
        assert_eq!(
            super::audio_download_extension("audio/mp4", "fLaC"),
            Some("m4a")
        );
        assert_eq!(
            super::audio_download_extension("audio/mp4; codecs=mp4a.40.2", "mp4a.40.2"),
            Some("m4a")
        );
        assert_eq!(
            super::audio_download_extension("audio/flac", "flac"),
            Some("flac")
        );
        assert_eq!(
            super::audio_download_extension("audio/aac", "mp4a.40.2"),
            Some("aac")
        );
        assert_eq!(
            super::audio_download_extension("text/html", "mp4a.40.2"),
            None
        );
    }
    #[test]
    fn filename_removes_cross_platform_reserved_characters() {
        assert_eq!(super::safe_filename("a/b:c*?\"<>|", 80), "abc");
        assert_eq!(super::safe_filename("...", 80), "未命名歌曲");
    }

    #[test]
    fn downloads_keep_progressive_mp4_and_reject_unavailable_explicit_quality() {
        use super::{download_filename, download_media_format};
        use crate::infrastructure::providers::bilibili::PlaybackSource;
        let source = PlaybackSource {
            quality_id: 0,
            audio_url: "https://cdn.test/sample.mp4".into(),
            backup_urls: vec![],
            mime_type: "video/mp4".into(),
            codecs: String::new(),
            bandwidth: 321_907,
        };
        for export in ["auto", "original"] {
            let format = download_media_format(&source, 0, export).unwrap();
            assert!(!format.extract_flac);
            assert_eq!(format.extension, "mp4");
            assert_eq!(
                download_filename(
                    "Sample",
                    "BV1fs411U7ot",
                    3939226,
                    &format.quality_tag,
                    format.extension
                ),
                "Sample-BV1fs411U7ot-3939226-Original.mp4"
            );
        }
        assert!(download_media_format(&source, 0, "flac").is_err());
        assert!(download_media_format(&source, 30280, "auto").is_err());
    }

    #[test]
    fn download_filename_fits_media_store_without_cutting_multibyte_characters() {
        use super::download_filename;

        let bvid = "BV1v5wyzBESJ";
        let cid = 25_704_793_303;
        let suffix = format!("-{bvid}-{cid}-HiRes.flac");
        for character in ["歌", "🎵"] {
            let title = character.repeat(80);
            let filename = download_filename(&title, bvid, cid, "HiRes", "flac");
            assert!(format!(".pending-1795573281-{filename}").len() <= 255);
            let truncated_title = filename.strip_suffix(&suffix).unwrap();
            assert!(title.starts_with(truncated_title));
            assert!(truncated_title.len() + character.len() + suffix.len() > 235);
        }
        assert_eq!(
            download_filename("歌名", bvid, cid, "AAC-192k", "m4a"),
            format!("歌名-{bvid}-{cid}-AAC-192k.m4a")
        );
    }

    #[test]
    fn flac_kept_inside_mp4_is_not_rewritten_for_tags() {
        use super::download_media_format;
        use crate::infrastructure::providers::bilibili::PlaybackSource;
        let source = |quality_id: u32, mime: &str, codecs: &str| PlaybackSource {
            quality_id,
            audio_url: "https://cdn.test/sample.m4a".into(),
            backup_urls: vec![],
            mime_type: mime.into(),
            codecs: codecs.into(),
            bandwidth: 1_000_000,
        };

        // Keeping the original container leaves FLAC inside MP4.
        let kept =
            download_media_format(&source(30251, "audio/mp4", "fLaC"), 30251, "original").unwrap();
        assert_eq!(kept.extension, "m4a");
        assert!(!kept.extract_flac);
        assert!(kept.embedded_flac);

        // The default export extracts a real FLAC file, which is tagged.
        let extracted =
            download_media_format(&source(30251, "audio/mp4", "fLaC"), 30251, "auto").unwrap();
        assert_eq!(extracted.extension, "flac");
        assert!(extracted.extract_flac);
        assert!(!extracted.embedded_flac);

        // AAC in MP4 is a normal `ilst` target.
        let aac =
            download_media_format(&source(30280, "audio/mp4", "mp4a.40.2"), 30280, "auto").unwrap();
        assert_eq!(aac.extension, "m4a");
        assert!(!aac.embedded_flac);
    }
}

#[cfg(test)]
mod export_tests {
    use super::*;

    #[test]
    fn harmony_export_preserves_files_and_reuses_identical_copies() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let public = root.join("Download");
        std::fs::create_dir_all(&public).unwrap();
        let song = root.join("歌 手.flac");
        std::fs::write(&song, b"song").unwrap();
        std::fs::write(public.join("歌 手.flac"), b"user").unwrap();
        copy_public_download(&song, &public).unwrap();
        copy_public_download(&song, &public).unwrap();
        assert_eq!(std::fs::read(public.join("歌 手.flac")).unwrap(), b"user");
        assert_eq!(
            std::fs::read(public.join("歌 手 (1).flac")).unwrap(),
            b"song"
        );
        assert_eq!(std::fs::read_dir(&public).unwrap().count(), 2);
        assert!(copy_public_download(&song, &root.join("absent")).is_err());
        assert_eq!(std::fs::read(song).unwrap(), b"song");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn selected_exports_validate_every_path_and_deduplicate_ids_before_exporting() {
        let temp = std::env::temp_dir().join(format!("exports-{}", uuid::Uuid::new_v4()));
        let directory = temp.join("downloads");
        std::fs::create_dir_all(&directory).unwrap();
        let directory = directory.canonicalize().unwrap();
        let first = directory.join("first.m4a");
        let second = directory.join("second.m4a");
        let outside = temp.join("outside.m4a");
        for file in [&first, &second, &outside] {
            std::fs::write(file, "").unwrap();
        }
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE downloads(id TEXT, target_path TEXT, status TEXT)")
            .unwrap();
        for (id, path, status) in [
            ("first", &first, "completed"),
            ("second", &second, "completed"),
            ("outside", &outside, "completed"),
            ("failed", &second, "failed"),
        ] {
            db.execute(
                "INSERT INTO downloads VALUES(?1,?2,?3)",
                rusqlite::params![id, path.to_str().unwrap(), status],
            )
            .unwrap();
        }
        let resolve = |ids: &[&str]| {
            download_export_paths(
                &db,
                &directory,
                &ids.iter().map(|id| id.to_string()).collect::<Vec<_>>(),
            )
        };
        assert_eq!(
            resolve(&["second", "first", "second"]).unwrap(),
            vec![second, first]
        );
        for ids in [&[][..], &["first", "outside"], &["failed"], &["missing"]] {
            assert!(resolve(ids).is_err());
        }
        std::fs::remove_dir_all(temp).unwrap();
    }
}
