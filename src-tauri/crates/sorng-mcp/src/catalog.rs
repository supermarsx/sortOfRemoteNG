//! Implemented MCP capabilities. Private connection data is outside this catalog.
use serde_json::{json, Value};

use crate::{
    capabilities,
    cef_requests::{CefAction, CefRequests},
    protocol,
    types::*,
};

const STATUS_TOOL: &str = "server_status";
const STATUS_RESOURCE: &str = "sorng://mcp/status";
const CEF_HOME_TOOL: &str = "cef_request_saved_home";
const CEF_SCRIPT_TOOL: &str = "cef_request_script_review";

const TOOLS: &[(&str, &str)] = &[
    (STATUS_TOOL, "Read public MCP server version and transport information."),
    (CEF_HOME_TOOL, "Ask the desktop user to open the saved homepage of their active CEF tab."),
    (CEF_SCRIPT_TOOL, "Ask the desktop user to open the saved website script library for their active CEF tab. The user chooses and reviews any script locally."),
];

pub(crate) fn tools() -> impl Iterator<Item = McpTool> {
    TOOLS.iter().map(|&(name, description)| McpTool {
        name: name.into(),
        description: description.into(),
        input_schema: json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        annotations: Some(ToolAnnotations {
            title: None,
            destructive: Some(false),
            read_only: Some(name == STATUS_TOOL),
            requires_confirmation: Some(name != STATUS_TOOL),
            open_world: Some(name == CEF_HOME_TOOL),
        }),
    })
}

pub(crate) fn resource() -> McpResource {
    McpResource {
        uri: STATUS_RESOURCE.into(),
        name: "MCP status".into(),
        description: Some("Public MCP server version and transport information.".into()),
        mime_type: Some("application/json".into()),
        size: None,
        annotations: None,
    }
}

pub(crate) fn has_tools(config: &McpServerConfig) -> bool {
    TOOLS
        .iter()
        .any(|(name, _)| capabilities::is_tool_enabled(config, name))
}

pub(crate) fn has_resources(config: &McpServerConfig) -> bool {
    capabilities::is_resource_enabled(config, STATUS_RESOURCE)
}

fn status() -> Value {
    json!({
        "server": MCP_SERVER_NAME,
        "version": MCP_SERVER_VERSION,
        "transport": "streamable-http",
        "scope": "loopback"
    })
}

pub(crate) fn dispatch(
    config: &McpServerConfig,
    method: &str,
    id: &Value,
    params: Option<&Value>,
    cef_requests: Option<&mut CefRequests>,
) -> Option<Value> {
    let invalid = |reason| {
        serde_json::to_value(protocol::build_error(
            id.clone(),
            error_codes::INVALID_PARAMS,
            reason,
            None,
        ))
        .expect("built-in MCP error")
    };
    let result = match method {
        "tools/list" => {
            let tools: Vec<Value> = tools().filter(|tool| capabilities::is_tool_enabled(config, &tool.name))
                .map(|tool| json!({
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                    "annotations": { "readOnlyHint": tool.name == STATUS_TOOL, "destructiveHint": false, "openWorldHint": tool.name == CEF_HOME_TOOL }
                })).collect();
            json!({ "tools": tools })
        }
        "resources/list" => {
            json!({ "resources": has_resources(config).then(resource).into_iter().collect::<Vec<_>>() })
        }
        "resources/templates/list" => json!({ "resourceTemplates": [] }),
        "tools/call" => {
            if params.and_then(Value::as_object).is_some_and(|params| {
                params
                    .keys()
                    .any(|key| !matches!(key.as_str(), "name" | "arguments" | "_meta"))
            }) {
                return Some(invalid("Unsupported tool call parameters."));
            }
            let name = params
                .and_then(|params| params.get("name"))
                .and_then(Value::as_str);
            let Some(name) = name.filter(|name| capabilities::is_tool_enabled(config, name)) else {
                return Some(invalid("Unknown or disabled tool."));
            };
            if params
                .and_then(|params| params.get("arguments"))
                .is_some_and(|args| !args.as_object().is_some_and(|args| args.is_empty()))
            {
                return Some(invalid("This tool takes no arguments."));
            }
            let (payload, is_error) = match name {
                STATUS_TOOL => (status(), false),
                CEF_HOME_TOOL | CEF_SCRIPT_TOOL => {
                    let action = if name == CEF_HOME_TOOL {
                        CefAction::OpenSavedHome
                    } else {
                        CefAction::ReviewSavedScript
                    };
                    match cef_requests.and_then(|queue| queue.enqueue(action)) {
                        Some(id) => (
                            json!({ "status": "awaiting_desktop_review", "requestId": id, "expiresInSeconds": 60 }),
                            false,
                        ),
                        None => (
                            json!({ "status": "unavailable", "message": "A desktop request is already pending or the desktop queue is unavailable." }),
                            true,
                        ),
                    }
                }
                _ => return Some(invalid("Unknown or disabled tool.")),
            };
            json!({ "content": [{ "type": "text", "text": payload.to_string() }], "isError": is_error })
        }
        "resources/read" => {
            if params
                .and_then(|params| params.get("uri"))
                .and_then(Value::as_str)
                != Some(STATUS_RESOURCE)
                || !has_resources(config)
            {
                return Some(
                    serde_json::to_value(protocol::build_error(
                        id.clone(),
                        error_codes::RESOURCE_NOT_FOUND,
                        "Unknown or disabled resource.",
                        None,
                    ))
                    .expect("built-in MCP error"),
                );
            }
            json!({ "contents": [{ "uri": STATUS_RESOURCE, "mimeType": "application/json", "text": status().to_string() }] })
        }
        _ => return None,
    };
    Some(
        serde_json::to_value(protocol::build_response(id.clone(), result))
            .expect("built-in MCP result"),
    )
}
