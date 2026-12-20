export type AutomationToastMode = "native" | "app" | "off";

export const AUTOMATION_INDICATOR_COLORS = {
  orange: "#fb923c",
  amber: "#fbbf24",
  blue: "#60a5fa",
} as const;

export interface AutomationActivitySettings {
  mcpAlerts: "reviews" | "start" | "all";
  mcpAction: boolean;
  mcpCommandFlash: boolean;
  mcpCursor: boolean;
  mcpToast: AutomationToastMode;
  apiToast: AutomationToastMode;
  mcpOutline: boolean;
  mcpStatus: boolean;
  indicatorColor: keyof typeof AUTOMATION_INDICATOR_COLORS;
  visibleSeconds: 5 | 12 | 30;
}

export const DEFAULT_AUTOMATION_ACTIVITY: AutomationActivitySettings = {
  mcpAlerts: "reviews",
  mcpAction: true,
  mcpCommandFlash: true,
  mcpCursor: true,
  mcpToast: "native",
  apiToast: "native",
  mcpOutline: true,
  mcpStatus: true,
  indicatorColor: "orange",
  visibleSeconds: 12,
};
