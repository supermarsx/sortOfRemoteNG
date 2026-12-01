import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";

type CefAction = "open_saved_home" | "review_saved_script";
type CefRequest = { id: string; action: CefAction };

interface OriginMcpRequestProps {
  scope: string;
  canOpenHome: boolean;
  canReviewScript: boolean;
  assertOwner: () => void;
  openHome: () => void;
  reviewScript: () => void;
}

export default function OriginMcpRequest(props: OriginMcpRequestProps) {
  const { t } = useTranslation();
  const current = useRef<OriginMcpRequestProps | null>(null);
  const [request, setRequest] = useState<CefRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const responding = useRef(false);
  const revision = useRef(0);
  const [error, setError] = useState(false);
  const { scope } = props;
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
          if (!stopped && started === revision.current) setRequest(next);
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

  async function respond(approve: boolean) {
    if (!request || responding.current || !document.hasFocus()) return;
    responding.current = true;
    revision.current += 1;
    setBusy(true);
    setError(false);
    try {
      props.assertOwner();
      const action = await invoke<CefAction | null>("mcp_consume_cef_request", {
        id: request.id,
      });
      const active = current.current;
      if (!active || active.scope !== scope) return;
      setRequest(null);
      if (!approve) return;
      if (action !== request.action || !document.hasFocus()) throw new Error();
      active.assertOwner();
      if (action === "open_saved_home" && active.canOpenHome) active.openHome();
      else if (action === "review_saved_script" && active.canReviewScript)
        active.reviewScript();
      else throw new Error();
    } catch {
      if (current.current?.scope === scope) setError(true);
    } finally {
      responding.current = false;
      if (current.current) setBusy(false);
    }
  }

  if (!request && !error) return null;
  const home = request?.action === "open_saved_home";
  return (
    <section
      aria-label={t("mcpServer.cef.request", "MCP browser request")}
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--color-border)] p-2 text-sm"
    >
      {error && (
        <span role="alert">
          {t(
            "mcpServer.cef.expired",
            "The request expired or the browser changed.",
          )}
        </span>
      )}
      {request && (
        <>
          <span role="status">
            {home
              ? t(
                  "mcpServer.cef.savedHome",
                  "MCP requests opening this tab’s saved homepage.",
                )
              : t(
                  "mcpServer.cef.savedScript",
                  "MCP requests reviewing a saved website script for this tab.",
                )}
          </span>
          <button
            type="button"
            className="sor-btn sor-btn-primary"
            disabled={
              busy || !(home ? props.canOpenHome : props.canReviewScript)
            }
            onClick={() => void respond(true)}
          >
            {home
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
        </>
      )}
    </section>
  );
}
