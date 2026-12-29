import { expect, it } from "vitest";
import { workspacePresentation } from "./workspace-presentation.js";

it("keeps the independently opened workspace eligible for voice and uses its default theme", () => {
  expect(workspacePresentation("?workspace=mcp&theme=dark&voice=off", false, false)).toEqual({ embedded: false, theme: null, voice: true });
});

it("accepts an embedded host's theme and text-only preference", () => {
  expect(workspacePresentation("?workspace=mcp&theme=dark&voice=off", true, true)).toEqual({ embedded: true, theme: "dark", voice: false });
  expect(workspacePresentation("?workspace=mcp&theme=light", true, false)).toEqual({ embedded: true, theme: "light", voice: false });
  expect(workspacePresentation("?workspace=mcp&theme=unknown", true, true)).toEqual({ embedded: true, theme: null, voice: true });
});

it("preserves the defaults for other embeds", () => {
  expect(workspacePresentation("?theme=dark&voice=off", true, false)).toEqual({ embedded: false, theme: null, voice: true });
});
