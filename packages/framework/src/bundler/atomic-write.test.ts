import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileAtomic } from "./atomic-write.js";

const dirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "atomic-write-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lockedError(code = "EPERM"): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
}

const FAST_RETRY_DELAYS_MS = [1, 1, 1, 1, 1, 1];

describe("writeFileAtomic", () => {
  it("retries a rename Windows refuses while another build holds the file open", async () => {
    const dir = freshDir();
    const path = join(dir, "agent-registry.mjs");
    writeFileSync(path, "old");
    let refusals = 2;
    await writeFileAtomic(
      path,
      "new",
      async (from, to) => {
        if (refusals-- > 0) throw lockedError("EBUSY");
        await rename(from, to);
      },
      FAST_RETRY_DELAYS_MS,
    );
    expect(readFileSync(path, "utf8")).toBe("new");
    expect(readdirSync(dir)).toEqual(["agent-registry.mjs"]);
  });

  it("accepts a file that stays locked when it already holds the same bytes", async () => {
    const dir = freshDir();
    const path = join(dir, "agent-registry.mjs");
    writeFileSync(path, "same");
    await writeFileAtomic(
      path,
      "same",
      async () => {
        throw lockedError();
      },
      FAST_RETRY_DELAYS_MS,
    );
    expect(readFileSync(path, "utf8")).toBe("same");
    expect(readdirSync(dir)).toEqual(["agent-registry.mjs"]);
  });

  it("fails when the file stays locked and holds different bytes", async () => {
    const dir = freshDir();
    const path = join(dir, "agent-registry.mjs");
    writeFileSync(path, "other");
    await expect(
      writeFileAtomic(
        path,
        "mine",
        async () => {
          throw lockedError();
        },
        FAST_RETRY_DELAYS_MS,
      ),
    ).rejects.toMatchObject({ code: "EPERM" });
    expect(readdirSync(dir)).toEqual(["agent-registry.mjs"]);
  });

  it("does not retry other errors", async () => {
    const dir = freshDir();
    const path = join(dir, "agent-registry.mjs");
    let calls = 0;
    await expect(
      writeFileAtomic(path, "x", async () => {
        calls++;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(calls).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
  });
});
