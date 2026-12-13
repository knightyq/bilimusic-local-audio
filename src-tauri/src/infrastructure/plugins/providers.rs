use super::Grant;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderDeclaration {
    pub id: String,
    pub title: String,
    pub contract: String,
    pub version: u16,
}

fn identifier(value: &str, limit: usize, punctuation: &[u8]) -> bool {
    let mut bytes = value.bytes();
    value.len() <= limit
        && bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
        && bytes.all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || punctuation.contains(&byte)
        })
}

pub(super) fn valid_declarations(value: &Value) -> bool {
    let Ok(declarations) = serde_json::from_value::<Vec<ProviderDeclaration>>(value.clone()) else {
        return false;
    };
    let mut ids = BTreeSet::new();
    let mut contracts = BTreeSet::new();
    !declarations.is_empty()
        && declarations.len() <= 50
        && declarations.iter().all(|provider| {
            identifier(&provider.id, 64, b"_-")
                && identifier(&provider.contract, 128, b".-_")
                && provider.version != 0
                && !provider.title.trim().is_empty()
                && provider.title.encode_utf16().count() <= 160
                && !provider.title.contains('\0')
                && ids.insert(&provider.id)
                && contracts.insert((&provider.contract, provider.version))
        })
}

// Host content contracts are not cross-plugin RPC endpoints. A plugin that
// shares a directory with another plugin declares a separate named contract.
pub(crate) fn host_route(
    contract: &str,
    version: u64,
    payload: &Value,
    external: bool,
    digest: &str,
) -> bool {
    let Some((_, expected)) = super::contracts_generated::CONTENT_CONTRACTS
        .iter()
        .find(|(name, _)| *name == contract)
    else {
        return true;
    };
    if external || version != *expected || payload["digest"] != digest || !payload["id"].is_string()
    {
        return false;
    }
    match contract {
        "bilimusic.content.browse" => matches!(
            payload["method"].as_str(),
            Some("browse" | "artwork" | "details" | "lyrics")
        ),
        "bilimusic.content.resolve" => payload["method"] == "resolve",
        _ => false,
    }
}

pub(crate) fn permits(
    grants: &[Grant],
    permission: &str,
    contract: &str,
    provider: Option<&str>,
) -> bool {
    grants.iter().any(|grant| {
        grant.name == permission
            && grant.scope.as_ref().is_some_and(|scope| {
                scope["contracts"].as_array().is_some_and(|contracts| {
                    contracts
                        .iter()
                        .any(|value| value.as_str() == Some(contract))
                }) && provider.is_none_or(|provider| {
                    scope.get("providers").is_none_or(|allowed| {
                        allowed.as_array().is_some_and(|entries| {
                            entries.iter().any(|value| value.as_str() == Some(provider))
                        })
                    })
                })
            })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn content_dispatch_requires_the_host_and_same_verified_package() {
        let payload = serde_json::json!({"id":"catalog","digest":"first","method":"browse"});
        let contract = "bilimusic.content.browse";
        assert!(host_route(contract, 1, &payload, false, "first"));
        assert!(!host_route(contract, 1, &payload, true, "first"));
        assert!(!host_route(contract, 1, &payload, false, "second"));
        assert!(!host_route(
            "bilimusic.content.resolve",
            1,
            &payload,
            false,
            "first"
        ));
        assert!(host_route("other.public", 1, &payload, true, "second"));
    }
}
