import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  createLayeredProject,
  DECLARED,
  declaredIn,
  emitLayers,
  emitManifestPath,
  materializeInputs,
  outRoot,
  projectRoot,
  runCliAsync,
  writeDescriptor,
} from "./layered-build.fixture.js";

// The escape a hosted builder acts on, from the real CLI. Every rule for when to escape is in
// layer-escape.test.ts, and builds that do not escape are in layered-build.test.ts.

/** Whether this Node can stand in for a package a dependency layer lacks (22.15 and later). */
const hasStandIns = "registerHooks" in nodeModule;

beforeAll(createLayeredProject);
afterAll(() => {
  for (const dir of [projectRoot, outRoot]) rmSync(dir, { recursive: true, force: true });
});

/** Builds on `descriptor`, expects the escape and an untouched --out, and returns the escape. */
async function escapeOf(descriptor: string, options: { cwd?: string; bin?: string } = {}): Promise<unknown> {
  const outDir = join(outRoot, "escaped");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "sentinel"), "left alone\n");

  const child = await runCliAsync(["build", "--dependency-layer", descriptor, "--out", outDir], options);

  expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(75);
  const lines = child.stderr.split("\n").filter((line) => line.length > 0);
  expect(lines).toHaveLength(1);
  expect(readdirSync(outDir)).toEqual(["sentinel"]);
  return JSON.parse(lines[0]!);
}

// CI runs this file on Linux with the Node floor, which has no stand-ins: the layer holds every input
// but the native packages, so the build gets as far as loading the agent for its declarations. The
// builder then falls back to a full build, the one made here first, which has them.
it.skipIf(hasStandIns)("exits 75 when a layer lacks the agent's native package, and the full build has the declarations", async () => {
  await emitLayers();
  expect(declaredIn(emitManifestPath())).toEqual(DECLARED);
  const { root, project, bin } = materializeInputs();
  try {
    const escape = await escapeOf(writeDescriptor(), { cwd: project, bin });
    expect(escape).toEqual({ code: "layer_escape", reason: "unresolved_import", path: "sharp" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);

// With stand-ins that build succeeds, so here the layer is one that recorded nothing: the build escapes
// on its first dependency and needs no full build to make a descriptor first.
it.runIf(hasStandIns)("exits 75 with one stderr JSON line and leaves --out untouched", async () => {
  const descriptor = join(outRoot, "empty-layer.json");
  const buildInputs = { format: 1, inputs: [], edges: [], recordedExternals: [] };
  writeFileSync(descriptor, JSON.stringify({ format: 1, files: [], externals: [], buildInputs }));

  expect(await escapeOf(descriptor)).toEqual({
    code: "layer_escape",
    reason: "unrecorded_input",
    path: expect.stringContaining("node_modules/"),
  });
}, 60_000);
