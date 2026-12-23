import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createLayeredProject, outRoot, projectRoot, runCliAsync } from "./layered-build.fixture.js";

// The escape a hosted builder acts on, from the real CLI. The layer is one that recorded nothing, so
// the build escapes on its first dependency and needs no full build to make a descriptor first.
// Every rule for when to escape is in layer-escape.test.ts, and builds that do not escape are in
// layered-build.test.ts.
beforeAll(createLayeredProject);
afterAll(() => {
  for (const dir of [projectRoot, outRoot]) rmSync(dir, { recursive: true, force: true });
});

it("exits 75 with one stderr JSON line and leaves --out untouched", async () => {
  const outDir = join(outRoot, "escaped");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "sentinel"), "left alone\n");
  const descriptor = join(outRoot, "empty-layer.json");
  const buildInputs = { format: 1, inputs: [], edges: [], recordedExternals: [] };
  writeFileSync(descriptor, JSON.stringify({ format: 1, files: [], externals: [], buildInputs }));

  const child = await runCliAsync(["build", "--dependency-layer", descriptor, "--out", outDir]);

  expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(75);
  const lines = child.stderr.split("\n").filter((line) => line.length > 0);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toEqual({ code: "layer_escape", reason: "unrecorded_input", path: expect.stringContaining("node_modules/") });
  expect(readdirSync(outDir)).toEqual(["sentinel"]);
}, 60_000);
