import { execFile } from "child_process";

/**
 * Best-effort desktop notification for unattended runs.
 *
 * The server runs under launchd, so a silently expired Kite session or a hung
 * scan would otherwise only appear in a log nobody is watching. AppleScript is
 * invoked with argv (not string interpolation) so token/user text can never be
 * interpreted as script code.
 */
export function notify(title: string, message: string): void {
  if (process.env.SWINGBRO_NOTIFY === "off") return;

  if (process.platform !== "darwin") {
    console.log(`[notify] ${title}: ${message}`);
    return;
  }

  execFile(
    "osascript",
    [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 1 of argv) with title (item 2 of argv)",
      "-e",
      "end run",
      message,
      title,
    ],
    { timeout: 5000 },
    (err) => {
      if (err) console.error(`Desktop notification failed: ${err.message}`);
    }
  );
}
