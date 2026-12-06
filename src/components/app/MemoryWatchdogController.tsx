"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { MemoryWatchdogSettings } from "../../types/settings/settings";
import {
  startMemoryWatchdog,
  stopMemoryWatchdog,
  type MemoryWatchdogOwner,
  type MemoryGrowthAlert,
} from "../../utils/debug/memoryWatchdog";
import { nativeBrowserOcclusion } from "../../hooks/protocol/useOriginBrowserOverlays";

interface MemoryWatchdogControllerProps {
  settings: MemoryWatchdogSettings;
  /** Tests and explicit roots may override the current Tauri window label. */
  windowLabel?: string;
}

function currentWindowLabel(): string {
  try {
    return getCurrentWindow().label || "main";
  } catch {
    return "main";
  }
}

/**
 * Owns one watchdog for the current React/Tauri window and renders its
 * non-destructive pressure alert inside the existing React tree.
 */
export const MemoryWatchdogController: React.FC<
  MemoryWatchdogControllerProps
> = ({ settings, windowLabel }) => {
  const owner = useRef<MemoryWatchdogOwner>(
    Symbol("react-memory-watchdog-owner"),
  ).current;
  const resolvedWindowLabel = useMemo(
    () => windowLabel || currentWindowLabel(),
    [windowLabel],
  );
  const [growthAlert, setGrowthAlert] = useState<MemoryGrowthAlert | null>(
    null,
  );

  useEffect(() => {
    if (!settings.enabled) {
      stopMemoryWatchdog(undefined, owner);
      setGrowthAlert(null);
      return;
    }

    const isDetached = resolvedWindowLabel !== "main";
    const detached = settings.detached;
    startMemoryWatchdog(
      {
        intervalMs: settings.intervalMs,
        warningMb: isDetached
          ? (detached?.heapWarningMb ?? settings.heapWarningMb)
          : settings.heapWarningMb,
        criticalMb: isDetached
          ? (detached?.heapCriticalMb ?? settings.heapCriticalMb)
          : settings.heapCriticalMb,
        killMb: isDetached
          ? (detached?.heapKillMb ?? settings.heapKillMb)
          : settings.heapKillMb,
        systemWarningPct: settings.systemWarningPct,
        systemKillPct: settings.systemKillPct,
        windowLabel: resolvedWindowLabel,
        onGrowthAlert: setGrowthAlert,
      },
      owner,
    );
  }, [owner, resolvedWindowLabel, settings]);

  useEffect(() => () => stopMemoryWatchdog(undefined, owner), [owner]);

  if (!growthAlert) return null;
  const { source, stats } = growthAlert;

  return (
    <aside
      data-testid="memory-pressure-alert"
      data-window-label={resolvedWindowLabel}
      role="alert"
      aria-live="assertive"
      {...nativeBrowserOcclusion()}
      className="fixed bottom-3 right-3 z-[2147483646] w-[min(360px,calc(100vw-24px))] rounded-lg border border-red-500 bg-[var(--color-surface)] p-4 text-sm shadow-2xl"
    >
      <div className="mb-2 flex items-start justify-between gap-3">
        <div>
          <div className="font-semibold text-red-400">
            {source === "heap"
              ? "JS heap is rising quickly"
              : "System RAM is rising quickly"}
          </div>
          <div className="mt-1 text-xs text-[var(--color-textMuted)]">
            Window: {resolvedWindowLabel}
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss memory warning"
          className="sor-btn sor-btn-ghost min-h-0 px-2 py-1"
          onClick={() => setGrowthAlert(null)}
        >
          ×
        </button>
      </div>
      <div className="space-y-1 font-mono text-xs">
        {stats.limitMb > 0 && (
          <div>
            JS heap: {stats.usedMb} MB / {stats.limitMb} MB
          </div>
        )}
        {stats.system && (
          <div>
            System RAM: {stats.system.usedPct}% ({stats.system.usedGb} GB /{" "}
            {stats.system.totalGb} GB)
          </div>
        )}
      </div>
      <p className="mt-2 text-xs text-[var(--color-textMuted)]">
        Reloading this window may interrupt its connections.
      </p>
      <button
        type="button"
        className="sor-btn sor-btn-primary mt-3 px-3 py-1.5 text-xs"
        onClick={() => window.location.reload()}
      >
        Reload window
      </button>
    </aside>
  );
};
