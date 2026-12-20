//! The desktop owns live tab handles. Only the originating MCP session can
//! collect a reply. Never include terminal text or frames in activity events.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

pub(crate) const RUN: &str = "ssh_run";
pub(crate) const ACT: &str = "rdp_act_and_observe";
pub(crate) fn dependencies(name: &str) -> &'static [&'static str] {
    match name {
        RUN => &[OPEN, TYPE, READ],
        ACT => &[OPEN, INPUT, SCREEN],
        _ => &[],
    }
}
pub(crate) const OPEN: &str = "open_session_channel";
pub(crate) const CLOSE: &str = "close_session_channel";
pub(crate) const READ: &str = "read_terminal_screen";
pub(crate) const SCREEN: &str = "capture_rdp_screen";
pub(crate) const TYPE: &str = "send_terminal_input";
pub(crate) const INPUT: &str = "send_rdp_input";

pub(crate) fn schema(name: &str) -> Option<Value> {
    if let Some(schema) = crate::automation::schema(name) {
        return Some(schema);
    }
    if let Some(schema) = crate::documents::schema(name) {
        return Some(schema);
    }
    if let Some(schema) = crate::vault::schema(name) {
        return Some(schema);
    }
    let mut schema = json!({"type":"object","additionalProperties":false,
        "properties":{"channelId":{"type":"string","format":"uuid"}},"required":["channelId"]});
    match name {
        RUN | ACT => {
            schema["properties"]["sessionId"] =
                json!({"type":"string","minLength":1,"maxLength":128});
            schema["properties"]["settleMs"] =
                json!({"type":"integer","minimum":100,"maximum":4000,"default":400});
            schema["oneOf"] = json!([{"required":["channelId"]},{"required":["sessionId"]}]);
            if name == RUN {
                schema["properties"]["text"] = json!({"type":"string","minLength":1,"maxLength":4096,"description":"One command line. Enter is sent once."});
                schema["required"] = json!(["text"]);
            } else {
                let mut action = schema_for_input();
                action["properties"]
                    .as_object_mut()
                    .unwrap()
                    .remove("channelId");
                action["required"] = json!(["action"]);
                schema["properties"]["actions"] =
                    json!({"type":"array","minItems":1,"maxItems":8,"items":action});
                schema["required"] = json!(["actions"]);
            }
        }
        OPEN => {
            return Some(json!({"type":"object","additionalProperties":false,
            "properties":{"sessionId":{"type":"string","minLength":1,"maxLength":128}},"required":["sessionId"]}))
        }
        READ => {
            schema["properties"]["linesBack"] =
                json!({"type":"integer","minimum":0,"maximum":100000})
        }
        SCREEN | CLOSE => (),
        TYPE => {
            schema["properties"]["text"] = json!({"type":"string","maxLength":4096,"description":"Single line to type. No embedded control characters."});
            schema["properties"]["key"] = json!({"enum":["Enter","Tab","Escape","Backspace","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Ctrl+C","Ctrl+D"]});
            schema["anyOf"] = json!([{"required":["text"]},{"required":["key"]}]);
        }
        INPUT => {
            schema["properties"]["action"] = json!({"enum":["move","click","doubleClick","rightClick","scrollUp","scrollDown","type","key"]});
            schema["required"] = json!(["channelId", "action"]);
            for axis in ["x", "y"] {
                schema["properties"][axis] = json!({"type":"integer","minimum":0,"maximum":65535});
            }
            schema["properties"]["text"] = json!({"type":"string","minLength":1,"maxLength":128});
            schema["properties"]["keys"] = json!({"type":"array","items":{"type":"string","maxLength":24},"minItems":1,"maxItems":4});
        }
        _ => return None,
    };
    if matches!(name, READ | SCREEN) {
        schema["properties"]["incremental"] = json!({"type":"boolean","description":"Return a channel-bound snapshot token. On subsequent requests send since with this token."});
        schema["properties"]["since"] = json!({"type":"string","format":"uuid","description":"Last token from this channel. For terminal replies, retain the first replaceFrom lines and append text. An unchanged frame has no image."});
    }
    if name == SCREEN {
        schema["properties"]["region"] = json!({"type":"array","items":{"type":"integer","minimum":0,"maximum":65535},"minItems":4,"maxItems":4,"description":"Crop in original framebuffer pixels [x,y,width,height]. Pointer and input coordinates remain absolute."});
        schema["properties"]["maxWidth"] = json!({"type":"integer","minimum":128,"maximum":8192});
        schema["properties"]["jpegQuality"] = json!({"type":"integer","minimum":30,"maximum":95});
    }
    Some(schema)
}

