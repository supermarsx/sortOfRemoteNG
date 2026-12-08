import React from "react";
import {
  Monitor,
  Zap,
  Terminal,
  Minus,
  Square,
  X,
  Pin,
  Database,
  Shield,
  Droplet,
  Bug,
  ScreenShare,
  FlaskConical,
  Fingerprint,
  KeyRound,
  Usb,
  LayoutGrid,
  Cloud,
  HardDriveDownload,
  Maximize,
  Palette,
  PanelLeft,
  PanelRight,
  PanelsTopLeft,
  RefreshCw,
  RotateCw,
  SlidersHorizontal,
  Stethoscope,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import {
  GlobalSettings,
  CloudSyncProvider,
} from "../../types/settings/settings";
import { Connection } from "../../types/connection/connection";
import { BackupStatusPopup } from "../sync/BackupStatusPopup";
import { CloudSyncStatusPopup } from "../sync/CloudSyncStatusPopup";
import { SyncBackupStatusBar } from "../sync/SyncBackupStatusBar";
import type { SettingsTabId } from "../SettingsDialog/settingsConstants";
import { DatabaseManager } from "../../utils/connection/databaseManager";
import { buildBackupPayload } from "../../utils/services/backupPayload";
import { DOCUMENTS_TOOL_DESCRIPTOR, TOOL_DESCRIPTORS } from "./toolDescriptors";
import type { ToolKey } from "./toolSession";
import { tabIntentHandlers } from "../../utils/preload/tabPreload";
import { panelIntent } from "../../utils/perf/preloadPlan";
import {
  ToolbarContextMenu,
  type ToolbarMenuCategory,
  type ToolbarMenuItem,
  type ToolbarMenuRow,
} from "./AppToolbarMenus";

const ToolbarGroup: React.FC<{ label: string; children: React.ReactNode }> = ({
  label,
  children,
}) => {
  const actions = React.Children.toArray(children);
  if (!actions.length) return null;
  return (
    <div
      role="group"
      aria-label={label}
      className="relative flex shrink-0 items-center gap-1 [&:not(:first-child)]:pl-2 before:pointer-events-none before:absolute before:left-0 before:top-1/2 before:h-1/2 before:-translate-y-1/2 before:border-l before:border-[var(--color-border)] before:content-[''] first:before:hidden"
    >
      {actions}
    </div>
  );
};

const ToolGlyph: React.FC<{ tool: ToolKey; size?: number }> = ({
  tool,
  size = 14,
}) => {
  const Icon = TOOL_DESCRIPTORS[tool].icon;
  return <Icon size={size} data-tool-icon={tool} />;
};

interface AppToolbarProps {
  appSettings: GlobalSettings;
  isAlwaysOnTop: boolean;
  rdpPanelOpen: boolean;
  showErrorLog: boolean;
  databaseManager: DatabaseManager;
  connections: Connection[];
  setShowQuickConnect: (v: boolean) => void;
  setShowDatabasePanel: (v: boolean) => void;
  openImportExport: () => void;
  /**
   * Open the settings surface, optionally deep-linked to a tab. Called with no
   * argument by the generic gear icon, and with a tab id by the sync/backup
   * affordances so each lands on its own settings section.
   */
  openSettings: (tab?: SettingsTabId) => void;
  openTrustCenter: () => void;
  openCredentialVault?: () => void;
  openHardwareKeys?: () => void;
  openIconExplorer?: () => void;
  openDocuments?: () => void;
  setRdpPanelOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setShowProxyMenu: (v: boolean) => void;
  setShowShortcutManager: (v: boolean) => void;
  setShowWol: (v: boolean) => void;
  setShowNetworkScanner?: (v: boolean) => void;
  setShowNetworkToolkit?: (v: boolean) => void;
  setShowBulkSSH: (v: boolean) => void;
  setShowServerStats: (v: boolean) => void;
  setShowMcpServer: (v: boolean) => void;
  setShowScriptManager: (v: boolean) => void;
  setShowMacroManager: (v: boolean) => void;
  setShowRecordingManager: (v: boolean) => void;
  setShowPerformanceMonitor: (v: boolean) => void;
  setShowErrorLog: React.Dispatch<React.SetStateAction<boolean>>;
  handleToggleTransparency: () => void;
  handleToggleAlwaysOnTop: () => void;
  handleRepatriateWindow: () => void;
  handleMinimize: () => void;
  handleMaximize: () => void;
  handleClose: () => void;
  handleOpenDevtools: () => void;
  /** Window actions offered only from the title-bar context menu. */
  handleSnapWindow?: (side: "left" | "right") => void | Promise<void>;
  handleToggleFullscreen?: () => void | Promise<void>;
  handleReloadFrontend?: () => void;
  performCloudSync: (provider?: CloudSyncProvider) => Promise<void>;
  setShowDebugPanel: (v: boolean) => void;
  setShowTagManager: (v: boolean) => void;
  setShowTabGroupManager: (v: boolean) => void;
}

export const AppToolbar: React.FC<AppToolbarProps> = ({
  appSettings,
  isAlwaysOnTop,
  rdpPanelOpen,
  showErrorLog,
  databaseManager,
  connections,
  setShowQuickConnect,
  setShowDatabasePanel,
  openImportExport,
  openSettings,
  openTrustCenter,
  openCredentialVault,
  openHardwareKeys,
  openIconExplorer,
  openDocuments,
  setRdpPanelOpen,
  setShowProxyMenu,
  setShowShortcutManager,
  setShowWol,
  setShowNetworkScanner,
  setShowNetworkToolkit,
  setShowBulkSSH,
  setShowServerStats,
  setShowMcpServer,
  setShowScriptManager,
  setShowMacroManager,
  setShowRecordingManager,
  setShowPerformanceMonitor,
  setShowErrorLog,
  handleToggleTransparency,
  handleToggleAlwaysOnTop,
  handleRepatriateWindow,
  handleMinimize,
  handleMaximize,
  handleClose,
  handleOpenDevtools,
  handleSnapWindow,
  handleToggleFullscreen,
  handleReloadFrontend,
  performCloudSync,
  setShowDebugPanel,
  setShowTagManager,
  setShowTabGroupManager,
}) => {
  const { t } = useTranslation();
  const noCollection = !databaseManager.getCurrentDatabase();
  const [actionsMenu, setActionsMenu] = React.useState<{
    x: number;
    y: number;
  } | null>(null);
  const [windowMenu, setWindowMenu] = React.useState<{
    x: number;
    y: number;
  } | null>(null);

  const openMenuAt =
    (open: (position: { x: number; y: number }) => void) =>
    (event: React.MouseEvent) => {
      event.preventDefault();
      setActionsMenu(null);
      setWindowMenu(null);
      open({ x: event.clientX, y: event.clientY });
    };

  const runBackupNow = async () => {
    const data = buildBackupPayload(
      { connections, settings: appSettings, timestamp: Date.now() },
      appSettings.backup,
    );
    await invoke("backup_update_config", { config: appSettings.backup });
    await invoke("backup_run_now", { backupType: "manual", data });
  };

  const tool = (
    key: ToolKey,
    label: string,
    onSelect: () => void,
    needsCollection = false,
  ): ToolbarMenuItem => ({
    id: key,
    label,
    icon: <ToolGlyph tool={key} />,
    onSelect,
    disabled: needsCollection && noCollection,
  });
  const optional = (item: ToolbarMenuItem | false | undefined) =>
    item ? [item] : [];

  // Every action-bar action, whether or not its icon is shown on the bar,
  // in the same groups as the bar, plus a few shortcuts with no icon at all.
  const actionCategories: ToolbarMenuCategory[] = [
    {
      id: "quick-access",
      label: "Quick access",
      icon: <Zap size={14} />,
      items: [
        {
          id: "quick-connect",
          label: t("connections.quickConnect", "Quick Connect"),
          icon: <Zap size={14} />,
          onSelect: () => setShowQuickConnect(true),
        },
        {
          id: "collections",
          label: t("toolbar.switchCollection", "Collections"),
          icon: <Database size={14} />,
          onSelect: () => setShowDatabasePanel(true),
        },
        tool("settings", t("toolbar.settings", "Settings"), () =>
          openSettings(),
        ),
      ],
    },
    {
      id: "connections",
      label: "Connections",
      icon: <ToolGlyph tool="rdpSessions" />,
      items: [
        tool(
          "importExport",
          t("toolbar.importExport", "Import / Export"),
          openImportExport,
        ),
        tool(
          "rdpSessions",
          t("toolbar.sessionManager", "Session Manager"),
          () => setRdpPanelOpen(true),
          true,
        ),
        tool(
          "proxyChain",
          t("toolbar.proxyVpn", "Proxy & VPN"),
          () => setShowProxyMenu(true),
          true,
        ),
      ],
    },
    {
      id: "tools",
      label: "Tools",
      icon: <ToolGlyph tool="networkToolkit" />,
      items: [
        ...optional(
          setShowNetworkScanner &&
            tool("networkScanner", TOOL_DESCRIPTORS.networkScanner.label, () =>
              setShowNetworkScanner(true),
            ),
        ),
        ...optional(
          setShowNetworkToolkit &&
            tool("networkToolkit", TOOL_DESCRIPTORS.networkToolkit.label, () =>
              setShowNetworkToolkit(true),
            ),
        ),
        tool(
          "wol",
          t("toolbar.wakeOnLan", "Wake-on-LAN"),
          () => setShowWol(true),
          true,
        ),
        tool(
          "bulkSsh",
          t("bulkSsh.title", "Bulk SSH"),
          () => setShowBulkSSH(true),
          true,
        ),
        tool(
          "serverStats",
          t("serverStats.title", "Server Stats"),
          () => setShowServerStats(true),
          true,
        ),
        tool(
          "mcpServer",
          t("mcpServer.title", "MCP Server"),
          () => setShowMcpServer(true),
          true,
        ),
        tool("scriptManager", t("scriptManager.title", "Script Manager"), () =>
          setShowScriptManager(true),
        ),
        tool("macroManager", t("toolbar.macroManager", "Macro Manager"), () =>
          setShowMacroManager(true),
        ),
        tool(
          "recordingManager",
          t("toolbar.recordingManager", "Recording Manager"),
          () => setShowRecordingManager(true),
          true,
        ),
      ],
    },
    {
      id: "management",
      label: "Management",
      icon: <ToolGlyph tool="tagManager" />,
      items: [
        ...optional(
          openDocuments && {
            id: "documents",
            label: "Documents",
            icon: <DOCUMENTS_TOOL_DESCRIPTOR.icon size={14} />,
            onSelect: openDocuments,
          },
        ),
        tool(
          "shortcutManager",
          t("toolbar.shortcutManager", "Shortcut Manager"),
          () => setShowShortcutManager(true),
          true,
        ),
        tool(
          "tagManager",
          t("toolbar.tagManager", "Tag Manager"),
          () => setShowTagManager(true),
          true,
        ),
        tool(
          "tabGroupManager",
          t("toolbar.tabGroupManager", "Tab Group Manager"),
          () => setShowTabGroupManager(true),
          true,
        ),
        {
          id: "trust-center",
          label: t("settingsLayout.trustCenter", "Trust Center"),
          icon: <Fingerprint size={14} />,
          onSelect: openTrustCenter,
        },
        ...optional(
          openCredentialVault && {
            id: "credential-vault",
            label: "Database Credential Vault",
            icon: <KeyRound size={14} />,
            onSelect: openCredentialVault,
          },
        ),
        ...optional(
          openHardwareKeys && {
            id: "hardware-keys",
            label: "Hardware Keys",
            icon: <Usb size={14} />,
            onSelect: openHardwareKeys,
          },
        ),
      ],
    },
    {
      id: "display",
      label: "Display",
      icon: <LayoutGrid size={14} />,
      items: [
        ...optional(
          openIconExplorer && {
            id: "icon-explorer",
            label: "Icon Explorer",
            icon: <LayoutGrid size={14} />,
            onSelect: openIconExplorer,
          },
        ),
        {
          id: "theme-settings",
          label: "Theme settings",
          icon: <Palette size={14} />,
          onSelect: () => openSettings("theme"),
        },
        {
          id: "layout-settings",
          label: "Layout settings",
          icon: <PanelsTopLeft size={14} />,
          onSelect: () => openSettings("layout"),
        },
      ],
    },
    {
      id: "diagnostics",
      label: "Diagnostics",
      icon: <Bug size={14} />,
      items: [
        tool(
          "performanceMonitor",
          t("toolbar.performanceMonitor", "Performance Monitor"),
          () => setShowPerformanceMonitor(true),
        ),
        {
          id: "error-log",
          label: t("toolbar.toggleErrorLog", "Toggle Error Log"),
          icon: <Bug size={14} />,
          onSelect: () => setShowErrorLog(!showErrorLog),
          checked: showErrorLog,
        },
        {
          id: "devtools",
          label: t("toolbar.devConsole", "Open dev console"),
          icon: <Terminal size={14} />,
          onSelect: handleOpenDevtools,
        },
        {
          id: "debug-panel",
          label: t("toolbar.debugPanel", "Debug Panel"),
          icon: <FlaskConical size={14} />,
          onSelect: () => setShowDebugPanel(true),
        },
        {
          id: "diagnostics-settings",
          label: "Diagnostics settings",
          icon: <Stethoscope size={14} />,
          onSelect: () => openSettings("diagnostics"),
        },
      ],
    },
    {
      id: "security",
      label: "Security",
      icon: <Shield size={14} />,
      items: [
        {
          id: "security-settings",
          label: t("toolbar.security", "Security"),
          icon: <Shield size={14} />,
          onSelect: () => openSettings("security"),
        },
      ],
    },
    {
      id: "sync-backup",
      label: "Sync and backup",
      icon: <RefreshCw size={14} />,
      items: [
        {
          id: "backup-now",
          label: "Back up now",
          icon: <HardDriveDownload size={14} />,
          onSelect: () => {
            void runBackupNow().catch((error) =>
              console.error("Backup failed:", error),
            );
          },
        },
        {
          id: "sync-now",
          label: "Sync now",
          icon: <RefreshCw size={14} />,
          onSelect: () => {
            void performCloudSync().catch((error) =>
              console.error("Cloud sync failed:", error),
            );
          },
        },
        {
          id: "backup-settings",
          label: "Backup settings",
          icon: <HardDriveDownload size={14} />,
          onSelect: () => openSettings("backup"),
        },
        {
          id: "cloud-sync-settings",
          label: "Cloud sync settings",
          icon: <Cloud size={14} />,
          onSelect: () => openSettings("cloudSync"),
        },
      ],
    },
  ];

  const actionRows: ToolbarMenuRow[] = [
    ...actionCategories.map(
      (category): ToolbarMenuRow => ({ kind: "category", category }),
    ),
    { kind: "divider", id: "customize-divider" },
    {
      kind: "item",
      item: {
        id: "customize-action-bar",
        label: "Customize action bar…",
        icon: <SlidersHorizontal size={14} />,
        onSelect: () => openSettings("layout"),
      },
    },
  ];

  const windowRows: ToolbarMenuRow[] = [
    {
      kind: "item",
      item: {
        id: "window-maximize",
        label: "Maximize / Restore",
        icon: <Square size={12} />,
        onSelect: handleMaximize,
      },
    },
    {
      kind: "item",
      item: {
        id: "window-minimize",
        label: t("toolbar.minimize", "Minimize"),
        icon: <Minus size={14} />,
        onSelect: handleMinimize,
      },
    },
    ...(handleSnapWindow
      ? ([
          {
            kind: "item",
            item: {
              id: "window-snap-left",
              label: "Snap to left half",
              icon: <PanelLeft size={14} />,
              onSelect: () => void handleSnapWindow("left"),
            },
          },
          {
            kind: "item",
            item: {
              id: "window-snap-right",
              label: "Snap to right half",
              icon: <PanelRight size={14} />,
              onSelect: () => void handleSnapWindow("right"),
            },
          },
        ] satisfies ToolbarMenuRow[])
      : []),
    {
      kind: "item",
      item: {
        id: "window-center",
        label: t("toolbar.centerWindow", "Center window on screen"),
        icon: <ScreenShare size={14} />,
        onSelect: handleRepatriateWindow,
      },
    },
    ...(handleToggleFullscreen
      ? ([
          {
            kind: "item",
            item: {
              id: "window-fullscreen",
              label: "Toggle fullscreen",
              icon: <Maximize size={14} />,
              onSelect: () => void handleToggleFullscreen(),
            },
          },
        ] satisfies ToolbarMenuRow[])
      : []),
    { kind: "divider", id: "window-state-divider" },
    {
      kind: "item",
      item: {
        id: "window-always-on-top",
        label: "Always on top",
        icon: <Pin size={14} />,
        onSelect: handleToggleAlwaysOnTop,
        checked: isAlwaysOnTop,
      },
    },
    {
      kind: "item",
      item: {
        id: "window-transparency",
        label: "Window transparency",
        icon: <Droplet size={14} />,
        onSelect: handleToggleTransparency,
        checked: Boolean(appSettings.windowTransparencyEnabled),
      },
    },
    { kind: "divider", id: "window-developer-divider" },
    {
      kind: "category",
      category: {
        id: "developer",
        label: "Developer",
        icon: <Terminal size={14} />,
        items: [
          ...optional(
            handleReloadFrontend && {
              id: "reload-frontend",
              label: "Reload frontend",
              icon: <RotateCw size={14} />,
              onSelect: handleReloadFrontend,
            },
          ),
          {
            id: "window-devtools",
            label: "Open dev tools",
            icon: <Terminal size={14} />,
            onSelect: handleOpenDevtools,
          },
          {
            id: "window-debug-panel",
            label: t("toolbar.debugPanel", "Debug Panel"),
            icon: <FlaskConical size={14} />,
            onSelect: () => setShowDebugPanel(true),
          },
          {
            id: "window-error-log",
            label: t("toolbar.toggleErrorLog", "Toggle Error Log"),
            icon: <Bug size={14} />,
            onSelect: () => setShowErrorLog(!showErrorLog),
            checked: showErrorLog,
          },
          tool(
            "performanceMonitor",
            t("toolbar.performanceMonitor", "Performance Monitor"),
            () => setShowPerformanceMonitor(true),
          ),
        ],
      },
    },
    {
      kind: "item",
      item: tool("settings", t("toolbar.settings", "Settings"), () =>
        openSettings(),
      ),
    },
    { kind: "divider", id: "window-close-divider" },
    {
      kind: "item",
      item: {
        id: "window-close",
        label: t("toolbar.close", "Close"),
        icon: <X size={14} />,
        onSelect: handleClose,
        danger: true,
      },
    },
  ];

  return (
    <>
      {/* Top bar — kept above the modal backdrop so the window handle never
          fades while a dialog is open. */}
      <div
        data-testid="toolbar"
        className="h-12 app-bar border-b flex items-center justify-between px-4 select-none relative z-[1100]"
        data-tauri-drag-region
        onContextMenu={openMenuAt(setWindowMenu)}
      >
        <div className="flex items-center gap-3">
          <Monitor size={18} className="text-primary" />
          <div className="leading-tight">
            <div className="text-sm font-semibold tracking-tight">
              {t("app.title")}
            </div>
            <div className="text-[10px] text-[var(--color-textMuted)] uppercase">
              {t("app.subtitle")}
            </div>
          </div>
          {/* Collection name shown in status bar instead */}
        </div>

        {/* Window Controls */}
        <div className="flex items-center space-x-1">
          {(appSettings.showTransparencyToggle ?? false) && (
            <button
              onClick={handleToggleTransparency}
              className="app-bar-button p-2"
              data-tooltip={
                appSettings.windowTransparencyEnabled
                  ? t("toolbar.disableTransparency", "Disable transparency")
                  : t("toolbar.enableTransparency", "Enable transparency")
              }
            >
              {appSettings.windowTransparencyEnabled ? (
                <Droplet size={14} />
              ) : (
                <Droplet size={14} className="opacity-40" />
              )}
            </button>
          )}
          <button
            onClick={handleToggleAlwaysOnTop}
            className="app-bar-button p-2"
            title={
              isAlwaysOnTop
                ? t("toolbar.unpinWindow", "Unpin window")
                : t("toolbar.pinWindow", "Pin window")
            }
          >
            <Pin
              size={14}
              className={isAlwaysOnTop ? "rotate-45 text-primary" : ""}
            />
          </button>
          <button
            onClick={handleRepatriateWindow}
            className="app-bar-button p-2"
            title={t("toolbar.centerWindow", "Center window on screen")}
          >
            <ScreenShare size={14} />
          </button>
          <button
            data-testid="window-minimize"
            onClick={handleMinimize}
            className="app-bar-button p-2"
            title={t("toolbar.minimize", "Minimize")}
          >
            <Minus size={14} />
          </button>
          <button
            data-testid="window-maximize"
            onClick={handleMaximize}
            className="app-bar-button p-2"
            title={t("toolbar.maximize", "Maximize")}
          >
            <Square size={12} />
          </button>
          <button
            data-testid="window-close"
            onClick={handleClose}
            className="app-bar-button app-bar-button-danger p-2"
            title={t("toolbar.close", "Close")}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Secondary actions bar. It is also a drag region so empty space
          behaves like the title bar while the buttons remain clickable. */}
      <div
        data-testid="toolbar-actions"
        className="h-9 app-bar-secondary border-b flex items-center justify-between px-3 select-none relative z-20"
        data-tauri-drag-region
        onContextMenu={openMenuAt(setActionsMenu)}
      >
        <div
          data-testid="toolbar-actions-left"
          className="flex items-center gap-2"
        >
          <ToolbarGroup label="Quick access">
            {appSettings.showQuickConnectIcon && (
              <button
                onClick={() => setShowQuickConnect(true)}
                {...panelIntent("quickConnect")}
                className="app-bar-button p-2"
                title={t("connections.quickConnect")}
                data-testid="toolbar-quick-connect"
              >
                <Zap size={14} />
              </button>
            )}
            {appSettings.showCollectionSwitcherIcon && (
              <button
                onClick={() => setShowDatabasePanel(true)}
                className="app-bar-button p-2"
                title={t("toolbar.switchCollection", "Collections")}
                data-testid="toolbar-collection"
              >
                <Database size={14} />
              </button>
            )}
            {appSettings.showSettingsIcon && (
              <button
                onClick={() => openSettings()}
                {...panelIntent("settings")}
                className="app-bar-button p-2"
                title={t("toolbar.settings", "Settings")}
                data-testid="toolbar-settings"
              >
                <ToolGlyph tool="settings" />
              </button>
            )}
          </ToolbarGroup>
        </div>
        <div
          data-testid="toolbar-actions-right"
          className="ml-auto flex items-center gap-2 pl-4"
        >
          <ToolbarGroup label="Connections">
            {appSettings.showImportExportIcon && (
              <button
                onClick={openImportExport}
                {...panelIntent("importExport")}
                className="app-bar-button p-2"
                title={t("toolbar.importExport", "Import / Export")}
                data-testid="toolbar-import-export"
              >
                <ToolGlyph tool="importExport" />
              </button>
            )}
            {appSettings.showRdpSessionsIcon && (
              <button
                onClick={() => setRdpPanelOpen(true)}
                {...panelIntent("sessionManager")}
                disabled={noCollection}
                className="app-bar-button p-2"
                title={t("toolbar.sessionManager", "Session Manager")}
              >
                <ToolGlyph tool="rdpSessions" />
              </button>
            )}
            {appSettings.showProxyMenuIcon && (
              <button
                onClick={() => setShowProxyMenu(true)}
                {...panelIntent("proxyMenu")}
                disabled={noCollection}
                className="app-bar-button p-2"
                title={t("toolbar.proxyVpn", "Proxy & VPN")}
              >
                <ToolGlyph tool="proxyChain" />
              </button>
            )}
          </ToolbarGroup>
          <ToolbarGroup label="Tools">
            {(appSettings.showNetworkScannerIcon ?? true) &&
              setShowNetworkScanner && (
                <button
                  onClick={() => setShowNetworkScanner(true)}
                  {...panelIntent("networkDiscovery")}
                  className="app-bar-button p-2"
                  title={TOOL_DESCRIPTORS.networkScanner.label}
                  aria-label={TOOL_DESCRIPTORS.networkScanner.label}
                >
                  <ToolGlyph tool="networkScanner" />
                </button>
              )}
            {(appSettings.showNetworkToolkitIcon ?? true) &&
              setShowNetworkToolkit && (
                <button
                  onClick={() => setShowNetworkToolkit(true)}
                  {...panelIntent("networkToolkit")}
                  className="app-bar-button p-2"
                  title={TOOL_DESCRIPTORS.networkToolkit.label}
                  aria-label={TOOL_DESCRIPTORS.networkToolkit.label}
                >
                  <ToolGlyph tool="networkToolkit" />
                </button>
              )}
            {appSettings.showWolIcon && (
              <button
                onClick={() => setShowWol(true)}
                {...panelIntent("wol")}
                disabled={noCollection}
                className="app-bar-button p-2"
                title={t("toolbar.wakeOnLan", "Wake-on-LAN")}
              >
                <ToolGlyph tool="wol" />
              </button>
            )}
            {appSettings.showBulkSSHIcon && (
              <button
                onClick={() => setShowBulkSSH(true)}
                {...panelIntent("bulkSsh")}
                disabled={noCollection}
                className="app-bar-button p-2"
                title={t("bulkSsh.title", "Bulk SSH")}
              >
                <ToolGlyph tool="bulkSsh" />
              </button>
            )}
            {appSettings.showServerStatsIcon && (
              <button
                onClick={() => setShowServerStats(true)}
                {...panelIntent("serverStats")}
                disabled={noCollection}
                className="app-bar-button p-2"
                title={t("serverStats.title", "Server Stats")}
              >
                <ToolGlyph tool="serverStats" />
              </button>
            )}
            {appSettings.showMcpServerIcon && (
              <button
                onClick={() => setShowMcpServer(true)}
                {...panelIntent("mcpServer")}
                disabled={noCollection}
                className="app-bar-button p-2"
                title={t("mcpServer.title", "MCP Server")}
              >
                <ToolGlyph tool="mcpServer" />
              </button>
            )}
            {appSettings.showScriptManagerIcon && (
              <button
                onClick={() => setShowScriptManager(true)}
                {...panelIntent("scriptManager")}
                className="app-bar-button p-2"
                title={t("scriptManager.title", "Script Manager")}
              >
                <ToolGlyph tool="scriptManager" />
              </button>
            )}
            {appSettings.showMacroManagerIcon && (
              <button
                onClick={() => setShowMacroManager(true)}
                {...panelIntent("macroManager")}
                className="app-bar-button p-2"
                title={t("toolbar.macroManager", "Macro Manager")}
              >
                <ToolGlyph tool="macroManager" />
              </button>
            )}
            {appSettings.showRecordingManagerIcon && (
              <button
                onClick={() => setShowRecordingManager(true)}
                {...panelIntent("recordingManager")}
                disabled={noCollection}
                className="app-bar-button p-2"
                title={t("toolbar.recordingManager", "Recording Manager")}
              >
                <ToolGlyph tool="recordingManager" />
              </button>
            )}
          </ToolbarGroup>
          <ToolbarGroup label="Management">
            {appSettings.showDocumentsIcon && openDocuments && (
              <button
                onClick={openDocuments}
                {...tabIntentHandlers("documents")}
                className="app-bar-button p-2"
                title="Documents"
                aria-label="Documents"
              >
                <DOCUMENTS_TOOL_DESCRIPTOR.icon
                  size={14}
                  data-tool-icon="documents"
                />
              </button>
            )}
            {appSettings.showShortcutManagerIcon && (
              <button
                onClick={() => setShowShortcutManager(true)}
                disabled={noCollection}
                className="app-bar-button p-2"
                title={t("toolbar.shortcutManager", "Shortcut Manager")}
              >
                <ToolGlyph tool="shortcutManager" />
              </button>
            )}
            <button
              onClick={() => setShowTagManager(true)}
              {...panelIntent("tagManager")}
              disabled={noCollection}
              className="app-bar-button p-2"
              title={t("toolbar.tagManager", "Tag Manager")}
            >
              <ToolGlyph tool="tagManager" />
            </button>
            <button
              onClick={() => setShowTabGroupManager(true)}
              {...panelIntent("tabGroupManager")}
              disabled={noCollection}
              className="app-bar-button p-2"
              title={t("toolbar.tabGroupManager", "Tab Group Manager")}
            >
              <ToolGlyph tool="tabGroupManager" />
            </button>
            {(appSettings.showTrustCenterIcon ?? true) && (
              <button
                type="button"
                onClick={openTrustCenter}
                {...panelIntent("trustCenter")}
                className="app-bar-button p-2"
                aria-label={t("settingsLayout.trustCenter", "Trust Center")}
                data-tooltip={t("settingsLayout.trustCenter", "Trust Center")}
                data-testid="toolbar-trust-center"
              >
                <Fingerprint size={14} aria-hidden="true" />
              </button>
            )}
            {openCredentialVault &&
              (appSettings.showCredentialVaultIcon ?? true) && (
                <button
                  type="button"
                  onClick={openCredentialVault}
                  {...tabIntentHandlers("credentialVault")}
                  className="app-bar-button p-2"
                  aria-label="Database Credential Vault"
                  data-tooltip="Database Credential Vault"
                  data-testid="toolbar-credential-vault"
                >
                  <KeyRound size={14} aria-hidden="true" />
                </button>
              )}
            {openHardwareKeys && (appSettings.showHardwareKeysIcon ?? true) && (
              <button
                type="button"
                onClick={openHardwareKeys}
                {...panelIntent("hardwareKeys")}
                className="app-bar-button p-2"
                aria-label="Hardware Keys"
                data-tooltip="Hardware Keys — YubiKey manager"
                data-testid="toolbar-hardware-keys"
              >
                <Usb size={14} aria-hidden="true" />
              </button>
            )}
          </ToolbarGroup>
          <ToolbarGroup label="Display">
            {openIconExplorer && (appSettings.showIconExplorerIcon ?? true) && (
              <button
                type="button"
                onClick={openIconExplorer}
                {...panelIntent("iconExplorer")}
                className="app-bar-button p-2"
                aria-label="Icon Explorer"
                data-tooltip="Icon Explorer"
                data-testid="toolbar-icon-explorer"
              >
                <LayoutGrid size={14} />
              </button>
            )}
          </ToolbarGroup>
          <ToolbarGroup label="Diagnostics">
            {appSettings.showPerformanceMonitorIcon && (
              <button
                onClick={() => setShowPerformanceMonitor(true)}
                {...panelIntent("performanceMonitor")}
                className="app-bar-button p-2"
                title={t("toolbar.performanceMonitor", "Performance Monitor")}
              >
                <ToolGlyph tool="performanceMonitor" />
              </button>
            )}
            {appSettings.showErrorLogBar && (
              <button
                onClick={() => setShowErrorLog(!showErrorLog)}
                className={`app-bar-button p-2 ${showErrorLog ? "text-error" : ""}`}
                title={t("toolbar.toggleErrorLog", "Toggle Error Log")}
              >
                <Bug size={14} />
              </button>
            )}
            {appSettings.showDevtoolsIcon && (
              <button
                onClick={handleOpenDevtools}
                className="app-bar-button p-2"
                title={t("toolbar.devConsole", "Open dev console")}
              >
                <Terminal size={14} />
              </button>
            )}
            {appSettings.showDebugPanelIcon && (
              <button
                onClick={() => setShowDebugPanel(true)}
                className="app-bar-button p-2"
                title={t("toolbar.debugPanel", "Debug Panel")}
              >
                <FlaskConical size={14} />
              </button>
            )}
          </ToolbarGroup>
          <ToolbarGroup label="Security">
            {appSettings.showSecurityIcon && (
              <button
                onClick={() => openSettings("security")}
                {...panelIntent("settings")}
                className="app-bar-button p-2"
                title={t("toolbar.security", "Security")}
              >
                <Shield size={14} />
              </button>
            )}
          </ToolbarGroup>
          <ToolbarGroup label="Sync and backup">
            {appSettings.showBackupStatusIcon && (
              <BackupStatusPopup
                onBackupNow={async () => {
                  const data = buildBackupPayload(
                    {
                      connections,
                      settings: appSettings,
                      timestamp: Date.now(),
                    },
                    appSettings.backup,
                  );
                  await invoke("backup_update_config", {
                    config: appSettings.backup,
                  });
                  await invoke("backup_run_now", {
                    backupType: "manual",
                    data,
                  });
                }}
                onOpenSettings={openSettings}
              />
            )}
            {appSettings.showCloudSyncStatusIcon && (
              <CloudSyncStatusPopup
                cloudSyncConfig={appSettings.cloudSync}
                onSyncNow={performCloudSync}
                onOpenSettings={openSettings}
              />
            )}
            {appSettings.showSyncBackupStatusIcon && (
              <SyncBackupStatusBar
                cloudSyncConfig={appSettings.cloudSync}
                onSyncNow={performCloudSync}
                onBackupNow={async () => {
                  try {
                    const data = buildBackupPayload(
                      {
                        connections,
                        settings: appSettings,
                        timestamp: Date.now(),
                      },
                      appSettings.backup,
                    );
                    await invoke("backup_update_config", {
                      config: appSettings.backup,
                    });
                    await invoke("backup_run_now", {
                      backupType: "manual",
                      data,
                    });
                  } catch (error) {
                    console.error("Backup failed:", error);
                  }
                }}
                onOpenSettings={openSettings}
              />
            )}
          </ToolbarGroup>
        </div>
      </div>

      <ToolbarContextMenu
        position={windowMenu}
        onClose={() => setWindowMenu(null)}
        rows={windowRows}
        ariaLabel="Window actions"
        dataTestId="toolbar-window-context-menu"
      />
      <ToolbarContextMenu
        position={actionsMenu}
        onClose={() => setActionsMenu(null)}
        rows={actionRows}
        ariaLabel="Action bar actions"
        dataTestId="toolbar-actions-context-menu"
      />
    </>
  );
};
