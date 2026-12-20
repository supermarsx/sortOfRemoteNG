import React, { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useMcpServer } from "../../../hooks/ssh/useMcpServer";
import { createVisibleInterval } from "../../../utils/perf/visibility";
import { SessionsTab } from "../../ssh/mcpServer/SessionsTab";

interface ActivityProps {
  active: boolean;
}

export function McpSessionsView({ active }: ActivityProps) {
  const mgr = useMcpServer(active, "sessions");
  return (
    <section className="min-h-0 overflow-auto p-4 space-y-3">
      <h3 className="text-sm font-semibold">MCP sessions</h3>
      {mgr.error && <p role="alert">{mgr.error}</p>}
      <SessionsTab mgr={mgr} />
    </section>
  );
}

interface ApiSession {
  id: string;
  principal: string;
  address: string | null;
  lastSeen: number;
  expiresAt: number | null;
  requests: number;
}

const time = (seconds: number) => new Date(seconds * 1000).toLocaleString();

export function ApiSessionsView({ active }: ActivityProps) {
  const [rows, setRows] = useState<ApiSession[]>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const generation = useRef(0);

  useEffect(() => {
    if (!active) return;
    let loading = false;
    const run = ++generation.current;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const result = await invoke<ApiSession[]>("api_list_sessions");
        if (generation.current === run) {
          setRows(result);
          setError("");
        }
      } catch {
        if (generation.current === run)
          setError("Could not load API sessions.");
      } finally {
        loading = false;
      }
    }
    void load();
    const stop = createVisibleInterval(load, 5000);
    return () => {
      generation.current++;
      stop();
    };
  }, [active, refresh]);

  async function revoke(sessionId: string) {
    setBusy(true);
    setNotice("");
    try {
      const revoked = await invoke<boolean>("api_revoke_session", {
        sessionId,
      });
      setNotice(
        revoked ? "API login revoked." : "This login is no longer active.",
      );
      setRefresh((n) => n + 1);
    } catch {
      setNotice("Could not revoke the API login.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="min-h-0 overflow-auto p-4 space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">API sessions</h3>
        <button
          type="button"
          className="sor-btn sor-btn-secondary"
          onClick={() => setRefresh((n) => n + 1)}
        >
          Refresh
        </button>
      </div>
      <p className="text-[var(--color-textSecondary)]">
        Revoking a bearer login blocks future requests. Stateless activity is
        grouped by IP and authentication method for 15 minutes.
      </p>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!error && !rows && <p>Loading API sessions…</p>}
      {rows?.length === 0 && <p>No active logins or recent API activity.</p>}
      {!!rows?.length && (
        <table className="w-full text-left">
          <thead>
            <tr>
              {[
                "Client",
                "Address",
                "Requests",
                "Last active",
                "Expires",
                "Actions",
              ].map((label) => (
                <th className="p-2" key={label}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.id}
                className="border-t border-[var(--color-border)]"
              >
                <td className="p-2 break-all">
                  {row.expiresAt === null
                    ? row.principal
                    : "Bearer · " + row.principal}
                </td>
                <td className="p-2">{row.address ?? "—"}</td>
                <td className="p-2">{row.requests}</td>
                <td className="p-2">{time(row.lastSeen)}</td>
                <td className="p-2">
                  {row.expiresAt === null ? "Stateless" : time(row.expiresAt)}
                </td>
                <td className="p-2">
                  {row.expiresAt !== null && (
                    <button
                      type="button"
                      className="sor-btn sor-btn-secondary"
                      disabled={busy}
                      onClick={() => void revoke(row.id)}
                    >
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
