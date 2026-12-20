import { spawn } from "node:child_process";

/**
 * The program and arguments that open `url` in the default browser on `platform`, the URL
 * always one argument passed as is. On Windows that rules out `cmd /c start "" <url>`: cmd
 * parses the line again and ends the command at the first `&`, so the browser got
 * `/cli/login?port=NNNN` without its `state`, `code_challenge` or `project_key`. `rundll32
 * url.dll,FileProtocolHandler` hands the URL to the default browser with no shell between.
 */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

/** Open `url` in the default browser — pure convenience, never load-bearing:
 * every caller also prints the URL. */
export function openBrowser(url: string): void {
  const [command, args] = browserCommand(url);
  try {
    spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true })
      .on("error", () => {
        // KEEP-JUSTIFIED: no opener available (headless box) — the caller
        // already printed the URL; failing the command over this would be worse.
      })
      .unref();
  } catch {
    // KEEP-JUSTIFIED: same as above — opening a browser is best-effort.
  }
}
