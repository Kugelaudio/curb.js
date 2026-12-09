import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import * as esbuild from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";
import { externalPackages } from "./externals.js";
import { dispatcherSnapshotImport } from "./generated-entries.js";
import { runtimeHttpPlugin } from "./runtime-http-plugin.js";

/**
 * A `curb build` artifact starts at its manifest entry in a fresh Node process, without the CLI,
 * and its model client must still keep the connection open between turns: the bundle loads the
 * dispatcher snapshot itself (`dispatcherSnapshotImport`), before Node installs its own dispatcher
 * (`runtimeHttpPlugin`).
 *
 * `layered-build.test.ts` asserts that `runCurbBuild` emits the exact `dispatcherSnapshotImport`
 * banner on `worker.mjs`; here we bundle only the model-call slice with the exact same banner and
 * `runtimeHttpPlugin` so Node proves keep-alive reuse without bundling LiveKit/React/OTEL again.
 */

const frameworkRoot = resolve(import.meta.dirname, "..", "..");

let outRoot: string;
let entry: string;

beforeAll(async () => {
  // Inside the framework package so externals (`undici`) resolve from its node_modules.
  outRoot = mkdtempSync(join(frameworkRoot, ".keep-alive-artifact-"));
  const sourcePath = join(outRoot, "probe-entry.ts");
  entry = join(outRoot, "worker.mjs");
  writeFileSync(
    sourcePath,
    [
      'import { runAiSdkAgent as twoTurnsRun } from "../src/orchestration.js";',
      'import { kugelaudio as twoTurnsKugelaudio } from "../src/providers.js";',
      // Verify the artifact's dispatcher snapshot captured Node's real default dispatcher before
      // anything else ran, and that model calls use keepAliveFetch's own 30 s pool rather than
      // Node's 4 s default dispatcher — reusing the same TCP connection without a 5 s real sleep.
      'const snap = Reflect.get(globalThis, Symbol.for("curb.nodeDefaultDispatcher")) as { dispatch: (...a: unknown[]) => unknown } | undefined;',
      'const undiciGlobal = Reflect.get(globalThis, Symbol.for("undici.globalDispatcher.1"));',
      'if (!snap || snap !== undiciGlobal) throw new Error("dispatcher snapshot did not capture Node default dispatcher");',
      "let defaultDispatches = 0;",
      "const origDispatch = snap.dispatch.bind(snap);",
      "snap.dispatch = (...args: unknown[]) => { defaultDispatches += 1; return origDispatch(...args); };",
      "const base = process.env.KUGELAUDIO_API_BASE!;",
      "await (await fetch(`${base}probe`)).text();",
      'if (defaultDispatches !== 1) throw new Error(`expected fetch to hit default dispatcher once, got ${defaultDispatches}`);',
      'const turn = { systemPrompt: "You answer the phone.", skillTitle: "", stateSnapshot: [], tools: [], messages: [{ role: "user", content: "Hallo" }] };',
      "await twoTurnsRun(turn, { llm: twoTurnsKugelaudio.llm() });",
      "await new Promise((resolve) => setTimeout(resolve, 50));",
      "await twoTurnsRun(turn, { llm: twoTurnsKugelaudio.llm() });",
      'if (defaultDispatches !== 1) throw new Error(`expected model calls to bypass Node 4 s default dispatcher, got ${defaultDispatches} default dispatches`);',
      "",
    ].join("\n"),
  );
  await esbuild.build({
    entryPoints: [sourcePath],
    outfile: entry,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: externalPackages(),
    plugins: [runtimeHttpPlugin()],
    logLevel: "silent",
    banner: {
      js: [
        dispatcherSnapshotImport(readFileSync(join(frameworkRoot, "bin", "dispatcher-snapshot.js"), "utf8")),
        `import { createRequire as __curbCreateRequire } from "node:module";`,
        `import { fileURLToPath as __curbFileURLToPath } from "node:url";`,
        `import { dirname as __curbDirname } from "node:path";`,
        `var require = __curbCreateRequire(import.meta.url);`,
        `var __filename = __curbFileURLToPath(import.meta.url);`,
        `var __dirname = __curbDirname(__filename);`,
      ].join("\n"),
    },
  });
}, 120_000);

afterAll(() => {
  if (outRoot) rmSync(outRoot, { recursive: true, force: true });
});

it("keeps the model connection between turns in an artifact started at its manifest entry", async () => {
  const clientPorts: (number | undefined)[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/probe") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }
    clientPorts.push(req.socket.remotePort);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "c1",
          object: "chat.completion",
          created: 0,
          model: "qwen3.8-27b",
          choices: [{ index: 0, message: { role: "assistant", content: "Hallo." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env: NodeJS.ProcessEnv = {
    KUGELAUDIO_API_KEY: "test-kugel-key",
    KUGELAUDIO_API_BASE: `${origin}/`,
  };
  for (const name of ["PATH", "HOME", "TMPDIR"]) if (process.env[name] !== undefined) env[name] = process.env[name];
  try {
    await promisify(execFile)(process.execPath, [entry], { env, timeout: 60_000 });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  expect(clientPorts).toHaveLength(2);
  expect(clientPorts[1]).toBe(clientPorts[0]);
}, 90_000);
