import { friendlyMcpName } from "../../../types/mcp/mcpServer";
import React, { useContext, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Key,
  Shield,
  Globe,
  Clock,
  Loader2,
  Cpu,
  FileText,
  RefreshCw,
  Wrench,
  Database,
  MessageSquare,
  Settings,
  Power,
  Play,
  Square,
  RotateCcw,
  Gauge,
  Timer,
} from "lucide-react";
import type { McpTabProps } from "./types";
import type {
  McpServerConfig,
  McpLogLevel,
} from "../../../types/mcp/mcpServer";
import {
  MCP_INSTRUCTION_PRESETS,
  MCP_LOG_LEVELS,
  changeMcpPolicy,
  mcpToolPolicy,
  liveSshSetup,
  mcpToolPermissionGranted,
} from "../../../types/mcp/mcpServer";
import { PermissionPicker, PermissionPresets } from "./PermissionControls";
import { Checkbox } from "../../ui/forms";
import {
  Card,
  SettingsSectionHeader as SectionHeader,
  Toggle,
  SettingsTextRow,
  SettingsNumberRow,
  SettingsSelectRow,
} from "../../ui/settings/SettingsPrimitives";
import {
  SettingsApiKeyField,
  SettingsHostRow,
  SettingsPortRow,
  SettingsRemoteAccessRow,
} from "../../ui/settings/NetworkPrimitives";
import { InfoTooltip } from "../../ui/InfoTooltip";
import { copySecretToClipboard } from "../../../utils/security/credentialClipboard";
import SettingsContext from "../../../contexts/SettingsContext";
import {
  AUTOMATION_INDICATOR_COLORS,
  DEFAULT_AUTOMATION_ACTIVITY,
  type AutomationActivitySettings,
  type AutomationToastMode,
} from "../../../types/settings/automationActivity";

function ActivityDisplaySettings() {
  const { t } = useTranslation();
  const context = useContext(SettingsContext);
  if (!context) return null;
  const { settings, updateSettings } = context;
  const activity = settings.automationActivity ?? DEFAULT_AUTOMATION_ACTIVITY;

  function update<K extends keyof AutomationActivitySettings>(
    key: K,
    value: AutomationActivitySettings[K],
  ) {
    void updateSettings({
      automationActivity: { ...activity, [key]: value },
    });
  }
  const toastOptions = [
    {
      value: "native",
      label: t("mcpServer.activity.desktop", "Desktop notification"),
    },
    { value: "app", label: t("mcpServer.activity.inApp", "In-app toast") },
    { value: "off", label: t("mcpServer.activity.off", "Off") },
  ];

  return (
    <details className="rounded-lg border border-[var(--color-border)]">
      <summary className="cursor-pointer px-4 py-3 text-sm font-medium">
        <Gauge
          size={15}
          className="mx-2 inline text-[var(--color-textSecondary)]"
        />
        {t("mcpServer.activity.title", "Automation activity")}
        <span className="float-right inline-flex items-center gap-2 text-xs font-normal text-[var(--color-textSecondary)]">
          {activity.mcpStatus && (
            <>
              <span
                className="size-1.5 rounded-full"
                style={{
                  backgroundColor:
                    AUTOMATION_INDICATOR_COLORS[activity.indicatorColor],
                }}
              />
              {t("statusBar.mcpActive", "MCP active")}
              {activity.mcpAction && (
                <span className="hidden border-l border-current/20 pl-2 sm:inline">
                  {t("mcpServer.activity.preview", "Read terminal screen")}
                </span>
              )}
            </>
          )}
        </span>
      </summary>
      <Card>
        <SettingsSelectRow
          label={t("mcpServer.activity.alerts", "When to notify")}
          value={activity.mcpAlerts}
          options={[
            {
              value: "reviews",
              label: t(
                "mcpServer.activity.reviews",
                "Only when review is needed",
              ),
            },
            {
              value: "start",
              label: t(
                "mcpServer.activity.start",
                "Activity start and reviews",
              ),
            },
            {
              value: "all",
              label: t("mcpServer.activity.all", "Every action and review"),
            },
          ]}
          onChange={(value) =>
            update(
              "mcpAlerts",
              value as AutomationActivitySettings["mcpAlerts"],
            )
          }
        />
        <SettingsSelectRow
          label={t("mcpServer.activity.mcpToasts", "MCP activity toasts")}
          options={toastOptions}
          value={activity.mcpToast}
          onChange={(value) => update("mcpToast", value as AutomationToastMode)}
        />
        <SettingsSelectRow
          label={t("mcpServer.activity.apiToasts", "REST API activity toasts")}
          options={toastOptions}
          value={activity.apiToast}
          onChange={(value) => update("apiToast", value as AutomationToastMode)}
        />
        <Toggle
          label={t(
            "mcpServer.activity.outline",
            "Outline the window during MCP activity",
          )}
          checked={activity.mcpOutline}
          onChange={(value) => update("mcpOutline", value)}
        />
        <Toggle
          label={t(
            "mcpServer.activity.status",
            "Show MCP activity in the status bar",
          )}
          checked={activity.mcpStatus}
          onChange={(value) => update("mcpStatus", value)}
        />
        {activity.mcpStatus && (
          <Toggle
            label={t("mcpServer.activity.action", "Show the latest MCP action")}
            description={t(
              "mcpServer.activity.actionDescription",
              "Display the action name next to MCP active. Commands and session content stay private.",
            )}
            checked={activity.mcpAction}
            onChange={(value) => update("mcpAction", value)}
          />
        )}
        <Toggle
          label={t("mcpServer.activity.flash", "Highlight MCP commands in SSH")}
          checked={activity.mcpCommandFlash}
          onChange={(value) => update("mcpCommandFlash", value)}
        />
        <Toggle
          label={t(
            "mcpServer.activity.cursor",
            "Show the MCP cursor and input cues in RDP",
          )}
          checked={activity.mcpCursor}
          onChange={(value) => update("mcpCursor", value)}
        />
        <SettingsSelectRow
          label={t("mcpServer.activity.color", "MCP indicator color")}
          value={activity.indicatorColor}
          options={[
            {
              value: "orange",
              label: t("mcpServer.activity.orange", "Orange"),
            },
            { value: "amber", label: t("mcpServer.activity.amber", "Amber") },
            { value: "blue", label: t("mcpServer.activity.blue", "Blue") },
          ]}
          onChange={(value) =>
            update(
              "indicatorColor",
              value as AutomationActivitySettings["indicatorColor"],
            )
          }
        />
        <SettingsSelectRow
          label={t("mcpServer.activity.timeout", "Activity timeout")}
          value={String(activity.visibleSeconds)}
          options={[5, 12, 30].map((seconds) => ({
            value: String(seconds),
            label: t("mcpServer.activity.seconds", "{{count}} seconds", {
              count: seconds,
            }),
          }))}
          onChange={(value) =>
            update(
              "visibleSeconds",
              Number(value) as AutomationActivitySettings["visibleSeconds"],
            )
          }
        />
      </Card>
    </details>
  );
}

