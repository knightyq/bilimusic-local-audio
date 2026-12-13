use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;

pub(super) const ICON_THEME_LIMIT: usize = 256 * 1024;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
pub struct IconThemeSelection {
    pub plugin: String,
    pub id: String,
}

fn js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

fn slot_name(name: &str) -> bool {
    name.len() <= 64
        && name.starts_with(|ch: char| ch.is_ascii_lowercase())
        && name.split('-').all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

fn path_data(value: &Value) -> bool {
    value.as_str().is_some_and(|data| {
        !data.is_empty()
            && data.encode_utf16().count() <= 8192
            && data
                .chars()
                .all(|ch| js_whitespace(ch) || "MmLlHhVvCcSsQqTtAaZz0123456789.,+-".contains(ch))
    })
}

fn paint(value: &Value) -> bool {
    value.as_str().is_some_and(|color| {
        matches!(color, "none" | "currentColor")
            || (matches!(color.len(), 4 | 7 | 9)
                && color
                    .strip_prefix('#')
                    .is_some_and(|hex| hex.bytes().all(|byte| byte.is_ascii_hexdigit())))
    })
}

fn path(value: &Value) -> bool {
    path_data(value)
        || value.as_object().is_some_and(|object| {
            object.get("d").is_some_and(path_data)
                && object.iter().all(|(key, value)| match key.as_str() {
                    "d" => true,
                    "fillRule" => matches!(value.as_str(), Some("nonzero" | "evenodd")),
                    "opacity" => value.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n)),
                    "fill" | "darkFill" | "stroke" | "darkStroke" => paint(value),
                    "strokeWidth" => option(key, value),
                    _ => false,
                })
        })
}

fn paths(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|paths| (1..=16).contains(&paths.len()) && paths.iter().all(path))
}

fn view_box(value: &str) -> bool {
    let mut numbers = [0.0; 4];
    let mut index = 0;
    for group in value.split(',') {
        let group = group.trim_matches(js_whitespace);
        if group.is_empty() {
            return false;
        }
        for token in group.split(js_whitespace).filter(|part| !part.is_empty()) {
            let Ok(number) = token.parse::<f64>() else {
                return false;
            };
            if index == numbers.len() || !number.is_finite() {
                return false;
            }
            numbers[index] = number;
            index += 1;
        }
    }
    index == 4 && numbers[2] > 0.0 && numbers[3] > 0.0
}

fn option(key: &str, value: &Value) -> bool {
    match key {
        "viewBox" => value.as_str().is_some_and(view_box),
        "mode" => matches!(value.as_str(), Some("fill" | "stroke")),
        "strokeWidth" => value.as_f64().is_some_and(|n| n.is_finite() && n > 0.0),
        "strokeLinecap" => matches!(value.as_str(), Some("round" | "butt" | "square")),
        "strokeLinejoin" => matches!(value.as_str(), Some("round" | "miter" | "bevel")),
        _ => false,
    }
}

fn shape(value: &Value) -> bool {
    paths(value)
        || value.as_object().is_some_and(|object| {
            object.get("paths").is_some_and(paths)
                && object.iter().all(|(key, value)| match key.as_str() {
                    "paths" => true,
                    "filled" => paths(value),
                    key => option(key, value),
                })
        })
}

pub(super) fn parse(bytes: &[u8]) -> Option<Value> {
    if bytes.len() > ICON_THEME_LIMIT {
        return None;
    }
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let document = value.as_object()?;
    (document.get("format")?.as_str()? == "vector-v1"
        && document
            .get("icons")?
            .as_object()?
            .iter()
            .all(|(name, icon)| slot_name(name) && shape(icon))
        && document.iter().all(|(key, value)| match key.as_str() {
            "format" | "icons" => true,
            "defaults" => value
                .as_object()
                .is_some_and(|fields| fields.iter().all(|(name, value)| option(name, value))),
            _ => false,
        }))
    .then_some(value)
}

fn declaration(value: &Value) -> Option<(&str, &str)> {
    let fields: &Map<String, Value> = value.as_object()?;
    let id = fields.get("id")?.as_str()?;
    let title = fields.get("title")?.as_str()?;
    let entry = fields.get("entry")?.as_str()?;
    (fields.len() == 3
        && id.len() <= 64
        && id.starts_with(|ch: char| ch.is_ascii_lowercase())
        && id.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_')
        })
        && !title.is_empty()
        && title.encode_utf16().count() <= 160
        && !title.contains('\0')
        && (entry.starts_with("themes/") || entry.starts_with("icons/"))
        && entry.ends_with(".json")
        && entry.split('/').all(|segment| segment.len() <= 120))
    .then_some((id, entry))
}

pub(super) fn valid_declarations(
    value: &Value,
    resources: &std::collections::BTreeMap<String, Vec<u8>>,
) -> bool {
    value.as_array().is_some_and(|entries| {
        let mut ids = HashSet::new();
        entries.len() <= 25
            && entries.iter().all(|entry| {
                declaration(entry).is_some_and(|(id, path)| {
                    ids.insert(id)
                        && resources
                            .get(path)
                            .is_some_and(|bytes| parse(bytes).is_some())
                })
            })
    })
}

pub(super) fn resource<'a>(value: &'a Value, id: &str) -> Option<&'a str> {
    value
        .as_array()?
        .iter()
        .filter_map(declaration)
        .find_map(|(name, path)| (id == name).then_some(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn icon_themes_share_vector_validation_with_the_sdk() {
        let corpus: Value =
            serde_json::from_str(include_str!("../../../../tests/fixtures/icon-themes.json"))
                .unwrap();
        for (key, expected) in [("valid", true), ("invalid", false)] {
            for document in corpus[key].as_array().unwrap() {
                assert_eq!(
                    parse(&serde_json::to_vec(document).unwrap()).is_some(),
                    expected,
                    "{document}"
                );
            }
        }
    }

    #[test]
    fn bundled_icon_themes_fit_and_parse_in_the_native_host() {
        let plugin_root =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/desktop");
        let mut tested = 0;
        for plugin in std::fs::read_dir(plugin_root).unwrap() {
            let plugin = plugin.unwrap().path();
            let manifest_path = plugin.join("manifest.json");
            if !manifest_path.is_file() {
                continue;
            }
            let manifest: Value =
                serde_json::from_slice(&std::fs::read(manifest_path).unwrap()).unwrap();
            if let Some(themes) = manifest["contributes"]["iconThemes"].as_array() {
                for theme in themes {
                    let (_, entry) = declaration(theme).unwrap();
                    let bytes = std::fs::read(plugin.join(entry)).unwrap();
                    assert!(parse(&bytes).is_some(), "{entry}");
                    tested += 1;
                }
            }
        }
        assert!(tested > 0);
    }

    #[test]
    fn icon_themes_enforce_raw_bytes_and_path_limits() {
        let base = br#"{"format":"vector-v1","icons":{}}"#;
        let mut padded = base.to_vec();
        padded.resize(ICON_THEME_LIMIT, b' ');
        assert!(parse(&padded).is_some());
        padded.push(b' ');
        assert!(parse(&padded).is_none());
        for paths in [vec!["M0 0".repeat(2049)], vec!["M0 0".to_owned(); 17]] {
            let document = json!({"format":"vector-v1","icons":{"play":paths}});
            assert!(parse(&serde_json::to_vec(&document).unwrap()).is_none());
        }
    }
}
