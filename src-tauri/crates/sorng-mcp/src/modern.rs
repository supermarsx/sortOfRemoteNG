use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};

use crate::{
    capabilities::build_initialize_result,
    protocol,
    transport::{McpHttpRequest, McpHttpResponse},
    types::{
        JsonRpcRequest, McpServerConfig, MCP_PROTOCOL_VERSION, MCP_SERVER_NAME, MCP_SERVER_VERSION,
    },
};

pub(crate) const VERSION: &str = "2026-07-28";
const PROTOCOL_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO: &str = "io.modelcontextprotocol/serverInfo";
const SUPPORTED: &[&str] = &[VERSION, MCP_PROTOCOL_VERSION];

pub(crate) fn requested(req: &McpHttpRequest, messages: &[JsonRpcRequest]) -> bool {
    req.headers.contains_key("mcp-method")
        || req
            .headers
            .get("mcp-protocol-version")
            .is_some_and(|v| v.as_str() >= VERSION)
        || messages
            .iter()
            .any(|msg| msg.method == "server/discover" || version(msg).is_some())
}

fn version(msg: &JsonRpcRequest) -> Option<&str> {
    msg.params
        .as_ref()?
        .get("_meta")?
        .get(PROTOCOL_VERSION)?
        .as_str()
}

pub(crate) fn rejection(
    req: &McpHttpRequest,
    messages: &[JsonRpcRequest],
) -> Option<McpHttpResponse> {
    let reject = |code, reason: &str, data| {
        let id = messages
            .first()
            .and_then(|msg| msg.id.clone())
            .unwrap_or(Value::Null);
        let error = serde_json::to_value(protocol::build_error(id, code, reason, data))
            .expect("built-in MCP error");
        Some(McpHttpResponse::json(400, &error))
    };
    let [msg] = messages else {
        return reject(
            -32600,
            "Send one message per request for this protocol version.",
            None,
        );
    };
    if req
        .body
        .as_deref()
        .is_some_and(|body| body.trim_start().starts_with('['))
    {
        return reject(
            -32600,
            "Send a JSON-RPC object with this protocol version.",
            None,
        );
    }
    let header_version = req.headers.get("mcp-protocol-version").map(String::as_str);
    if header_version.is_none() || header_version != version(msg) {
        return reject(
            -32020,
            "MCP protocol version header and request metadata must agree.",
            None,
        );
    }
    if header_version != Some(VERSION) {
        return reject(
            -32022,
            "Unsupported MCP protocol version.",
            Some(json!({ "requested": header_version, "supported": SUPPORTED })),
        );
    }
    if req.headers.get("mcp-method") != Some(&msg.method) {
        return reject(-32020, "Mcp-Method must match the request method.", None);
    }
    if !msg
        .params
        .as_ref()
        .and_then(|p| p.get("_meta"))
        .and_then(|meta| meta.get(CLIENT_CAPABILITIES))
        .is_some_and(Value::is_object)
    {
        return reject(
            -32602,
            "Provide client capabilities in request metadata.",
            None,
        );
    }
    if req.headers.contains_key("mcp-session-id") {
        return reject(
            -32600,
            "This protocol version uses stateless requests.",
            None,
        );
    }
    let name_field = match msg.method.as_str() {
        "tools/call" | "prompts/get" => Some("name"),
        "resources/read" => Some("uri"),
        _ => None,
    };
    if let Some(field) = name_field {
        let expected = msg
            .params
            .as_ref()
            .and_then(|p| p.get(field))
            .and_then(Value::as_str);
        let header = req.headers.get("mcp-name").and_then(|name| {
            if let Some(encoded) = name
                .strip_prefix("=?base64?")
                .and_then(|s| s.strip_suffix("?="))
            {
                String::from_utf8(STANDARD.decode(encoded).ok()?).ok()
            } else {
                Some(name.clone())
            }
        });
        if expected.is_none() || header.as_deref() != expected {
            return reject(-32020, "Mcp-Name must match the request name or URI.", None);
        }
    }
    None
}

pub(crate) fn discover(config: &McpServerConfig) -> Value {
    let init = build_initialize_result(config);
    let mut result = json!({ "supportedVersions": SUPPORTED, "capabilities": init.capabilities });
    if let Some(instructions) = init.instructions {
        result["instructions"] = json!(instructions);
    }
    result
}

pub(crate) fn stamp(response: &mut Value, method: &str) {
    let Some(result) = response.get_mut("result").and_then(Value::as_object_mut) else {
        return;
    };
    result.insert("resultType".into(), json!("complete"));
    result.insert(
        "_meta".into(),
        json!({ (SERVER_INFO): {
            "name": MCP_SERVER_NAME, "version": MCP_SERVER_VERSION
        }}),
    );
    if matches!(
        method,
        "server/discover"
            | "tools/list"
            | "prompts/list"
            | "resources/list"
            | "resources/templates/list"
            | "resources/read"
    ) {
        result.insert("ttlMs".into(), json!(0));
        result.insert("cacheScope".into(), json!("private"));
    }
}
