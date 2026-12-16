import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadAgentDefinition } from "../agent.node.js";
import { experimentDeclarations } from "../experiments.js";
import { goalDeclarations } from "../goals.js";
import { hookDeclarations } from "../hooks.js";
import {
  bundleAgentDeclarations,
  bundleRequiredSecrets,
  DECLARATIONS_TIMEOUT_MS,
  deriveRequiredCapabilities,
  hostNodeMajor,
  interpretDeclarationsReport,
  runDeclarationsChild,
  RUNTIME_PROTOCOL_VERSION,
} from "./declarations.js";
import type { BundleAsset } from "./assets.js";

/** Whether this Node can stand in for a package a dependency layer lacks (22.15 and later). */
const hasStandIns = "registerHooks" in nodeModule;

let outDir: string;
let projectDir: string;

const writeAsset = (path: string, contents: string): BundleAsset => {
  const absolute = join(outDir, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents, "utf8");
  return { path, kind: "agent-source" };
};

beforeAll(() => {
  outDir = mkdtempSync(join(tmpdir(), "curb-declarations-"));
  projectDir = mkdtempSync(join(tmpdir(), "curb-project-declarations-"));
});

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

describe("bundle declarations", () => {
  it("turns project-declared runtime secret names into manifest requirements", async () => {
    writeFileSync(
      join(projectDir, "package.json"),
      JSON.stringify({
        name: "hosted-agent",
        curb: {
          requiredRuntimeSecrets: ["SPEECH_REGION", "LLM_API_KEY", "SPEECH_REGION"],
        },
      }),
    );

    await expect(bundleRequiredSecrets(projectDir)).resolves.toEqual([
      { name: "LLM_API_KEY", required: true, phase: "runtime" },
      { name: "SPEECH_REGION", required: true, phase: "runtime" },
    ]);
  });

  it("refuses malformed project secret declarations instead of dropping them", async () => {
    writeFileSync(
      join(projectDir, "package.json"),
      JSON.stringify({ name: "broken-agent", curb: { requiredRuntimeSecrets: ["OK", 42] } }),
    );

    await expect(bundleRequiredSecrets(projectDir)).rejects.toThrow(
      /curb\.requiredRuntimeSecrets.*array of non-empty environment variable names/,
    );
  });

  it("declares what every artifact needs, whatever the project is", async () => {
    const asset = writeAsset(
      "assets/agent-source/plain/skill.tsx",
      "export default function Skill() { return <Text>hello</Text>; }",
    );

    // Never empty: the runner grants exactly the declared set, so an empty list is a
    // bundle that cannot reach a model.
    expect(await deriveRequiredCapabilities({ outDir, assets: [asset] })).toEqual([
      "provider.llm",
      "provider.stt",
      "provider.tts",
      "realtime.audio",
    ]);
  });

  it("adds integration.mcp when the project's agent source declares a server", async () => {
    const asset = writeAsset(
      "assets/agent-source/ops/agent.tsx",
      'import { Mcp } from "curb";\nexport default () => <Mcp id="linear" url="https://mcp.linear.app/mcp" />;',
    );

    expect(await deriveRequiredCapabilities({ outDir, assets: [asset] })).toContain(
      "integration.mcp",
    );
  });

  it("ignores context assets, which are markdown rather than declarations", async () => {
    const doc: BundleAsset = { path: "assets/context/notes.md", kind: "context" };
    mkdirSync(join(outDir, "assets", "context"), { recursive: true });
    writeFileSync(join(outDir, doc.path), "The Mcp servers are described here.", "utf8");

    expect(await deriveRequiredCapabilities({ outDir, assets: [doc] })).not.toContain(
      "integration.mcp",
    );
  });

  it("fails rather than deriving a capability set from a source file it cannot read", async () => {
    const absent: BundleAsset = { path: "assets/agent-source/gone.tsx", kind: "agent-source" };
    await expect(deriveRequiredCapabilities({ outDir, assets: [absent] })).rejects.toThrow(
      /cannot read/,
    );
  });
});

