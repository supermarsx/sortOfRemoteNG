use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
pub(crate) const LIST: &str = "document_list";
pub(crate) const READ: &str = "document_read";
pub(crate) const CREATE: &str = "document_create";
pub(crate) const APPEND: &str = "document_append";
pub(crate) const UPDATE: &str = "document_update_block";
pub(crate) const RENAME: &str = "document_rename";
pub(crate) const MOVE: &str = "document_move";
pub(crate) const REMOVE: &str = "document_delete_block";
pub(crate) const DELETE: &str = "document_delete";

pub(crate) fn schema(tool: &str) -> Option<Value> {
    let mut props = json!({});
    let mut required = vec![];
    let id = json!({"type":"string","maxLength":128,"minLength":1});
    if tool != LIST && tool != CREATE {
        props["documentId"] = id.clone();
        required.push("documentId");
        if tool != READ {
            props["revision"] = json!({"type":"integer","minimum":0});
            required.push("revision");
        }
    }
    if matches!(tool, CREATE | RENAME) {
        props["name"] = id.clone();
        required.push("name");
    }
    if matches!(tool, CREATE | MOVE) {
        props["folderId"] = json!({"type":["string","null"],"maxLength":128,"minLength":1});
        if tool == MOVE {
            required.push("folderId");
        }
    }
    if matches!(tool, UPDATE | REMOVE) {
        props["blockId"] = id.clone();
        required.push("blockId");
    }
    if matches!(tool, APPEND | UPDATE | CREATE) {
        props["text"] = json!({"type":"string","maxLength":32768});
        if tool != CREATE {
            required.push("text");
        }
        if tool != UPDATE {
            props["format"] = json!({"enum":["markdown","note","mermaid"]});
        }
    }
    if matches!(tool, LIST | READ) {
        props["offset"] = json!({"type":"integer","minimum":0,"maximum":1000000});
        if tool == LIST {
            props["query"] = id;
        }
    }
    if !matches!(
        tool,
        LIST | READ | CREATE | UPDATE | APPEND | REMOVE | MOVE | RENAME | DELETE
    ) {
        return None;
    }
    Some(
        json!({"type":"object","properties":props,"required":required,"additionalProperties":false}),
    )
}
pub(crate) fn valid(tool: &str, a: &Value) -> bool {
    let (Some(s), Some(map)) = (schema(tool), a.as_object()) else {
        return false;
    };
    s["required"]
        .as_array()
        .unwrap()
        .iter()
        .all(|k| map.contains_key(k.as_str().unwrap()))
        && map.iter().all(|(k, v)| {
            if s["properties"].get(k).is_none() {
                return false;
            }
            match k.as_str() {
                "revision" => v.as_u64().is_some_and(|n| n <= 9007199254740991),
                "offset" => v.as_u64().is_some_and(|n| n <= 1000000),
                "format" => {
                    matches!(v.as_str(), Some("markdown" | "mermaid" | "note"))
                        && map.contains_key("text")
                }
                "folderId" if v.is_null() => true,
                "text" => v
                    .as_str()
                    .is_some_and(|t| t.len() <= 32768 && !t.contains('\0')),
                _ => v.as_str().is_some_and(|t| {
                    !t.trim().is_empty() && t.len() <= 128 && !t.chars().any(char::is_control)
                }),
            }
        })
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub name: String,
    pub parent_folder_id: Option<String>,
    pub updated_at: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Block {
    pub id: String,
    pub format: Format,
    pub text: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Format {
    Markdown,
    Note,
    Mermaid,
    RichText,
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validate_scoped_edits() {
        assert!(valid(CREATE, &json!({"name":"Guide","text":"a\nb"})));
        assert!(!valid(
            UPDATE,
            &json!({"documentId":"d","text":"missing revision"})
        ));
        assert!(!valid(
            APPEND,
            &json!({"documentId":"d","revision":2,"format":"secret","text":"x"})
        ));
        assert!(valid(
            MOVE,
            &json!({"documentId":"d","revision":2,"folderId":null})
        ));
        assert!(!valid(
            DELETE,
            &json!({"documentId":"d","revision":2,"extra":false})
        ));
    }
}