export const ConfigTab: React.FC<McpTabProps> = ({ mgr }) => {
  const { t } = useTranslation();

  const draft = mgr.config;
  const live = liveSshSetup(
    draft,
    mgr.tools.map((tool) => tool.name),
  );
  const instructionsInput = useRef<HTMLTextAreaElement>(null);

  const handleGenerateKey = async () => {
    await mgr.generateApiKey();
  };

  const [copyError, setCopyError] = useState<string | null>(null);

  /** Resolves to whether the key reached the clipboard, so the row ticks
   *  only then; the row itself ignores clicks while this is pending. */
  const handleCopyKey = async () => {
    const copied = await copySecretToClipboard(draft.api_key, "apiKey");
    setCopyError(copied.ok ? null : copied.message);
    return copied.ok;
  };

  const update = <K extends keyof McpServerConfig>(
    key: K,
    value: McpServerConfig[K],
  ) => {
    void mgr.updateConfig({ ...mgr.config, [key]: value });
  };

  const handleStart = () => {
    void mgr.startServer();
  };
  const handleStop = () => {
    void mgr.stopServer();
  };
  const handleRestart = async () => {
    await mgr.stopServer();
    await mgr.startServer();
  };

  const isRunning = !!mgr.status?.running;
  const isBusy = mgr.isStarting || mgr.isStopping;

  const statusLabel = isRunning
    ? "Running"
    : mgr.isStarting
      ? "Starting…"
      : mgr.isStopping
        ? "Stopping…"
        : "Stopped";

  const statusBadgeClass = isRunning
    ? "bg-success/20 text-success"
    : isBusy
      ? "bg-warning/20 text-warning"
      : "bg-[var(--color-surfaceHover)]/50 text-[var(--color-textSecondary)]";

  const statusDotClass = isRunning
    ? "bg-success"
    : isBusy
      ? "bg-warning animate-pulse"
      : "bg-[var(--color-secondary)]";

  return (
    <div className="space-y-6" data-testid="mcp-config-tab">
      {/* Enable MCP Server */}
      <Card>
        <Toggle
          icon={<Power size={16} />}
          label={t("mcpServer.config.enabled", "Enable MCP server")}
          description={t(
            "mcpServer.config.enabledDesc",
            "Allow AI assistants to connect to this application via MCP",
          )}
          checked={draft.enabled}
          onChange={(v) => update("enabled", v)}
          infoTooltip="Allow AI assistants to connect to this application via the Model Context Protocol."
        />
        <Toggle
          icon={<Clock size={16} />}
          label={t("mcpServer.config.autoStart", "Start on application launch")}
          description={t(
            "mcpServer.config.autoStartDesc",
            "Automatically start the MCP server when the application opens",
          )}
          checked={draft.auto_start}
          onChange={(v) => update("auto_start", v)}
          infoTooltip="Automatically start the MCP server when the application opens, without manual activation."
        />
      </Card>

      <Card>
        <div className="space-y-2 p-3 text-xs text-[var(--color-textSecondary)]">
          <h3 className="font-semibold text-sm text-[var(--color-text)]">
            Live SSH control
          </h3>
          {!mgr.tools.length ? (
            <p>Checking desktop support…</p>
          ) : live.absent.length ? (
            <p>
              Live SSH requires a newer desktop build. Rebuild and relaunch the
              desktop app.
            </p>
          ) : live.denied.length ? (
            <p>
              Change Always dismiss for {live.denied.join(", ")} before enabling
              live SSH.
            </p>
          ) : live.ready ? (
            <p role="status">
              Live SSH tools are enabled. Refresh the MCP client’s tool list and
              start with list_active_sessions.
            </p>
          ) : (
            <>
              <p>
                Expose terminal output and input for connected SSH tabs to
                authenticated MCP clients. This hides command drafts and their
                prompts. Pending drafts will be discarded.
              </p>
              {live.missing.length > 0 && (
                <p className="break-words">
                  Currently unavailable · {live.missing.join(", ")}
                </p>
              )}
              {!live.needsReview.length && (
                <p className="text-warning">
                  Clients will be able to read terminal history and run commands
                  as the remote user without another approval.
                </p>
              )}
              <button
                type="button"
                className="sor-btn sor-btn-primary"
                disabled={mgr.isSavingConfig || !live.config}
                onClick={() => {
                  if (live.config) void mgr.updateConfig(live.config);
                }}
              >
                Use live SSH instead of drafts
              </button>
            </>
          )}
          {!live.absent.length &&
            !live.denied.length &&
            live.needsReview.length > 0 && (
              <p>
                Desktop approval still applies to {live.needsReview.join(", ")}.
                Change individual approvals under Tools.
              </p>
            )}
        </div>
      </Card>

      <ActivityDisplaySettings />

      {/* Server Controls */}
      <div className="space-y-4">
        <SectionHeader
          icon={<Settings className="w-4 h-4 text-primary" />}
          title={t("mcpServer.config.serverControls", "Server Controls")}
        />
        <Card>
          <div className="flex items-center justify-between">
            <span className="text-sm text-[var(--color-textSecondary)]">
              {t("mcpServer.config.serverStatus", "Server status")}
            </span>
            <div
              className={`flex items-center gap-2 px-2 py-1 rounded text-xs ${statusBadgeClass}`}
            >
              <div className={`w-2 h-2 rounded-full ${statusDotClass}`} />
              {statusLabel}
              {isRunning && mgr.status?.listen_address && (
                <span className="text-[var(--color-textSecondary)]">
                  @{mgr.status.listen_address}
                </span>
              )}
            </div>
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleStart}
              disabled={isRunning || isBusy}
              className="flex-1 flex items-center justify-center gap-2 px-3 py-2 bg-success hover:bg-success/90 disabled:bg-[var(--color-border)] disabled:text-[var(--color-textMuted)] text-[var(--color-text)] rounded-md transition-colors"
              data-testid="mcp-start-btn"
            >
              {mgr.isStarting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Play className="w-4 h-4" />
              )}
              {t("mcpServer.actions.start", "Start")}
            </button>
            <button
              type="button"
              onClick={handleStop}
              disabled={!isRunning || isBusy}
              className="flex-1 flex items-center justify-center gap-2 px-3 py-2 bg-error hover:bg-error/90 disabled:bg-[var(--color-border)] disabled:text-[var(--color-textMuted)] text-[var(--color-text)] rounded-md transition-colors"
              data-testid="mcp-stop-btn"
            >
              {mgr.isStopping ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Square className="w-4 h-4" />
              )}
              {t("mcpServer.actions.stop", "Stop")}
            </button>
            <button
              type="button"
              onClick={handleRestart}
              disabled={!isRunning || isBusy}
              className="flex-1 flex items-center justify-center gap-2 px-3 py-2 bg-warning hover:bg-warning/90 disabled:bg-[var(--color-border)] disabled:text-[var(--color-textMuted)] text-[var(--color-text)] rounded-md transition-colors"
            >
              <RotateCcw className="w-4 h-4" />
              {t("mcpServer.actions.restart", "Restart")}
            </button>
          </div>
        </Card>
      </div>

      {/* General (Network) */}
      <div className="space-y-4">
        <SectionHeader
          icon={<Globe className="w-4 h-4 text-primary" />}
          title={t("mcpServer.config.general", "General")}
        />
        <Card>
          <SettingsHostRow
            label={t("mcpServer.config.host", "Host")}
            value={draft.host}
            onChange={(v) => update("host", v)}
            infoTooltip="Use a loopback IP address such as 127.0.0.1 or ::1."
          />
          <SettingsPortRow
            label={t("mcpServer.config.port", "Port")}
            value={draft.port}
            min={1024}
            max={65535}
            onChange={(v) => update("port", v)}
            infoTooltip="TCP port number the MCP server listens on. Choose a port not used by other services."
          />
        </Card>
      </div>

      {/* Security */}
      <div className="space-y-4">
        <SectionHeader
          icon={<Shield className="w-4 h-4 text-primary" />}
          title={t("mcpServer.config.security", "Security")}
        />
        <Card>
          <Toggle
            icon={<Key size={16} />}
            label={t("mcpServer.config.requireAuth", "Require authentication")}
            description={t(
              "mcpServer.config.requireAuthDesc",
              "Require API key for all requests",
            )}
            checked={draft.require_auth}
            disabled={draft.require_auth}
            onChange={(v) => update("require_auth", v)}
            infoTooltip="The local MCP listener requires an API key."
          />

          <SettingsApiKeyField
            label={t("mcpServer.config.apiKey", "API Key")}
            value={draft.api_key}
            onCopy={handleCopyKey}
            onRegenerate={handleGenerateKey}
            isRegenerating={mgr.isGeneratingKey}
            placeholder={t("mcpServer.config.noApiKey", "No API key generated")}
            description={t(
              "mcpServer.config.apiKeyDescription",
              "Include this key as a Bearer token in the Authorization header",
            )}
            infoTooltip="Secret key clients must include as a Bearer token to authenticate MCP requests."
            disabled={!draft.require_auth}
          />
          {copyError && (
            <p role="alert" className="px-4 pb-3 text-xs text-error">
              {copyError}
            </p>
          )}

          {draft.allow_remote && (
            <SettingsRemoteAccessRow
              icon={<Globe size={16} />}
              checked={draft.allow_remote}
              onChange={(v) => update("allow_remote", v)}
              label={t(
                "mcpServer.config.allowRemote",
                "Allow remote connections",
              )}
              description={t(
                "mcpServer.config.allowRemoteDesc",
                "Turn off this saved setting to start the loopback listener.",
              )}
              warningText={t(
                "mcpServer.config.remoteWarning",
                "The MCP listener requires local-only access.",
              )}
            />
          )}
        </Card>
      </div>

      {/* Sessions & Limits */}
      <div className="space-y-4">
        <SectionHeader
          icon={<Cpu className="w-4 h-4 text-primary" />}
          title={t("mcpServer.config.limits", "Sessions & Limits")}
        />
        <Card>
          <SettingsNumberRow
            icon={<Cpu size={16} />}
            label={t("mcpServer.config.maxSessions", "Max concurrent sessions")}
            value={draft.max_sessions}
            min={1}
            max={100}
            onChange={(v) => update("max_sessions", v)}
            infoTooltip="Maximum number of MCP client sessions that can be active simultaneously."
          />
          <SettingsNumberRow
            icon={<Timer size={16} />}
            label={t("mcpServer.config.sessionTimeout", "Session timeout")}
            value={draft.session_timeout_secs}
            min={60}
            max={86400}
            unit="s"
            onChange={(v) => update("session_timeout_secs", v)}
            infoTooltip="Idle MCP sessions are disconnected after this many seconds without activity."
          />
          <SettingsNumberRow
            icon={<Gauge size={16} />}
            label={t("mcpServer.config.rateLimit", "Rate limit")}
            value={draft.rate_limit_per_minute}
            min={1}
            max={600}
            unit="req/min"
            onChange={(v) => update("rate_limit_per_minute", v)}
            infoTooltip="Maximum requests per minute across this listener."
          />
          <SettingsSelectRow
            icon={<FileText size={16} />}
            label={t("mcpServer.config.logLevel", "Log level")}
            value={draft.log_level}
            options={MCP_LOG_LEVELS.map((l) => ({ value: l, label: l }))}
            onChange={(v) => update("log_level", v as McpLogLevel)}
            infoTooltip="Verbosity of MCP server log output."
          />
        </Card>
      </div>

      {/* CORS / Transport */}
      <div className="space-y-4">
        <SectionHeader
          icon={<RefreshCw className="w-4 h-4 text-primary" />}
          title={t("mcpServer.config.cors", "CORS")}
        />
        <Card>
          <Toggle
            icon={<Globe size={16} />}
            label={t("mcpServer.config.corsEnabled", "Enable CORS")}
            description={t(
              "mcpServer.config.corsDesc",
              "Allow cross-origin browser requests",
            )}
            checked={draft.cors_enabled}
            onChange={(v) => update("cors_enabled", v)}
            infoTooltip="Allow cross-origin requests to the MCP server from web-based clients."
          />
        </Card>
      </div>

      {/* Server Instructions */}
      <div className="space-y-4">
        <SectionHeader
          icon={<FileText className="w-4 h-4 text-primary" />}
          title={t("mcpServer.config.instructions", "Server Instructions")}
        />
        <Card>
          <SettingsSelectRow
            label={t(
              "mcpServer.config.instructionPreset",
              "Instruction preset",
            )}
            value={
              Object.entries(MCP_INSTRUCTION_PRESETS).find(
                ([, instructions]) =>
                  instructions === draft.server_instructions,
              )?.[0] ?? "custom"
            }
            options={[
              {
                value: "custom",
                label: t("mcpServer.config.presetCustom", "Custom"),
              },
              {
                value: "general",
                label: t(
                  "mcpServer.config.presetStandard",
                  "Standard guidance",
                ),
              },
              {
                value: "observation",
                label: t("mcpServer.config.presetObservation", "Observation"),
              },
              {
                value: "liveSessions",
                label: "Live SSH and RDP sessions",
              },
              {
                value: "desktopReview",
                label: t(
                  "mcpServer.config.presetDesktopReview",
                  "Desktop review",
                ),
              },
            ]}
            onChange={(preset) => {
              const entry = Object.entries(MCP_INSTRUCTION_PRESETS).find(
                ([key]) => key === preset,
              );
              if (entry) update("server_instructions", entry[1]);
              else if (preset === "custom") instructionsInput.current?.focus();
            }}
          />
          <div className="space-y-2 w-full">
            <label className="flex items-center gap-2 text-sm text-[var(--color-textSecondary)]">
              <FileText className="w-4 h-4" />
              {t(
                "mcpServer.config.instructionsLabel",
                "Instructions to clients",
              )}
              <InfoTooltip text="Free-form text sent to AI clients during initialization, describing what this server provides and how to use it." />
            </label>
            <textarea
              ref={instructionsInput}
              value={draft.server_instructions}
              onChange={(e) => update("server_instructions", e.target.value)}
              className="sor-settings-input w-full h-40 resize-y font-mono text-sm leading-relaxed"
              placeholder={t(
                "mcpServer.config.instructionsPlaceholder",
                "Instructions sent to AI clients describing this server...",
              )}
              data-testid="mcp-instructions-input"
            />
            <p className="text-xs text-[var(--color-textMuted)]">
              {t(
                "mcpServer.config.instructionsDescription",
                "Sent to AI clients on connection to describe this server's capabilities",
              )}
            </p>
          </div>
        </Card>
      </div>

      <div className="space-y-4">
        {mgr.tools.length > 0 &&
          !mgr.tools.some(
            (tool) => tool.name === "vault_generate_password",
          ) && (
            <p role="alert" className="text-xs text-warning">
              This desktop build lacks the new database tools. Rebuild and
              relaunch the desktop app before configuring access.
            </p>
          )}
        <SectionHeader icon={<Key size={16} />} title="Credential vault" />
        <Card>
          <p className="text-xs text-[var(--color-textSecondary)]">
            Requires authentication and an unlocked, encrypted database. Set the
            approval policy for each vault action under Tools. Never put secrets
            in names or tags.
          </p>
          <Toggle
            label="Read vault metadata"
            description="Share display names, tags and available credential types. Secret values remain local."
            checked={draft.allow_vault_metadata}
            onChange={(next) => update("allow_vault_metadata", next)}
          />
          <Toggle
            label="Create and edit vault entries"
            description="Generate passwords and edit saved accounts. Replacing a password only changes the vault."
            checked={draft.allow_vault_changes}
            onChange={(next) => update("allow_vault_changes", next)}
          />
          <Toggle
            label="Fill passwords in CEF"
            description="Requires vault metadata and an empty password field on the selected HTTPS site. Automatic fills require a linked account. The website receives the password."
            checked={draft.allow_vault_fill}
            onChange={(next) => update("allow_vault_fill", next)}
          />
          <Toggle
            label="Delete unused vault entries"
            description="Permanently remove credentials with no saved connection references."
            checked={draft.allow_vault_delete}
            onChange={(next) => update("allow_vault_delete", next)}
          />
        </Card>
      </div>
      <div className="space-y-4">
        <SectionHeader
          icon={<FileText size={16} />}
          title="Database documents"
        />
        <Card>
          <p className="text-xs text-[var(--color-textSecondary)]">
            Editing or deleting existing documents requires read access. Unsaved
            drafts block changes.
          </p>
          <Toggle
            label="List and read documents"
            description="Share saved text in the current encrypted database. Private block values and attachments stay local."
            checked={draft.allow_document_read}
            onChange={(next) => update("allow_document_read", next)}
          />
          <Toggle
            label="Create and edit documents"
            description="Save documents, change text blocks, rename and move documents."
            checked={draft.allow_document_changes}
            onChange={(next) => update("allow_document_changes", next)}
          />
          <Toggle
            label="Delete documents and text blocks"
            description="Permanently remove a document or an editable block using the reviewed revision."
            checked={draft.allow_document_delete}
            onChange={(next) => update("allow_document_delete", next)}
          />
        </Card>
      </div>
      <div className="space-y-4">
        <SectionHeader
          icon={<Wrench size={16} />}
          title="Database automation"
        />
        <Card>
          <Toggle
            label="Read saved scripts and macros"
            description="Share database automation names and contents, including terminal scripts and web macros."
            checked={draft.allow_automation_read}
            onChange={(next) => update("allow_automation_read", next)}
          />
          <Toggle
            label="Create and edit scripts and macros"
            description="Save changes without executing or trusting the automation."
            checked={draft.allow_automation_changes}
            onChange={(next) => update("allow_automation_changes", next)}
          />
          <Toggle
            label="Delete scripts and macros"
            description="Permanently remove the selected database automation."
            checked={draft.allow_automation_delete}
            onChange={(next) => update("allow_automation_delete", next)}
          />
        </Card>
      </div>
      {/* Tools */}
      <Card>
        <Toggle
          label="Allow live SSH and RDP channels"
          description="Let clients open a connected tab, read terminal history or capture its desktop. Screens may contain secrets. Enable workspace requests for discovery and Check request progress for replies."
          checked={draft.allow_session_channels}
          onChange={(next) => update("allow_session_channels", next)}
        />
        <Toggle
          label="Allow live session input"
          description="Requires live channels. Clients can run commands as the connected user and control RDP. Keep approvals on for untrusted clients."
          checked={draft.allow_session_input}
          onChange={(next) => update("allow_session_input", next)}
        />
        <Toggle
          label="Share MCP diagnostics"
          description="Allow clients to check session capacity, errors, pending reviews and effective permissions."
          checked={draft.allow_diagnostics}
          onChange={(next) => update("allow_diagnostics", next)}
        />
        <Toggle
          label="Allow CEF DevTools requests"
          description="Check load health or open local DevTools on the focused saved browser tab. Enable Check request progress to collect results."
          checked={draft.allow_cef_devtools}
          onChange={(next) => update("allow_cef_devtools", next)}
        />
        <Toggle
          label={t("mcpServer.config.rdpStatus", "Share RDP session count")}
          description={t(
            "mcpServer.config.rdpStatusDesc",
            "Allow authenticated MCP clients to read the number of connected RDP sessions.",
          )}
          checked={draft.allow_rdp_status}
          onChange={(next) => update("allow_rdp_status", next)}
        />
        <Toggle
          label={t(
            "mcpServer.config.rdpSnapshot",
            "Allow RDP screenshot sharing",
          )}
          description={t(
            "mcpServer.config.rdpSnapshotDesc",
            "Use the RDP viewer to share a single screenshot. The client needs a one-time code.",
          )}
          checked={draft.allow_rdp_snapshot}
          onChange={(next) => update("allow_rdp_snapshot", next)}
        />
        <Toggle
          label={t(
            "mcpServer.config.terminalSharing",
            "Allow terminal selection sharing",
          )}
          description={t(
            "mcpServer.config.terminalSharingDesc",
            "Share a highlighted selection from the terminal toolbar using a one-time code.",
          )}
          checked={draft.allow_terminal_sharing}
          onChange={(next) => update("allow_terminal_sharing", next)}
        />
        <Toggle
          label={t(
            "mcpServer.config.workspaceRequests",
            "Allow workspace requests",
          )}
          description={t(
            "mcpServer.config.workspaceRequestsDesc",
            "Allow clients to list and start saved connections, check active sessions, review SSH command drafts, and open app panels.",
          )}
          checked={draft.allow_workspace_requests}
          onChange={(next) => update("allow_workspace_requests", next)}
        />
        <Toggle
          label="Open supported panels with a notification by default"
          description="Allows permitted MCP requests to open Databases, local management panels, and the CEF script library. Choosing a database or running a script stays in the app."
          checked={draft.notify_only_panel_navigation}
          onChange={(next) => update("notify_only_panel_navigation", next)}
        />
        <Toggle
          label={t(
            "mcpServer.config.connectionEdits",
            "Allow saved connection edit requests",
          )}
          description={t(
            "mcpServer.config.connectionEditsDesc",
            "Allow changes to names and favorites under the selected tool policy.",
          )}
          checked={draft.allow_connection_edits}
          onChange={(next) => update("allow_connection_edits", next)}
        />
        <Toggle
          label="Skip MCP permission prompts"
          description="Overrides Ask for enabled tools and prompt templates. Always dismiss, disabled items and feature permissions still apply. Enabled actions can execute commands, edit data and delete records without asking. A request to review a draft only delivers the draft."
          checked={draft.skip_permission_prompts}
          onChange={(value) => update("skip_permission_prompts", value)}
        />
        {draft.skip_permission_prompts && (
          <p role="alert" className="text-xs text-warning">
            MCP permission prompts are skipped. Clients can read permitted
            inventories and connect to or edit exact saved IDs without asking.
            Your individual Ask rules resume when this is off.
          </p>
        )}
      </Card>
      <CapabilityListSection
        title={t("mcpServer.config.toolsTitle", "Tools")}
        icon={<Wrench className="w-4 h-4 text-primary" />}
        infoText="Choose which tools clients can use. Sharing a page allows names, IDs, protocols and session status from the active database. Opening the Documents and Vault panels requires review. Direct access uses the separate permissions above."
        items={(mgr.tools ?? []).map((tool) => ({
          name: tool.name,
          title: tool.annotations?.title,
          description: tool.description,
          permitted: mcpToolPermissionGranted(draft, tool.name),
          policy: mcpToolPolicy(draft, tool.name),
        }))}
        enabled={draft.enabled_tools}
        explicit={draft.use_tool_allowlist}
        onApprovalChange={(names, mode) =>
          void mgr.updateConfig(changeMcpPolicy(draft, names, mode))
        }
        onChange={(enabledTools, all) => {
          void mgr.updateConfig({
            ...draft,
            enabled_tools: enabledTools,
            use_tool_allowlist: !all,
          });
        }}
        allowNone
        emptyText={t("mcpServer.config.toolsEmpty", "No tools registered")}
        allLabel={t(
          "mcpServer.config.toolsPermitted",
          "Expose all permitted tools",
        )}
      />

      {/* Resources */}
      <CapabilityListSection
        title={t("mcpServer.config.resourcesTitle", "Resources")}
        icon={<Database className="w-4 h-4 text-primary" />}
        infoText="Choose which MCP resources (data sources) are exposed to AI clients."
        items={(mgr.resources ?? []).map((res) => ({
          name: res.uri,
          description:
            res.name + (res.description ? ` — ${res.description}` : ""),
        }))}
        enabled={draft.enabled_resources}
        explicit={draft.use_resource_allowlist}
        allowNone
        onChange={(enabledResources, all) => {
          void mgr.updateConfig({
            ...draft,
            enabled_resources: enabledResources,
            use_resource_allowlist: !all,
          });
        }}
        emptyText={t(
          "mcpServer.config.resourcesEmpty",
          "No resources registered",
        )}
        allLabel={t(
          "mcpServer.config.resourcesAll",
          "Expose all resources (default)",
        )}
      />

      {/* Prompts */}
      <CapabilityListSection
        title={t("mcpServer.config.promptsTitle", "Prompts")}
        icon={<MessageSquare className="w-4 h-4 text-primary" />}
        infoText="Choose which MCP prompts (templates) are exposed to AI clients."
        items={(mgr.prompts ?? []).map((p) => ({
          name: p.name,
          title: friendlyMcpName(p.name),
          description: p.description,
          policy: mcpToolPolicy(draft, p.name, true),
        }))}
        onApprovalChange={(names, mode) =>
          void mgr.updateConfig(changeMcpPolicy(draft, names, mode, true))
        }
        enabled={draft.enabled_prompts}
        explicit={draft.use_prompt_allowlist}
        onChange={(enabledPrompts, all) => {
          void mgr.updateConfig({
            ...draft,
            enabled_prompts: enabledPrompts,
            use_prompt_allowlist: !all,
          });
        }}
        allowNone
        emptyText={t("mcpServer.config.promptsEmpty", "No prompts registered")}
        allLabel={t(
          "mcpServer.config.promptsAll",
          "Expose all prompts (default)",
        )}
      />
    </div>
  );
};

