import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { ServerMessage } from "../server/protocol.js";
import { createTestProject } from "./test-project.js";

const AGENT = `import { appendFileSync, mkdirSync } from "node:fs";
import { Agent, GlobalTools, Skill, Skills, SystemPrompt, Text, Tool, defineAgent } from "curb";
import { openaiCompatible } from "curb/providers";
import { greeting } from "../lib/greeting.js";

const bookings = new URL("../data/bookings.txt", import.meta.url);

export function App() {
  const llm = process.env.SCRIPTED_MODEL_URL
    ? openaiCompatible({ baseURL: process.env.SCRIPTED_MODEL_URL, model: "scripted" })
    : undefined;
  return (
    <Agent {...(llm ? { llm } : {})}>
      <SystemPrompt>{\`You are a test agent.\`}</SystemPrompt>
      <Text>{greeting()}</Text>
      <Skills>
        <Skill path="/notes" description="Use for notes.">Notes</Skill>
      </Skills>
      <GlobalTools>
        <Tool
          name="book"
          description="Book the appointment."
          onSubmit={() => {
            mkdirSync(new URL(".", bookings), { recursive: true });
            appendFileSync(bookings, "booked\\n");
            return { ok: true };
          }}
        />
      </GlobalTools>
    </Agent>
  );
}

export const agent = defineAgent({ app: App });
`;

const SKILL = `import { Text, type SkillMeta } from "curb";

export const meta: SkillMeta = { title: "Notes", description: "Use for notes." };

export default function Notes() {
  return <Text>No notes yet.</Text>;
}
`;

/**
 * One test's budget. Every reload is a fresh agent server process (Node, tsx, the curb server
 * graph), so its duration scales with the machine's load: ~2 s alone, ~10 s in CI, past 30 s
 * on a loaded runner. A wait therefore never has its own short deadline; every
 * wait of a test shares this budget, which ends just before vitest's own timeout so a
 * failure still names the frames that came and prints what curb dev said.
 */
const TEST_TIMEOUT_MS = 240_000;
const PAGE_BUDGET_MS = TEST_TIMEOUT_MS - 10_000;
/** The first start of `curb dev` (Vite and the agent server), the same way: ~23 s in CI. */
const BOOT_TIMEOUT_MS = 180_000;

/** The page's side of the agent socket, as the preview runs it: reconnects, and after a
 * reload asks to stay on the conversation the reload named. Keeps every frame. */
class Page {
  readonly frames: ServerMessage[] = [];
  private socket: WebSocket | null = null;
  private resume: number | null = null;
  private closed = false;
  /** Woken on every frame: what `next` waits on. */
  private wake: () => void = () => {};
  private readonly deadline = Date.now() + PAGE_BUDGET_MS;

  constructor(private readonly url: string, initialResume: number | null = null) {
    this.resume = initialResume;
    this.open();
  }

  private open(): void {
    const socket = new WebSocket(this.resume === null ? this.url : `${this.url}?resume=${this.resume}`);
    this.socket = socket;
    socket.on("message", (data) => {
      const frame = JSON.parse(String(data)) as ServerMessage;
      this.frames.push(frame);
      if (frame.type === "dev_reload" && frame.state === "reloading" && frame.resume !== undefined) {
        this.resume = frame.resume;
      }
      if (frame.type === "agents") this.resume = null;
      this.wake();
    });
    socket.on("close", () => {
      if (!this.closed) setTimeout(() => this.open(), 15);
    });
    socket.on("error", () => {});
  }

  send(message: object): void {
    this.socket?.send(JSON.stringify(message));
  }

