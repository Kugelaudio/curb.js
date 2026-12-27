import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  WORKER_START_MARKER,
  readManifestEntrypoint,
  verifyArtifactStarts,
} from "./verify.js";

/**
 * Synthetic artifacts, not real builds: every case here is about what the CHECK does
 * with an entrypoint that behaves a certain way, and a 650 MB tree would only make the
 * same assertions slower. The two shapes that shipped broken artifacts are covered
 * literally -- an entrypoint that exits 0 having started nothing, and a manifest naming
 * a file other than the runnable one.
 */

async function withTempRoot<T>(fn: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "curb-verify-test-"));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** An artifact root: a manifest naming `entrypoint`, and files at their declared paths. */
function writeArtifact(
  parent: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): string {
  const outDir = join(parent, "artifact");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, "curb.bundle.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  for (const [path, source] of Object.entries(files)) {
    const file = join(outDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source, "utf8");
  }
  return outDir;
}

/** A stand-in worker: prints the marker the real one logs, then stays up. */
const STARTS_A_WORKER = [
  `console.log(JSON.stringify({ level: 30, msg: "starting worker" }));`,
  // Hold the process open the way a worker does, so the check has to kill it rather
  // than watch it exit.
  `setInterval(() => {}, 1000);`,
].join("\n");

/** The library-entry shape: exits cleanly, starts nothing. */
const EXITS_WITHOUT_STARTING = `console.log("bundled 41 modules");\nprocess.exit(0);\n`;

const verify = (root: string, outDir: string, timeoutMs = 20_000) =>
  verifyArtifactStarts({ outDir, timeoutMs, isolationRoot: root });

/**
 * A stand-in worker that also answers the render self-check, reporting `files` as the
 * context markdown it carries. The real one builds that report in `runHostedRenderCheck`.
 */
const workerReporting = (files: string[], errors: string[] = []): string =>
  [
    `if (process.argv.includes("curb-render-check")) {`,
    `  process.stdout.write("curb-render-check " + JSON.stringify({`,
    `    skills: ["/"],`,
    `    contextFiles: ${JSON.stringify(files)},`,
    `    contextDocs: ${JSON.stringify(files.map((src) => ({ skill: "/", src, chars: 12 })))},`,
    `    errors: ${JSON.stringify(errors)},`,
    `  }) + "\\n", () => process.exit(${errors.length > 0 ? 1 : 0}));`,
    `} else {`,
    `  ${STARTS_A_WORKER.replaceAll("\n", "\n  ")}`,
    `}`,
  ].join("\n");

const verifyRendering = (root: string, outDir: string, expectedContextFiles: string[], timeoutMs = 20_000) =>
  verifyArtifactStarts({ outDir, timeoutMs, isolationRoot: root, expectedContextFiles });

describe("verifyArtifactStarts", () => {
  it.concurrent("passes when the declared entrypoint starts a worker", () =>
    withTempRoot(async (root) => {
      const outDir = writeArtifact(
        root,
        { entrypoint: "packages/framework/entry/worker.mjs" },
        { "packages/framework/entry/worker.mjs": STARTS_A_WORKER },
      );

      const result = await verify(root, outDir);

      expect(result.entrypoint).toBe("packages/framework/entry/worker.mjs");
      expect(result.output).toContain(WORKER_START_MARKER);
    }));

  it.concurrent("fails when the entrypoint exits without starting a worker", () =>
    withTempRoot(async (root) => {
      const outDir = writeArtifact(
        root,
        { entrypoint: "entry/hosted.mjs" },
        { "entry/hosted.mjs": EXITS_WITHOUT_STARTING },
      );

      await expect(verify(root, outDir)).rejects.toThrowError(
        /exited with code 0 without starting a worker/,
      );
    }));

  it.concurrent("fails when the entrypoint runs forever without starting a worker", () =>
    withTempRoot(async (root) => {
      const outDir = writeArtifact(
        root,
        { entrypoint: "entry/hosted.mjs" },
        { "entry/hosted.mjs": `console.log("thinking about it");\nsetInterval(() => {}, 100);\n` },
      );

      await expect(verify(root, outDir, 600)).rejects.toThrowError(/did not start a worker within 1s/);
    }));

  // The manifest naming the wrong file IS one of the bugs, so the check must follow the
  // manifest even when a runnable entry sits right next to the one it names.
  it.concurrent("runs the entrypoint the manifest declares, not the runnable neighbour", () =>
    withTempRoot(async (root) => {
      const outDir = writeArtifact(
        root,
        { entrypoint: "entry/hosted.mjs" },
        {
          "entry/hosted.mjs": EXITS_WITHOUT_STARTING,
          "entry/worker.mjs": STARTS_A_WORKER,
        },
      );

      await expect(verify(root, outDir)).rejects.toThrowError(/"entry\/hosted\.mjs"/);
    }));

  it.concurrent("fails when the declared entrypoint is missing from the artifact", () =>
    withTempRoot(async (root) => {
      const outDir = writeArtifact(root, { entrypoint: "entry/worker.mjs" });

      await expect(verify(root, outDir)).rejects.toThrowError(/does not exist in the artifact/);
    }));

  it.concurrent("runs the artifact outside the directory it was built in", () =>
    withTempRoot(async (root) => {
      // Whatever the entrypoint sees as its own location must not be the build output:
      // in place, Node resolves against the real install above it and a missing package
      // still loads.
      const buildRoot = join(root, "build");
      mkdirSync(join(buildRoot, "node_modules"), { recursive: true });
      const outDir = writeArtifact(
        buildRoot,
        { entrypoint: "entry/worker.mjs" },
        {
          "entry/worker.mjs": [
            `console.log("ran from " + import.meta.dirname);`,
            `console.log(JSON.stringify({ level: 30, msg: "starting worker" }));`,
            `setInterval(() => {}, 1000);`,
          ].join("\n"),
        },
      );

      const result = await verify(root, outDir);

      expect(result.output).toContain("ran from ");
      expect(result.output).not.toContain(`ran from ${join(outDir, "entry")}`);
      expect(result.isolatedDir).not.toBe(outDir);
    }));
});

