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
        server_instructions: "Use the desktop review preset.".into(),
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
    let duplicate = request(address, "POST /mcp", &session_headers, &initialize);
    assert_eq!(result(&duplicate)["error"]["code"], -32600);
    assert_eq!(state.lock().unwrap().list_sessions().len(), 1);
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
    assert_eq!(
        discovered["result"]["instructions"],
        "Use the desktop review preset."
    );
    assert!(modern("server/discover", "ping", None).starts_with("HTTP/1.1 400 "));

    let open_databases = || {
        result(&modern(
            "tools/call",
            "tools/call",
            Some("request_open_databases"),
        ))
    };
    assert_eq!(open_databases()["error"]["code"], -32602);
    let set_workspace_requests = |allowed| {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.allow_workspace_requests = allowed;
        service.update_config(config).unwrap();
    };
    set_workspace_requests(true);
    let connect_saved = |arguments: Value| {
        result(&request(
            address,
            "POST /mcp",
            &session_headers,
            &json!({
                "jsonrpc": "2.0", "id": 5, "method": "tools/call",
                "params": { "name": "request_connect_saved_server", "arguments": arguments }
            })
            .to_string(),
        ))
    };
    assert_eq!(
        connect_saved(json!({ "host": "fixture.invalid" }))["error"]["code"],
        -32602
    );
    let queued_connection = connect_saved(json!({ "connectionName": "test-server" }));
    assert_eq!(queued_connection["result"]["isError"], false);
    assert_eq!(open_databases()["result"]["isError"], true);
    {
        let mut service = state.lock().unwrap();
        let pending = service.pending_workspace_request().unwrap();
        let response: Value = serde_json::from_str(
            queued_connection["result"]["content"][0]["text"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(response["requestId"], pending.id);
        assert_eq!(
            serde_json::to_value(service.consume_workspace_request(&pending.id, true)).unwrap(),
            json!({
                "kind": "connect_saved", "by": { "kind": "name", "value": "test-server" }
            })
        );
        assert!(service
            .consume_workspace_request(&pending.id, true)
            .is_none());
    }
    assert_eq!(open_databases()["result"]["isError"], false);
    set_workspace_requests(false);
    assert!(state.lock().unwrap().pending_workspace_request().is_none());

    let call = |name: &str, arguments: Value| {
        result(&request(
            address,
            "POST /mcp",
            &session_headers,
            &json!({
                "jsonrpc": "2.0", "id": 6, "method": "tools/call",
                "params": { "name": name, "arguments": arguments }
            })
            .to_string(),
        ))
    };
    let template = |host: &str| {
        result(&request(
            address,
            "POST /mcp",
            &session_headers,
            &json!({"jsonrpc":"2.0","id":60,"method":"prompts/get","params":{
                "name":"connect-to-server","arguments":{"hostname":host}
            }})
            .to_string(),
        ))
    };
    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.prompts_requiring_approval = vec!["connect-to-server".into()];
        config.tools_requiring_approval = vec!["cancel_request".into()];
        service.update_config(config).unwrap();
    }
    let ticket = template("one")["error"]["data"]["requestId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(template("one")["error"]["data"]["requestId"], ticket);
    state
        .lock()
        .unwrap()
        .consume_workspace_request(&ticket, true)
        .unwrap();
    assert!(template("one")["result"]["messages"].is_array());
    assert_eq!(template("one")["error"]["code"], -32002);
    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.skip_permission_prompts = true;
        service.update_config(config).unwrap();
        assert!(service.pending_workspace_request().is_none());
    }
    assert!(template("two")["result"]["messages"].is_array());
    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.denied_prompts = vec!["connect-to-server".into()];
        config.denied_tools = vec!["server_status".into()];
        service.update_config(config).unwrap();
    }
    assert_eq!(template("one")["error"]["code"], -32602);
    assert_eq!(call("server_status", json!({}))["error"]["code"], -32602);
    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.skip_permission_prompts = false;
        config.denied_prompts.clear();
        config.denied_tools.clear();
        config.prompts_requiring_approval.clear();
        service.update_config(config).unwrap();
    }
    let cancel = || call("cancel_request", json!({"requestId":ticket}));
    let permission = cancel()["error"]["data"]["requestId"]
        .as_str()
        .unwrap()
        .to_string();
    state
        .lock()
        .unwrap()
        .consume_workspace_request(&permission, true)
        .unwrap();
    assert_eq!(cancel()["result"]["isError"], false);
    let edit = "request_edit_saved_connection";
    let list_connections = "list_saved_connections";
    let review_command = "request_review_ssh_command";
    assert_eq!(call(list_connections, json!({}))["error"]["code"], -32602);
    assert_eq!(
        call(edit, json!({ "connectionId": "id", "name": "New" }))["error"]["code"],
        -32602
    );
    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.allow_connection_edits = true;
        config.allow_workspace_requests = true;
        config.tools_requiring_approval = vec!["server_status".into()];
        service.update_config(config).unwrap();
    }
    let queued = call(
        list_connections,
        json!({ "offset": 100, "query": "production db" }),
    );
    let payload: Value =
        serde_json::from_str(queued["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(payload["status"], "awaiting_desktop_review");
    let approval_id = payload["requestId"].as_str().unwrap();
    {
        let service = state.lock().unwrap();
        let pending = service.pending_workspace_request().unwrap();
        let action = serde_json::to_value(pending.action).unwrap();
        assert_eq!(action["query"], "production db");
        assert_eq!(action["offset"], 100);
    }
    assert_eq!(
        call(
            list_connections,
            json!({ "approvalId": approval_id, "query": "other" })
        )["error"]["code"],
        -32602
    );
    let retry_list = || call(list_connections, json!({ "approvalId": approval_id }));
    assert_eq!(retry_list()["result"]["isError"], true);
    let inventory = json!({
        "connections": [{ "id": "test", "name": "Saved server", "protocol": "ssh" }],
    });
    state
        .lock()
        .unwrap()
        .consume_workspace_request_with_inventory(
            approval_id,
            true,
            Some(serde_json::from_value(inventory.clone()).unwrap()),
        )
        .unwrap();
    let approved = retry_list();
    assert_eq!(approved["result"]["isError"], false);
    let returned: Value =
        serde_json::from_str(approved["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(returned, inventory);
    assert_eq!(retry_list()["result"]["isError"], true);

    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.notify_only_tools = vec![list_connections.into()];
        service.update_config(config).unwrap();
    }
    let queued = call(list_connections, json!({}));
    let payload: Value =
        serde_json::from_str(queued["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(payload["status"], "awaiting_desktop_data");
    let id = payload["requestId"].as_str().unwrap();
    {
        let mut service = state.lock().unwrap();
        assert!(service.pending_workspace_request().unwrap().notify_only);
        service
            .consume_automatic_inventory(id, serde_json::from_value(inventory.clone()).unwrap())
            .unwrap();
    }
    assert_eq!(
        call(list_connections, json!({"approvalId": id}))["result"]["isError"],
        false
    );
    let review_status = |tool: &str, id: &str| {
        let response = call(tool, json!({"requestId":id}));
        let payload: Value =
            serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        payload["status"].clone()
    };
    let queued = call("list_active_sessions", json!({}));
    let pending: Value =
        serde_json::from_str(queued["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let pending_id = pending["requestId"].as_str().unwrap();
    assert_eq!(review_status("get_request_status", pending_id), "pending");
    assert_eq!(review_status("cancel_request", pending_id), "cancelled");
    assert_eq!(
        review_status("get_request_status", pending_id),
        "unavailable"
    );
    let response = call("list_active_sessions", json!({}));
    let payload: Value =
        serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(payload["status"], "awaiting_desktop_review");
    let id = payload["requestId"].as_str().unwrap();
    assert_eq!(
        call("list_active_sessions", json!({ "approvalId": id }))["result"]["isError"],
        true
    );
    let session_inventory = json!({
        "sessions": [{
            "id": "session", "connectionId": "test", "protocol": "ssh",
            "name": "Saved server", "status": "connected"
        }]
    });
    {
        let mut service = state.lock().unwrap();
        let mut with_secret = session_inventory.clone();
        with_secret["sessions"][0]["hostname"] = json!("private.test");
        assert!(
            serde_json::from_value::<sorng_mcp::cef_requests::WorkspaceInventory>(with_secret)
                .is_err()
        );
        service
            .consume_workspace_request_with_inventory(
                id,
                true,
                Some(serde_json::from_value(session_inventory.clone()).unwrap()),
            )
            .unwrap();
    }
    assert_eq!(
        call(list_connections, json!({ "approvalId": id }))["result"]["isError"],
        true
    );
    assert_eq!(review_status("get_request_status", id), "ready");
    let response = call("list_active_sessions", json!({ "approvalId": id }));
    let returned: Value =
        serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(returned, session_inventory);

    assert_eq!(
        call(
            review_command,
            json!({ "connectionId": "test", "command": "uptime\n" })
        )["error"]["code"],
        -32602
    );
    assert_eq!(
        call(
            review_command,
            json!({ "connectionId": "test", "command": "uptime" })
        )["result"]["isError"],
        false
    );
    {
        let mut service = state.lock().unwrap();
        let pending = service.pending_workspace_request().unwrap();
        assert_eq!(
            serde_json::to_value(pending.action).unwrap(),
            json!({
                "kind": "review_ssh_command", "by": { "kind": "id", "value": "test" }, "command": "uptime"
            })
        );
        assert!(service
            .consume_automatic_workspace_request(&pending.id)
            .is_none());
        assert!(service
            .consume_workspace_request(&pending.id, true)
            .is_some());
        assert!(!service.report_ssh_review(&pending.id, "completed"));
        assert!(service.report_ssh_review(&pending.id, "running"));
        assert!(service.report_ssh_review(&pending.id, "completed"));
        assert!(!service.report_ssh_review(&pending.id, "failed"));
        drop(service);
        assert_eq!(
            review_status("get_request_status", &pending.id),
            "completed"
        );
    }
    assert_eq!(
        call(
            edit,
            json!({ "connectionId": "id", "password": "rejected" })
        )["error"]["code"],
        -32602
    );
    assert_eq!(
        call(
            edit,
            json!({ "connectionId": "id", "name": "New", "favorite": false })
        )["result"]["isError"],
        false
    );
    {
        let mut service = state.lock().unwrap();
        let id = service.pending_workspace_request().unwrap().id;
        assert_eq!(
            serde_json::to_value(service.consume_workspace_request(&id, true)).unwrap(),
            json!({
                "kind": "edit_saved_connection", "by": { "kind": "id", "value": "id" }, "name": "New", "favorite": false
            })
        );
    }
    assert_eq!(
        call("request_open_app_panel", json!({ "panel": "vpn" }))["result"]["isError"],
        false
    );
    {
        let mut service = state.lock().unwrap();
        let id = service.pending_workspace_request().unwrap().id;
        assert_eq!(
            serde_json::to_value(service.consume_workspace_request(&id, true)).unwrap(),
            json!({ "kind": "open_panel", "panel": "vpn" })
        );
    }
    assert!(
        result(&request(address, "POST /mcp", &session_headers, read))
            .get("error")
            .is_some()
    );
    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.notify_only_panel_navigation = true;
        service.update_config(config).unwrap();
    }
    let panel_result = |panel| {
        let response = call("request_open_app_panel", json!({ "panel": panel }));
        serde_json::from_str::<Value>(response["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap()
    };
    let vault = panel_result("credential_vault");
    assert_eq!(vault["status"], "awaiting_desktop_review");
    let vault_id = vault["requestId"].as_str().unwrap();
    {
        let mut service = state.lock().unwrap();
        assert!(service
            .consume_automatic_workspace_request(vault_id)
            .is_none());
        assert!(service.consume_workspace_request(vault_id, false).is_some());
    }
    let settings = panel_result("settings");
    assert_eq!(settings["status"], "queued_for_desktop");
    let id = settings["requestId"].as_str().unwrap();
    {
        let mut service = state.lock().unwrap();
        assert!(service.consume_automatic_workspace_request(id).is_some());
        assert!(service.consume_automatic_workspace_request(id).is_none());
    }
    let databases = open_databases();
    let payload: Value =
        serde_json::from_str(databases["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(payload["status"], "queued_for_desktop");
    let id = payload["requestId"].as_str().unwrap();
    assert_eq!(
        serde_json::to_value(
            state
                .lock()
                .unwrap()
                .consume_automatic_workspace_request(id)
        )
        .unwrap(),
        json!({ "kind": "open_databases", "notify_only": true }),
    );

    let queued = call("server_status", json!({}));
    let payload: Value =
        serde_json::from_str(queued["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let id = payload["requestId"].as_str().unwrap();
    let retry = || call("server_status", json!({ "approvalId": id }));
    assert_eq!(retry()["result"]["isError"], true);
    state
        .lock()
        .unwrap()
        .consume_workspace_request(id, true)
        .unwrap();
    assert_eq!(retry()["result"]["isError"], false);
    assert_eq!(retry()["result"]["isError"], true);
    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.tools_requiring_approval.clear();
        service.update_config(config).unwrap();
    }

    {
        let payload = |name: &str, args: Value| -> Value {
            let response = call(name, args);
            assert_eq!(response["result"]["isError"], false, "{response}");
            serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap()
        };
        assert_eq!(call("mcp_diagnostics", json!({}))["error"]["code"], -32602);
        let previous = state.lock().unwrap().config.clone();
        let mut config = previous.clone();
        config.allow_diagnostics = true;
        config.allow_cef_devtools = true;
        state.lock().unwrap().update_config(config).unwrap();
        let health = payload("mcp_diagnostics", json!({}));
        assert_eq!(health["activeSessions"], 1);
        assert!(health["errors"].as_u64().unwrap() > 0);
        assert!(!health.to_string().contains("loopback-fixture"));
        let permissions = payload("mcp_effective_permissions", json!({}));
        assert!(permissions["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(
                |entry| entry["name"] == "cef_devtools_status" && entry["desktopApproval"] == true
            ));
        let ticket = payload("cef_devtools_status", json!({}));
        let id = ticket["requestId"].as_str().unwrap();
        let report = json!({"connectionHealth":"degraded","documentLoaded":true,
            "loadFailed":false,"devToolsAvailable":true,"lastOpenFailed":false});
        {
            let mut service = state.lock().unwrap();
            assert!(service.consume_automatic_cef_request(id).is_none());
            assert_eq!(
                serde_json::to_value(service.consume_cef_request(id)).unwrap(),
                "dev_tools_status"
            );
            assert!(service.report_cef_result(
                id,
                "completed",
                Some(serde_json::from_value(report.clone()).unwrap())
            ));
        }
        let status = || payload("get_request_status", json!({"requestId":id}));
        assert_eq!(status()["diagnostics"], report);
        state.lock().unwrap().update_config(previous).unwrap();
        assert_eq!(status()["status"], "unavailable");
    }

    {
        let previous = state.lock().unwrap().config.clone();
        let mut config = previous.clone();
        let tab = json!({"sessionId":"fixture-tab"});
        let channel = uuid::Uuid::new_v4().to_string();
        let args = json!({"channelId":channel});
        let read_json = |r: Value| -> Value {
            assert_eq!(r["result"]["isError"], false, "{r}");
            serde_json::from_str(r["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
        };
        assert_eq!(
            call("open_session_channel", tab.clone())["error"]["code"],
            -32602
        );
        config.allow_session_channels = true;
        state.lock().unwrap().update_config(config.clone()).unwrap();
        assert_eq!(
            call(
                "send_terminal_input",
                json!({"channelId":channel,"key":"Enter"})
            )["error"]["code"],
            -32602
        );
        let ticket = read_json(call("open_session_channel", tab));
        let id = ticket["requestId"].as_str().unwrap();
        assert_eq!(ticket["next"]["arguments"]["requestId"], id);
        {
            let mut s = state.lock().unwrap();
            assert!(s.consume_automatic_workspace_request(id).is_none());
            s.consume_workspace_request(id, true).unwrap();
            assert!(s.report_channel(
                id,
                serde_json::from_value(
                    json!({"status":"opened","protocol":"ssh","channelId":channel})
                )
                .unwrap()
            ));
        }
        let collect = || read_json(call("get_request_status", json!({"requestId":id})));
        assert_eq!(collect()["reply"]["channelId"], channel);
        assert_eq!(collect()["status"], "unavailable");
        config.notify_only_tools.push("read_terminal_screen".into());
        state.lock().unwrap().update_config(config).unwrap();
        let ticket = read_json(call("read_terminal_screen", args));
        let id = ticket["requestId"].as_str().unwrap();
        {
            let mut s = state.lock().unwrap();
            s.consume_automatic_workspace_request(id).unwrap();
            assert!(s.report_channel(id,serde_json::from_value(json!({"status":"terminal","text":"fixture only","columns":80,"rows":24,"cursorX":1,"cursorY":2,"more":false,"linesBack":0})).unwrap()));
        }
        assert_eq!(
            read_json(call("get_request_status", json!({"requestId":id})))["reply"]["text"],
            "fixture only"
        );
        let mut s = state.lock().unwrap();
        assert!(!serde_json::to_string(&s.get_tool_call_logs(100))
            .unwrap()
            .contains("fixture only"));
        s.update_config(previous).unwrap();
    }
    let update_allowlist_mode = |explicit: bool| {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.use_tool_allowlist = explicit;
        service.update_config(config).unwrap();
    };
    update_allowlist_mode(true);
    assert_eq!(
        result(&modern("tools/list", "tools/list", None))["result"]["tools"],
        json!([])
    );
    assert_eq!(
        result(&modern("tools/call", "tools/call", Some("server_status")))["error"]["code"],
        -32602
    );
    assert!(state
        .lock()
        .unwrap()
        .configurable_tools()
        .iter()
        .any(|tool| tool.name == "server_status"));
    update_allowlist_mode(false);
    assert_eq!(
        result(&modern("tools/call", "tools/call", Some("server_status")))["result"]["isError"],
        false
    );

    let status_tool = "rdp_session_status";
    let listed = || {
        result(&modern("tools/list", "tools/list", None))["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == status_tool)
    };
    let call_status = || result(&modern("tools/call", "tools/call", Some(status_tool)));
    assert!(!listed());
    assert_eq!(call_status()["error"]["code"], -32602);

    let activity = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let observer = activity.clone();
    let image = "/9j/2Q==";
    let selection = "fixture terminal output\n  second line";
    let (code, terminal_code) = {
        let mut service = state.lock().unwrap();
        assert!(service.share_rdp_snapshot(image.into()).is_err());
        assert!(service.share_terminal_selection(selection.into()).is_err());
        let mut config = service.config.clone();
        config.allow_rdp_snapshot = true;
        config.allow_terminal_sharing = true;
        service.update_config(config).unwrap();
        service.set_activity_observer(move || {
            observer.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        });
        let image_code = service.share_rdp_snapshot(image.into()).unwrap();
        let terminal_code = service.share_terminal_selection(selection.into()).unwrap();
        (image_code, terminal_code)
    };
    let pull = |tool: &str, share_code: &str| {
        json!({
            "jsonrpc": "2.0", "id": 4, "method": "tools/call",
                "params": { "name": tool, "arguments": { "shareCode": share_code } }
        })
        .to_string()
    };
    let image_tool = "rdp_retrieve_shared_screenshot";
    let terminal_tool = "terminal_retrieve_shared_selection";
    assert!(
        request(address, "POST /mcp", json_headers, &pull(image_tool, &code))
            .starts_with("HTTP/1.1 401 ")
    );
    assert_eq!(activity.load(std::sync::atomic::Ordering::Relaxed), 0);
    let wrong = pull(image_tool, &terminal_code);
    assert_eq!(
        result(&request(address, "POST /mcp", &session_headers, &wrong))["result"]["isError"],
        true
    );
    let issued = pull(image_tool, &code);
    let read = || result(&request(address, "POST /mcp", &session_headers, &issued));
    assert_eq!(
        read()["result"]["content"][0],
        json!({ "type": "image", "data": image, "mimeType": "image/jpeg" })
    );
    assert_eq!(read()["result"]["isError"], true);
    let issued_terminal = pull(terminal_tool, &terminal_code);
    let read_terminal = || {
        result(&request(
            address,
            "POST /mcp",
            &session_headers,
            &issued_terminal,
        ))
    };
    assert_eq!(
        read_terminal()["result"]["content"][0],
        json!({ "type": "text", "text": selection })
    );
    assert_eq!(read_terminal()["result"]["isError"], true);
    let logs = serde_json::to_string(&state.lock().unwrap().get_tool_call_logs(100)).unwrap();
    assert!(!logs.contains("fixture terminal output"));
    assert!(!logs.contains(&terminal_code));
    assert!(activity.load(std::sync::atomic::Ordering::Relaxed) > 0);
    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.allow_rdp_status = true;
        service.set_rdp_status_provider(|| Some(2));
        service.update_config(config).unwrap();
    }
    assert!(listed());
    assert_eq!(
        serde_json::from_str::<Value>(
            call_status()["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
        )
        .unwrap(),
        json!({ "activeSessions": 2 })
    );
    {
        let mut service = state.lock().unwrap();
        let mut config = service.config.clone();
        config.allow_rdp_status = false;
        service.update_config(config).unwrap();
    }
    assert!(!listed());
    assert_eq!(call_status()["error"]["code"], -32602);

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
    assert!(service.consume_automatic_cef_request(&pending.id).is_none());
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
    let pending = service.pending_cef_request().unwrap();
    assert!(pending.notify_only);
    assert!(matches!(
        service.consume_automatic_cef_request(&pending.id),
        Some(sorng_mcp::cef_requests::CefAction::ReviewSavedScript)
    ));
    assert!(!service.stop().unwrap().running);
    assert!(service.pending_cef_request().is_none());
    assert!(TcpStream::connect_timeout(&address, Duration::from_secs(1)).is_err());
}

#[test]
fn listener_reaps_idle_sessions_and_manual_cleanup_preserves_the_listener() {
    let state = create_service_state_with_config(McpServerConfig {
        enabled: true,
        port: 0,
        api_key: "loopback-fixture".into(),
        max_sessions: 1,
        session_timeout_secs: 1,
        allow_workspace_requests: true,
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
    let headers = "Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nAuthorization: Bearer loopback-fixture\r\n";
    let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}}"#;
    let open = || request(address, "POST /mcp", headers, init);
    let first = open();
    let id = first
        .lines()
        .find_map(|line| line.strip_prefix("mcp-session-id: "))
        .unwrap();
    let session_headers = format!("{headers}Mcp-Session-Id: {id}\r\n");
    let queue_picker = || {
        request(
            address,
            "POST /mcp",
            &session_headers,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"request_open_databases","arguments":{}}}"#,
        )
    };
    assert_eq!(result(&queue_picker())["result"]["isError"], false);
    assert!(state.lock().unwrap().pending_workspace_request().is_some());
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        if state.lock().unwrap().list_sessions().is_empty() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "listener did not reap the idle session"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(state.lock().unwrap().pending_workspace_request().is_none());
    let second = open();
    let next_id = second
        .lines()
        .find_map(|line| line.strip_prefix("mcp-session-id: "))
        .unwrap();
    assert_ne!(id, next_id);
    {
        let mut service = state.lock().unwrap();
        assert_eq!(service.cleanup_sessions(true), 1);
        assert!(service.get_status().running);
    }
    assert!(open().contains("mcp-session-id: "));
    state.lock().unwrap().stop().unwrap();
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

#[test]
fn private_tools_are_opt_in_and_inline_results_are_single_use() {
    let state=create_service_state_with_config(McpServerConfig{
        enabled:true,port:0,api_key:"private-fixture".into(),..Default::default()
    });
    let address=state.lock().unwrap().start().unwrap().listen_address.unwrap().parse().unwrap();
    let call=|name:&str,args:Value|{
        result(&request(address,"POST /mcp","Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nAuthorization: Bearer private-fixture\r\n",
            &json!({"jsonrpc":"2.0","id":55,"method":"tools/call","params":{"name":name,"arguments":args}}).to_string()))
    };
    let payload=|rpc:Value|->Value{serde_json::from_str(rpc["result"]["content"][0]["text"].as_str().unwrap()).unwrap()};
    assert_eq!(call("vault_list",json!({}))["error"]["code"],-32602);
    assert_eq!(call("document_create",json!({"name":"Guide"}))["error"]["code"],-32602);
    {
        let mut service=state.lock().unwrap();
        let mut cfg=service.config.clone();
        cfg.allow_vault_changes=true;
        cfg.allow_document_read=true;
        cfg.notify_only_tools.push("vault_generate_password".into());
        service.update_config(cfg).unwrap();
    }
    assert_eq!(call("vault_delete_entry",json!({"credentialId":"id","revision":1}))["error"]["code"],-32602);
    assert_eq!(call("vault_generate_password",json!({"name":"A","password":"forbidden"}))["error"]["code"],-32602);
    let worker=state.clone();
    let desktop=std::thread::spawn(move||{
        for _ in 0..200 {
            {
                let mut service=worker.lock().unwrap();
                if let Some(ticket)=service.pending_workspace_request(){
                    let id=ticket.id;
                    let action=service.consume_automatic_workspace_request(&id).unwrap();
                    assert!(serde_json::to_value(action).unwrap()["arguments"].get("waitMs").is_none());
                    let reply=json!({"status":"vault","revision":1,"entries":[{"id":"id","name":"Admin","tags":[],"availableFacets":["password"],"updatedAt":"now"}],"references":[],"more":false});
                    assert!(service.report_channel(&id,serde_json::from_value(reply).unwrap()));
                    return id;
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        panic!("no ticket");
    });
    let response=payload(call("vault_generate_password",json!({"name":"Admin","waitMs":1500})));
    let id=desktop.join().unwrap();
    assert_eq!(response["reply"]["entries"][0]["name"],"Admin","{response}");
    assert_eq!(payload(call("get_request_status",json!({"requestId":id})))["status"],"unavailable");
    let ticket=payload(call("document_list",json!({"waitMs":5})));
    assert_eq!(ticket["status"],"awaiting_desktop_review");
    assert_eq!(ticket["next"]["tool"],"get_request_status");
    let mut service=state.lock().unwrap();
    assert!(service.consume_automatic_workspace_request(ticket["requestId"].as_str().unwrap()).is_none());
    service.stop().unwrap();
}