interface CapabilityItem {
  title?: string;
  name: string;
  description?: string;
  permitted?: boolean;
  policy?: ReturnType<typeof mcpToolPolicy>;
}

const CapabilityListSection: React.FC<{
  title: string;
  icon: React.ReactNode;
  infoText: string;
  items: CapabilityItem[];
  enabled: string[];
  onChange: (next: string[], all: boolean) => void;
  explicit?: boolean;
  allowNone?: boolean;
  onApprovalChange?: (names: string[], mode: string) => void;
  emptyText: string;
  allLabel: string;
}> = ({
  title,
  icon,
  infoText,
  items,
  enabled,
  explicit = false,
  allowNone = false,
  onApprovalChange,
  onChange,
  emptyText,
  allLabel,
}) => {
  const [query, setQuery] = useState("");
  const terms = query.toLowerCase().trim().split(/\s+/);
  const visible = items.filter((item) => {
    const text = [item.name, item.title, item.description]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const allEnabled = !explicit && enabled.length === 0;
  const isItemEnabled = (name: string) => allEnabled || enabled.includes(name);
  const enabledCount = items.filter(
    (item) =>
      item.permitted !== false &&
      item.policy?.mode !== "deny" &&
      isItemEnabled(item.name),
  ).length;

  const toggleItem = (name: string, checked: boolean) => {
    const baseline = allEnabled ? items.map((i) => i.name) : enabled;
    const next = checked
      ? Array.from(new Set([...baseline, name]))
      : baseline.filter((n) => n !== name);
    if (!allowNone && next.length === 0) return;
    const all =
      !allowNone &&
      items.length > 0 &&
      items.every((item) => next.includes(item.name));
    onChange(all ? [] : next, all);
  };

  return (
    <div className="space-y-4">
      <SectionHeader
        icon={icon}
        title={
          <span className="flex items-center gap-2">
            {title}
            <span className="text-xs font-normal text-[var(--color-textMuted)]">
              {enabledCount}/{items.length}
            </span>
          </span>
        }
      />

      <Card>
        <div className="flex items-center justify-between text-xs text-[var(--color-textMuted)]">
          <span className="flex items-center gap-1">
            {allEnabled && enabledCount === items.length
              ? allLabel
              : `${enabledCount} of ${items.length} ${title.toLowerCase()} exposed`}
            <InfoTooltip text={infoText} />
          </span>
          {!allEnabled && items.length > 0 && (
            <button
              type="button"
              onClick={() => onChange([], true)}
              className="text-[var(--color-textSecondary)] hover:text-primary text-xs"
            >
              Enable all
            </button>
          )}
          {allowNone &&
            (allEnabled || enabled.length > 0) &&
            items.length > 0 && (
              <button
                type="button"
                className="hover:text-primary"
                onClick={() => onChange([], false)}
              >
                Disable all {title.toLowerCase()}
              </button>
            )}
        </div>

        {onApprovalChange && (
          <PermissionPresets
            title={title}
            items={items}
            change={onApprovalChange}
          />
        )}
        {items.length > 1 && (
          <input
            type="search"
            className="sor-form-input w-full"
            aria-label={`Search ${title}`}
            placeholder={`Search ${title.toLowerCase()} by name, ID or description`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
        {!visible.length && !!items.length && <p role="status">No matches</p>}
        {items.length === 0 ? (
          <p className="text-xs text-[var(--color-textMuted)] italic">
            {emptyText}
          </p>
        ) : (
          <div className="space-y-1.5 max-h-72 overflow-y-auto pt-1 border-t border-[var(--color-border)]">
            {visible.map((item) => (
              <div
                key={item.name}
                className="flex items-start gap-3 group py-1"
              >
                <label className="flex min-w-0 flex-1 items-start gap-3 cursor-pointer">
                  <Checkbox
                    checked={
                      item.permitted !== false && isItemEnabled(item.name)
                    }
                    disabled={
                      item.permitted === false ||
                      (!allowNone &&
                        enabledCount === 1 &&
                        isItemEnabled(item.name))
                    }
                    aria-label={item.name}
                    onChange={(v: boolean) => toggleItem(item.name, v)}
                  />
                  <div className="min-w-0 flex-1">
                    {item.title && (
                      <div className="text-xs font-medium">{item.title}</div>
                    )}
                    <div className="text-[11px] font-mono text-[var(--color-textMuted)] break-all">
                      {item.name}
                    </div>
                    {item.description && (
                      <div className="text-[10px] text-[var(--color-textMuted)]">
                        {item.description}
                      </div>
                    )}
                    {item.policy?.detail && (
                      <div className="text-[10px] text-[var(--color-textMuted)]">
                        {item.policy.detail}
                      </div>
                    )}
                    {item.policy?.mode === "deny" && (
                      <div className="text-[11px] text-orange-400">
                        Hidden from clients by Always dismiss
                      </div>
                    )}
                    {item.permitted === false && (
                      <div className="text-[10px] text-[var(--color-textMuted)]">
                        Turn on the matching permission above.
                      </div>
                    )}
                  </div>
                </label>
                {item.policy && onApprovalChange && (
                  <PermissionPicker
                    name={item.name}
                    policy={item.policy}
                    change={onApprovalChange}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
};

export default ConfigTab;
