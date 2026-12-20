import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useTabPreloaders } from "../../src/hooks/app/useTabPreloaders";
import { getPreloadScheduler } from "../../src/utils/perf/preloadScheduler";
import { setLockState } from "../../src/utils/perf/safety";

const mocks = vi.hoisted(() => ({
  scope: { databaseId: "first", generation: 1 },
  documents: vi.fn(),
  vault: vi.fn(),
}));
vi.mock("../../src/contexts/useConnections", () => ({
  useConnections: () => ({
    documents: { scope: mocks.scope },
    credentialVault: { scope: mocks.scope },
  }),
}));
vi.mock("../../src/hooks/documents/useAppDocumentsStore", () => ({
  useAppDocumentsStore: () => undefined,
}));
vi.mock("../../src/hooks/documents/documentsCache", () => ({
  preloadDocuments: mocks.documents,
}));
vi.mock("../../src/hooks/security/credentialVaultCache", () => ({
  preloadCredentialVault: mocks.vault,
}));
vi.mock("../../src/utils/tauri/invoke", () => ({
  getInvoke: async () => null,
}));

afterEach(() => {
  getPreloadScheduler().cancelAll();
  setLockState("unknown");
  vi.useRealTimers();
});

it("waits for startup to settle, replaces stale owners and cancels pending reads on lock", async () => {
  vi.useFakeTimers();
  setLockState("unlocked");
  const { rerender, unmount } = renderHook(() => useTabPreloaders(true));
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  await tick(2000);
  mocks.scope = { databaseId: "next", generation: 2 };
  rerender();
  await tick(2500);
  expect(mocks.documents).not.toHaveBeenCalled();
  expect(mocks.vault).not.toHaveBeenCalled();
  await tick(1000);
  expect(mocks.vault).toHaveBeenCalledExactlyOnceWith({ scope: mocks.scope });
  expect(mocks.documents).toHaveBeenCalledWith({ scope: mocks.scope });
  mocks.scope = { databaseId: "last", generation: 3 };
  rerender();
  await tick(3000);
  setLockState("locked");
  await tick(500);
  expect(mocks.vault).toHaveBeenCalledOnce();
  unmount();
});
