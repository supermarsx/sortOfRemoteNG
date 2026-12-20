import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const title = "sortOfRemoteNG Dev - CEF runtime error";
const windowsPopup = `
$shell = New-Object -ComObject WScript.Shell
$buttons = if ($env:SORNG_CEF_POPUP_REPAIR -eq '1') { 260 } else { 0 }
$shell.Popup($env:SORNG_CEF_POPUP_MESSAGE, 180, '${title}', (4096 + 16 + $buttons))
`;
const macAlert = `
on run argv
  if item 2 of argv is "1" then
    set answer to display alert "${title}" message (item 1 of argv) as critical buttons {"Cancel", "Repair"} default button "Cancel" giving up after 180
    return button returned of answer
  end if
  display alert "${title}" message (item 1 of argv) as critical giving up after 180
end run
`;

export async function showDevCefDialog(message, { repair = false, env }) {
  if (env.CI || env.SORNG_CEF_DEV_DIALOG === "0") return false;
  const flag = repair ? "1" : "0";
  const settings = { env, windowsHide: true, timeout: 185_000 };
  try {
    if (process.platform === "win32") {
      const { stdout } = await exec(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", windowsPopup],
        {
          ...settings,
          env: {
            ...env,
            SORNG_CEF_POPUP_MESSAGE: message,
            SORNG_CEF_POPUP_REPAIR: flag,
          },
        },
      );
      return repair && stdout.trim() === "6";
    }
    if (process.platform === "darwin") {
      const { stdout } = await exec(
        "/usr/bin/osascript",
        ["-e", macAlert, message, flag],
        settings,
      );
      return repair && stdout.trim() === "Repair";
    }
    if (env.DISPLAY || env.WAYLAND_DISPLAY) {
      const text = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
      try {
        await exec(
          "zenity",
          [
            repair ? "--question" : "--error",
            `--title=${title}`,
            `--text=${text}`,
            ...(repair ? ["--ok-label=Repair", "--default-cancel"] : []),
          ],
          settings,
        );
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        await exec(
          "kdialog",
          [
            "--title",
            title,
            ...(repair
              ? ["--yesno", message, "--yes-label", "Repair"]
              : ["--error", message]),
          ],
          settings,
        );
      }
      return repair;
    }
  } catch (error) {
    if (error.code !== 1)
      console.error(
        `[browser-app-build] Native CEF dialog unavailable (${error.code ?? error.signal ?? "unknown error"}).`,
      );
  }
  return false;
}
