import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { useMcpDecision } from "../../../hooks/settings/useMcpDecision";
import { AutomationRequestToast } from "../../app/AutomationRequestToast";

type CefAction =
  | "open_saved_home"
  | "review_saved_script"
  | "dev_tools_status"
  | "open_dev_tools";
type CefRequest = { id: string; action: CefAction; notify_only?: boolean };

interface OriginMcpRequestProps {
  scope: string;
  canOpenHome: boolean;
  canReviewScript: boolean;
  assertOwner: () => void;
  openHome: () => void;
  reviewScript: () => void;
  openDevTools?: () => Promise<boolean>;
  diagnostics?: {
    documentLoaded: boolean;
    loadFailed: boolean;
    devToolsAvailable: boolean;
    connectionHealth: import("../../../utils/protocol/originConnectionHealth").OriginConnectionHealthStatus;
    lastOpenFailed: boolean;
  };
  notify?: (message: string) => void;
}

const toolNames = {
  open_saved_home: "cef_request_saved_home",
  review_saved_script: "cef_request_script_review",
  dev_tools_status: "cef_devtools_status",
  open_dev_tools: "cef_open_devtools",
};

function available(active: OriginMcpRequestProps, action: CefAction) {
  switch (action) {
    case "open_saved_home":
      return active.canOpenHome;
    case "review_saved_script":
      return active.canReviewScript;
    case "dev_tools_status":
      return !!active.diagnostics;
    case "open_dev_tools":
      return !!active.openDevTools;
  }
}

async function failConsumedRequest(
  request: CefRequest,
  action: CefAction | null,
) {
  if (
    action === request.action &&
    (action === "dev_tools_status" || action === "open_dev_tools")
  ) {
    await invoke("mcp_report_cef_result", {
      id: request.id,
      status: "failed",
    }).catch(() => false);
  }
}

async function applyBrowserRequest(
  active: OriginMcpRequestProps,
  request: CefRequest,
  automatic: boolean,
) {
  const { action, id } = request;
  if (!available(active, action)) throw new Error();
  active.assertOwner();
  if (action === "open_saved_home") {
    if (automatic) active.notify?.("MCP requested opening the saved homepage.");
    active.openHome();
  } else if (action === "review_saved_script") {
    if (automatic)
      active.notify?.("MCP requested opening the saved script library.");
    active.reviewScript();
  } else {
    if (automatic)
      active.notify?.(
        action === "dev_tools_status"
          ? "MCP requested browser diagnostics."
          : "MCP requested local DevTools.",
      );
    const result =
      action === "dev_tools_status"
        ? { status: "completed", data: active.diagnostics }
        : {
            status: (await active.openDevTools!().catch(() => false))
              ? "accepted"
              : "failed",
          };
    if (
      result.status === "failed" ||
      !(await invoke<boolean>("mcp_report_cef_result", { id, ...result }))
    )
      throw new Error();
  }
}

