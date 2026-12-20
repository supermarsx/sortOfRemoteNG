import { useEffect, useRef } from "react";
import { useConnections } from "../../contexts/useConnections";
import { useAppDocumentsStore } from "../documents/useAppDocumentsStore";
import { preloadDocuments } from "../documents/documentsCache";
import { preloadCredentialVault } from "../security/credentialVaultCache";
import {
  ensurePreloadLockListener,
  registerTabPreloader,
  preloadTab,
} from "../../utils/preload/tabPreload";
import { clearAllPreloadCaches } from "../../utils/preload/memoryCache";
import { registerCache } from "../../utils/perf/safety";
import { schedulePreload } from "../../utils/perf/preloadScheduler";

/**
 * Registers the Documents and Credential Vault warmers, then warms them once
 * the app is idle. Hover/focus on their toolbar entries calls the same
 * preloaders through `tabIntentHandlers`.
 *
 * Preloading never unlocks or prompts: both read paths refuse anything that is
 * not already unlocked and verified, and a refusal is swallowed. Caches are
 * dropped on lock (see `ensurePreloadLockListener`).
 */
export function useTabPreloaders(enabled = true): void {
  const { documents, credentialVault } = useConnections();
  const appStore = useAppDocumentsStore();
  const latest = useRef({ documents, credentialVault, appStore });
  latest.current = { documents, credentialVault, appStore };

  useEffect(() => {
    if (!enabled) return;
    ensurePreloadLockListener();
    // Let the perf core's synchronous lock/database-switch flush also drop the
    // document/vault preload caches (and show them in the metrics report).
    const offPerfCache = registerCache("preload", {
      clear: clearAllPreloadCaches,
    });
    // Code warms separately through the sequential startup plan. A data
    // refresh must never import both workspaces or trigger a dev compile.
    const offDocuments = registerTabPreloader("documents", async () => {
      await Promise.all([
        preloadDocuments(latest.current.documents),
        preloadDocuments(latest.current.appStore),
      ]);
    });
    const offVault = registerTabPreloader("credentialVault", async () => {
      const api = latest.current.credentialVault;
      if (api) await preloadCredentialVault(api);
    });
    return () => {
      offDocuments();
      offVault();
      offPerfCache();
    };
  }, [enabled]);

  // Re-warm when the owner changes (database opened/unlocked, app unlocked).
  const vaultKey = credentialVault?.scope
    ? `${credentialVault.scope.databaseId}:${credentialVault.scope.generation}`
    : "";
  const documentsKey = documents?.scope
    ? `${documents.scope.databaseId}:${documents.scope.generation}`
    : "";
  const appKey = appStore?.scope ? "app" : "";
  useEffect(() => {
    if (!enabled || (!vaultKey && !documentsKey && !appKey)) return;
    // A requestIdleCallback timeout is a deadline, not a startup delay.
    // Coalesce initial scope changes and cancel obsolete work on lock/switch.
    let cancel: (() => void) | undefined;
    const timer = setTimeout(() => {
      cancel = schedulePreload({
        id: "workspace-data",
        priority: 3,
        requires: "unlocked",
        run: () => {
          if (documentsKey || appKey) preloadTab("documents", true);
          if (vaultKey) preloadTab("credentialVault", true);
        },
      });
    }, 3000);
    return () => {
      clearTimeout(timer);
      cancel?.();
    };
  }, [enabled, vaultKey, documentsKey, appKey]);
}
