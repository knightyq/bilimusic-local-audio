use crate::{
    infrastructure::{
        database::Database,
        plugins::{Grant, PluginRegistry},
    },
    interface::{
        plugin_platform::{PluginHost, main_window},
        plugin_storage::lock_storage_account,
    },
    plugin_runtime::PluginFailure,
};
#[cfg(desktop)]
use arboard::{Clipboard, Error, ImageData};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{
    ExtendedColorType, ImageEncoder, ImageFormat, ImageReader, Limits, codecs::png::PngEncoder,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, Cursor, Write},
    sync::Arc,
};
use tauri::{Manager, WebviewWindow};

const MAX_TRANSFER_BYTES: usize = 512 * 1024;
const MAX_TEXT_BYTES: usize = 1024 * 1024;
const MAX_IMAGE_EDGE: usize = 4096;
const MAX_PIXEL_BYTES: usize = 32 * 1024 * 1024;

// Keep the current selection owned on Linux after the corresponding SDK call returns.
#[cfg(desktop)]
static CLIPBOARD: std::sync::Mutex<Option<Clipboard>> = std::sync::Mutex::new(None);

#[cfg(target_os = "ios")]
struct ImageData<'a> {
    width: usize,
    height: usize,
    bytes: std::borrow::Cow<'a, [u8]>,
}

#[derive(Clone, Copy, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum ClipboardKind {
    Text,
    Image,
}

impl ClipboardKind {
    fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Image => "image",
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum ClipboardAction {
    Read,
    Write,
}

impl ClipboardAction {
    fn method(self) -> &'static str {
        match self {
            Self::Read => "clipboard.read",
            Self::Write => "clipboard.write",
        }
    }
}

fn invalid() -> PluginFailure {
    PluginFailure::new("invalid_argument", "剪贴板数据格式无效")
}

fn limit() -> PluginFailure {
    PluginFailure::new("limit_exceeded", "剪贴板内容超过传输限额")
}

fn stale() -> PluginFailure {
    PluginFailure::new("stale_context", "插件、权限或账号已切换")
}

fn unavailable() -> PluginFailure {
    PluginFailure::new("internal", "暂时无法访问系统剪贴板")
}

#[cfg(desktop)]
fn clipboard_error(error: Error) -> PluginFailure {
    match error {
        Error::ContentNotAvailable => PluginFailure::new("not_found", "剪贴板没有该类型的内容"),
        Error::ClipboardNotSupported => {
            PluginFailure::new("unsupported", "当前系统不支持此剪贴板操作")
        }
        Error::ConversionFailure => invalid(),
        _ => unavailable(),
    }
}

fn allowed(grants: &[Grant], method: &str, kind: ClipboardKind) -> bool {
    grants.iter().any(|grant| {
        grant.name == method
            && grant
                .scope
                .as_ref()
                .and_then(|scope| scope.get("types"))
                .is_none_or(|types| {
                    types.as_array().is_some_and(|types| {
                        types
                            .iter()
                            .any(|value| value.as_str() == Some(kind.name()))
                    })
                })
    })
}

fn check_image_size(width: usize, height: usize) -> Result<usize, PluginFailure> {
    let bytes = width.saturating_mul(height).saturating_mul(4);
    if width == 0 || height == 0 {
        return Err(invalid());
    }
    if width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || bytes > MAX_PIXEL_BYTES {
        return Err(limit());
    }
    Ok(bytes)
}

fn decode_image(value: &Value) -> Result<ImageData<'static>, PluginFailure> {
    let encoded = value
        .get("$bytes")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    if encoded.len() > MAX_TRANSFER_BYTES.div_ceil(3) * 4 {
        return Err(limit());
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| invalid())?;
    if bytes.len() > MAX_TRANSFER_BYTES {
        return Err(limit());
    }
    let (width, height) = ImageReader::with_format(Cursor::new(&bytes), ImageFormat::Png)
        .into_dimensions()
        .map_err(|_| invalid())?;
    let width = width as usize;
    let height = height as usize;
    check_image_size(width, height)?;
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_EDGE as u32);
    limits.max_image_height = Some(MAX_IMAGE_EDGE as u32);
    limits.max_alloc = Some(MAX_PIXEL_BYTES as u64 * 2);
    reader.limits(limits);
    let bytes = reader
        .decode()
        .map_err(|error| match error {
            image::ImageError::Limits(_) => limit(),
            _ => invalid(),
        })?
        .into_rgba8()
        .into_raw();
    Ok(ImageData {
        width,
        height,
        bytes: bytes.into(),
    })
}