/**
 * A started worker says the imports resolved. It says nothing about the agent having
 * anything to say: an artifact shipped that booted, joined a room and rendered nothing,
 * because the project's context/ markdown was never packaged.
 */
describe("verifyArtifactStarts render check", () => {
  const artifact = (root: string, worker: string): string =>
    writeArtifact(root, { entrypoint: "entry/worker.mjs" }, { "entry/worker.mjs": worker });

  it.concurrent("reports what the artifact rendered", () =>
    withTempRoot(async (root) => {
      const outDir = artifact(root, workerReporting(["policy/coverage-basics.md"]));

      const result = await verifyRendering(root, outDir, ["policy/coverage-basics.md"]);

      expect(result.render?.contextFiles).toEqual(["policy/coverage-basics.md"]);
      expect(result.render?.contextDocs).toHaveLength(1);
    }));

  it.concurrent("fails when the artifact carries none of the project's context markdown", () =>
    withTempRoot(async (root) => {
      // The shape of the bug verbatim: the worker starts, and every <Text src=…> in it
      // would raise inside a live call.
      const outDir = artifact(root, workerReporting([]));

      await expect(verifyRendering(root, outDir, ["policy/coverage-basics.md"])).rejects.toThrowError(
        /missing context markdown[\s\S]*context\/policy\/coverage-basics\.md/,
      );
    }));

  it.concurrent("fails when only some of the context markdown made it", () =>
    withTempRoot(async (root) => {
      const outDir = artifact(root, workerReporting(["policy/coverage-basics.md"]));

      await expect(
        verifyRendering(root, outDir, ["policy/coverage-basics.md", "member/unlocked-context.md"]),
      ).rejects.toThrowError(/member\/unlocked-context\.md/);
    }));

  it.concurrent("fails on an error-severity authoring diagnostic", () =>
    withTempRoot(async (root) => {
      const outDir = artifact(root, workerReporting([], ["[AGENT_AUTHORING_RENDER_FAILED] ERROR: …"]));

      await expect(verifyRendering(root, outDir, [])).rejects.toThrowError(
        /AGENT_AUTHORING_RENDER_FAILED/,
      );
    }));

  it.concurrent("fails when the artifact starts but never reports a render", () =>
    withTempRoot(async (root) => {
      const outDir = artifact(root, STARTS_A_WORKER);

      // The worker has to start within this too, which takes a busy macOS runner over 600 ms.
      await expect(verifyRendering(root, outDir, [], 3_000)).rejects.toThrowError(
        /did not finish rendering/,
      );
    }), 20_000);
});

describe("readManifestEntrypoint", () => {
  it.concurrent("rejects an artifact with no manifest", () =>
    withTempRoot(async (root) => {
      mkdirSync(join(root, "empty"), { recursive: true });

      await expect(readManifestEntrypoint(join(root, "empty"))).rejects.toThrowError(
        /has no curb\.bundle\.json/,
      );
    }));

  it.concurrent("rejects a manifest with no entrypoint", () =>
    withTempRoot(async (root) => {
      const outDir = writeArtifact(root, { schemaVersion: 1 });

      await expect(readManifestEntrypoint(outDir)).rejects.toThrowError(/declares no "entrypoint"/);
    }));

  it.concurrent("rejects an entrypoint that points outside the artifact", () =>
    withTempRoot(async (root) => {
      const outDir = writeArtifact(root, { entrypoint: "../elsewhere/worker.mjs" });

      await expect(readManifestEntrypoint(outDir)).rejects.toThrowError(/points outside the artifact/);
    }));
});
