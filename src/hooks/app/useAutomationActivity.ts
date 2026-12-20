import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type {
  AutomationActivitySettings,
  AutomationToastMode,
} from "../../types/settings/automationActivity";
import { showDesktopNotification } from "../../utils/notification/desktopNotification";

type Source = "mcp" | "api";

export async function showAutomationNotice(
  mode: AutomationToastMode,
  source: Source,
  message: string,
  showInApp: () => void,
) {
  if (mode === "off") return;
  if (
    mode === "native" &&
    (await showDesktopNotification("SortOfRemote NG", {
      body: message,
      tag: `sortofremoteng-automation-${source}`,
      silent: true,
    }))
  )
    return;
  showInApp();
}

// Only fixed desktop labels belong here. Never forward tool arguments,
// command text, connection names, terminal contents or screenshots.
const actionListeners = new Set<(label: string) => void>();

export function announceMcpAction(
  settings: AutomationActivitySettings,
  message: string,
  fallback: () => void,
  review = false,
) {
  const label = message
    .replace(/^MCP (?:· |requested |is )?/, "")
    .replace(/\.$/, "");
  actionListeners.forEach((listener) =>
    listener(label.charAt(0).toUpperCase() + label.slice(1)),
  );
  if (review || settings.mcpAlerts === "all")
    void showAutomationNotice(settings.mcpToast, "mcp", message, fallback);
}

export function useAutomationActivity(
  settings: AutomationActivitySettings,
  notify: (source: Source, mode: AutomationToastMode) => void,
) {
  const [mcpActive, setMcpActive] = useState(false);
  const [mcpAction, setMcpAction] = useState("");
  const current = useRef({ settings, notify });
  useEffect(() => {
    current.current = { settings, notify };
  }, [settings, notify]);

  useEffect(() => {
    let disposed = false;
    const timers: Partial<Record<Source, ReturnType<typeof setTimeout>>> = {};
    function markMcp(label?: string) {
      const { settings, notify } = current.current;
      if (timers.mcp === undefined && settings.mcpAlerts === "start")
        notify("mcp", settings.mcpToast);
      if (label) setMcpAction(label);
      setMcpActive(true);
      clearTimeout(timers.mcp);
      timers.mcp = setTimeout(() => {
        delete timers.mcp;
        setMcpAction("");
        setMcpActive(false);
      }, settings.visibleSeconds * 1000);
    }
    actionListeners.add(markMcp);
    const subscription = listen<unknown>(
      "automation-activity",
      ({ payload }) => {
        if (disposed || (payload !== "mcp" && payload !== "api")) return;
        if (payload === "mcp") return markMcp();
        const { settings, notify } = current.current;
        const started = timers[payload] === undefined;
        clearTimeout(timers[payload]);
        timers[payload] = setTimeout(() => {
          delete timers[payload];
        }, settings.visibleSeconds * 1_000);
        if (started) notify(payload, settings.apiToast);
      },
    );
    void subscription.catch(() => undefined);
    return () => {
      disposed = true;
      actionListeners.delete(markMcp);
      clearTimeout(timers.mcp);
      clearTimeout(timers.api);
      void subscription.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, []);

  return { mcpActive, mcpAction };
}
