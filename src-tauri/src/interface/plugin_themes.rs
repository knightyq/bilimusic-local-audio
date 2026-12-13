use crate::infrastructure::plugins::ExecutablePlugin;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

const MAX_DOCUMENT: usize = 16 * 1024;
const MAX_THEME_ASSETS: usize = 2 * 1024 * 1024;
const FONT: &[&str] = &["ui", "lyrics", "mono"];
const ICON: &[&str] = &["play", "pause", "previous", "next", "queue"];
const BACKGROUND: &[&str] = &["app", "player", "lyrics"];

#[derive(Serialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct ThemeView {
    id: String,
    document: Value,
    assets: BTreeMap<String, String>,
}

fn number(bytes: &[u8], offset: usize) -> u32 {
    bytes
        .get(offset..offset + 4)
        .and_then(|slice| slice.try_into().ok())
        .map(u32::from_be_bytes)
        .unwrap_or_default()
}

fn font(bytes: &[u8]) -> bool {
    bytes.len() >= 48
        && bytes.len() <= 512 * 1024
        && bytes.starts_with(b"wOF2")
        && number(bytes, 8) as usize == bytes.len()
        && (1..=3 * 1024 * 1024).contains(&number(bytes, 16))
}

fn png(bytes: &[u8], size: usize, dimension: u32) -> bool {
    (45..=size).contains(&bytes.len())
        && bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
        && [number(bytes, 16), number(bytes, 20)]
            .iter()
            .all(|value| (1..=dimension).contains(value))
}

fn load_theme(plugin: &ExecutablePlugin, declaration: &Value) -> Option<ThemeView> {
    let id = declaration.get("id")?.as_str()?;
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
    {
        return None;
    }
    let bytes = plugin.asset(declaration.get("entry")?.as_str()?)?;
    if bytes.len() > MAX_DOCUMENT {
        return None;
    }
    let document: Value = serde_json::from_slice(bytes).ok()?;
    document.as_object()?;
    let mut assets = BTreeMap::new();
    let mut used = 0;
    for (kind, slots) in [
        ("fonts", FONT),
        ("icons", ICON),
        ("backgrounds", BACKGROUND),
    ] {
        for slot in slots {
            let Some(path) = document
                .get(kind)
                .and_then(|value| value.get(*slot))
                .and_then(Value::as_str)
            else {
                continue;
            };
            if !(path.starts_with("assets/") || path.starts_with("themes/"))
                || assets.contains_key(path)
            {
                continue;
            }
            let Some(resource) = plugin.asset(path) else {
                continue;
            };
            let compatible = match kind {
                "fonts" => path.ends_with(".woff2") && font(resource),
                "icons" => path.ends_with(".png") && png(resource, 64 * 1024, 128),
                _ => path.ends_with(".png") && png(resource, 768 * 1024, 2048),
            };
            if compatible {
                used += resource.len();
                if used > MAX_THEME_ASSETS {
                    return None;
                }
                assets.insert(path.to_owned(), STANDARD.encode(resource));
            }
        }
    }
    Some(ThemeView {
        id: id.to_owned(),
        document,
        assets,
    })
}

pub(super) fn theme(plugin: &ExecutablePlugin, id: &str) -> Option<ThemeView> {
    plugin
        .manifest
        .contributes
        .get("themes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(25)
        .find(|declaration| declaration.get("id").and_then(Value::as_str) == Some(id))
        .and_then(|declaration| load_theme(plugin, declaration))
}

pub(super) fn icon_theme(plugin: &ExecutablePlugin, id: &str) -> Option<Value> {
    plugin.icon_theme(id)
}
