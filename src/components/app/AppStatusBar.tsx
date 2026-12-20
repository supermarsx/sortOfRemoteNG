import React from "react";
import {
  Database,
  MonitorSmartphone,
  CircleDot,
  AlertCircle,
  Loader2,
} from "lucide-react";
import { useAppStatusBar } from "../../hooks/app/useAppStatusBar";
import {
  Connection,
  ConnectionSession,
} from "../../types/connection/connection";
import { DatabaseManager } from "../../utils/connection/databaseManager";

interface AppStatusBarProps {
  connections: Connection[];
  sessions: ConnectionSession[];
  databaseManager: DatabaseManager;
  isInitialized: boolean;
  activeSessionId?: string | null;
  mcpActivityColor?: string;
  configureMcp?: () => void;
  mcpAction?: string;
}

type Mgr = ReturnType<typeof useAppStatusBar>;

const CollectionLabel: React.FC<{ mgr: Mgr }> = ({ mgr }) => (
  <div className="flex items-center gap-1.5">
    <Database size={12} className="text-[var(--color-textMuted)]" />
    <span>
      {mgr.collectionName ?? mgr.t("statusBar.noCollection", "No collection")}
    </span>
    <span className="text-[var(--color-textMuted)]">
      ({mgr.connectionCount})
    </span>
  </div>
);

const SessionIndicator: React.FC<{ mgr: Mgr }> = ({ mgr }) => {
  const { connected, connecting, errored, total } = mgr.sessionsByStatus;
  const countLabel =
    total === 1
      ? mgr.t("session.tabLayout.counters.sessionsOne", "{{count}} session", {
          count: total,
        })
      : mgr.t(
          "session.tabLayout.counters.sessionsOther",
          "{{count}} sessions",
          { count: total },
        );

  return (
    <div
      className="flex items-center gap-1.5 tabular-nums"
      data-testid="status-bar-session-counter"
    >
      <MonitorSmartphone
        size={12}
        aria-hidden="true"
        className="text-[var(--color-textMuted)]"
      />
      <span>{countLabel}</span>
      {connected > 0 && (
        <span
          className="flex items-center gap-1"
          title={mgr.t("session.connected", "Connected")}
        >
          <CircleDot size={8} className="text-success" />
          {connected}
        </span>
      )}
      {connecting > 0 && (
        <span
          className="flex items-center gap-1"
          title={mgr.t("session.connecting", "Connecting...")}
        >
          <Loader2 size={8} className="animate-spin text-primary" />
          {connecting}
        </span>
      )}
      {errored > 0 && (
        <span
          className="flex items-center gap-1"
          title={mgr.t("session.disconnected", "Disconnected")}
        >
          <AlertCircle size={8} className="text-error" />
          {errored}
        </span>
      )}
    </div>
  );
};

const ProtocolTags: React.FC<{ mgr: Mgr }> = ({ mgr }) => {
  const entries = Object.entries(mgr.protocolCounts);
  if (entries.length === 0) return null;

  return (
    <div className="flex items-center gap-1.5">
      {entries.map(([proto, count]) => (
        <span key={proto} className="app-badge app-badge--neutral">
          {proto} {count > 1 ? `×${count}` : ""}
        </span>
      ))}
    </div>
  );
};

export const AppStatusBar: React.FC<AppStatusBarProps> = (props) => {
  const mgr = useAppStatusBar(props);

  if (!mgr.isInitialized) return null;

  return (
    <div className="app-status-bar">
      <div className="flex items-center gap-4">
        <CollectionLabel mgr={mgr} />
        <SessionIndicator mgr={mgr} />
        <ProtocolTags mgr={mgr} />
      </div>
      <div className="flex items-center gap-3">
        {props.mcpActivityColor && (
          <span role="status" aria-atomic="true" className="min-w-0">
            <button
              type="button"
              onClick={props.configureMcp}
              className="flex max-w-full items-center gap-1.5 rounded px-1.5 hover:bg-white/10 focus-visible:outline"
              title={mgr.t("statusBar.manageMcp", "Open MCP settings")}
            >
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full"
                style={{ backgroundColor: props.mcpActivityColor }}
              />
              <span className="whitespace-nowrap">
                {mgr.t("statusBar.mcpActive", "MCP active")}
              </span>
              {props.mcpAction && (
                <span
                  className="max-w-[min(26vw,20rem)] truncate border-l border-current/20 pl-2 text-[var(--color-textSecondary)]"
                  title={props.mcpAction}
                >
                  {props.mcpAction}
                </span>
              )}
            </button>
          </span>
        )}
        <span className="text-[var(--color-textMuted)]">sortOfRemoteNG</span>
      </div>
    </div>
  );
};
