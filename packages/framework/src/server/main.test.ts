import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createTestProject } from "../cli/test-project.js";
import * as voiceHost from "../voice-host.js";
import {
  ConversationStore,
  detachConversationRecorder,
  recordedConversationId,
  setConversationSink,
} from "./conversation-store.js";
import { createAgentServer } from "./main.js";
import type { ServerMessage } from "./protocol.js";

/** An agent that loads but throws when it renders. */
const NOT_RENDERING = `import { Agent, defineAgent } from "curb";

export function App() {
  if (Date.now() > 0) throw new Error("boom in render");
  return <Agent />;
}

export const agent = defineAgent({ app: App, initialPath: "/" });
`;

const SKILL = `import { Text, type SkillMeta } from "curb";

export const meta: SkillMeta = { title: "Home", description: "Start here." };

export default function Home() {
  return <Text>Welcome.</Text>;
}
`;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function nextFrame<T extends ServerMessage["type"]>(socket: WebSocket, type: T) {
  return new Promise<Extract<ServerMessage, { type: T }>>((resolve) => {
    const receive = (data: WebSocket.RawData) => {
      const frame = JSON.parse(String(data)) as ServerMessage;
      if (frame.type !== type) return;
      socket.off("message", receive);
      resolve(frame as Extract<ServerMessage, { type: T }>);
    };
    socket.on("message", receive);
  });
}

describe("preview conversation recording", () => {
  it.each(["superseded reset", "disconnected reset", "aborted rewind"])(
    "skips recording after a %s",
    async (scenario) => {
      const store = new ConversationStore(":memory:");
      setConversationSink(store);
      const build = voiceHost.createPreviewAgentBundle;
      const create = vi.spyOn(voiceHost, "createPreviewAgentBundle");
      let server: Awaited<ReturnType<typeof createAgentServer>> | undefined;
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });

      try {
        server = await createAgentServer({
          dev: { publicUrl: "http://127.0.0.1:4000", onActivity: () => {}, quiet: true },
        });
        await server.listen();
        const socket = new WebSocket(`ws://127.0.0.1:${server.port()}/`);
        const active = (await nextFrame(socket, "conversations")).active;
        const { session } = await create.mock.results[0]!.value;
        session.recordHeard("user", "First question");
        session.recordHeard("assistant", "First answer");
        session.recordHeard("user", "Second question");
        session.recordHeard("assistant", "Second answer");
        await vi.waitFor(() => expect(store.listConversations(10)).toHaveLength(1));

        let markBuilt!: (bundle: Awaited<ReturnType<typeof build>>) => void;
        const built = new Promise<Awaited<ReturnType<typeof build>>>((resolve) => { markBuilt = resolve; });
        create.mockImplementationOnce(async (...args) => {
          const bundle = await build(...args);
          markBuilt(bundle);
          await blocked;
          return bundle;
        });

        const request = scenario === "aborted rewind" ? { type: "rewind", index: 2, rerun: false } : { type: "reset" };
        socket.send(JSON.stringify(request));
        const abandoned = await built;

        if (scenario === "superseded reset") {
          const selected = nextFrame(socket, "conversations");
          socket.send(JSON.stringify({ type: "select_conversation", id: active }));
          expect((await selected).active).toBe(active);
        } else if (scenario === "disconnected reset") {
          const closed = once(socket, "close");
          socket.close();
          await closed;
          // The client's close can land before the server's socket emits its own; the server
          // has seen the disconnect once it detached the live session's recorder.
          await vi.waitFor(() => expect(recordedConversationId(session)).toBeNull());
        } else {
          session.recordHeard("assistant", "The live transcript advanced.");
        }

        const refused = scenario === "aborted rewind" ? nextFrame(socket, "error") : undefined;
        release();
        if (refused) expect(await refused).toMatchObject({ scope: "protocol" });
        else await new Promise<void>((resolve) => setImmediate(resolve));

        // A retained recorder would still persist a message from this abandoned session.
        if (scenario !== "aborted rewind") abandoned.session.recordHeard("user", "Abandoned message");
        await detachConversationRecorder(abandoned.session);
        const records = store.listConversations(10);
        expect(records).toHaveLength(1);
        if (scenario === "aborted rewind") {
          await vi.waitFor(() => expect(store.listMessages(records[0]!.id).at(-1)?.content)
            .toBe("The live transcript advanced."));
        }
      } finally {
        release();
        await server?.reload([]);
        create.mockRestore();
        setConversationSink(null);
        store.close();
      }
    },
    15_000,
  );
});

/**
 * `curb server` is a server for clients other than the preview: a client it cannot start a
 * conversation for gets an error frame and a closed socket, as before `curb dev` learned to
 * keep its page connected (`agent_unavailable`) until a save reloads the agent.
 */
