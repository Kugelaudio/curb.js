import { readFile, rename as fsRename, rm, writeFile } from "node:fs/promises";

let atomicWriteCounter = 0;

/** Windows refuses to rename onto a file another handle has open; the handle closes soon. */
const LOCKED_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RETRY_DELAYS_MS = [10, 25, 50, 100, 200, 400];

/**
 * Write a generated build file atomically (temp file + rename in the same directory) so
 * concurrent `runCurbBuild` calls against one project never observe a half-written file.
 *
 * On Windows a rename onto a file that another build is reading fails with EPERM, EACCES or
 * EBUSY until that reader closes it, so a locked rename is retried briefly. If it stays
 * locked and the file already holds exactly these bytes (two builds of one project write the
 * same generated code), the write has already happened and the temp file is dropped.
 */
export async function writeFileAtomic(
  path: string,
  content: string,
  rename: (from: string, to: string) => Promise<void> = fsRename,
  retryDelaysMs: readonly number[] = RETRY_DELAYS_MS,
): Promise<void> {
  const tmp = `${path}.${process.pid}.${++atomicWriteCounter}.tmp`;
  await writeFile(tmp, content, "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !LOCKED_CODES.has(code)) {
        await rm(tmp, { force: true });
        throw error;
      }
      if (attempt < retryDelaysMs.length) {
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
        continue;
      }
      const current = await readFile(path, "utf8").catch(() => undefined);
      await rm(tmp, { force: true });
      if (current === content) return;
      throw error;
    }
  }
}
