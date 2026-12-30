import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SkillNode, TreeTool } from "./context-tree.js";
import { ContextTreeView } from "./context-tree-view.js";

function tool(name: string): TreeTool {
  return { name, description: `Does ${name}.`, isNew: false };
}

function skill(path: string, label: string, more: Partial<SkillNode> = {}): SkillNode {
  return { path, label, interactive: true, state: null, isNew: false, tools: [], children: [], ...more };
}

function tree(skills: SkillNode[], open: string[] = []): string {
  return renderToStaticMarkup(
    <ContextTreeView
      instructions={{ firstSentence: "You are Nora.", size: "4 sections", isNew: false, empty: false }}
      tools={[]}
      mcp={[]}
      skills={skills}
      initiallyOpen={new Set(open)}
      liveSkillPath=""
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

    expect(attributeOf(card, "aria-haspopup")).toBe("dialog");
    expect(attributeOf(card, "class")).toContain("focus-visible:ring-3");
    expect(accessible(html, card).description).toBe("Einstieg in die Schadenmeldung, verzweigt in die passende Sparte.");
    expect(trailingIcon(card)).toContain("lucide-chevron-right");
    expect(trailingIcon(card)).toBe(trailingIcon(buttonsIn(html)[0]));
  });

  it("says how many skills are inside, and shows them once opened", () => {
    const closed = tree([claims]);
    const toggle = openButton(closed, "2 skills inside Schaden melden");
    expect(attributeOf(toggle, "aria-expanded")).toBe("false");
    expect(trailingIcon(toggle)).toContain("lucide-chevron-down");
    expect(closed).not.toContain("Hausrat");

    const open = tree([claims], ["/schaden"]);
    expect(attributeOf(openButton(open, "2 skills inside Schaden melden"), "aria-expanded")).toBe("true");
    expect(accessible(open, openButton(open, "Kfz")).description).toBe("Unfall und Glasbruch am Fahrzeug.");
    expect(accessible(open, openButton(open, "Hausrat")).description).toBeUndefined();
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

  it("says when a skill is in use, read or locked, and shows the words of the one in use", () => {
    const html = tree([
      skill("/live", "Live", { state: "in-use", words: "Ask for the number plate." }),
      skill("/read", "Earlier", { state: "read" }),
      skill("/locked", "Later", { state: "locked" }),
    ]);

    expect(accessible(html, openButton(html, "Live")).description).toBe("In use");
    expect(accessible(html, openButton(html, "Earlier")).description).toBe("Read");
    expect(accessible(html, openButton(html, "Later")).description).toBe("Locked");
    expect(html).toContain("Ask for the number plate.");
  });
});