#[derive(Default)]
struct PngOutput {
    bytes: Vec<u8>,
    exceeded: bool,
}

impl Write for PngOutput {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_TRANSFER_BYTES - self.bytes.len() {
            self.exceeded = true;
            return Err(io::Error::other("clipboard transfer limit"));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn encode_image(image: ImageData<'_>) -> Result<Value, PluginFailure> {
    if check_image_size(image.width, image.height)? != image.bytes.len() {
        return Err(invalid());
    }
    let mut output = PngOutput::default();
    PngEncoder::new(&mut output)
        .write_image(
            &image.bytes,
            image.width as u32,
            image.height as u32,
            ExtendedColorType::Rgba8,
        )
        .map_err(|_| if output.exceeded { limit() } else { invalid() })?;
    Ok(json!({"$bytes": STANDARD.encode(output.bytes)}))
}

fn bounded_text(text: &str) -> Result<&str, PluginFailure> {
    if text.len() > MAX_TEXT_BYTES {
        return Err(limit());
    }
    Ok(text)
}

enum Operation {
    Read(ClipboardKind),
    WriteText(String),
    WriteImage(ImageData<'static>),
}

#[cfg(desktop)]
enum Output {
    Text(String),
    Image(ImageData<'static>),
    Written,
}

impl Operation {
    #[cfg(desktop)]
    fn apply(self, clipboard: &mut Clipboard) -> Result<Output, PluginFailure> {
        match self {
            Self::Read(ClipboardKind::Text) => clipboard.get_text().map(Output::Text),
            Self::Read(ClipboardKind::Image) => clipboard.get_image().map(Output::Image),
            Self::WriteText(text) => clipboard.set_text(text).map(|_| Output::Written),
            Self::WriteImage(image) => clipboard.set_image(image).map(|_| Output::Written),
        }
        .map_err(clipboard_error)
    }

