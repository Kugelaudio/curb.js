import { describe, expect, it } from "vitest";
import { browserCommand } from "./open-browser.js";

describe("browserCommand", () => {
  const signIn =
    "https://www.kugelaudio.com/cli/login?port=53123&state=s_t-1&code_challenge=abcDEF_-123&device_name=DESKTOP-1&project_key=1";

  it("hands the whole URL to Windows as one argument, with no cmd to cut it at the first &", () => {
    const [command, args] = browserCommand(signIn, "win32");

    expect(command).toBe("rundll32");
    expect(args).toEqual(["url.dll,FileProtocolHandler", signIn]);
    expect(command).not.toMatch(/cmd/i);
  });

  it.each([
    ["darwin", "open"],
    ["linux", "xdg-open"],
  ] as const)("opens the URL as one argument on %s with %s", (platform, opener) => {
    expect(browserCommand(signIn, platform)).toEqual([opener, [signIn]]);
  });
});