export default function OriginMcpRequest(props: OriginMcpRequestProps) {
  const { t } = useTranslation();
  const remember = useMcpDecision();
  const current = useRef<OriginMcpRequestProps | null>(null);
  const [request, setRequest] = useState<CefRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const responding = useRef(false);
  const revision = useRef(0);
  const [error, setError] = useState(false);
  const { scope } = props;
  useEffect(() => {
    if (!error) return;
    const timeout = setTimeout(() => setError(false), 6000);
    return () => clearTimeout(timeout);
  }, [error]);
  useLayoutEffect(() => {
    current.current = props;
    return () => {
      current.current = null;
    };
  }, [props]);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        if (
          !responding.current &&
          document.visibilityState === "visible" &&
          document.hasFocus()
        ) {
          const started = revision.current;
          const next = await invoke<CefRequest | null>(
            "mcp_pending_cef_request",
          );
          if (stopped || started !== revision.current) return;
          const active = current.current;
          if (
            next?.notify_only &&
            active?.scope === scope &&
            active.notify &&
            available(active, next.action) &&
            document.hasFocus()
          ) {
            active.assertOwner();
            const action = await invoke<CefAction | null>(
              "mcp_consume_cef_request",
              {
                id: next.id,
                automatic: true,
              },
            );
            const latest = current.current;
            if (
              stopped ||
              started !== revision.current ||
              !document.hasFocus() ||
              latest?.scope !== scope ||
              !available(latest, next.action) ||
              action !== next.action
            ) {
              await failConsumedRequest(next, action);
              return;
            }
            setRequest(null);
            await applyBrowserRequest(latest, next, true).catch(async () => {
              await failConsumedRequest(next, action);
              if (!stopped) setError(true);
            });
          } else {
            setRequest(next);
          }
        }
      } catch {
        if (!stopped) setRequest(null);
      } finally {
        if (!stopped) timer = setTimeout(poll, 1500);
      }
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [scope]);

  async function respond(approve: boolean, save?: "allow" | "deny") {
    if (!request || responding.current || !document.hasFocus()) return;
    responding.current = true;
    revision.current += 1;
    setBusy(true);
    setError(false);
    let consumed: CefAction | null = null;
    try {
      props.assertOwner();
      const action = await invoke<CefAction | null>("mcp_consume_cef_request", {
        id: request.id,
      });
      consumed = action;
      const active = current.current;
      if (!active || active.scope !== scope) throw new Error();
      setRequest(null);
      if (save && remember && action === request.action) {
        void remember(toolNames[action], false, save).catch(() =>
          setError(true),
        );
      }
      if (!approve) {
        if (action === "dev_tools_status" || action === "open_dev_tools")
          await invoke("mcp_report_cef_result", {
            id: request.id,
            status: "dismissed",
          });
        return;
      }
      if (action !== request.action || !document.hasFocus()) throw new Error();
      await applyBrowserRequest(active, request, false);
    } catch {
      await failConsumedRequest(request, consumed);
      if (current.current?.scope === scope) setError(true);
    } finally {
      responding.current = false;
      if (current.current) setBusy(false);
    }
  }

  if (!request && !error) return null;
  const home = request?.action === "open_saved_home";
  return (
    <AutomationRequestToast
      label={t("mcpServer.cef.request", "MCP browser request")}
    >
      {error && (
        <span role="alert">
          {t(
            "mcpServer.cef.expired",
            "The request expired, the browser changed or the action failed.",
          )}
        </span>
      )}
      {request && (
        <>
          <span role="status">
            {request.action === "dev_tools_status"
              ? "Share this tab's connection health, load state, DevTools availability and last launch error flag?"
              : request.action === "open_dev_tools"
                ? "Open local DevTools for this browser tab?"
                : home
                  ? t(
                      "mcpServer.cef.savedHome",
                      "MCP requests opening this tab’s saved homepage.",
                    )
                  : t(
                      "mcpServer.cef.savedScript",
                      "MCP requests reviewing a saved website script for this tab.",
                    )}
          </span>
          <div className="flex flex-wrap justify-end gap-2">
            {remember && (
              <>
                <button
                  type="button"
                  className="sor-btn sor-btn-secondary"
                  disabled={busy || !available(props, request.action)}
                  onClick={() => void respond(true, "allow")}
                >
                  Always allow
                </button>
                <button
                  type="button"
                  className="sor-btn sor-btn-secondary"
                  disabled={busy}
                  onClick={() => void respond(false, "deny")}
                >
                  Always dismiss
                </button>
              </>
            )}
            <button
              type="button"
              className="sor-btn sor-btn-primary"
              disabled={busy || !available(props, request.action)}
              onClick={() => void respond(true)}
            >
              {request.action === "dev_tools_status"
                ? "Share diagnostics once"
                : request.action === "open_dev_tools"
                  ? "Open DevTools"
                  : home
                    ? t("mcpServer.cef.openHome", "Open saved homepage")
                    : t("mcpServer.cef.review", "Review scripts")}
            </button>
            <button
              type="button"
              className="sor-btn sor-btn-secondary"
              disabled={busy}
              onClick={() => void respond(false)}
            >
              {t("mcpServer.cef.dismiss", "Dismiss")}
            </button>
          </div>
        </>
      )}
    </AutomationRequestToast>
  );
}
