import { expect, it, vi } from "vitest";
import { watchLibraryUpdates } from "../../src/utils/recording/libraryUpdates";
import { APP_DATA_STORE_CHANGED_EVENT } from "../../src/utils/storage/appDataJsonStore";

it("relays library invalidations once, without data or identifiers", () => {
  const postMessage = vi.fn();
  const close = vi.fn();
  const channel = {
    postMessage,
    close,
    onmessage: (_: { data: unknown }) => {},
  };
  const database = vi.fn();
  const received = vi.fn();
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      constructor() {
        return channel;
      }
    },
  );
  const updates = watchLibraryUpdates(database);
  try {
    const key = "recording.managed-scripts";
    window.dispatchEvent(
      new CustomEvent(APP_DATA_STORE_CHANGED_EVENT, {
        detail: { key, text: "private" },
      }),
    );
    updates?.databaseSaved();
    expect(postMessage.mock.calls).toEqual([[key], ["database"]]);
    window.addEventListener(APP_DATA_STORE_CHANGED_EVENT, received);
    channel.onmessage({ data: key });
    channel.onmessage({ data: "database" });
    channel.onmessage({ data: "unrelated" });
    expect(database).toHaveBeenCalledOnce();
    expect(received).toHaveBeenCalledOnce();
    expect(received.mock.calls[0][0].detail).toEqual({ key, remote: true });
    expect(postMessage).toHaveBeenCalledTimes(2);
  } finally {
    updates?.close();
    window.removeEventListener(APP_DATA_STORE_CHANGED_EVENT, received);
    vi.unstubAllGlobals();
  }
  expect(close).toHaveBeenCalledOnce();
});
