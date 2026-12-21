import { rename } from "node:fs/promises";

/** Error codes Windows gives a rename onto a file another process or build has open. */
const WINDOWS_SHARING_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * `rename` that replaces `to`. On Windows, replacing a file fails with EPERM, EACCES or EBUSY
 * while another handle (a concurrent build's own rename or import, an antivirus scan) holds it,
 * and succeeds once that handle closes; retry for about three seconds, as graceful-fs does.
 */
export async function renameReplacing(
  from: string,
  to: string,
  platform: NodeJS.Platform = process.platform,
  renameFile: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFile(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== "win32" || !code || !WINDOWS_SHARING_ERRORS.has(code) || attempt >= 20) throw error;
      await new Promise((done) => setTimeout(done, Math.min(10 * 2 ** attempt, 200)));
    }
  }
}
