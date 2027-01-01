import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ProcedurePayload } from "../blocks/procedure/definition.js";
import { ProcedureBlockPreview } from "../blocks/procedure/preview.js";
import type { SkillNode, TreeTool } from "./context-tree.js";
import { ContextTreeView } from "./context-tree-view.js";

function tool(name: string): TreeTool {
  return { name, description: `Does ${name}.`, isNew: false };
}

function skill(path: string, label: string, more: Partial<SkillNode> = {}): SkillNode {
  return { path, label, interactive: true, state: null, reachable: true, locks: [], tools: [], children: [], ...more };
}

function tree(skills: SkillNode[]): string {
  return renderToStaticMarkup(
    <ContextTreeView
      instructions={{ firstSentence: "You are Nora.", size: "4 sections", isNew: false, empty: false }}
      tools={[]}
      blocks={[]}
      blockApi={{ toolErrors: {}, canTry: () => true, onTry: () => {} }}
      mcp={[]}
      skills={skills}
      builtIn={[]}
      onOpenInstructions={() => {}}
      onOpenSkill={() => {}}
      onTry={() => {}}
      onMcpConnect={() => {}}
      onMcpDisconnect={() => {}}
      onMcpRemove={() => {}}
    />,
  );
}

type Rendered = { attributes: string; inner: string };

/** Every button in document order; a button inside another one fails the test. */
function buttonsIn(html: string): Rendered[] {
  return [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attributes, inner]) => {
    expect(inner).not.toContain("<button");
    return { attributes, inner };
  });
}

function attributeOf(button: Rendered, name: string): string | undefined {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(button.attributes)?.[1];
}

/** The text of the element with this id, its tags stripped; fails when no element has it. */
function textById(html: string, id: string): string {
  const at = html.indexOf(` id="${id}"`);
  expect(at, `an element with id="${id}"`).toBeGreaterThan(-1);
  const rest = html.slice(html.lastIndexOf("<", at));
  const tag = /^<(\w+)/.exec(rest)![1];
  let depth = 0;
  for (const match of rest.matchAll(new RegExp(`<(/?)${tag}\\b[^>]*>`, "g"))) {
    depth += match[1] ? -1 : 1;
    if (depth === 0) return rest.slice(0, match.index).replace(/<[^>]+>/g, "");
  }
  throw new Error(`<${tag} id="${id}"> is never closed`);
}

/** A button's accessible name and description, the way a browser reads them off the markup. */
function accessible(html: string, button: Rendered): { name: string; description?: string } {
  const labelledBy = attributeOf(button, "aria-labelledby");
  const describedBy = attributeOf(button, "aria-describedby");
  return {
    name: labelledBy ? textById(html, labelledBy) : (attributeOf(button, "aria-label") ?? button.inner.replace(/<[^>]+>/g, "")),
    description: describedBy?.split(" ").map((id) => textById(html, id)).join(" | "),
  };
}

function openButton(html: string, label: string): Rendered {
  const button = buttonsIn(html).find((candidate) => accessible(html, candidate).name === label);
  expect(button, `a button named "${label}"`).toBeDefined();
  return button!;
}

/** The svg a button ends with. */
function trailingIcon(button: Rendered): string | undefined {
  return /<svg\b(?:(?!<svg\b)[\s\S])*<\/svg>$/.exec(button.inner)?.[0];
}

const claims = skill("/schaden", "Schaden melden", {
  description: "Einstieg in die Schadenmeldung, verzweigt in die passende Sparte.",
  children: [
    skill("/schaden/kfz", "Kfz", { description: "Unfall und Glasbruch am Fahrzeug.", tools: [tool("kfz_schaden_aufnehmen")] }),
    skill("/schaden/sach", "Hausrat", { tools: [tool("sachschaden_aufnehmen")] }),
  ],
});

