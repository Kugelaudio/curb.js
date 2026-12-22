import { describe, expect, it } from "vitest";
import { diagnoseAlwaysThinks } from "./always-thinks-diagnostics.js";
import { AUTHORING_DIAGNOSTIC_CODES } from "./authoring.js";
import { anthropic, openai } from "./providers.js";
import type { SemanticNode } from "./types.js";

const node = (type: string, props: Record<string, unknown>, children: SemanticNode[] = []) =>
  ({ type, props, children }) as unknown as SemanticNode;
const diagnose = (agent: Record<string, unknown>, skill: Record<string, unknown> = {}) =>
  diagnoseAlwaysThinks({
    agentId: "a",
    tree: node("agent-site", agent, [node("agent-skill", { to: "/a", ...skill })]),
    skillPaths: ["/a"],
  });

describe("always-thinking model diagnostics", () => {
  it.each(["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "claude-fable-5", "claude-fable-5-2"])(
    "warns once about %s on the agent",
    (model) => {
      const found = diagnose({ llm: anthropic(model) });
      expect(found).toEqual([
        expect.objectContaining({ code: AUTHORING_DIAGNOSTIC_CODES.modelAlwaysThinks, severity: "warning" }),
      ]);
      expect(found[0]?.message).toContain(model);
    },
  );

  it("names the skill that switches to one", () => {
    const found = diagnose({ llm: anthropic("claude-haiku-5-5") }, { llm: anthropic("claude-opus-5-6") });
    expect(found).toHaveLength(1);
    expect(found[0]?.location).toMatchObject({ skillPath: "/a" });
  });

  it.each(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5", "claude-opus-4-8"])(
    "stays quiet for %s, which can turn thinking off",
    (model) => expect(diagnose({ llm: anthropic(model) })).toEqual([]),
  );

  it("stays quiet when no Claude model answers", () => {
    expect(diagnose({ llm: openai("gpt-5.5") })).toEqual([]);
    expect(diagnose({ s2s: openai.live(), llm: anthropic("claude-opus-5-6") })).toEqual([]);
  });
});