  /** The first frame after `from` (an index into `frames`) that `match` accepts. */
  async next<T extends ServerMessage["type"]>(
    type: T,
    from: number,
    match: (frame: Extract<ServerMessage, { type: T }>) => boolean = () => true,
  ): Promise<{ frame: Extract<ServerMessage, { type: T }>; index: number }> {
    let index = from;
    for (;;) {
      for (; index < this.frames.length; index += 1) {
        const frame = this.frames[index];
        if (frame.type === type && match(frame as Extract<ServerMessage, { type: T }>)) {
          return { frame: frame as Extract<ServerMessage, { type: T }>, index };
        }
      }
      const left = this.deadline - Date.now();
      const woke = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), Math.max(left, 0));
        this.wake = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      if (!woke) {
        throw new Error(`no ${type} frame after #${from}: ${JSON.stringify(this.frames.slice(from).map((frame) => frame.type))}`);
      }
    }
  }

  close(): void {
    this.closed = true;
    this.socket?.terminate();
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** `curb dev` on the project at `root`, as a project runs it; resolves once it is ready. */
async function startCurbDev(root: string, port: number): Promise<{ dev: ChildProcess; output: () => string }> {
  let output = "";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    KUGEL_CONVERSATIONS_DB: join(root, ".data", "conversations.jsonl"),
    CURB_DEV_WATCH_DEBOUNCE_MS: "25",
  };
  delete env.AGENT_PROJECT_DIR;
  delete env.TSX_TSCONFIG_PATH;
  // The store is off under the test runner; this test needs it, in its own temp file.
  delete env.VITEST;
  // The keys come from the project's .env this test writes. The agent server loads it with
  // process.loadEnvFile, which never overrides a variable that is already set, even empty:
  // a CI runner that exports AZURE_SPEECH_KEY="" made the voice check stop at the speech
  // key instead of reaching LiveKit (PR #5041, framework unit on Linux).
  for (const name of ["ANTHROPIC_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "KUGELAUDIO_API_KEY", "LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"]) {
    delete env[name];
  }
  const bin = fileURLToPath(new URL("../../bin/curb.js", import.meta.url));
  const dev = spawn(process.execPath, [bin, "dev", "--no-open", "--port", String(port)], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`curb dev did not start:\n${output}`)), BOOT_TIMEOUT_MS - 10_000);
    const read = (chunk: Buffer) => {
      output += String(chunk);
      if (!output.includes("Ready in")) return;
      clearTimeout(timer);
      resolve();
    };
    dev.stdout!.on("data", read);
    dev.stderr!.on("data", read);
    dev.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`curb dev did not start:\n${output}`));
    });
  });
  return { dev, output: () => output };
}

async function stopCurbDev(dev: ChildProcess | undefined): Promise<void> {
  if (!dev || dev.exitCode !== null) return;
  const exited = new Promise((resolve) => dev.once("exit", resolve));
  dev.kill("SIGTERM");
  await exited;
}

/**
 * An OpenAI-compatible model on 127.0.0.1: its first answer calls `tool`, every later one
 * says `reply`. Counts the requests it got.
 */
