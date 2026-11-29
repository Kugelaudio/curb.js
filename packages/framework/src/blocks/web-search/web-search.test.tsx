import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, AgentAuthoringError, AgentSiteRuntime, WebSearch } from "../../index.js";
import { webSearchToolResult } from "./index.js";

const KEY = "sk-kugel-secret-that-must-never-print";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A stand-in AI gateway: answers `POST /v1/ai/search` with `answer(body)` and records each request. */
async function fakeGateway(answer: (body: Record<string, unknown>) => { status: number; body: unknown }) {
  const requests: { path: string | undefined; authorization: string | undefined; body: Record<string, unknown> }[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      requests.push({ path: req.url, authorization: req.headers.authorization, body });
      const { status, body: reply } = answer(body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const RESULTS = [
  { title: "Branch Mitte", url: "https://bank.example/mitte", snippet: "Open 9 to 18." },
  { title: "Branch Nord", url: "https://bank.example/nord", snippet: "Open 10 to 16." },
];

describe("<WebSearch>", () => {
  it("gives the model a web_search tool that searches on the AI gateway with the project key", async () => {
    const gateway = await fakeGateway(() => ({ status: 200, body: { results: RESULTS } }));
    vi.stubEnv("KUGELAUDIO_API_BASE", `${gateway.origin}/`);
    vi.stubEnv("KUGELAUDIO_API_KEY", KEY);
    try {
      const runtime = new AgentSiteRuntime(
        <Agent>
          <WebSearch results={2} />
        </Agent>,
      );
      const tool = runtime.snapshot().context.tools.find((entry) => entry.name === "web_search");
      expect(tool?.inputSchema).toMatchObject({ required: ["query"] });

      const { result } = await runtime.callTool("web_search", { query: "  opening hours branch Mitte " });

      expect(gateway.requests).toEqual([
        { path: "/v1/ai/search", authorization: `Bearer ${KEY}`, body: { query: "opening hours branch Mitte", count: 2 } },
      ]);
      expect(result.ok).toBe(true);
      expect(result.data).toEqual({ query: "opening hours branch Mitte", results: RESULTS });
    } finally {
      await gateway.close();
    }
  });

  it("refuses an empty query before anything is searched, telling the model what to send", async () => {
    const runtime = new AgentSiteRuntime(
      <Agent>
        <WebSearch />
      </Agent>,
    );
    const fetch = vi.spyOn(globalThis, "fetch");
    const { result } = await runtime.callTool("web_search", { query: "   " });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/web_search needs query/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a results prop outside 1 to 10 as the author's to fix", () => {
    expect(
      () =>
        new AgentSiteRuntime(
          <Agent>
            <WebSearch results={20} />
          </Agent>,
        ),
    ).toThrow(AgentAuthoringError);
  });
});

describe("a web search that fails", () => {
  const env = { KUGELAUDIO_API_KEY: KEY, KUGELAUDIO_API_BASE: "https://gateway.example" };

  it("tells the model to answer without it when the gateway refuses, and logs the code without the key", async () => {
    const error = vi.fn();
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: "INSUFFICIENT_CREDITS", message: "Your organization has no credits left." } }), { status: 402 }),
    );
    const result = await webSearchToolResult("web_search", { query: "weather Berlin" }, 5, { env, fetch, error });
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/unavailable right now\. Answer from what you already know/) });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("HTTP 402 INSUFFICIENT_CREDITS"));
    expect(JSON.stringify(error.mock.calls)).not.toContain(KEY);
  });

  it("gives up after its time limit, so the caller is not left waiting", async () => {
    const error = vi.fn();
    const fetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    const started = Date.now();
    const result = await webSearchToolResult("web_search", { query: "weather Berlin" }, 5, { env, fetch, error, timeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/did not answer in time/) });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("no answer within 0.05 s"));
  });

  it("goes on when the gateway cannot be reached", async () => {
    const error = vi.fn();
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    });
    const result = await webSearchToolResult("web_search", { query: "weather Berlin" }, 5, { env, fetch, error });
    expect(result.ok).toBe(false);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("ECONNREFUSED"));
  });

  it("asks nothing without KUGELAUDIO_API_KEY, and names the fix in the log", async () => {
    const error = vi.fn();
    const fetch = vi.fn();
    const result = await webSearchToolResult("web_search", { query: "weather Berlin" }, 5, { env: {}, fetch, error });
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/not set up for this agent/) });
    expect(fetch).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("KUGELAUDIO_API_KEY is not set"));
  });
});
