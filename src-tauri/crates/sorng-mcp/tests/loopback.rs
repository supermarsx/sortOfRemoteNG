use serde_json::{json, Value};
use sorng_mcp::{service::create_service_state_with_config, types::McpServerConfig};
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    time::Duration,
};

fn request(address: SocketAddr, line: &str, headers: &str, body: &str) -> String {
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    write!(stream, "{line} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n{headers}Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

fn result(response: &str) -> Value {
    assert!(response.starts_with("HTTP/1.1 200 "), "{response}");
    assert!(
        response
            .to_lowercase()
            .contains("content-type: application/json"),
        "{response}"
    );
    serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap()
}

#[test]
fn listener_serves_both_protocols_and_holds_cef_requests_for_desktop_review() {
    let state = create_service_state_with_config(McpServerConfig {
        enabled: true,
        port: 0,
        api_key: "loopback-fixture".into(),
        ..McpServerConfig::default()
    });
    let address = state
        .lock()
        .unwrap()
        .start()
        .unwrap()
        .listen_address
        .unwrap()
        .parse()
        .unwrap();
    assert!(request(address, "GET /health", "", "").starts_with("HTTP/1.1 200 "));
    let json_headers =
        "Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n";
    let authorized = format!("{json_headers}Authorization: Bearer loopback-fixture\r\n");
    let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
    assert!(request(address, "POST /mcp", json_headers, ping).starts_with("HTTP/1.1 401 "));
    assert!(request(
        address,
        "POST /mcp",
        &format!("{authorized}Origin: https://untrusted.invalid\r\n"),
        ping
    )
    .starts_with("HTTP/1.1 403 "));

    let initialize = json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": "2025-03-26", "capabilities": {},
            "clientInfo": { "name": "fixture", "version": "1" } }
    })
    .to_string();
    let initialized = request(address, "POST /mcp", &authorized, &initialize);
    assert_eq!(
        result(&initialized)["result"]["protocolVersion"],
        "2025-03-26"
    );
    let session = initialized
        .lines()
        .find_map(|line| line.strip_prefix("mcp-session-id: "))
        .unwrap();
    let session_headers = format!("{authorized}Mcp-Session-Id: {session}\r\n");
    assert_eq!(
        result(&request(address, "POST /mcp", &session_headers, ping))["result"],
        json!({})
    );
    let read = r#"{"jsonrpc":"2.0","id":2,"method":"resources/read","params":{"uri":"sorng://mcp/status"}}"#;
    assert_eq!(
        result(&request(address, "POST /mcp", &session_headers, read))["result"]["contents"][0]
            ["uri"],
        "sorng://mcp/status"
    );

    let modern = |method: &str, header_method: &str, name: Option<&str>| {
        let mut params = json!({
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {}
            }
        });
        let mut headers = format!(
            "{authorized}MCP-Protocol-Version: 2026-07-28\r\nMcp-Method: {header_method}\r\n"
        );
        if let Some(name) = name {
            params["name"] = json!(name);
            headers.push_str(&format!("Mcp-Name: {name}\r\n"));
        }
        request(
            address,
            "POST /mcp",
            &headers,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": method, "params": params }).to_string(),
        )
    };
    let discovered = result(&modern("server/discover", "server/discover", None));
    assert_eq!(discovered["result"]["supportedVersions"][0], "2026-07-28");
    assert_eq!(discovered["result"]["resultType"], "complete");
    assert!(modern("server/discover", "ping", None).starts_with("HTTP/1.1 400 "));

    let queued = result(&modern(
        "tools/call",
        "tools/call",
        Some("cef_request_saved_home"),
    ));
    let payload: Value =
        serde_json::from_str(queued["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(payload["status"], "awaiting_desktop_review");
    let busy = result(&modern(
        "tools/call",
        "tools/call",
        Some("cef_request_script_review"),
    ));
    assert_eq!(busy["result"]["isError"], true);
    let mut service = state.lock().unwrap();
    let pending = service.pending_cef_request().unwrap();
    assert_eq!(payload["requestId"], pending.id);
    assert!(service.consume_cef_request("wrong-id").is_none());
    assert_eq!(
        serde_json::to_value(service.consume_cef_request(&pending.id)).unwrap(),
        "open_saved_home"
    );
    assert!(service.consume_cef_request(&pending.id).is_none());
    assert_eq!(service.get_status().total_resource_reads, 1);
    drop(service);
    let script = result(&modern(
        "tools/call",
        "tools/call",
        Some("cef_request_script_review"),
    ));
    assert_eq!(script["result"]["isError"], false);
    let mut service = state.lock().unwrap();
    assert_eq!(
        serde_json::to_value(service.pending_cef_request()).unwrap()["action"],
        "review_saved_script"
    );
    assert!(!service.stop().unwrap().running);
    assert!(service.pending_cef_request().is_none());
    assert!(TcpStream::connect_timeout(&address, Duration::from_secs(1)).is_err());
}

#[test]
fn failed_rebind_restores_the_previous_listener() {
    let state = create_service_state_with_config(McpServerConfig {
        enabled: true,
        port: 0,
        api_key: "loopback-fixture".into(),
        ..McpServerConfig::default()
    });
    let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut service = state.lock().unwrap();
    service.start().unwrap();
    let mut config = service.config.clone();
    config.port = occupied.local_addr().unwrap().port();
    assert!(service.update_config(config).is_err());
    assert!(service.get_status().running);
    assert_eq!(service.config.port, 0);
    service.stop().unwrap();
}
