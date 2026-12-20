use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
pub(crate) const LIST: &str = "automation_list";
pub(crate) const GET: &str = "automation_read";
pub(crate) const CREATE: &str = "automation_create";
pub(crate) const EDIT: &str = "automation_update";
pub(crate) const DELETE: &str = "automation_delete";

pub(crate) fn schema(tool: &str) -> Option<Value> {
    if !matches!(tool, LIST | GET | CREATE | EDIT | DELETE) {
        return None;
    }
    let mut props = json!({"family":{"enum":["terminal-script","terminal-macro","website-script","website-macro"]}});
    let mut required = vec!["family"];
    let id = json!({"type":"string","minLength":1,"maxLength":128});
    if matches!(tool, GET | EDIT | DELETE) {
        props["itemId"] = id.clone();
        required.push("itemId");
    }
    if matches!(tool, EDIT | DELETE) {
        props["expectedUpdatedAt"] = id.clone();
        required.push("expectedUpdatedAt");
    }
    if matches!(tool, CREATE | EDIT) {
        props["name"] = id.clone();
        props["text"] = json!({"type":"string","maxLength":65536,"description":"Script source or JSON array of terminal steps {command,delayMs,sendNewline} or website steps {kind,selector,checked?} with structural selectors such as html > body > button:nth-of-type(1). Never include credentials."});
        props["language"] =
            json!({"enum":["bash","sh","powershell","batch","auto","javascript","typescript"]});
        if tool == CREATE {
            required.extend(["name", "text"]);
        }
    }
    if tool == LIST {
        props["query"] = id;
        props["offset"] = json!({"type":"integer","minimum":0,"maximum":100000});
    }
    Some(
        json!({"type":"object","properties":props,"required":required,"additionalProperties":false}),
    )
}
pub(crate) fn valid(tool: &str, args: &Value) -> bool {
    let (Some(s), Some(map)) = (schema(tool), args.as_object()) else {
        return false;
    };
    if tool == EDIT && map.len() <= 3 {
        return false;
    }
    if let Some(lang) = map.get("language") {
        if !matches!(
            (args["family"].as_str(), lang.as_str()),
            (
                Some("terminal-script"),
                Some("bash" | "sh" | "powershell" | "batch" | "auto")
            ) | (Some("website-script"), Some("javascript" | "typescript"))
        ) {
            return false;
        }
    }
    s["required"]
        .as_array()
        .unwrap()
        .iter()
        .all(|k| map.contains_key(k.as_str().unwrap()))
        && map.iter().all(|(k, v)| {
            let Some(p) = s["properties"].get(k) else {
                return false;
            };
            if let Some(values) = p["enum"].as_array() {
                return values.contains(v);
            }
            if k == "offset" {
                return v.as_u64().is_some_and(|n| n <= 100000);
            }
            v.as_str().is_some_and(|t| {
                !t.trim().is_empty()
                    && t.len() <= p["maxLength"].as_u64().unwrap() as usize
                    && if k == "text" {
                        !t.contains('\0')
                    } else {
                        !t.chars().any(char::is_control)
                    }
            })
        })
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub name: String,
    pub updated_at: String,
    pub language: Option<String>,
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_execution_or_unversioned_overwrite() {
        assert!(valid(
            CREATE,
            &json!({"name":"Guide","family":"terminal-script","text":"pwd","language":"sh"})
        ));
        assert!(!valid(
            CREATE,
            &json!({"name":"Guide","family":"terminal-script","text":"pwd","execute":true})
        ));
        assert!(!valid(
            EDIT,
            &json!({"itemId":"x","family":"terminal-script","text":"pwd"})
        ));
        assert!(!valid(
            CREATE,
            &json!({"name":"Guide","family":"website-script","text":"pwd","language":"sh"})
        ));
    }
}
