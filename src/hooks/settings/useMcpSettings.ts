import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useMcpServer, type UseMcpServerResult } from "../ssh/useMcpServer";
import type { GlobalSettings } from "../../types/settings/settings";
import type { McpServerConfig } from "../../types/mcp/mcpServer";
import { DEFAULT_MCP_CONFIG } from "../../types/mcp/mcpServer";

type UpdateSettings = (
  updates: Partial<GlobalSettings>,
) => void | Promise<void>;

function normalizeMcpConfig(
  config: Partial<McpServerConfig> | undefined,
): McpServerConfig {
  return {
    ...DEFAULT_MCP_CONFIG,
    ...(config ?? {}),
  };
}

function configsEqual(a: McpServerConfig, b: McpServerConfig): boolean {
  return (Object.keys(DEFAULT_MCP_CONFIG) as (keyof McpServerConfig)[]).every(
    (key) => JSON.stringify(a[key]) === JSON.stringify(b[key]),
  );
}

export type UseMcpSettingsResult = Omit<
  UseMcpServerResult,
  "config" | "updateConfig" | "generateApiKey"
> & {
  t: (key: string, fallback?: string) => string;
  config: McpServerConfig;
  updateConfig: (config: McpServerConfig) => Promise<void>;
  generateApiKey: () => Promise<string | null>;
};

export function useMcpSettings(
  settings?: GlobalSettings,
  updateSettings?: UpdateSettings,
  isOpen = true,
  initialTab: UseMcpServerResult["activeTab"] = "overview",
): UseMcpSettingsResult {
  const { t } = useTranslation();
  const server = useMcpServer(isOpen, initialTab);
  const translate = useCallback(
    (key: string, fallback?: string) => t(key, fallback ?? key),
    [t],
  );
  const {
    config: serverConfig,
    updateConfig: updateServerConfig,
    generateApiKey: generateServerApiKey,
  } = server;

  const savedConfig = settings?.mcpServer;
  const hasSettings = settings !== undefined;
  const persistentConfig = useMemo(
    () => (hasSettings ? normalizeMcpConfig(savedConfig) : undefined),
    [hasSettings, savedConfig],
  );

  useEffect(() => {
    if (isOpen && persistentConfig && !savedConfig) {
      void updateSettings?.({ mcpServer: persistentConfig });
    }
  }, [isOpen, savedConfig, persistentConfig, updateSettings]);

  useEffect(() => {
    if (
      isOpen &&
      persistentConfig &&
      !configsEqual(serverConfig, persistentConfig)
    ) {
      void updateServerConfig(persistentConfig);
    }
  }, [isOpen, serverConfig, persistentConfig, updateServerConfig]);

  const updateConfig = useCallback(
    async (config: McpServerConfig) => {
      const nextConfig = normalizeMcpConfig(config);
      if (persistentConfig) await updateSettings?.({ mcpServer: nextConfig });
      await updateServerConfig(nextConfig);
    },
    [persistentConfig, updateServerConfig, updateSettings],
  );

  const generateApiKey = useCallback(async () => {
    const key = await generateServerApiKey();
    if (key && persistentConfig) {
      await updateSettings?.({
        mcpServer: {
          ...persistentConfig,
          api_key: key,
        },
      });
    }
    return key;
  }, [generateServerApiKey, persistentConfig, updateSettings]);

  return {
    ...server,
    t: translate,
    config: persistentConfig ?? serverConfig,
    updateConfig,
    generateApiKey,
  };
}
