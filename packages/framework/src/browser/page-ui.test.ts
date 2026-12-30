import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Just enough of the DOM for the badge and the frame: inline styles, attributes and text. */
class FakeNode {
  style: Record<string, string> & { cssText: string } = { cssText: "" };
  attributes: Record<string, string> = {};
  textContent = "";
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
}

class FakeDialogNode extends FakeNode {
  onclick?: () => void;
  append(): void {}
  addEventListener(): void {}
  showModal(): void {}
  close(): void {}
  remove(): void {}
  focus(): void {}
}

let appended: FakeNode[];

beforeEach(() => {
  appended = [];
  vi.resetModules();
  vi.stubGlobal("document", {
    createElement: () => new FakeNode(),
    body: { appendChild: (node: FakeNode) => (appended.push(node), node) },
  });
});

afterEach(() => vi.unstubAllGlobals());

async function show(...args: Parameters<typeof import("./page-ui.js").showRelayState>) {
  const { showRelayState } = await import("./page-ui.js");
  showRelayState(...args);
  const [frame, badge] = appended;
  return { frame: frame!, badge: badge!, showRelayState };
}

describe("showRelayState", () => {
  it("frames the whole page and puts the badge at the top centre while the assistant is connected", async () => {
    const { frame, badge } = await show({ kind: "connected" });
    expect(frame.style.cssText).toContain("inset:0");
    expect(frame.style.cssText).toContain("pointer-events:none");
    expect(frame.style.opacity).toBe("1");
    expect(frame.attributes["aria-hidden"]).toBe("true");
    expect(badge.style.cssText).toContain("top:10px;left:50%;transform:translateX(-50%)");
    expect(badge.style.cssText).toContain("pointer-events:none");
    expect(badge.attributes.role).toBe("status");
    expect(badge.textContent).toBe("● Your assistant is connected");
  });

  it("drops the frame but keeps the badge, in text, when the connection goes", async () => {
    const { frame, badge, showRelayState } = await show({ kind: "connected" });
    showRelayState({ kind: "retrying", inMs: 1000 });
    expect(appended).toHaveLength(2);
    expect(frame.style.opacity).toBe("0");
    expect(badge.textContent).toBe("○ Reconnecting to your assistant…");
  });

  it("shows no frame on a session page that has no link", async () => {
    const { frame, badge } = await show({ kind: "refused" }, "noLink");
    expect(frame.style.opacity).toBe("0");
    expect(badge.textContent).toBe("○ Open this page from the link your assistant gave you");
  });

  it("names no particular assistant in any state", async () => {
    const { badge, showRelayState } = await show({ kind: "connecting" });
    const texts = [badge.textContent];
    for (const state of [{ kind: "connected" }, { kind: "refused" }, { kind: "replaced" }, { kind: "retrying", inMs: 1000 }] as const) {
      showRelayState(state);
      texts.push(badge.textContent);
    }
    for (const session of ["signInFailed", "noLink"] as const) {
      showRelayState({ kind: "refused" }, session);
      texts.push(badge.textContent);
    }
    expect(texts).toHaveLength(7);
    for (const text of texts) expect(text).not.toMatch(/claude|chatgpt|codex|cursor/i);
  });
});

describe("askForSecret", () => {
  it("asks for the secret without naming a particular assistant", async () => {
    const created: FakeDialogNode[] = [];
    vi.stubGlobal("document", {
      createElement: () => (created.push(new FakeDialogNode()), created.at(-1)!),
      body: { append: () => {} },
    });
    const { askForSecret } = await import("./page-ui.js");
    const asked = askForSecret("EXAMPLE_KEY");
    await vi.waitFor(() => expect(created.length).toBeGreaterThan(0));
    const texts = created.map((node) => node.textContent).join("\n");
    expect(texts).toContain("Your assistant asks for EXAMPLE_KEY");
    expect(texts).toContain("Your assistant never sees it.");
    expect(texts).not.toMatch(/claude|chatgpt|codex|cursor/i);
    created.find((node) => node.textContent === "Not now")!.onclick!();
    await expect(asked).resolves.toBeNull();
  });
});

