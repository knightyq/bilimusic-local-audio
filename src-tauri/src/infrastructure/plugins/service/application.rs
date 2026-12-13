//! Built-in operations own their destination, method, projection and account binding.
//! Plugin arguments may fill only explicitly named parameters and whole path segments.
use super::{filter_response, placeholder};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::OnceLock,
};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ApplicationRouteKind {
    Public,
    Account,
    Local,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationServiceRoute {
    pub provider: String,
    pub kind: ApplicationRouteKind,
    path: Option<String>,
    #[serde(default)]
    pub signed_query: bool,
    #[serde(default)]
    parameters: BTreeMap<String, String>,
    #[serde(default)]
    page_parameters: Vec<String>,
    #[serde(default)]
    param_parameters: BTreeMap<String, Rule>,
    #[serde(default)]
    path_parameters: BTreeMap<String, Rule>,
    #[serde(default)]
    account_parameters: BTreeMap<String, AccountField>,
    #[serde(default)]
    fields: Vec<String>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum AccountField {
    ProviderUid,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Rule {
    Uint { min: u64, max: u64 },
    Enum { values: Vec<String> },
    Text { max: usize },
    NeteaseSongIds,
}

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

impl Rule {
    fn encode(&self, value: &Value) -> Option<String> {
        match self {
            Self::Uint { min, max } => {
                let n = match value {
                    Value::String(s) if s.len() <= 16 && s.bytes().all(|b| b.is_ascii_digit()) => {
                        s.parse().ok()?
                    }
                    _ => value.as_u64()?,
                };
                (n >= *min && n <= *max && n <= MAX_SAFE_INTEGER).then(|| n.to_string())
            }
            Self::Enum { values } => {
                let raw = match value {
                    Value::String(s) => s.clone(),
                    _ => value.as_u64()?.to_string(),
                };
                values.contains(&raw).then_some(raw)
            }
            Self::Text { max } => {
                let text = value.as_str()?;
                (!text.trim().is_empty()
                    && text.chars().count() <= *max
                    && !text.chars().any(char::is_control))
                .then(|| text.to_owned())
            }
            Self::NeteaseSongIds => {
                let rows = value.as_array()?;
                if !(1..=200).contains(&rows.len())
                    || !rows.iter().all(|row| {
                        row.as_object().is_some_and(|object| object.len() == 1)
                            && row["id"]
                                .as_u64()
                                .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
                    })
                {
                    return None;
                }
                serde_json::to_string(rows).ok()
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteError {
    Denied,
    Invalid,
}

#[derive(Debug)]
pub struct ApplicationRead {
    path: String,
    parameters: BTreeMap<String, String>,
    account_parameters: BTreeMap<String, AccountField>,
}

impl ApplicationRead {
    /// Only the provider adapter that checked the current credential can supply this identity.
    pub fn bind_account(mut self, uid: Option<&str>) -> Option<(String, BTreeMap<String, String>)> {
        for (key, field) in self.account_parameters {
            let value = match field {
                AccountField::ProviderUid => uid.filter(|value| !value.is_empty())?,
            };
            self.parameters.insert(key, value.to_owned());
        }
        Some((self.path, self.parameters))
    }
}

fn application_routes() -> &'static HashMap<String, ApplicationServiceRoute> {
    static ROUTES: OnceLock<HashMap<String, ApplicationServiceRoute>> = OnceLock::new();
    ROUTES.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../../../src/services/applicationServiceRoutes.json"
        ))
        .expect("valid application service routes")
    })
}

pub fn application_service_route(id: &str) -> Option<&'static ApplicationServiceRoute> {
    application_routes().get(id)
}

impl ApplicationServiceRoute {
    pub fn filter_response(&self, input: &Value) -> Option<Value> {
        filter_response(input, &self.fields)
    }

    pub fn prepare(
        &self,
        page: Option<u32>,
        params: &Map<String, Value>,
    ) -> Result<ApplicationRead, RouteError> {
        use RouteError::{Denied, Invalid};
        if self.kind == ApplicationRouteKind::Local
            || (page.is_some() && self.page_parameters.is_empty())
            || params.keys().any(|key| {
                self.account_parameters.contains_key(key)
                    || (!self.param_parameters.contains_key(key)
                        && !self.path_parameters.contains_key(key))
            })
        {
            return Err(Denied);
        }
        let template = self
            .path
            .as_deref()
            .and_then(|path| path.strip_prefix('/'))
            .ok_or(Denied)?;
        let mut path = String::new();
        for segment in template.split('/') {
            path.push('/');
            if let Some(key) = placeholder(segment) {
                let rule = self.path_parameters.get(key).ok_or(Denied)?;
                let input = rule
                    .encode(params.get(key).ok_or(Invalid)?)
                    .ok_or(Invalid)?;
                // URL encoding happens once per segment, never on the provider's origin.
                if input.is_empty()
                    || matches!(input.as_str(), "." | "..")
                    || input.contains(['/', '\\', '%', '?', '#'])
                {
                    return Err(Invalid);
                }
                path.extend(
                    url::form_urlencoded::byte_serialize(input.as_bytes())
                        .map(|part| if part == "+" { "%20" } else { part }),
                );
            } else {
                if segment.is_empty()
                    || matches!(segment, "." | "..")
                    || !segment
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                {
                    return Err(Denied);
                }
                path.push_str(segment);
            }
        }
        let mut parameters = self.parameters.clone();
        for key in &self.page_parameters {
            parameters.insert(key.clone(), page.unwrap_or(1).clamp(1, 1000).to_string());
        }
        for (key, rule) in &self.param_parameters {
            if let Some(input) = params.get(key) {
                parameters.insert(key.clone(), rule.encode(input).ok_or(Invalid)?);
            } else if !parameters.contains_key(key) {
                return Err(Invalid);
            }
        }
        Ok(ApplicationRead {
            path,
            parameters,
            account_parameters: self.account_parameters.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn route() -> ApplicationServiceRoute {
        serde_json::from_value(json!({
            "provider":"example", "kind":"account", "path":"/api/albums/{slug}",
            "pathParameters":{"slug":{"type":"text","max":20}},
            "accountParameters":{"uid":"providerUid"},
            "parameters":{"limit":"20", "static":"yes"},
            "paramParameters":{
                "limit":{"type":"uint","min":1,"max":200},
                "order":{"type":"enum","values":["hot","time"]},
                "q":{"type":"text","max":5}
            }
        }))
        .unwrap()
    }

    #[test]
    fn account_values_are_bound_after_plugin_validation() {
        let route = route();
        let mut params = json!({"slug":"A + B","order":"hot","q":"歌🙂"});
        let read = || route.prepare(None, params.as_object().unwrap()).unwrap();
        assert!(read().bind_account(None).is_none());
        let (path, data) = read().bind_account(Some("123")).unwrap();
        assert_eq!(path, "/api/albums/A%20%2B%20B");
        assert_eq!(
            json!(data),
            json!({"uid":"123","static":"yes","limit":"20","order":"hot","q":"歌🙂"})
        );
        params["limit"] = json!(200);
        let second = route
            .prepare(None, params.as_object().unwrap())
            .unwrap()
            .bind_account(Some("456"))
            .unwrap();
        assert_eq!(second.1["limit"], "200");
        assert_eq!(second.1["uid"], "456");
        for name in [
            "uid",
            "static",
            "cookies",
            "url",
            "headers",
            "csrf_token",
            "page",
        ] {
            params[name] = json!("123");
            assert_eq!(
                route
                    .prepare(None, params.as_object().unwrap())
                    .unwrap_err(),
                RouteError::Denied
            );
            params.as_object_mut().unwrap().remove(name);
        }
    }

    #[test]
    fn remote_arguments_are_validated_before_providers_receive_them() {
        let route = route();
        let base = json!({"slug":"id","order":"time","q":"ok"});
        for key in ["slug", "order", "q"] {
            let mut params = base.clone();
            params.as_object_mut().unwrap().remove(key);
            assert_eq!(
                route
                    .prepare(None, params.as_object().unwrap())
                    .unwrap_err(),
                RouteError::Invalid
            );
        }
        for (key, invalid) in [
            (
                "limit",
                json!([0, 201, -1, 0.5, 1.2, true, "1e2", "+1", null]),
            ),
            (
                "slug",
                json!([
                    ".",
                    "..",
                    "%2f",
                    "/",
                    "\\",
                    "?",
                    "#",
                    "//example.com",
                    "foo/bar"
                ]),
            ),
            ("order", json!(["desc", null, {}, false])),
            ("q", json!([" ", "abcdef", "a\nb", "a\u{7f}b", "a\u{85}b"])),
        ] {
            for value in invalid.as_array().unwrap() {
                let mut params = base.clone();
                params[key] = value.clone();
                assert_eq!(
                    route
                        .prepare(None, params.as_object().unwrap())
                        .unwrap_err(),
                    RouteError::Invalid,
                    "{key}={value}"
                );
            }
        }
        let batch = Rule::NeteaseSongIds;
        assert_eq!(batch.encode(&json!([{"id":42}])).unwrap(), r#"[{"id":42}]"#);
        assert!(
            batch
                .encode(&Value::Array(vec![json!({"id":42}); 200]))
                .is_some()
        );
        assert!(
            batch
                .encode(&Value::Array(vec![json!({"id":42}); 201]))
                .is_none()
        );
        for bad in [
            json!([]),
            json!([{}]),
            json!([{"id":0}]),
            json!([{"id":-1}]),
            json!([{"id":"42"}]),
            json!([{"id":1.5}]),
            json!([{"id":9007199254740992_u64}]),
            json!([{"id":1,"token":"x"}]),
            json!("[]"),
        ] {
            assert!(batch.encode(&bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn existing_routes_do_not_gain_parameters() {
        let feed = application_service_route("bilibili.personalized-feed").unwrap();
        let (_, data) = feed
            .prepare(Some(2000), &Map::new())
            .unwrap()
            .bind_account(None)
            .unwrap();
        assert_eq!(data["fresh_idx"], "1000");
        assert_eq!(data["brush"], data["fresh_idx"]);
        let daily = application_service_route("netease.daily-songs").unwrap();
        assert_eq!(
            daily.prepare(Some(2), &Map::new()).unwrap_err(),
            RouteError::Denied
        );
        assert_eq!(
            daily
                .prepare(None, json!({"limit":200}).as_object().unwrap())
                .unwrap_err(),
            RouteError::Denied
        );
        let (_, data) = daily
            .prepare(None, &Map::new())
            .unwrap()
            .bind_account(Some("42"))
            .unwrap();
        assert_eq!(data["limit"], "30");
        assert!(!data.contains_key("uid"));
        assert!(
            application_service_route("netease.legacy-daily")
                .unwrap()
                .prepare(None, &Map::new())
                .is_err()
        );
    }
}
