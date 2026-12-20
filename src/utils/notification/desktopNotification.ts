let permissionRequest: Promise<NotificationPermission> | undefined;

export async function showDesktopNotification(
  title: string,
  options: NotificationOptions,
): Promise<boolean> {
  const DesktopNotification = globalThis.Notification;
  if (!DesktopNotification) return false;

  try {
    let permission = DesktopNotification.permission;
    if (permission === "default") {
      permissionRequest ??= DesktopNotification.requestPermission().finally(
        () => {
          permissionRequest = undefined;
        },
      );
      permission = await permissionRequest;
    }
    if (permission !== "granted") return false;
    new DesktopNotification(title, options);
    return true;
  } catch {
    return false;
  }
}