describe("curb server when no conversation can start", () => {
  const root = createTestProject({ "src/agent/agent.tsx": NOT_RENDERING, "src/agent/skill.tsx": SKILL });
  let server: ChildProcess | undefined;
  let output = "";
  let port = 0;
  let sqliteResult: Promise<{ code: number | null; output: string }> | undefined;

  beforeAll(async () => {
    const bin = fileURLToPath(new URL("../../bin/curb.js", import.meta.url));
    // Run the SQLite-store boot refusal concurrently with booting the main test server.
    const dbPath = join(root, "conversations.db");
    writeFileSync(dbPath, "SQLite format 3\0");
    const [mainPort, sqlitePort] = await Promise.all([freePort(), freePort()]);
    port = mainPort;

    const sqliteEnv: NodeJS.ProcessEnv = { ...process.env, KUGEL_CONVERSATIONS_DB: dbPath };
    delete sqliteEnv.AGENT_PROJECT_DIR;
    delete sqliteEnv.TSX_TSCONFIG_PATH;
    // The store is off under the test runner; this test needs it.
    delete sqliteEnv.VITEST;
    const sqliteProc = spawn(process.execPath, [bin, "server", "--port", String(sqlitePort)], {
      cwd: root,
      env: sqliteEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let sqliteOutput = "";
    sqliteProc.stdout!.on("data", (chunk) => (sqliteOutput += String(chunk)));
    sqliteProc.stderr!.on("data", (chunk) => (sqliteOutput += String(chunk)));
    sqliteResult = new Promise((resolve) => sqliteProc.once("exit", (code) => resolve({ code, output: sqliteOutput })));

    const env: NodeJS.ProcessEnv = { ...process.env, KUGEL_CONVERSATIONS_DB: "off" };
    delete env.AGENT_PROJECT_DIR;
    delete env.TSX_TSCONFIG_PATH;
    server = spawn(process.execPath, [bin, "server", "--port", String(port)], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    server.stdout!.on("data", (chunk) => (output += String(chunk)));
    server.stderr!.on("data", (chunk) => (output += String(chunk)));
    const deadline = Date.now() + 90_000;
    while (!output.includes("Ready in")) {
      if (Date.now() > deadline || server.exitCode !== null) throw new Error(`curb server did not start:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, 120_000);

  afterAll(async () => {
    if (server && server.exitCode === null) {
      const exited = new Promise((resolve) => server!.once("exit", resolve));
      server.kill("SIGTERM");
      await exited;
    }
    await sqliteResult;
    rmSync(root, { recursive: true, force: true });
  });

  /** An older curb's history, which the store refuses, at KUGEL_CONVERSATIONS_DB. */
  it("stops at boot on an SQLite conversation store and says what to do, instead of failing every conversation", async () => {
    const { code, output: sqliteOutput } = await sqliteResult!;

    expect(code).not.toBe(0);
    expect(sqliteOutput).toMatch(/is an SQLite database from an older curb/);
    expect(sqliteOutput).toContain("[AGENT_CONVERSATION_STORE_SQLITE]");
    expect(sqliteOutput).toMatch(/Fix: Point KUGEL_CONVERSATIONS_DB at a new file/);
    expect(sqliteOutput).not.toContain("Ready in");
  }, 120_000);

  it("answers with an error frame and closes the socket", async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
    const frames: ServerMessage[] = [];
    socket.on("message", (data) => frames.push(JSON.parse(String(data)) as ServerMessage));
    const code = await new Promise<number>((resolve, reject) => {
      socket.on("close", (closeCode) => resolve(closeCode));
      socket.on("error", reject);
      setTimeout(() => reject(new Error(`the socket stayed open:\n${output}`)), 30_000).unref();
    });

    expect(frames).toEqual([{ type: "error", scope: "llm", message: expect.stringMatching(/^Failed to start session: .*boom in render/) }]);
    expect(code).toBe(1005);
  }, 60_000);

  it("refuses a browser connection from a foreign origin before it reaches the agent", async () => {
    let opened = false;
    let failed = "";
    const frames: ServerMessage[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { origin: "https://evil.example" });
    socket.on("open", () => (opened = true));
    socket.on("message", (data) => frames.push(JSON.parse(String(data)) as ServerMessage));
    socket.on("error", (error) => (failed = error.message));
    await new Promise<void>((resolve, reject) => {
      socket.on("close", () => resolve());
      setTimeout(() => reject(new Error(`the socket stayed open:\n${output}`)), 30_000).unref();
    });

    expect(opened).toBe(false);
    expect(failed).toContain("403");
    expect(frames).toEqual([]);
  }, 60_000);

  it("shows what an OAuth callback names as text, never as markup", async () => {
    const injected = `<script>alert("x")</script><img src=x onerror='y'>`;
    const response = await fetch(
      `http://127.0.0.1:${port}/oauth/callback?error=${encodeURIComponent(injected)}`,
    );
    const page = await response.text();

    expect(response.status).toBe(400);
    expect(page).not.toContain("<script>");
    expect(page).not.toContain("<img");
    expect(page).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&lt;img src=x onerror=&#39;y&#39;&gt;");
  });

  it("answers a malformed speech request without the parser's own message", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/tts`, { method: "POST", body: "{not json" });

    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Expected JSON body { "text": "…" }.');
  });

  it.each([false, true])("answers 400 to a malformed request target (upgrade: %s), without crashing", async (upgrade) => {
    const status = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(`GET http://[ HTTP/1.1\r\nHost: localhost\r\n${upgrade ? "Connection: Upgrade\r\nUpgrade: websocket" : "Connection: close"}\r\n\r\n`);
      });
      let raw = "";
      socket.on("data", (chunk) => (raw += String(chunk)));
      socket.on("close", () => resolve(raw.split("\r\n")[0]));
      socket.on("error", reject);
    });

    expect(status).toContain("400");
    // The process is still up: a malformed target must be a 400, not an uncaught exception.
    expect(server!.exitCode).toBeNull();
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
  }, 60_000);
});
