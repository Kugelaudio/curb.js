import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CompiledContext, ToolDefinition } from "../types.js";
import type { SkillNode } from "./context-tree.js";
import { SkillPageView } from "./skill-page.js";

const definition: ToolDefinition = {
  id: "page:file_claim",
  name: "file_claim",
  description: "Files a claim.",
  scope: "page",
  skillPath: "/portal/claim",
  inputSchema: { type: "object", properties: {} },
};

const page: CompiledContext = {
  path: "/portal/claim",
  title: "Priority claim",
  loadedSkills: [],
  instructions: [],
  content: [],
  errors: [],
  toolErrors: {},
  links: [],
  blocks: [],
  tools: [definition],
  diagnostics: [],
};

const skill = (path: string, label: string, more: Partial<SkillNode> = {}): SkillNode => ({
  path,
  label,
  interactive: true,
  state: null,
  reachable: false,
  locks: [],
  tools: [],
  children: [],
  ...more,
});

const verify = { name: "verify_email", description: "Checks the email.", skillPath: "/portal", isNew: false };
const claim = skill("/portal/claim", "Priority claim", {
  locks: [{ sentence: "Unlocks with verify_email.", from: "/portal", unlockedBy: ["verify_email"] }],
  tools: [
    { name: "file_claim", skillPath: "/portal/claim", isNew: false },
    { name: "attach_photo", description: "Adds a photo.", skillPath: "/portal/claim", isNew: false },
  ],
});
const portal = skill("/portal", "Member portal", { reachable: true, tools: [verify], children: [claim] });

const view = (trail: SkillNode[], context: CompiledContext = page) => (
  <SkillPageView
    trail={trail}
    page={context}
    blueprint={null}
    newToolNames={new Set()}
    untryable={new Set()}
    unlockTools={trail.at(-1) === claim ? [{ tool: verify, from: portal }] : []}
    blockApi={{ toolErrors: {}, onToolSubmit: async () => {} }}
    canUndo={false}
    onUndo={() => {}}
    onTry={() => {}}
    onTryTreeTool={() => {}}
    onOpenSkill={() => {}}
    onBack={() => {}}
  />
);

const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("a skill's page", () => {
  it("gives the parts that change with the skill keys of their own, so no old header stays behind", () => {
    const article = SkillPageView(view([portal, claim]).props) as ReactElement<{ children: (ReactElement | null)[] }>;
    const keys = article.props.children.flatMap((child) => (child?.key ? [child.key] : []));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("says what a locked skill waits for before the skill around it is open", () => {
    const html = renderToStaticMarkup(view([portal, claim]));
    const text = words(html);
    expect(text).toContain("Locked . Unlocks with verify_email.");
    expect(text).toContain("Sits inside Member portal, which is not open yet.");
    expect(text).toContain("What the agent can do to unlock it This tool is in Member portal. verify_email");
    // Only the tool that unlocks it can be tried.
    expect(text.match(/\bTry\b/g)).toHaveLength(1);
    expect(text).toContain("Tools it will get file_claim Files a claim. Unlocks with this skill.");
    expect(text).toContain("attach_photo Adds a photo. Unlocks with this skill.");
  });

  it("no longer mentions the skill around it once that is open", () => {
    const text = words(renderToStaticMarkup(view([{ ...portal, state: "read" }, { ...claim, state: "locked" }])));
    expect(text).toContain("Locked");
    expect(text).not.toContain("Sits inside");
  });

  it("locks only the tools of an open skill that wait, and lets the others be tried", () => {
    const lock = { sentence: "Unlocks with verify_email.", from: "/portal", unlockedBy: ["verify_email"] };
    const open = { ...portal, state: "in-use" as const, tools: [verify, { ...verify, name: "change_address", lock }] };
    const text = words(renderToStaticMarkup(view([open], { ...page, path: "/portal", tools: [] })));
    expect(text).toContain("verify_email Checks the email. Try");
    expect(text).toContain("change_address Checks the email. Unlocks with verify_email. Locked");
  });
});
