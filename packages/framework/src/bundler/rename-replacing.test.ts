import { describe, expect, it } from "vitest";
import { renameReplacing } from "./rename-replacing.js";

function failing(code: string, times: number) {
  const calls: Array<[string, string]> = [];
  const renameFile = async (from: string, to: string) => {
    calls.push([from, to]);
    if (calls.length <= times) throw Object.assign(new Error(`${code}: rename`), { code });
  };
  return { calls, renameFile };
}

describe("renameReplacing", () => {
  it("retries a rename Windows refuses while the target is open, until it goes through", async () => {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      const { calls, renameFile } = failing(code, 3);
      await renameReplacing("a.tmp", "a", "win32", renameFile);
      expect(calls).toHaveLength(4);
      expect(calls.at(-1)).toEqual(["a.tmp", "a"]);
    }
  });

  it("gives up with the last error when the target stays locked", async () => {
    const { calls, renameFile } = failing("EPERM", Infinity);
    await expect(renameReplacing("a.tmp", "a", "win32", renameFile)).rejects.toMatchObject({ code: "EPERM" });
    expect(calls).toHaveLength(21);
  }, 10_000);

  it("does not retry on other platforms or for other errors", async () => {
    const posix = failing("EPERM", 1);
    await expect(renameReplacing("a.tmp", "a", "linux", posix.renameFile)).rejects.toMatchObject({ code: "EPERM" });
    expect(posix.calls).toHaveLength(1);
    const missing = failing("ENOENT", 1);
    await expect(renameReplacing("a.tmp", "a", "win32", missing.renameFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(missing.calls).toHaveLength(1);
  });
});