describe("the agent's goals and experiments", () => {
  /** An ES module project whose src/agent/agent.ts is `source`, plus `files` beside it. */
  const projectWith = (source: string, files: Record<string, string> = {}): string => {
    const root = mkdtempSync(join(tmpdir(), "curb-agent-declarations-"));
    const all = { "package.json": '{ "name": "declarations-probe", "private": true, "type": "module" }\n', ...files };
    write(root, { ...all, "src/agent/agent.ts": source });
    return root;
  };
  const write = (root: string, files: Record<string, string>): void => {
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents, "utf8");
    }
  };
  const BOOKED = 'export const agent = { app: () => null, goals: { booked: { tool: "book_slot" } } };\n';

  it.concurrent("finishes when the agent module leaves a timer running at import and sorts goals, experiments, and hooks", async () => {
    const root = projectWith(`
      setInterval(() => {}, 60_000);
      export const agent = {
        app: () => null,
        goals: {
          felt_easy: { description: "Booking felt easy", judge: "The caller says booking was easy." },
          booked: { tool: "book_slot" },
        },
        experiments: { greeting: { variants: { formal: 1, casual: 3 }, fromClient: "greeting" } },
        afterEvaluation: async () => {},
        afterCall: async () => {},
      };
    `);
    try {
      const started = Date.now();
      await expect(bundleAgentDeclarations({ projectRoot: root, dependencyLayer: false })).resolves.toEqual({
        goals: [
          { name: "booked", kind: "tool", tool: "book_slot" },
          { name: "felt_easy", description: "Booking felt easy", kind: "judge", criterion: "The caller says booking was easy." },
        ],
        experiments: [
          {
            name: "greeting",
            variants: [{ name: "casual", weight: 3 }, { name: "formal", weight: 1 }],
            fromClient: "greeting",
          },
        ],
        hooks: ["afterCall", "afterEvaluation"],
      });
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it.concurrent("stops an import that never finishes, naming the timeout", async () => {
    const root = projectWith(`await new Promise(() => setInterval(() => {}, 1000));\n${BOOKED}`);
    try {
      await expect(bundleAgentDeclarations({ projectRoot: root, dependencyLayer: false, timeoutMs: 500 })).rejects.toThrow(
        /importing the agent to read its goals and experiments did not finish within 1 s, so the build stopped it/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it.concurrent("reads them past packages a dependency layer lacks: ES imports by name, a dependency's require", async () => {
    const source = [
      'import sharp, { Sharp, format } from "absent-native-image";',
      'import * as addon from "absent-native-addon";',
      'import { Room } from "present-rtc";',
      "export const probe = [sharp().resize(10), new Sharp(), format.jpeg, addon.default, new Room().ffi.FfiClient];",
      BOOKED,
    ].join("\n");
    const presentRtc = {
      // A package that is installed, whose CommonJS build requires one that is not, the way
      // @livekit/rtc-node requires @livekit/rtc-ffi-bindings.
      "node_modules/present-rtc/package.json":
        '{ "name": "present-rtc", "version": "1.0.0", "type": "module", "exports": { ".": { "import": "./index.js", "require": "./index.cjs" } } }\n',
      "node_modules/present-rtc/index.js": 'export * from "./index.cjs";\n',
      "node_modules/present-rtc/index.cjs":
        'const ffi = require("absent-native-ffi");\nexports.Room = class Room { constructor() { this.ffi = ffi; } };\n',
    };
    const root = projectWith(source, presentRtc);
    const installedRoot = hasStandIns
      ? undefined
      : projectWith(source, {
          ...presentRtc,
          "node_modules/absent-native-image/package.json": '{ "name": "absent-native-image", "type": "module", "main": "index.js" }\n',
          "node_modules/absent-native-image/index.js":
            "export default () => ({ resize() {} });\nexport class Sharp {}\nexport const format = {};\n",
          "node_modules/absent-native-addon/package.json": '{ "name": "absent-native-addon", "type": "module", "main": "index.js" }\n',
          "node_modules/absent-native-addon/index.js": "export default {};\n",
          "node_modules/absent-native-ffi/index.js": "exports.FfiClient = class FfiClient {};\n",
        });
    try {
      const declared = { goals: [{ name: "booked", kind: "tool", tool: "book_slot" }], experiments: [], hooks: [] };
      if (hasStandIns) {
        // The child process is identical for both modes; run it once and check both interpretations.
        const { report, output } = await runDeclarationsChild(root, DECLARATIONS_TIMEOUT_MS);
        expect(interpretDeclarationsReport(report, output, { projectRoot: root, dependencyLayer: true })).toEqual(declared);
        expect(interpretDeclarationsReport(report, output, { projectRoot: root, dependencyLayer: false })).toEqual(declared);
      } else {
        // Nothing stands in, so the layer build escapes and a full build reports the missing
        // module as the project's own error; run the missing and installed cases in parallel.
        const [missing, installed] = await Promise.all([
          runDeclarationsChild(root, DECLARATIONS_TIMEOUT_MS),
          bundleAgentDeclarations({ projectRoot: installedRoot!, dependencyLayer: false }),
        ]);
        expect(() => interpretDeclarationsReport(missing.report, missing.output, { projectRoot: root, dependencyLayer: true })).toThrow(
          expect.objectContaining({
            code: "layer_escape",
            reason: "unresolved_import",
            path: "absent-native-image",
            message: expect.stringMatching(/Node could not resolve it in the build inputs/),
          }),
        );
        expect(() => interpretDeclarationsReport(missing.report, missing.output, { projectRoot: root, dependencyLayer: false })).toThrow(
          /cannot load the agent in src\/agent\/ to read its goals and experiments: .*absent-native-image/,
        );
        expect(installed).toEqual(declared);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      if (installedRoot) rmSync(installedRoot, { recursive: true, force: true });
    }
  }, 30_000);

  if (hasStandIns) {
    it.concurrent(
      "escapes on a dependency-layer build when a stand-in cannot stand in, and fails on a full one",
      async () => {
        // A string-named import: on Node >= 22.15 (with stand-ins), the names the stub must export
        // are read with a pattern that cannot see it, so the importer fails to link against the stub.
        // On Node < 22.15 the missing-module escape and full-build error are already verified above.
        const root = projectWith(`import { "weird-name" as weird } from "absent-native-image";\nexport const probe = weird;\n${BOOKED}`);
        try {
          const { report, output } = await runDeclarationsChild(root, DECLARATIONS_TIMEOUT_MS);
          expect(() => interpretDeclarationsReport(report, output, { projectRoot: root, dependencyLayer: true })).toThrow(
            expect.objectContaining({
              code: "layer_escape",
              reason: "unresolved_import",
              path: "absent-native-image",
              message: expect.stringMatching(/with a stand-in for absent-native-image, which the build inputs lack: .*weird-name/),
            }),
          );
          // A full install has every package, so there a failure is the project's own.
          expect(() => interpretDeclarationsReport(report, output, { projectRoot: root, dependencyLayer: false })).toThrow(
            /cannot load the agent in src\/agent\/ to read its goals and experiments: .*weird-name/,
          );
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
      30_000,
    );
  }

  it("still fails on a file of the project's own that is missing", async () => {
    // Used, so the TypeScript transform keeps the import; verified directly via loadAgentDefinition
    // (child-process error IPC is covered by the throwing-import test below).
    const root = projectWith(`import { tools } from "./tools.js";\nexport const probe = tools;\n${BOOKED}`);
    try {
      await expect(loadAgentDefinition(join(root, "src", "agent"))).rejects.toThrow(/tools/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is empty lists for an agent that declares none of them", () => {
    const definition = { app: () => null };
    expect({
      goals: goalDeclarations(undefined),
      experiments: experimentDeclarations(undefined),
      hooks: hookDeclarations(definition as Parameters<typeof hookDeclarations>[0]),
    }).toEqual({ goals: [], experiments: [], hooks: [] });
  });

  it("fails the build on a hook that is not a function, rather than leaving it out of the manifest", () => {
    const definition = { app: () => null, afterCall: "https://crm.example.com" };
    expect(() => hookDeclarations(definition as unknown as Parameters<typeof hookDeclarations>[0])).toThrow(
      /defineAgent\(\{ afterCall \}\) is "https:\/\/crm.example.com", not a function/,
    );
  });

  it.concurrent("fails the build, naming the file, when the agent module throws on import", async () => {
    const root = projectWith('throw new Error("goals need a database");\nexport const agent = {};\n');
    try {
      await expect(bundleAgentDeclarations({ projectRoot: root, dependencyLayer: true })).rejects.toThrow(
        /curb build: cannot load the agent in src\/agent\/ to read its goals and experiments: goals need a database/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
