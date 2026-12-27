import { readdirSync } from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { leftToOthers, needsIsolation } from "../../scripts/ci-graph.mjs";

/** Schedule the heaviest integration/build/CLI/voice files first across both projects so all
 * workers start on the critical path immediately on fresh CI runners (which have no Vitest
 * duration cache) instead of leaving workers idle behind a late-starting slow file. */
const HEAVY_FILES = [
  "src/server/voice/livekit-host/noisy-microphone-browser.test.tsx",
  "src/server/voice/livekit-host/noisy-microphone-phone.test.tsx",
  "src/bundler/layer-escape-exit.test.ts",
  "src/server/voice/livekit-host/echo-session.test.tsx",
  "src/server/voice/livekit-host/failed-call-session.test.tsx",
  "src/bundler/layered-build.test.ts",
  "src/cli/dev.test.ts",
  "src/server/voice/s2s/s2s-call.test.tsx",
  "src/cli/test-host.test.ts",
  "src/cli/build-your-own.test.ts",
  "src/cli/typecheck.test.ts",
  "src/server/voice/livekit-host/echo-guard.test.ts",
  "src/server/voice/livekit-host/echo-canceller.test.ts",
  "src/cli/run.test.ts",
  "src/bundler/declarations.test.ts",
  "src/cli/test.test.ts",
  "src/server/main.test.ts",
  "src/bundler/verify.test.ts",
  "src/tts-stream-lifecycle.test.tsx",
  "src/llm/keep-alive-fetch.test.ts",
  "src/cli/cli-and-call-cleanup.test.ts",
  "src/voice-host-rate-limit.test.ts",
  "src/testing/project-host-mcp.test.ts",
  "src/server/voice/kugel-tts.test.ts",
  "src/cli/scenarios/run.test.ts",
  "src/cli/test-mixed-mcp.test.ts",
  "src/public-api.test.ts",
  "src/bundler/keep-alive-artifact.test.ts",
  "src/cli/cloud/auth.test.ts",
  "src/cli/review.test.ts",
  "src/testing/mcp-snapshot-hermetic.test.tsx",
  "src/cli/args.test.ts",
  "src/cli/check-scenarios.test.ts",
  "src/cli/test-runs.test.ts",
  "src/bundler/merge-frames-plugin.test.ts",
];
const HEAVY_RANK = new Map(HEAVY_FILES.map((file, index) => [file, index]));

/** Where a file runs in the slowest-first order: its place in HEAVY_FILES, or after all of them. */
const rankOf = (spec: TestSpecification) =>
  HEAVY_RANK.get(relative(import.meta.dirname, spec.moduleId).replaceAll("\\", "/")) ?? HEAVY_FILES.length;

class SlowestFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const base = await super.sort(files);
    // Longest-processing-time-first across both projects so the critical-path files start at t=0
    // instead of waiting behind an isolated-project drain barrier.
    return base.sort((a, b) => rankOf(a) - rankOf(b));
  }
}

/** Tests run against the bundled fixture project (a copy of the insurance
 * example) so the package suite stays hermetic: the same AGENT_PROJECT_DIR
 * discovery path as a real consuming project, without reaching outside the
 * package. */
const fixtureProject = resolve(import.meta.dirname, "src/test-fixtures/project");

/** Collect every test file under `src/` that changes shared state and must run isolated. */
function collectIsolatedTests(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectIsolatedTests(full, out);
    else if (/\.test\.tsx?$/.test(entry.name)) {
      const rel = relative(import.meta.dirname, full).replaceAll("\\", "/");
      if (needsIsolation(`packages/framework/${rel}`)) out.push(rel);
    }
  }
  return out;
}

/** The tests another CI run answers for (leftToOthers says which and why). */
const leftOut = leftToOthers().map((path: string) => path.slice("packages/framework/".length));
const isolatedTests = collectIsolatedTests(resolve(import.meta.dirname, "src"));

/** Files that change no shared state share one module cache per worker (`isolate: false`);
 * files that mock modules or mutate globals/env run in the `isolated` project (`isolate: true`).
 * Kept as two projects rather than per-area projects so Vitest schedules the slowest files across
 * all workers instead of draining workers at project boundaries. */
const TESTS = "src/**/*.test.{ts,tsx}";

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Same "@" → src alias as the preview config, so tests can import modules
    // that reach preview UI code (e.g. the block preview registry).
    alias: {
      "@": resolve(import.meta.dirname, "src"),
    },
  },
  test: {
    exclude: ["dist/**", "node_modules/**"],
    fsModuleCache: true,
    // On CI, outside node_modules: npm ci deletes that whole tree, and the workflows restore and save
    // exactly this directory (scripts/ci-key.test.mjs holds them to it).
    ...(process.env.GITHUB_ACTIONS ? { fsModuleCachePath: join(homedir(), ".cache/curb-vitest") } : {}),
    // An explicit VITEST_MAX_WORKERS limit on a constrained host wins. On CI, more workers than vCPUs:
    // the voice and CLI tests mostly wait (timers, sockets, child processes), so a 4-vCPU runner has
    // CPU to spare with 6. Elsewhere every core (Vitest defaults to cores - 1).
    maxWorkers: process.env.VITEST_MAX_WORKERS
      ? Number(process.env.VITEST_MAX_WORKERS)
      : process.env.GITHUB_ACTIONS
        ? Math.ceil(availableParallelism() * 1.5)
        : "100%",
    // How many concurrent cases one worker runs together. The noisy-microphone calls play audio in
    // real time and fall behind when their worker is short of CPU. With both files on a single CPU,
    // 2 s of audio takes 2.3 s at 12 and 4 s at 20, where release runs on busy runners failed.
    maxConcurrency: 12,
    sequence: {
      sequencer: SlowestFirstSequencer,
    },
    // Every test leaves no spy, stubbed variable, stubbed global or fake timer behind, so test
    // files that share a worker's modules cannot see each other's changes.
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    setupFiles: ["./src/test-fixtures/restore-timers.ts"],
    env: {
      AGENT_PROJECT_DIR: fixtureProject,
      // `curb test` keeps model replies; a test never reads or writes the person's own store.
      CURB_REPLY_STORE_DIR: join(tmpdir(), `curb-test-replies-${process.pid}`),
    },
    projects: [
      {
        extends: true,
        test: {
          name: "shared",
          include: [TESTS],
          exclude: ["dist/**", "node_modules/**", ...leftOut, ...isolatedTests],
          isolate: false,
        },
      },
      {
        extends: true,
        test: { name: "isolated", include: isolatedTests, exclude: ["dist/**", "node_modules/**", ...leftOut], isolate: true },
      },
    ],
  },
});
