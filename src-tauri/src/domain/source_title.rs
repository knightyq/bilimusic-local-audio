use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SeasonSummary {
    pub id: i64,
    pub uploader_id: i64,
    pub title: String,
    pub cover_url: String,
    pub uploader_name: String,
}

impl SeasonSummary {
    pub fn is_legacy_catalog(&self) -> bool {
        // Older creator and linked-folder queues synthesized these season records.
        (self.uploader_id == 0 && self.uploader_name.is_empty() && self.cover_url.is_empty())
            || (self.id == self.uploader_id && self.title == self.uploader_name)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct SourceTitleContext {
    pub video_title: String,
    pub part_title: String,
    pub part_count: usize,
    #[serde(default)]
    pub part_page: Option<u32>,
    pub season: Option<SeasonSummary>,
    #[serde(default)]
    pub chapter_context: bool,
}
impl SourceTitleContext {
    pub fn discard_legacy_catalog(&mut self) -> bool {
        if !self
            .season
            .as_ref()
            .is_some_and(SeasonSummary::is_legacy_catalog)
        {
            return false;
        }
        self.season = None;
        self.chapter_context = false;
        true
    }

    pub fn preserve_membership(&mut self, previous: Option<&Self>) {
        self.discard_legacy_catalog();
        if let Some(previous) = previous {
            if self.season.is_none() {
                self.season = previous.season.clone();
            }
            self.chapter_context |= previous.chapter_context;
        }
    }

    pub fn title(&self) -> String {
        source_title(
            &self.video_title,
            &self.part_title,
            self.part_count,
            self.season.is_some() || self.chapter_context,
            self.season.as_ref().map(|s| s.title.as_str()).unwrap_or(""),
            self.part_page,
        )
    }
}
fn fold(c: char) -> char {
    if ('\u{ff01}'..='\u{ff5e}').contains(&c) {
        char::from_u32(c as u32 - 0xfee0).unwrap_or(c)
    } else {
        c
    }
}
fn identity(value: &str) -> String {
    value
        .chars()
        .map(fold)
        .flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric())
        .collect()
}
fn generic(part: &str) -> bool {
    let normalized = identity(part);
    normalized
        .strip_prefix("part")
        .or_else(|| normalized.strip_prefix('p'))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
        || matches!(part.trim(), "正片" | "视频" | "默认" | "默认标题")
}
fn without_series_prefix(title: &str, series: &str) -> String {
    let prefix = identity(series);
    if prefix.chars().count() < 3 {
        return title.trim().to_owned();
    }
    let normalized: String = title.chars().map(fold).collect();
    let mut matched = String::new();
    let mut end = 0;
    for (index, letter) in normalized.char_indices() {
        end = index + letter.len_utf8();
        matched.push_str(&identity(&letter.to_string()));
        if !prefix.starts_with(&matched) {
            return title.trim().to_owned();
        }
        if matched == prefix {
            break;
        }
    }
    let rest = &normalized[end..];
    let suffix = rest
        .trim_start_matches(|c: char| c.is_whitespace() || ":：|丨/·,，—–-]】)）".contains(c))
        .trim();
    let boundary = rest
        .chars()
        .next()
        .is_some_and(|c| !c.is_alphanumeric() || c.is_ascii_digit())
        || ["序言", "前言", "后记", "番外"]
            .iter()
            .any(|p| rest.starts_with(p))
        || rest
            .strip_prefix('第')
            .and_then(|s| s.chars().next())
            .is_some_and(|c| c.is_ascii_digit() || "一二三四五六七八九十百零〇".contains(c));
    if matched == prefix && boundary && !suffix.is_empty() && !generic(suffix) {
        suffix.to_owned()
    } else {
        title.trim().to_owned()
    }
}
/// "02 22" is part 2: a leading number is a track number only when it is the
/// part's own page, so titles such as "22" or "2002 年的第一场雪" keep their digits.
fn without_track_number(part: &str, page: Option<u32>) -> Option<String> {
    let page = page?;
    let text = part.trim_start();
    let lower = text.to_ascii_lowercase();
    let offset = ["part", "第", "p"]
        .iter()
        .find(|prefix| lower.starts_with(**prefix))
        .map_or(0, |prefix| prefix.len());
    let rest = &text[offset..];
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() || digits.parse::<u32>().ok()? != page {
        return None;
    }
    let rest = &rest[digits.len()..];
    let separator = match rest.chars().next() {
        Some(letter) if letter.is_whitespace() => rest.len() - rest.trim_start().len(),
        Some(letter) if ".:：、)）]】·-—集话期".contains(letter) => {
            let after = &rest[letter.len_utf8()..];
            letter.len_utf8() + after.len() - after.trim_start().len()
        }
        _ => 0,
    };
    let stripped = rest[separator..].trim();
    (separator > 0 && !stripped.is_empty() && !generic(stripped)).then(|| stripped.to_owned())
}
/// Original BV titles and user choices stay separate from this derived name.
pub fn source_title(
    video: &str,
    part: &str,
    count: usize,
    chapter: bool,
    series: &str,
    page: Option<u32>,
) -> String {
    let part = part.trim();
    let base = if !part.is_empty() && !generic(part) && (count > 1 || chapter) {
        without_track_number(part, page).unwrap_or_else(|| part.to_owned())
    } else {
        video.trim().to_owned()
    };
    if chapter || count > 1 {
        without_series_prefix(&base, series)
    } else {
        base
    }
}
#[cfg(test)]
mod tests {
    #[test]
    fn shared_title_contract() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/source-title.json"))
                .unwrap();
        for case in cases.as_array().unwrap() {
            assert_eq!(
                super::source_title(
                    case["video"].as_str().unwrap(),
                    case["part"].as_str().unwrap(),
                    case["count"].as_u64().unwrap() as usize,
                    case["chapter"].as_bool().unwrap(),
                    case["series"].as_str().unwrap_or(""),
                    case["page"].as_u64().map(|page| page as u32)
                ),
                case["expected"].as_str().unwrap(),
                "{case}"
            );
        }
    }
}
