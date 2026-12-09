import { describe, expect, it, vi } from "vitest";
import { createSdkWarningLogger, quietSdkWarnings } from "./sdk-warnings.js";

const currentWarningLogger = () => Reflect.get(globalThis, "AI_SDK_LOG_WARNINGS");

describe("createSdkWarningLogger", () => {
  it("drops the framework's own thinking option and prints any other warning once", () => {
    const lines: string[] = [];
    const log = createSdkWarningLogger((line) => lines.push(line));
    const call = {
      provider: "anthropic.messages",
      model: "claude-sonnet-5-5",
      warnings: [
        {
          type: "unsupported",
          feature: "providerOptions.anthropic.thinking",
          details: "thinking cannot be disabled for claude-sonnet-5-5. Using 'between_tools' thinking, the lowest thinking setting, instead.",
        },
        { type: "unsupported", feature: "temperature", details: "Remove it." },
      ],
    };
    log(call);
    log(call);
    log({ ...call, warnings: [{ type: "other", message: "Something else." }] });

    expect(lines).toEqual([
      'AI SDK Warning (anthropic.messages / claude-sonnet-5-5): The feature "temperature" is not supported. Remove it.',
      "AI SDK Warning (anthropic.messages / claude-sonnet-5-5): Something else.",
    ]);
  });
});

describe("quietSdkWarnings", () => {
  it("installs the logger once and leaves a project's own setting alone", () => {
    vi.stubGlobal("AI_SDK_LOG_WARNINGS", undefined);
    quietSdkWarnings();
    const installed = currentWarningLogger();
    expect(typeof installed).toBe("function");
    quietSdkWarnings();
    expect(currentWarningLogger()).toBe(installed);

    vi.stubGlobal("AI_SDK_LOG_WARNINGS", false);
    quietSdkWarnings();
    expect(currentWarningLogger()).toBe(false);
  });
});