fn schema_for_input() -> Value {
    schema(INPUT).unwrap()
}
pub(crate) fn valid(name: &str, args: &Value) -> bool {
    if name.starts_with("automation_") {
        return crate::automation::valid(name, args);
    }
    if name.starts_with("document_") {
        return crate::documents::valid(name, args);
    }
    if name.starts_with("vault_") {
        return crate::vault::valid(name, args);
    }
    let Some(map) = args.as_object() else {
        return false;
    };
    if matches!(name, RUN | ACT) {
        if map.contains_key("sessionId") == map.contains_key("channelId")
            || map
                .get("settleMs")
                .is_some_and(|v| !v.as_u64().is_some_and(|n| (100..=4000).contains(&n)))
            || !map.keys().all(|k| {
                matches!(k.as_str(), "channelId" | "sessionId" | "settleMs")
                    || (name == RUN && k == "text")
                    || (name == ACT && k == "actions")
            })
        {
            return false;
        }
        if let Some(id) = map.get("sessionId") {
            if !valid(OPEN, &json!({"sessionId":id})) {
                return false;
            }
        } else if !valid(CLOSE, &json!({"channelId":args["channelId"]})) {
            return false;
        }
        let placeholder = uuid::Uuid::nil().to_string();
        if name == RUN {
            return valid(TYPE, &json!({"channelId":placeholder,"text":args["text"]}));
        }
        return args["actions"].as_array().is_some_and(|actions| {
            (1..=8).contains(&actions.len())
                && actions.iter().all(|a| {
                    let Some(mut action) = a.as_object().cloned() else {
                        return false;
                    };
                    action
                        .insert("channelId".into(), json!(placeholder))
                        .is_none()
                        && valid(INPUT, &Value::Object(action))
                })
        });
    }
    if name == OPEN {
        return map.len() == 1
            && args["sessionId"].as_str().is_some_and(|s| {
                !s.trim().is_empty() && s.len() <= 128 && !s.chars().any(char::is_control)
            });
    }
    if !args["channelId"]
        .as_str()
        .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok())
    {
        return false;
    }
    let text = |max| {
        args["text"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control))
    };
    match name {
        CLOSE => map.len() == 1,
        READ | SCREEN => map.iter().all(|(key, value)| match key.as_str() {
            "channelId" => true,
            "incremental" => value.is_boolean(),
            "since" => value
                .as_str()
                .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok()),
            "linesBack" if name == READ => value.as_u64().is_some_and(|n| n <= 100000),
            "region" if name == SCREEN => value.as_array().is_some_and(|r| {
                r.len() == 4
                    && r.iter()
                        .enumerate()
                        .all(|(i, v)| v.as_u64().is_some_and(|n| n <= 65535 && (i < 2 || n > 0)))
            }),
            "maxWidth" if name == SCREEN => {
                value.as_u64().is_some_and(|n| (128..=8192).contains(&n))
            }
            "jpegQuality" if name == SCREEN => {
                value.as_u64().is_some_and(|n| (30..=95).contains(&n))
            }
            _ => false,
        }),
        TYPE => {
            map.len() > 1
                && map.keys().all(|k| match k.as_str() {
                    "channelId" => true,
                    "text" => text(4096),
                    "key" => matches!(
                        args["key"].as_str(),
                        Some(
                            "Enter"
                                | "Tab"
                                | "Escape"
                                | "Backspace"
                                | "ArrowUp"
                                | "ArrowDown"
                                | "ArrowLeft"
                                | "ArrowRight"
                                | "Ctrl+C"
                                | "Ctrl+D"
                        )
                    ),
                    _ => false,
                })
        }
        INPUT => match args["action"].as_str() {
            Some("type") => map.len() == 3 && text(128),
            Some("key") => {
                map.len() == 3
                    && args["keys"].as_array().is_some_and(|a| {
                        (1..=4).contains(&a.len())
                            && a.iter().all(|v| {
                                v.as_str().is_some_and(|s| {
                                    !s.is_empty()
                                        && s.len() <= 24
                                        && s.bytes().all(|b| b.is_ascii_alphanumeric())
                                })
                            })
                    })
            }
            Some("move" | "click" | "doubleClick" | "rightClick" | "scrollUp" | "scrollDown") => {
                map.len() == 4
                    && ["x", "y"]
                        .iter()
                        .all(|k| args[*k].as_u64().is_some_and(|v| v <= 65535))
            }
            _ => false,
        },
        _ => false,
    }
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ChannelReply {
    Opened {
        channel_id: String,
        protocol: Protocol,
    },
    Automation {
        items: Vec<crate::automation::Row>,
        text: Option<String>,
        next_offset: Option<u32>,
    },
    Documents {
        revision: u64,
        documents: Vec<crate::documents::Row>,
        blocks: Vec<crate::documents::Block>,
        omitted: u32,
        next_offset: Option<u32>,
    },
    Vault {
        revision: u64,
        entries: Vec<crate::vault::Metadata>,
        references: Vec<crate::vault::Reference>,
        more: bool,
    },
    Closed,
    Submitted,
    Terminal {
        text: String,
        columns: u32,
        rows: u32,
        lines_back: u32,
        more: bool,
        cursor_x: u32,
        cursor_y: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        replace_from: Option<u32>,
    },
    Unchanged {
        token: String,
    },
    Frame {
        #[serde(skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        region: Option<[u16; 4]>,
        #[serde(skip_serializing_if = "Option::is_none")]
        image_size: Option<[u16; 2]>,
        width: u16,
        height: u16,
        pointer: Option<[u16; 2]>,
        #[serde(skip_serializing)]
        data: String,
    },
    Failed {
        reason: Failure,
    },
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Ssh,
    Rdp,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    AutomationUnavailable,
    AutomationConflict,
    AutomationSaveUnconfirmed,
    DocumentUnavailable,
    DocumentConflict,
    DocumentNotFound,
    DocumentSaveUnconfirmed,
    VaultUnavailable,
    VaultConflict,
    VaultNotFound,
    VaultInUse,
    VaultSaveUnconfirmed,
    ChannelExpired,
    TabUnavailable,
    InputDisabled,
    InvalidInput,
    CaptureFailed,
    DeliveryUnconfirmed,
}

