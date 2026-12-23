import { describe, expect, it, vi } from "vitest";
import { reportCliException } from "./exception-report.js";

describe("optional CLI exception reporting", () => {
  it("leaves reporting disabled unless a key is configured and capture is enabled", async () => {
    const send = vi.fn<typeof fetch>();
    await reportCliException(new Error("synthetic"), "check", {}, send);
    await reportCliException(new Error("synthetic"), "check", {
      CURB_POSTHOG_KEY: "synthetic",
      CURB_POSTHOG_CAPTURE_EXCEPTIONS: "off",
    }, send);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the bundled frame and omits the raw message, arguments and local paths", async () => {
    const error = new TypeError("person@example.test +49 30 12345678 sk-kug-example");
    error.stack += "\n    at handler (/home/person/node_modules/curb.js/dist/cli.js:13:14)";
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await reportCliException(error, "deploy", { CURB_POSTHOG_KEY: "synthetic" }, send);
    const [url, request] = send.mock.calls[0]!;
    expect(String(url)).toBe("https://eu.i.posthog.com/i/v0/e/");
    expect(request?.body).not.toMatch(/person@example|12345678|sk-kug-example|\/home\//);
    expect(JSON.parse(String(request?.body))).toMatchObject({
      event: "$exception",
      properties: {
        $process_person_profile: false,
        $exception_list: [{
          type: "TypeError",
          stacktrace: { frames: [{ platform: "node:javascript", function: "?", filename: "cli.js", lineno: 13, colno: 14 }] },
        }],
      },
    });
  });

  it("keeps the frames in the published package's shared chunks, and no project frame", async () => {
    const error = new Error("synthetic");
    error.stack = [
      "Error: synthetic",
      "    at listVoices (file:///home/person/app/node_modules/curb.js/dist/chunk-BV6ESPOE.js:48:22)",
      "    at loadAgent (file:///home/person/app/src/agent/chunk-SECRET.js:1:2)",
      "    at async file:///home/person/app/node_modules/curb.js/dist/cli.js:458:3",
    ].join("\n");
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    await reportCliException(error, "voices", { CURB_POSTHOG_KEY: "synthetic" }, send);
    const [exception] = JSON.parse(String(send.mock.calls[0]![1]?.body)).properties.$exception_list;
    expect(exception.stacktrace.frames.map((frame: { filename: string }) => frame.filename))
      .toEqual(["cli.js", "chunk-BV6ESPOE.js"]);
  });

  it("keeps transport failures out of the CLI error path", async () => {
    const send = vi.fn<typeof fetch>().mockRejectedValue(new Error("unreachable"));
    await expect(reportCliException(new Error("synthetic"), "check", {
      CURB_POSTHOG_KEY: "synthetic",
    }, send)).resolves.toBeUndefined();
  });
});
