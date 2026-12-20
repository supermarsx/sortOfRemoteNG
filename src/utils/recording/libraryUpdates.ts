import { APP_DATA_STORE_CHANGED_EVENT } from "../storage/appDataJsonStore";

// Send only invalidation hints. No database IDs, script text, or credentials.
const sharedStores = new Set([
  "recording.managed-scripts",
  "recording.terminal-macros",
  "recording.web-automation.v1",
]);

export function watchLibraryUpdates(onDatabaseChange: () => void) {
  let channel: BroadcastChannel;
  try {
    channel = new window.BroadcastChannel("sorng-library-updates-v1");
  } catch {
    return;
  }
  const publish = (key: string) => {
    try {
      channel.postMessage(key);
    } catch {
      // A closing window must never turn a committed save into a failed save.
    }
  };
  const changed = (event: Event) => {
    const { key, remote } = (event as CustomEvent).detail ?? {};
    if (!remote && sharedStores.has(key)) publish(key);
  };
  channel.onmessage = ({ data }) => {
    if (data === "database") onDatabaseChange();
    else if (sharedStores.has(data))
      window.dispatchEvent(
        new CustomEvent(APP_DATA_STORE_CHANGED_EVENT, {
          detail: { key: data, remote: true },
        }),
      );
  };
  window.addEventListener(APP_DATA_STORE_CHANGED_EVENT, changed);
  return {
    databaseSaved: () => publish("database"),
    close() {
      window.removeEventListener(APP_DATA_STORE_CHANGED_EVENT, changed);
      channel.close();
    },
  };
}