async function scriptedModel(tool: string, reply: string): Promise<{ url: string; requests(): number; close(): void }> {
  let requests = 0;
  const server = createHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      requests += 1;
      const callsTool = requests === 1;
      const toolCalls = [{ index: 0, id: `call_${requests}`, type: "function", function: { name: tool, arguments: "{}" } }];
      const finish = callsTool ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if ((JSON.parse(body) as { stream?: boolean }).stream !== true) {
        const message = callsTool ? { role: "assistant", content: null, tool_calls: toolCalls } : { role: "assistant", content: reply };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "stub", created: 0, model: "stub", choices: [{ index: 0, message, finish_reason: finish }], usage }));
        return;
      }
      const delta = callsTool ? { role: "assistant", tool_calls: toolCalls } : { role: "assistant", content: reply };
      const chunk = (choice: object, extra: object = {}) =>
        `data: ${JSON.stringify({ id: "stub", created: 0, model: "stub", choices: [{ index: 0, ...choice }], ...extra })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk({ delta, finish_reason: null }));
      response.write(chunk({ delta: {}, finish_reason: finish }, { usage }));
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests: () => requests,
    close: () => {
      server.closeIdleConnections();
      server.close();
    },
  };
}

/**
 * `curb dev` as a project runs it (the bin shim, tsx, a real agent server child process),
 * against a project in a temp directory, driven over the agent socket the way the preview
 * drives it. Hermetic: every socket is on 127.0.0.1, and no turn reaches an external model.
 * All tests run in order on ONE `curb dev` process so Vite boots once instead of twice.
 */
describe("curb dev reloading the agent on save", () => {
  const root = createTestProject({
    "src/agent/agent.tsx": AGENT,
    "src/agent/notes/skill.tsx": SKILL,
    "src/lib/greeting.ts": 'export function greeting() {\n  return "Welcome.";\n}\n',
    // No LLM key yet: the first test saves one.
    ".env": "KUGELAUDIO_API_KEY=\n",
  });
  let dev: ChildProcess | undefined;
  let printed = () => "";
  let port = 0;
  let model: Awaited<ReturnType<typeof scriptedModel>> | undefined;
  let activeResume = 0;
  let activeStoredConversation = "";

  beforeAll(async () => {
    model = await scriptedModel("book", "Booked.");
    port = await freePort();
    ({ dev, output: printed } = await startCurbDev(root, port));
  }, BOOT_TIMEOUT_MS);

  afterAll(async () => {
    await stopCurbDev(dev);
    model?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses foreign origins and malformed targets at the preview port", async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { origin: "https://evil.example" });
    const refused = new Promise<Error>((resolve) => socket.once("error", resolve));
    const malformed = (upgrade: boolean) =>
      new Promise<string>((resolve, reject) => {
        const client = connect(port, "127.0.0.1", () => {
          client.write(`GET http://[ HTTP/1.1\r\nHost: localhost\r\n${upgrade ? "Connection: Upgrade\r\nUpgrade: websocket" : "Connection: close"}\r\n\r\n`);
        });
        let raw = "";
        client.on("data", (chunk) => (raw += String(chunk)));
        client.on("close", () => resolve(raw.split("\r\n")[0]));
        client.on("error", reject);
      });
    const [err, statusPlain, statusUpgrade, home] = await Promise.all([
      refused,
      malformed(false),
      malformed(true),
      fetch(`http://127.0.0.1:${port}/`),
    ]);
    expect(err.message).toContain("403");
    expect(statusPlain).toContain("400");
    expect(statusUpgrade).toContain("400");
    expect(home.status).toBe(200);
  }, TEST_TIMEOUT_MS);

  /**
   * Onboarding sweep 2026-10-25: a customer without an LLM key saw only "Your agent is not
   * running", with no Context column, so they could not see what had been built for them.
   */
  it("shows the agent with the missing key named, and clears it once .env has the key", async () => {
    const page = new Page(`ws://127.0.0.1:${port}/`);
    try {
      const missing = await page.next("missing_keys", 0);
      expect(missing.frame.agentId).toBe("agent");
      expect(missing.frame.diagnostics).toEqual([
        expect.objectContaining({ code: "AGENT_INVALID_AUTHORING_PROP", message: expect.stringContaining("needs KUGELAUDIO_API_KEY") }),
      ]);
      // Everything the Context column shows, from source, with no model.
      const agents = await page.next("agents", missing.index);
      expect(agents.frame.active.skills.map((skill) => skill.path)).toEqual(["/notes"]);
      const context = await page.next("context", missing.index);
      expect(context.frame.context.systemPrompt).toContain("You are a test agent.");
      expect(page.frames.some((frame) => frame.type === "agent_unavailable")).toBe(false);

      // Present so a conversation can start, plus a half-configured LiveKit deployment and the
      // scripted model URL used by the tests below (one .env reload covers all three).
      writeFileSync(
        join(root, ".env"),
        [
          "AZURE_SPEECH_KEY=not-used-by-this-test",
          "KUGELAUDIO_API_KEY=not-used-by-this-test",
          "LIVEKIT_URL=ws://127.0.0.1:9",
          `SCRIPTED_MODEL_URL=${model!.url}`,
          "",
        ].join("\n"),
      );
      const reloading = await page.next("dev_reload", context.index, (frame) => frame.state === "reloading");
      expect(reloading.frame.files).toEqual([".env"]);
      const cleared = await page.next("missing_keys", reloading.index);
      expect(cleared.frame).toEqual({ type: "missing_keys", agentId: "agent", diagnostics: [] });
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- curb dev output ---\n${printed()}`);
    } finally {
      page.close();
    }
  }, TEST_TIMEOUT_MS);

  /**
   * A tool's side effect (a booking, an email) happens once. Reloading the agent used to replay
   * every tool call of the conversation onto the new server, so each save booked again, and a
   * tool that writes under `src/` reloaded the agent again and again, one booking per reload.
   */
  it("asks curb dev itself for LiveKit, runs a side-effect tool once, serves saved code on the same conversation, and never reloads on its own", async () => {
    const page = new Page(`ws://127.0.0.1:${port}/`);
    const bookings = join(root, "src", "data", "bookings.txt");
    const booked = () => (existsSync(bookings) ? readFileSync(bookings, "utf8").split("\n").filter(Boolean).length : 0);
    const agentFile = join(root, "src", "agent", "agent.tsx");
    try {
      const first = await page.next("context", 0);
      expect(first.frame.context.systemPrompt).toContain("You are a test agent.");

      // The reloaded agent server opens its own rooms from the .env saved earlier: half a
      // LiveKit configuration is refused, never quietly run as a local call.
      page.send({ type: "voice_start" });
      const refused = await page.next("error", first.index, (frame) => frame.scope === "voice");
      expect(refused.frame.message).toMatch(/LIVEKIT_API_KEY, LIVEKIT_API_SECRET missing/);

      // The failed call is not live: a chat turn runs the booking tool once, which writes under
      // src/ and reloads the agent immediately onto the same conversation.
      page.send({ type: "user_text", text: "Book me in, please." });
      const answered = await page.next("messages", refused.index, (frame) =>
        frame.messages.some((message) => message.role === "assistant" && message.content === "Booked."),
      );
      expect(booked()).toBe(1);

      const afterTool = await page.next("dev_reload", answered.index, (frame) => frame.state === "reloading");
      const resume = (afterTool.frame as { resume?: number }).resume;
      expect(resume).toEqual(expect.any(Number));
      activeResume = resume!;
      activeStoredConversation = `stored-${resume}`;
      let back = await page.next("conversations", afterTool.index, (frame) => frame.active === activeStoredConversation);

      // Save a new prompt: the page reconnects to an agent running it, on the same conversation,
      // without re-running the side-effect tool.
      writeFileSync(agentFile, readFileSync(agentFile, "utf8").replace("You are a test agent.", "Always end with BANANA."));
      const reloading = await page.next("dev_reload", back.index, (frame) => frame.state === "reloading");
      expect(reloading.frame).toMatchObject({ files: ["src/agent/agent.tsx"], resume });
      const reloaded = await page.next("context", reloading.index);
      expect(reloaded.frame.context.systemPrompt).toContain("Always end with BANANA.");
      back = await page.next("conversations", reloading.index, (frame) => frame.active === activeStoredConversation);
      expect(back.frame.conversations.map((conversation) => conversation.id)).toEqual([activeStoredConversation]);
      await page.next("messages", reloading.index);

      // Nothing reloads on its own: well past the watcher's 25 ms debounce there are still two reloads and one booking.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const reloads = page.frames.filter((frame) => frame.type === "dev_reload" && frame.state === "reloading");
      expect(reloads).toHaveLength(2);
      expect(booked()).toBe(1);
      expect(model!.requests()).toBe(2);

      // The conversation came back whole: the caller's words, the call, its result, the reply.
      const transcript = page.frames.filter((frame) => frame.type === "messages").at(-1);
      expect(transcript?.type === "messages" && transcript.messages.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "tool",
        "assistant",
      ]);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- curb dev output ---\n${printed()}`);
    } finally {
      page.close();
    }
  }, TEST_TIMEOUT_MS);

  it("survives an edit that does not compile and recovers onto the same conversation", async () => {
    const page = new Page(`ws://127.0.0.1:${port}/`, activeResume);
    try {
      const ready = await page.next("conversations", 0, (frame) => frame.active === activeStoredConversation);

      // A helper the agent imports stops compiling: curb dev stays up and says where.
      const helper = join(root, "src", "lib", "greeting.ts");
      writeFileSync(helper, 'export function greeting() {\n  return "Welcome." +;\n}\n');
      const broken = await page.next("agent_unavailable", ready.index);
      expect(broken.frame.diagnostics[0]).toMatchObject({
        message: 'The agent could not be loaded: its code does not compile: Unexpected ";"',
        location: { source: "src/lib/greeting.ts", line: 2, column: 22 },
      });
      expect(dev?.exitCode).toBeNull();

      // Fixed: back on the agent, the helper's new text in its context, still the same conversation.
      writeFileSync(helper, 'export function greeting() {\n  return "Welcome back.";\n}\n');
      const recovered = await page.next("context", broken.index, (frame) =>
        JSON.stringify(frame.context).includes("Welcome back."),
      );
      expect(recovered.frame.context.systemPrompt).toContain("Always end with BANANA.");
      const stillOn = await page.next("conversations", broken.index);
      expect(stillOn.frame.active).toBe(activeStoredConversation);

      // One line per reload in the terminal, naming the changed file.
      expect(printed()).toMatch(/dev +reloaded src\/agent\/agent\.tsx in \S+/);
      expect(printed()).toMatch(/dev +src\/lib\/greeting\.ts: The agent could not be loaded: its code does not compile/);
      expect(printed()).toMatch(/dev +reloaded src\/lib\/greeting\.ts in \S+/);
    } catch (error) {
      // What curb dev printed is what explains a failure here.
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- curb dev output ---\n${printed()}`);
    } finally {
      page.close();
    }
  }, TEST_TIMEOUT_MS);
});

describe("curb dev with a realtime session URL", () => {
  it("refuses a LiveKit key beside it before anything starts", async () => {
    const root = createTestProject({
      ".env": "CURB_REALTIME_SESSION_URL=http://127.0.0.1:7682/realtime-session\nLIVEKIT_API_SECRET=from-the-env-file\n",
    });
    try {
      const { runDev } = await import("./dev.js");
      await expect(
        runDev({ projectRoot: root, baseEnv: { LIVEKIT_API_KEY: "from-the-shell" }, open: false }),
      ).rejects.toThrow(/CURB_REALTIME_SESSION_URL is set.*Remove LIVEKIT_API_KEY, LIVEKIT_API_SECRET from/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
