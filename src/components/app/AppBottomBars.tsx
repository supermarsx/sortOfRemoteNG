import React, { useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { AppStatusBar } from "./AppStatusBar";
import { ErrorLogBar } from "./ErrorLogBar";
import { SafeModeBanner } from "./SafeModeBanner";
import { AutomationRequestStack } from "./AutomationRequestToast";
import { ToastContext } from "../../contexts/ToastContext";
import {
  showAutomationNotice,
  useAutomationActivity,
} from "../../hooks/app/useAutomationActivity";
import {
  AUTOMATION_INDICATOR_COLORS,
  DEFAULT_AUTOMATION_ACTIVITY,
  type AutomationActivitySettings,
} from "../../types/settings/automationActivity";

type AppBottomBarsProps = React.ComponentProps<typeof AppStatusBar> & {
  showStatusBar: boolean;
  showErrorLog: boolean;
  onToggleErrorLog: () => void;
  automationActivity?: AutomationActivitySettings;
};

function McpActivityOutline({
  active,
  color,
}: {
  active: boolean;
  color: string;
}) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (active === visible) return;
    const timer = setTimeout(() => setVisible(active), active ? 120 : 250);
    return () => clearTimeout(timer);
  }, [active, visible]);

  // Escape the app shell's clipping and stacking contexts, including
  // fullscreen connection surfaces, without intercepting input.
  return createPortal(
    <div
      aria-hidden="true"
      data-testid="mcp-activity-outline"
      data-active={visible}
      className={`pointer-events-none fixed inset-0 transition-opacity duration-200 motion-reduce:transition-none ${visible ? "opacity-100" : "opacity-0"}`}
      style={{
        borderColor: color,
        zIndex: 2147483646,
        boxSizing: "border-box",
        boxShadow: `inset 0 0 0 2px ${color}`,
      }}
    />,
    document.body,
  );
}

/** Error log, safe mode bar and status bar reserve layout space; expanded logs push content up, not over it. */
export const AppBottomBars: React.FC<AppBottomBarsProps> = ({
  showStatusBar,
  showErrorLog,
  onToggleErrorLog,
  automationActivity = DEFAULT_AUTOMATION_ACTIVITY,
  ...statusProps
}) => {
  const { t } = useTranslation();
  const toasts = useContext(ToastContext);
  const { mcpActive, mcpAction } = useAutomationActivity(
    automationActivity,
    (source, mode) => {
      const message =
        source === "mcp"
          ? t("statusBar.recentMcp", "Recent MCP activity")
          : t("statusBar.recentApi", "Recent REST API activity");
      void showAutomationNotice(mode, source, message, () =>
        toasts?.toast.info(message),
      );
    },
  );
  const color = AUTOMATION_INDICATOR_COLORS[automationActivity.indicatorColor];
  return (
    <div
      className="relative flex min-w-0 shrink-0 flex-col"
      data-testid="app-bottom-bars"
    >
      <ErrorLogBar isVisible={showErrorLog} onToggle={onToggleErrorLog} />
      <SafeModeBanner />
      {createPortal(<AutomationRequestStack />, document.body)}
      {automationActivity.mcpOutline && (
        <McpActivityOutline active={mcpActive} color={color} />
      )}
      {showStatusBar && (
        <AppStatusBar
          {...statusProps}
          mcpAction={automationActivity.mcpAction ? mcpAction : undefined}
          mcpActivityColor={
            mcpActive && automationActivity.mcpStatus ? color : undefined
          }
        />
      )}
    </div>
  );
};
