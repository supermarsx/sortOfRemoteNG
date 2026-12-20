import React from "react";
import type { TOTPConfig } from "../../../types/settings/settings";
import type { useRDPClientHeader } from "../../../hooks/rdp/useRDPClientHeader";

export interface RDPClientHeaderProps {
  sessionId: string;
  sessionName: string;
  sessionHostname: string;
  connectionStatus: string;
  connectionHealth?: import("../../../utils/protocol/originConnectionHealth").OriginConnectionHealth;
  connectionHealthScope?: string;
  statusMessage: string;
  desktopSize: { width: number; height: number };
  colorDepth: number;
  perfLabel: string;
  magnifierActive: boolean;
  magnifierZoom: number;
  magnifierPipSize: number;
  setMagnifierZoom: (z: number) => void;
  setMagnifierPipSize: (s: number) => void;
  isFullscreen: boolean;
  recState: { isRecording: boolean; isPaused: boolean; duration: number };
  getStatusColor: () => string;
  getStatusIcon: () => React.ReactNode;
  setMagnifierActive: (v: boolean) => void;
  onOpenInternals: (section: "diagnostics" | "settings") => void;
  handleScreenshot: () => void;
  handleScreenshotToClipboard: () => void;
  shareScreenshotWithMcp?: () => void;
  handleStopRecording: () => void;
  toggleFullscreen: () => void;
  startRecording: (format: string) => void;
  pauseRecording: () => void;
  resumeRecording: () => void;
  handleReconnect: () => void;
  handleDisconnect: () => void;
  clipboardCanSendToRemote?: boolean;
  clipboardCanReceiveFromRemote?: boolean;
  clipboardPolicyStatus?: "pending" | "ready" | "error";
  handleCopyToClipboard: () => void;
  handlePasteFromClipboard: () => void;
  handleSendKeys: (combo: string) => void;
  handleSignOut: () => void;
  handleForceReboot: () => void;
  connectionId: string;
  certFingerprint: string;
  connectionName: string;
  onRenameConnection: (name: string) => void;
  serverCertValidation?: "validate" | "warn" | "ignore";
  onUpdateServerCertValidation: (mode: "validate" | "warn" | "ignore") => void;
  totpConfigs?: TOTPConfig[];
  vaultTotp?: import("../../../hooks/security/useRuntimeVaultTotp").RuntimeVaultTotpController;
  onUpdateTotpConfigs: (configs: TOTPConfig[]) => void;
  totpUnavailableReason?: string;
  handleAutoTypeTOTP?: (code: string) => void;
  captureCredentialTarget?: import("../../../hooks/security/useCredentialTyping").CaptureCredentialTarget;
  totpDefaultIssuer?: string;
  totpDefaultDigits?: number;
  totpDefaultPeriod?: number;
  totpDefaultAlgorithm?: string;
  /** Current display rotation (0/90/180/270 degrees). */
  rotation: 0 | 90 | 180 | 270;
  setRotation: (deg: 0 | 90 | 180 | 270) => void;
}

/** Quarter-turn rotations cycled by the toolbar button. */
export const ROTATION_CYCLE: ReadonlyArray<0 | 90 | 180 | 270> = [
  0, 90, 180, 270,
];

/** Next rotation in the cycle. */
export function nextRotation(current: 0 | 90 | 180 | 270): 0 | 90 | 180 | 270 {
  const idx = ROTATION_CYCLE.indexOf(current);
  return ROTATION_CYCLE[(idx + 1) % ROTATION_CYCLE.length];
}

export function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export const btnBase =
  "p-1 hover:bg-[var(--color-border)] rounded transition-colors";
export const btnDefault = `${btnBase} text-[var(--color-textSecondary)] hover:text-[var(--color-text)]`;
export const btnActive = `${btnBase} text-[var(--color-text)] bg-[var(--color-border)]`;
export const btnDisabled = `${btnBase} text-[var(--color-textSecondary)] cursor-not-allowed`;
export const SEND_KEY_OPTIONS = [
  { id: "ctrl-alt-del", label: "Ctrl + Alt + Del" },
  { id: "alt-tab", label: "Alt + Tab" },
  { id: "win", label: "Windows Key" },
  { id: "win-l", label: "Win + L (Lock)" },
  { id: "win-r", label: "Win + R (Run)" },
  { id: "alt-f4", label: "Alt + F4" },
  { id: "print-screen", label: "Print Screen" },
] as const;

export type Mgr = ReturnType<typeof useRDPClientHeader>;

/* ------------------------------------------------------------------ */
/*  Sub-components                                                     */
/* ------------------------------------------------------------------ */
