import { useContext } from "react";
import { invoke } from "@tauri-apps/api/core";
import SettingsContext from "../../contexts/SettingsContext";
import { changeMcpPolicy, DEFAULT_MCP_CONFIG } from "../../types/mcp/mcpServer";
import { toTauriMcpConfig } from "../ssh/useMcpServer";

// Persist from a review even when the MCP settings panel isn't mounted.
export function useMcpDecision() {
  const settings = useContext(SettingsContext);
  if (!settings?.settings.mcpServer || settings.settingsReady === false)
    return null;
  return async (name: string, prompt: boolean, mode: "allow" | "deny") => {
    const previous = { ...DEFAULT_MCP_CONFIG, ...settings.settings.mcpServer };
    const next = changeMcpPolicy(previous, [name], mode, prompt);
    await invoke("mcp_update_config", { config: toTauriMcpConfig(next) });
    try {
      await settings.updateSettings({ mcpServer: next });
    } catch (error) {
      await invoke("mcp_update_config", { config: toTauriMcpConfig(previous) });
      throw error;
    }
  };
}
