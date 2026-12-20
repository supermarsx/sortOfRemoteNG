use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub(crate) const FILL: &str = "vault_fill_password";
pub(crate) const LIST: &str = "vault_list";
pub(crate) const GET: &str = "vault_get_metadata";
pub(crate) const GENERATE: &str = "vault_generate_password";
pub(crate) const ROTATE: &str = "vault_rotate_password";
pub(crate) const EDIT: &str = "vault_update_entry";
pub(crate) const DELETE: &str = "vault_delete_entry";
pub(crate) const USAGE: &str = "vault_list_references";
pub(crate) const CLONE: &str = "vault_create_similar";

pub(crate) fn schema(tool: &str) -> Option<Value> {
    let mut schema =
        json!({"type":"object","additionalProperties":false,"properties":{},"required":[]});
    let props = &mut schema["properties"];
    if tool == FILL {
        props["sessionId"] = json!({"type":"string","maxLength":128,"minLength":1});
        props["origin"] = json!({"type":"string","maxLength":512,"description":"Exact HTTPS origin of the selected saved CEF page, no path or trailing slash."});
    }
    if matches!(tool, GET | ROTATE | EDIT | DELETE | USAGE | CLONE | FILL) {
        props["credentialId"] = json!({"type":"string","minLength":1,"maxLength":128});
    }
    if matches!(tool, ROTATE | EDIT | DELETE | CLONE | FILL) {
        props["revision"] = json!({"type":"integer","minimum":0,"description":"Vault revision from the most recent metadata read."});
    }
    if matches!(tool, GENERATE | EDIT | CLONE) {
        props["name"] = json!({"type":"string","minLength":1,"maxLength":128,"description":"Non-secret display label"});
        props["tags"] = json!({"type":"array","maxItems":16,"items":{"type":"string","minLength":1,"maxLength":40}});
    }
    if matches!(tool, GENERATE | EDIT) {
        props["username"] = json!({"type":"string","minLength":1,"maxLength":512});
        props["domain"] = json!({"type":"string","minLength":1,"maxLength":253});
    }
    if matches!(tool, GENERATE | ROTATE | CLONE) {
        props["length"] = json!({"type":"integer","minimum":16,"maximum":128,"default":32});
        props["symbols"] = json!({"type":"boolean","default":true});
    }
    if tool == LIST {
        props["query"] = json!({"type":"string","minLength":1,"maxLength":128});
        props["offset"] = json!({"type":"integer","minimum":0,"maximum":1000});
    }
    schema["required"] = match tool {
        FILL => json!(["credentialId", "revision", "sessionId", "origin"]),
        LIST => json!([]),
        GET | USAGE => json!(["credentialId"]),
        GENERATE => json!(["name"]),
        CLONE => json!(["credentialId", "revision", "name"]),
        EDIT | DELETE | ROTATE => json!(["credentialId", "revision"]),
        _ => return None,
    };
    Some(schema)
}

pub(crate) fn valid(tool: &str, a: &Value) -> bool {
    let (Some(s), Some(map)) = (schema(tool), a.as_object()) else {
        return false;
    };
    if tool == FILL
        && !a["origin"].as_str().is_some_and(|s| {
            url::Url::parse(s)
                .is_ok_and(|u| u.scheme() == "https" && u.origin().ascii_serialization() == s)
        })
    {
        return false;
    }
    let text = |v: &Value, n: usize| {
        v.as_str().is_some_and(|t| {
            !t.trim().is_empty() && t.len() <= n && !t.chars().any(char::is_control)
        })
    };
    s["required"]
        .as_array()
        .unwrap()
        .iter()
        .all(|k| map.contains_key(k.as_str().unwrap()))
        && (tool != EDIT || map.len() > 2)
        && map.iter().all(|(k, v)| {
            let p = &s["properties"][k];
            match p["type"].as_str() {
                Some("integer") => v.as_u64().is_some_and(|i| {
                    i >= p["minimum"].as_u64().unwrap_or(0)
                        && i <= p["maximum"].as_u64().unwrap_or(9007199254740991)
                }),
                Some("boolean") => v.is_boolean(),
                Some("string") => text(v, p["maxLength"].as_u64().unwrap() as usize),
                Some("array") => v
                    .as_array()
                    .is_some_and(|arr| arr.len() <= 16 && arr.iter().all(|tag| text(tag, 40))),
                _ => false,
            }
        })
}

// Closed reply types prevent accidental serialization of a vault entry or receipt.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Metadata {
    pub id: String,
    pub name: String,
    pub tags: Vec<String>,
    pub available_facets: Vec<String>,
    pub updated_at: String,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Reference {
    pub connection_id: String,
    pub name: String,
    pub protocol: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_secret_fields_or_unversioned_mutations() {
        assert!(valid(GENERATE, &json!({"name":"Admin","length":32})));
        for key in [
            "password",
            "privateKey",
            "secret",
            "passphrase",
            "totp",
            "__proto__",
        ] {
            assert!(!valid(GENERATE, &json!({"name":"Admin",(key):"forbidden"})));
        }
        assert!(!valid(DELETE, &json!({"credentialId":"id"})));
        assert!(valid(DELETE, &json!({"credentialId":"id","revision":0})));
        assert!(!valid(EDIT, &json!({"credentialId":"id","revision":0})));
        assert!(serde_json::from_value::<Metadata>(
            json!({"id":"1","name":"n","updatedAt":"t","tags":[],"availableFacets":[],"facets":{}})
        )
        .is_err());
    }
}