describe("a skill card in the context tree", () => {
  it("opens the skill from one button named by the skill and described by its description", () => {
    const html = tree([claims]);
    const card = openButton(html, "Schaden melden");

    expect(attributeOf(card, "aria-haspopup")).toBeUndefined();
    expect(attributeOf(card, "class")).toContain("focus-visible:ring-3");
    expect(accessible(html, card).description).toBe("Einstieg in die Schadenmeldung, verzweigt in die passende Sparte.");
    expect(trailingIcon(openButton(html, "2 skills inside Schaden melden"))).toContain("lucide-chevron-right");
  });

  it("says how many skills are inside and lists only those that matter now", () => {
    expect(tree([claims])).not.toContain("Hausrat");

    const [kfz, sach] = claims.children;
    const html = tree([{ ...claims, state: "read", children: [{ ...kfz, state: "unlocked" }, sach] }]);
    expect(accessible(html, openButton(html, "Kfz")).description).toBe("Just unlocked");
    expect(html).toContain("Try kfz_schaden_aufnehmen");
    expect(html).not.toContain("Hausrat");
    expect(openButton(html, "2 skills inside Schaden melden")).toBeDefined();
  });

  it("nests to any depth, along the way to the skill in use", () => {
    const deep = skill("/a/b/c", "Deep", { state: "in-use" });
    const html = tree([skill("/a", "Top", { children: [skill("/a/b", "Middle", { children: [deep] })] })]);
    expect(openButton(html, "Middle")).toBeDefined();
    expect(accessible(html, openButton(html, "Deep")).description).toBe("In use");
  });

  it("shows a skill's tools as buttons without opening anything first", () => {
    const html = tree([skill("/kfz", "Kfz", { tools: [tool("kfz_schaden_aufnehmen")] })]);

    expect(html).toContain('aria-label="Tools of Kfz"');
    expect(attributeOf(openButton(html, "Try kfz_schaden_aufnehmen"), "aria-haspopup")).toBe("dialog");
    expect(buttonsIn(html).filter((button) => attributeOf(button, "aria-expanded"))).toEqual([]);
  });

  it("folds a long list of tools, never a single one and never a new one", () => {
    const named = (count: number) => Array.from({ length: count }, (_, index) => tool(`tool_${index}`));

    expect(tree([skill("/a", "A", { tools: named(7) })])).toContain("Try tool_6");
    const long = named(10);
    long[9] = { ...long[9], isNew: true };
    const html = tree([skill("/a", "A", { tools: long })]);
    expect(html).not.toContain("Try tool_6");
    expect(html).toContain("Try tool_9, new");
    expect(openButton(html, "3 more")).toBeDefined();
  });

  it("says where a skill stands, and for a locked one what it waits for", () => {
    const html = tree([
      skill("/live", "Live", { state: "in-use" }),
      skill("/read", "Earlier", { state: "read" }),
      skill("/locked", "Later", {
        state: "locked",
        locks: [{ sentence: "Unlocks with verify_member.", from: "/live", unlockedBy: ["verify_member"] }],
        tools: [tool("pay_out")],
      }),
    ]);

    expect(accessible(html, openButton(html, "Live")).description).toBe("In use");
    expect(accessible(html, openButton(html, "Earlier")).description).toBe("Read earlier");
    expect(accessible(html, openButton(html, "Later")).description).toBe("Locked. Unlocks with verify_member.");
    expect(html).not.toContain("pay_out");
  });

  it("marks a tool that waits for something, opened skill or not, and no other", () => {
    const lock = { sentence: "Unlocks with verify_member.", from: "/a", unlockedBy: ["verify_member"] };
    for (const state of [null, "in-use"] as const) {
      const html = tree([skill("/a", "A", { state, tools: [{ ...tool("pay_out"), skillPath: "/a", lock }, tool("used_up")] })]);
      const locked = openButton(html, "pay_out, locked. Unlocks with verify_member.");
      expect(locked.inner).toContain("lucide-lock");
      // It opens the skill's page, not a form.
      expect(attributeOf(locked, "aria-haspopup")).toBeUndefined();
      expect(openButton(html, "Try used_up").inner).not.toContain("lucide-lock");
    }
  });
});

describe("a procedure on the agent", () => {
  const payload: ProcedurePayload = {
    title: "Caller intake",
    advanceToolName: "complete_caller_intake_stage",
    steps: [
      { order: 1, title: "Greet the caller", status: "current", text: "Ask how you can help." },
      { order: 2, title: "Confirm the request", status: "locked", text: "" },
    ],
  };
  const api = { toolErrors: {}, canTry: () => true, onTry: () => {} };

  it("offers Next step only where a test run shows its result, not in the live overview", () => {
    const live = renderToStaticMarkup(<ProcedureBlockPreview payload={payload} api={api} />);
    expect(live).toContain("Ask how you can help.");
    expect(live).not.toContain("Next step");

    const copy = renderToStaticMarkup(<ProcedureBlockPreview payload={payload} api={{ ...api, onToolSubmit: async () => {} }} />);
    expect(copy).toContain("Next step");
  });
});