    #[cfg(target_os = "ios")]
    fn ios_payload(&self) -> Result<Value, PluginFailure> {
        match self {
            Self::Read(kind) => Ok(json!({"read": true, "type": kind.name()})),
            Self::WriteText(text) => Ok(json!({"read": false, "type": "text", "value": text})),
            Self::WriteImage(image) => {
                let bytes = encode_image(ImageData {
                    width: image.width,
                    height: image.height,
                    bytes: std::borrow::Cow::Borrowed(&image.bytes),
                })?;
                Ok(json!({"read": false, "type": "image", "value": bytes["$bytes"]}))
            }
        }
    }
}

#[cfg(target_os = "ios")]
fn ios_output(operation: &Operation, result: Value) -> Result<Value, PluginFailure> {
    match (operation, result.get("status").and_then(Value::as_str)) {
        (_, Some("limit_exceeded")) => Err(limit()),
        (_, Some("invalid_argument")) => Err(invalid()),
        (_, Some("not_found")) => Err(PluginFailure::new("not_found", "剪贴板没有该类型的内容")),
        (Operation::Read(ClipboardKind::Text), Some("ok")) => Ok(json!(bounded_text(
            result["value"].as_str().ok_or_else(invalid)?
        )?)),
        (Operation::Read(ClipboardKind::Image), Some("ok")) => {
            encode_image(decode_image(&json!({"$bytes": result["value"]}))?)
        }
        (Operation::WriteText(_) | Operation::WriteImage(_), Some("ok")) => Ok(Value::Null),
        _ => Err(unavailable()),
    }
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub async fn extension_clipboard(
    window: WebviewWindow,
    request: String,
    action: ClipboardAction,
    kind: ClipboardKind,
    value: Option<Value>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(async move {
            let host = app.state::<PluginHost>();
            let method = action.method();
            let owner = host.prompted_owner(&request, &[method])?;
            let (digest, grants) = owner.storage_identity();
            if !allowed(grants, method, kind) {
                return Err(PluginFailure::new(
                    "permission_denied",
                    "此剪贴板类型超出插件授权范围",
                ));
            }
            let operation = match (action, kind) {
                (ClipboardAction::Read, _) => Operation::Read(kind),
                (ClipboardAction::Write, ClipboardKind::Text) => Operation::WriteText(
                    bounded_text(value.as_ref().and_then(Value::as_str).ok_or_else(invalid)?)?
                        .into(),
                ),
                (ClipboardAction::Write, ClipboardKind::Image) => {
                    Operation::WriteImage(decode_image(&value.ok_or_else(invalid)?)?)
                }
            };
            let registry = app.state::<PluginRegistry>();
            #[cfg(desktop)]
            let output = {
                let _authority = registry
                    .lock_active_executable(&owner.id, digest, grants)
                    .await
                    .ok_or_else(stale)?;
                let database = app.state::<Database>();
                let mut clipboard = CLIPBOARD.lock().map_err(|_| unavailable())?;
                let _account =
                    lock_storage_account(&database, owner.account()).map_err(|_| stale())?;
                if !Arc::ptr_eq(&host.prompted_owner(&request, &[method])?, &owner) {
                    return Err(stale());
                }
                if clipboard.is_none() {
                    *clipboard = Some(Clipboard::new().map_err(clipboard_error)?);
                }
                operation.apply(clipboard.as_mut().ok_or_else(unavailable)?)?
            };
            #[cfg(desktop)]
            return match output {
                Output::Text(text) => Ok(json!(bounded_text(&text)?)),
                Output::Image(image) => encode_image(image),
                Output::Written => Ok(Value::Null),
            };
            #[cfg(target_os = "ios")]
            {
                let payload = operation.ios_payload()?;
                let database = app.state::<Database>();
                let current = || -> Result<_, PluginFailure> {
                    let account =
                        lock_storage_account(&database, owner.account()).map_err(|_| stale())?;
                    if !Arc::ptr_eq(&host.prompted_owner(&request, &[method])?, &owner) {
                        return Err(stale());
                    }
                    Ok(account)
                };
                let authority = registry
                    .lock_active_executable(&owner.id, digest, grants)
                    .await
                    .ok_or_else(stale)?;
                let account = current()?;
                if !matches!(operation, Operation::Read(_)) {
                    let result = tauri_plugin_ios_player::extension_clipboard(&app, payload)
                        .map_err(|_| unavailable())?;
                    return ios_output(&operation, result);
                }
                // iOS can prompt for paste access. Let account and plugin changes proceed while it is open.
                drop(account);
                drop(authority);
                let result = tauri_plugin_ios_player::extension_clipboard(&app, payload)
                    .map_err(|_| unavailable())?;
                let _authority = registry
                    .lock_active_executable(&owner.id, digest, grants)
                    .await
                    .ok_or_else(stale)?;
                let _account = current()?;
                ios_output(&operation, result)
            }
        })
    })
    .await
    .map_err(|_| unavailable())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn images_use_a_bounded_png_envelope_without_losing_alpha() {
        let original = ImageData {
            width: 2,
            height: 1,
            bytes: vec![64, 128, 255, 0, 10, 20, 30, 200].into(),
        };
        let decoded = decode_image(&encode_image(original.clone()).unwrap()).unwrap();
        assert_eq!((decoded.width, decoded.height), (2, 1));
        assert_eq!(decoded.bytes, original.bytes);

        assert_eq!(
            decode_image(&json!({"$bytes": "%%"})).unwrap_err().code,
            "invalid_argument"
        );
        assert_eq!(
            check_image_size(MAX_IMAGE_EDGE + 1, 1).unwrap_err().code,
            "limit_exceeded"
        );
        assert_eq!(
            check_image_size(MAX_IMAGE_EDGE, MAX_IMAGE_EDGE)
                .unwrap_err()
                .code,
            "limit_exceeded"
        );
        let mut output = PngOutput::default();
        assert!(output.write_all(&vec![0; MAX_TRANSFER_BYTES + 1]).is_err());
        assert!(output.bytes.is_empty() && output.exceeded);
    }

    #[test]
    fn grants_separate_clipboard_direction_and_content_type() {
        let grants = [Grant {
            name: "clipboard.read".into(),
            scope: Some(json!({"types": ["image"]})),
        }];
        assert!(allowed(&grants, "clipboard.read", ClipboardKind::Image));
        assert!(!allowed(&grants, "clipboard.read", ClipboardKind::Text));
        assert!(!allowed(&grants, "clipboard.write", ClipboardKind::Image));
        assert_eq!(
            bounded_text(&"好".repeat(MAX_TEXT_BYTES / 3 + 1))
                .unwrap_err()
                .code,
            "limit_exceeded"
        );
    }
}
