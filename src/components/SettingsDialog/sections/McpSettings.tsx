import React from "react";
import { Bot } from "lucide-react";
import SectionHeading from "../../ui/SectionHeading";
import { useMcpSettings } from "../../../hooks/settings/useMcpSettings";
import type { GlobalSettings } from "../../../types/settings/settings";
import { McpManagement } from "../../ssh/McpServerPanel";

interface McpSettingsProps {
  settings: GlobalSettings;
  updateSettings: (updates: Partial<GlobalSettings>) => void | Promise<void>;
}

export const McpSettings: React.FC<McpSettingsProps> = ({
  settings,
  updateSettings,
}) => {
  const mgr = useMcpSettings(settings, updateSettings, true, "config");

  return (
    <div className="space-y-6" data-testid="section-mcp-server">
      <SectionHeading
        icon={<Bot className="w-5 h-5 text-primary" />}
        title={mgr.t("mcpServer.title", "MCP Server")}
        description={mgr.t(
          "settings.mcpServer.description",
          "Configure the Model Context Protocol server for AI assistant integration and automation.",
        )}
      />

      <div data-setting-key="mcpServer.config">
        <McpManagement mgr={mgr} embedded />
      </div>
    </div>
  );
};

export default McpSettings;
