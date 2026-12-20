import React, { useContext } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle } from "lucide-react";
import SettingsContext from "../../contexts/SettingsContext";
import { useMcpSettings } from "../../hooks/settings/useMcpSettings";
import type { McpServerPanelProps, McpTabProps } from "./mcpServer/types";
import { McpServerToolbar } from "./mcpServer/McpServerToolbar";
import { OverviewTab } from "./mcpServer/OverviewTab";
import { ConfigTab } from "./mcpServer/ConfigTab";
import { ToolsTab } from "./mcpServer/ToolsTab";
import { ResourcesTab } from "./mcpServer/ResourcesTab";
import { PromptsTab } from "./mcpServer/PromptsTab";
import { SessionsTab } from "./mcpServer/SessionsTab";
import { LogsTab } from "./mcpServer/LogsTab";
import { EventsTab } from "./mcpServer/EventsTab";

export const McpServerPanel: React.FC<McpServerPanelProps> = ({
  isOpen,
  onClose,
}) => {
  const settings = useContext(SettingsContext);
  const mgr = useMcpSettings(
    settings?.settingsReady === false ? undefined : settings?.settings,
    settings?.updateSettings,
    isOpen,
  );

  if (!isOpen) return null;

  return <McpManagement mgr={mgr} />;
};

export function McpManagement({
  mgr,
  embedded = false,
}: McpTabProps & { embedded?: boolean }) {
  const { t } = useTranslation();
  const renderTab = () => {
    switch (mgr.activeTab) {
      case "overview":
        return <OverviewTab mgr={mgr} />;
      case "config":
        return <ConfigTab mgr={mgr} />;
      case "tools":
        return <ToolsTab mgr={mgr} />;
      case "resources":
        return <ResourcesTab mgr={mgr} />;
      case "prompts":
        return <PromptsTab mgr={mgr} />;
      case "sessions":
        return <SessionsTab mgr={mgr} />;
      case "logs":
        return <LogsTab mgr={mgr} />;
      case "events":
        return <EventsTab mgr={mgr} />;
      default:
        return <OverviewTab mgr={mgr} />;
    }
  };

  return (
    <div
      className={
        embedded
          ? "min-w-0 space-y-4"
          : "h-full flex flex-col bg-[var(--color-surface)] overflow-hidden"
      }
    >
      {/* Panel header */}
      {!embedded && (
        <div className="flex items-center justify-between px-4 py-2 border-b border-[var(--color-border)]">
          <span className="text-sm font-semibold text-[var(--color-text)]">
            {t("mcpServer.title", "MCP Server")}
          </span>
          <span
            className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
              mgr.status?.running
                ? "bg-success/20 text-success"
                : "bg-[var(--color-surfaceHover)] text-[var(--color-textSecondary)]"
            }`}
          >
            {mgr.status?.running
              ? t("mcpServer.running", "Running")
              : t("mcpServer.stopped", "Stopped")}
          </span>
        </div>
      )}

      {/* Toolbar */}
      <McpServerToolbar mgr={mgr} />

      {/* Content area */}
      <div className={embedded ? "min-w-0" : "flex-1 overflow-y-auto p-4"}>
        {/* Error banner */}
        {mgr.error && (
          <div className="mb-4 flex items-start gap-2 p-3 rounded-lg bg-error/10 border border-error/30 text-xs text-error">
            <AlertCircle size={14} className="flex-shrink-0 mt-0.5" />
            <span>{mgr.error}</span>
            <button
              onClick={mgr.clearError}
              className="ml-auto text-error/60 hover:text-error"
            >
              ×
            </button>
          </div>
        )}

        {renderTab()}
      </div>
    </div>
  );
}