struct Reply {
    id: String,
    owner: String,
    tool: String,
    created: Instant,
    status: &'static str,
    data: Option<ChannelReply>,
}
#[derive(Default)]
pub(crate) struct ChannelReplies(VecDeque<Reply>);
impl ChannelReplies {
    pub fn begin(&mut self, id: &str, owner: &str, tool: &str, approve: bool) {
        self.prune();
        if self.0.len() >= 16 {
            self.0.pop_front();
        }
        self.0.push_back(Reply {
            id: id.into(),
            owner: owner.into(),
            tool: tool.into(),
            created: Instant::now(),
            status: if approve { "running" } else { "dismissed" },
            data: None,
        });
    }
    pub fn prune(&mut self) {
        self.0
            .retain(|r| r.created.elapsed() < Duration::from_secs(60));
    }
    pub fn end(&mut self, owner: &str) {
        self.0.retain(|r| r.owner != owner);
    }
    pub fn report(&mut self, id: &str, data: ChannelReply) -> bool {
        self.prune();
        let Some(r) = self
            .0
            .iter_mut()
            .find(|r| r.id == id && r.status == "running")
        else {
            return false;
        };
        r.status = match (&data, r.tool.as_str()) {
            (ChannelReply::Failed { .. }, _) => "failed",
            (ChannelReply::Opened { channel_id, .. }, OPEN)
                if uuid::Uuid::parse_str(channel_id).is_ok() =>
            {
                "completed"
            }
            (
                ChannelReply::Vault {
                    entries,
                    references,
                    ..
                },
                tool,
            ) if crate::vault::schema(tool).is_some()
                && entries.len() <= 50
                && references.len() <= 100
                && (references.is_empty() || tool == crate::vault::USAGE) =>
            {
                "completed"
            }
            (
                ChannelReply::Documents {
                    documents, blocks, ..
                },
                tool,
            ) if crate::documents::schema(tool).is_some()
                && documents.len() <= 50
                && blocks.len() <= 20
                && blocks.iter().map(|b| b.text.len()).sum::<usize>() <= 131072
                && (blocks.is_empty() || tool == crate::documents::READ) =>
            {
                "completed"
            }
            (ChannelReply::Automation { items, text, .. }, tool)
                if crate::automation::schema(tool).is_some()
                    && items.len() <= 50
                    && text
                        .as_ref()
                        .is_none_or(|s| tool == crate::automation::GET && s.len() <= 131072) =>
            {
                "completed"
            }
            (ChannelReply::Unchanged { token }, SCREEN | READ)
                if uuid::Uuid::parse_str(token).is_ok() =>
            {
                "completed"
            }
            (ChannelReply::Closed, CLOSE) => "completed",
            (ChannelReply::Submitted, TYPE | INPUT | crate::vault::FILL) => "submitted",
            (ChannelReply::Terminal { text, .. }, READ | RUN) if text.len() <= 131072 => {
                "completed"
            }
            (
                ChannelReply::Frame {
                    width,
                    height,
                    data,
                    ..
                },
                SCREEN | ACT,
            ) if *width > 0
                && *height > 0
                && data.len() <= 4 * 1024 * 1024
                && STANDARD.decode(data).is_ok_and(|bytes| {
                    bytes.starts_with(&[255, 216, 255]) && bytes.ends_with(&[255, 217])
                }) =>
            {
                "completed"
            }
            _ => return false,
        };
        r.data = Some(data);
        true
    }
    pub fn completed(&mut self, id: &str, owner: &str) -> Option<Value> {
        if !self
            .0
            .iter()
            .any(|r| r.id == id && r.owner == owner && r.status != "running")
        {
            return None;
        }
        self.collect(id, owner, false)
    }
    pub fn collect(&mut self, id: &str, owner: &str, cancel: bool) -> Option<Value> {
        self.prune();
        let i = self.0.iter().position(|r| r.id == id && r.owner == owner)?;
        let r = &mut self.0[i];
        if cancel {
            return None;
        }
        let payload = json!({"status":r.status,"reply":r.data});
        let mut content = vec![json!({"type":"text","text":payload.to_string()})];
        if let Some(ChannelReply::Frame { data, .. }) = r.data.take() {
            content.push(json!({"type":"image","mimeType":"image/jpeg","data":data}));
        }
        if r.status != "running" {
            self.0.remove(i);
        }
        Some(json!({"content":content,"isError":false}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_ambiguous_input_and_extra_fields() {
        let id = uuid::Uuid::new_v4().to_string();
        assert!(valid(
            TYPE,
            &json!({"channelId":id,"text":"pwd","key":"Enter"})
        ));
        assert!(!valid(TYPE, &json!({"channelId":id,"text":"pwd\n"})));
        assert!(!valid(
            INPUT,
            &json!({"channelId":id,"action":"click","x":1,"y":2,"text":"extra"})
        ));
        assert!(!valid(
            INPUT,
            &json!({"channelId":id,"action":"click","x":-1,"y":2})
        ));
        assert!(valid(
            INPUT,
            &json!({"channelId":id,"action":"click","x":12,"y":3})
        ));
    }
    #[test]
    fn only_owner_collects_typed_frame_once() {
        let mut store = ChannelReplies::default();
        store.begin("id", "owner", SCREEN, true);
        assert!(!store.report("id", ChannelReply::Submitted));
        assert!(store.report(
            "id",
            ChannelReply::Frame {
                width: 1,
                height: 1,
                region: None,
                image_size: None,
                token: None,
                pointer: None,
                data: STANDARD.encode([255, 216, 255, 217])
            }
        ));
        assert!(store.collect("id", "other", false).is_none());
        let reply = store.collect("id", "owner", false).unwrap();
        assert_eq!(reply["content"][1]["type"], "image");
        assert!(store.collect("id", "owner", false).is_none());
    }
}
