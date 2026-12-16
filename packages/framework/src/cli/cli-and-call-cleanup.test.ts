import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agentLoadFailure } from "../agent.node.js";
import { runCurbBuild } from "../bundler/index.js";
import { parseBuildArgs } from "./args.js";
import { storeProjectKey } from "./cloud/credentials.js";
import { useLoginKey } from "./cloud/project-key.js";
import type { ChildMessage } from "./dev-ipc.js";
import { createTestProject } from "./test-project.js";

const DEV_CHILD = fileURLToPath(new URL("./dev-child.ts", import.meta.url));

/** The environment a project's `curb` runs in, without what this suite or its runner sets. */
function projectEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const name of [
    "AGENT_PROJECT_DIR",
    "TSX_TSCONFIG_PATH",
    "VITEST",
    "KUGELAUDIO_API_KEY",
    "CURB_PLATFORM_TOKEN_FILE",
    "LIVEKIT_URL",
    "LIVEKIT_API_KEY",
    "LIVEKIT_API_SECRET",
    "CURB_REALTIME_SESSION_URL",
  ]) {
    delete env[name];
  }
  return env;
}

/** Fork `dev-child.ts` once and wait for its `ready` IPC message, then stop it cleanly. */
async function startDevChildOnce(root: string, extraEnv: Record<string, string>): Promise<ChildMessage> {
  const child = fork(DEV_CHILD, [
    JSON.stringify({ projectRoot: root, publicUrl: "http://127.0.0.1", quiet: true }),
  ], {
    cwd: root,
    env: projectEnv({ AGENT_PROJECT_DIR: root, ...extraEnv }),
    execArgv: ["--import", import.meta.resolve("tsx")],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    const first = await new Promise<ChildMessage>((resolve, reject) => {
      child.on("message", (message: ChildMessage) => {
        if (message.type === "ready" || message.type === "failed") resolve(message);
      });
      child.once("exit", (code) => reject(new Error(`dev-child exited ${code} before ready`)));
    });
    return first;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.send({ type: "stop", files: [] });
      await once(child, "close");
    }
  }
}

describe("curb dev with a key from curb login", () => {
  // Every agent server start writes the key it runs on to a file, so the test sees which one
  // the restarted server got after .env changed.
  const AGENT = `import { writeFileSync } from "node:fs";
import { Agent, SystemPrompt, defineAgent } from "curb";

writeFileSync(process.env.SEEN_KEY_FILE!, process.env.KUGELAUDIO_API_KEY ?? "");

export function App() {
  return (
    <Agent>
      <SystemPrompt>{\`You are a test agent.\`}</SystemPrompt>
    </Agent>
  );
}

export const agent = defineAgent({ app: App });
`;

  it("produces a startup diagnostic when the dev child cannot read the project link", () => {
    const root = createTestProject({ ".curb/link.json": "{" });
    try {
      // Exact call dev-child.ts makes before booting createAgentServer, wrapped in agentLoadFailure.
      let caught: unknown;
      try {
        useLoginKey(root, {});
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      const diagnostic = agentLoadFailure(caught, root);
      expect(diagnostic.message).toContain(`${join(".curb", "link.json")} is not valid JSON`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs on the login key until .env sets KUGELAUDIO_API_KEY, then .env's key wins", async () => {
    const config = mkdtempSync(join(tmpdir(), "curb-config-"));
    const keysPath = join(config, "curb", "project-keys.json");
    storeProjectKey(
      {
        apiKey: "login-key",
        keyId: 100,
        orgId: "org_pub_test",
        orgName: "Test",
        projectId: "prj_pub_voice",
        projectName: "Voice",
        webUrl: "https://example.com",
        email: "dev@example.com",
      },
      keysPath,
    );
    const linkJson = JSON.stringify({ webUrl: "https://example.com", orgId: "org_pub_test", projectId: "prj_pub_voice" });
    const rootLogin = createTestProject({
      "src/agent/agent.tsx": AGENT,
      ".curb/link.json": linkJson,
      ".env": "",
    });
    const seenLogin = join(config, "seen-login");
    try {
      // Real dev-child boot proves XDG_CONFIG_HOME + .curb/link.json hands the stored login key to the agent.
      const first = await startDevChildOnce(rootLogin, {
        XDG_CONFIG_HOME: config,
        SEEN_KEY_FILE: seenLogin,
        KUGEL_CONVERSATIONS_DB: join(rootLogin, ".data", "conversations.jsonl"),
      });
      expect(first.type).toBe("ready");
      expect(existsSync(seenLogin) ? readFileSync(seenLogin, "utf8") : "").toBe("login-key");

      // When .env already sets KUGELAUDIO_API_KEY before useLoginKey runs, .env's key wins
      // (live .env reload on a running `curb dev` process is covered by dev.test.ts).
      const envAfterDotEnv: NodeJS.ProcessEnv = { KUGELAUDIO_API_KEY: "env-key" };
      expect(useLoginKey(rootLogin, envAfterDotEnv, keysPath)).toBeNull();
      expect(envAfterDotEnv.KUGELAUDIO_API_KEY).toBe("env-key");
    } finally {
      rmSync(rootLogin, { recursive: true, force: true });
      rmSync(config, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("curb build --out", () => {
  const agentPath = "src/agent/agent.tsx";
  const agentSource = `import { Agent, SystemPrompt, defineAgent } from "curb";

export function App() {
  return (
    <Agent>
      <SystemPrompt>{\`You are a test agent.\`}</SystemPrompt>
    </Agent>
  );
}

export const agent = defineAgent({ app: App });
`;

  it.each([
    ["it is followed by another flag", ["--out", "--no-verify", "--no-trace"]],
    ["it is the last argument", ["--no-verify", "--no-trace", "--out"]],
    ["it is passed an empty argument", ["--out", ""]],
  ])("needs a value when %s", (_, args) => {
    expect(() => parseBuildArgs(args)).toThrow("curb build: --out needs a value.");
  });

  it.each(["relative", "absolute"])("rejects the project root as a %s output path", async (pathKind) => {
    const sentinel = "Keep this file.\n";
    const root = createTestProject({ [agentPath]: agentSource, "sentinel.txt": sentinel });
    try {
      const outDir = pathKind === "relative" ? join(root, ".") : root;
      await expect(
        runCurbBuild({ projectRoot: root, outDir, skipTrace: true, skipVerify: true }),
      ).rejects.toThrow("curb build: the output directory is the project root.");
      expect(readFileSync(join(root, agentPath))).toEqual(Buffer.from(agentSource));
      expect(readFileSync(join(root, "sentinel.txt"))).toEqual(Buffer.from(sentinel));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an output directory containing the project root", async () => {
    const parent = mkdtempSync(join(tmpdir(), "curb-build-parent-"));
    const root = join(parent, "project");
    const source = join(root, agentPath);
    const sentinelPath = join(parent, "sentinel.txt");
    const sentinel = "Keep the parent directory.\n";
    try {
      mkdirSync(join(root, "src", "agent"), { recursive: true });
      writeFileSync(source, agentSource);
      writeFileSync(sentinelPath, sentinel);

      await expect(
        runCurbBuild({ projectRoot: root, outDir: parent, skipTrace: true, skipVerify: true }),
      ).rejects.toThrow("curb build: the output directory contains the project root.");
      expect(readFileSync(source)).toEqual(Buffer.from(agentSource));
      expect(readFileSync(sentinelPath)).toEqual(Buffer.from(sentinel));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
