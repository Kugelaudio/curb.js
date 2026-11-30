import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, AgentAuthoringError, AgentSiteRuntime, WebSearch, type SearchProvider } from "../../index.js";
import { kugelaudio } from "../../providers.js";
import { kugelaudioSearch } from "../../kugelaudio-search.js";
import { WEB_SEARCH_BLOCK, webSearchToolResult } from "./index.js";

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

function agentWith(search: ReactNode) {
  return new AgentSiteRuntime(<Agent>{search}</Agent>);
}

describe("<WebSearch>", () => {
  it("gives the model a web_search tool that searches on the AI gateway with the project key by default", async () => {
    const gateway = await fakeGateway(() => ({ status: 200, body: { results: RESULTS } }));
    vi.stubEnv("KUGELAUDIO_API_BASE", `${gateway.origin}/`);
    vi.stubEnv("KUGELAUDIO_API_KEY", KEY);
    try {
      const runtime = agentWith(<WebSearch results={2} />);
      const tool = runtime.snapshot().context.tools.find((entry) => entry.name === "web_search");
      expect(tool?.inputSchema).toMatchObject({ required: ["query"] });
      expect(runtime.markedTools(WEB_SEARCH_BLOCK)).toEqual([
        { name: "web_search", mark: { block: WEB_SEARCH_BLOCK, provider: "kugelaudio", key: "KUGELAUDIO_API_KEY" } },
      ]);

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

  it("searches with a provider of the author's own, with the same query, count and result shape, and no KugelAudio key", async () => {
    const calls: { query: string; count: number; signal: AbortSignal }[] = [];
    const intranet: SearchProvider = {
      id: "intranet",
      key: "INTRANET_TOKEN",
      async search(query, { count, signal }) {
        calls.push({ query, count, signal });
        return [...RESULTS, { title: "Branch Süd", url: "https://bank.example/sued", snippet: "Closed." }, { title: "no url" } as never];
      },
    };
    vi.stubEnv("INTRANET_TOKEN", "t");
    vi.stubEnv("KUGELAUDIO_API_KEY", "");
    const runtime = agentWith(<WebSearch provider={intranet} results={2} />);
    expect(runtime.markedTools(WEB_SEARCH_BLOCK)[0]?.mark).toEqual({ block: WEB_SEARCH_BLOCK, provider: "intranet", key: "INTRANET_TOKEN" });

    const { result } = await runtime.callTool("web_search", { query: "branch hours" });

    expect(calls).toEqual([{ query: "branch hours", count: 2, signal: expect.any(AbortSignal) }]);
    expect(result).toMatchObject({ ok: true, data: { query: "branch hours", results: RESULTS } });
  });

  it("refuses an empty query before anything is searched, telling the model what to send", async () => {
    const search = vi.fn(async () => RESULTS);
    const runtime = agentWith(<WebSearch provider={{ id: "mine", search }} />);
    const { result } = await runtime.callTool("web_search", { query: "   " });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/web_search needs query/);
    expect(search).not.toHaveBeenCalled();
  });

  it("refuses a results prop outside 1 to 10, and a provider of the wrong shape, as the author's to fix", () => {
    expect(() => agentWith(<WebSearch results={20} />)).toThrow(AgentAuthoringError);
    for (const provider of [{ id: "x" }, { id: "", search: async () => [] }, { id: "x", key: "not a name", search: async () => [] }]) {
      expect(() => agentWith(<WebSearch provider={provider as unknown as SearchProvider} />)).toThrow(
        /WebSearch got a provider that is not a search provider/,
      );
    }
  });
});

describe("a web search that fails", () => {
  const env = { KUGELAUDIO_API_KEY: KEY, KUGELAUDIO_API_BASE: "https://gateway.example" };
  const query = { query: "weather Berlin" };

  it("tells the model to answer without it when the gateway refuses, and logs the code without the key", async () => {
    const error = vi.fn();
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: "INSUFFICIENT_CREDITS", message: "Your organization has no credits left." } }), { status: 402 }),
    );
    const result = await webSearchToolResult("web_search", query, 5, kugelaudioSearch({ env, fetch }), { env, error });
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
    const result = await webSearchToolResult("web_search", query, 5, kugelaudioSearch({ env, fetch }), { env, error, timeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/did not answer in time/) });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("no answer within 0.05 s"));
  });

  it("gives up on a provider of the author's own that ignores its signal, and aborts that signal", async () => {
    const error = vi.fn();
    let signal: AbortSignal | undefined;
    const stuck: SearchProvider = {
      id: "stuck",
      search: (_query, options) => {
        signal = options.signal;
        return new Promise(() => {});
      },
    };
    const result = await webSearchToolResult("web_search", query, 5, stuck, { env: {}, error, timeoutMs: 50 });
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/did not answer in time/) });
    expect(signal?.aborted).toBe(true);
    expect(error).toHaveBeenCalledWith("[curb] web search (stuck): no answer within 0.05 s");
  });

  it("goes on when a provider throws, or answers something that is not a list", async () => {
    const error = vi.fn();
    const throwing: SearchProvider = { id: "flaky", search: async () => Promise.reject(new Error("upstream said no")) };
    expect((await webSearchToolResult("web_search", query, 5, throwing, { env: {}, error })).ok).toBe(false);
    expect(error).toHaveBeenLastCalledWith("[curb] web search (flaky) failed: upstream said no");
    const odd = { id: "odd", search: async () => ({ results: [] }) } as unknown as SearchProvider;
    expect((await webSearchToolResult("web_search", query, 5, odd, { env: {}, error })).ok).toBe(false);
    expect(error).toHaveBeenLastCalledWith("[curb] web search (odd) failed: it returned no list of results");
  });

  it("goes on when the gateway cannot be reached", async () => {
    const error = vi.fn();
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    });
    const result = await webSearchToolResult("web_search", query, 5, kugelaudioSearch({ env, fetch }), { env, error });
    expect(result.ok).toBe(false);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("ECONNREFUSED"));
  });

  it("calls no provider whose declared key is unset, and names the fix in the log", async () => {
    const error = vi.fn();
    const fetch = vi.fn();
    const result = await webSearchToolResult("web_search", query, 5, kugelaudioSearch({ env: {}, fetch }), { env: {}, error });
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/not set up for this agent/) });
    expect(fetch).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("KUGELAUDIO_API_KEY is not set"));

    const search = vi.fn(async () => RESULTS);
    await webSearchToolResult("web_search", query, 5, { id: "intranet", key: "INTRANET_TOKEN", search }, { env: {}, error });
    expect(search).not.toHaveBeenCalled();
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining("INTRANET_TOKEN is not set, so <WebSearch> cannot search with intranet. Set INTRANET_TOKEN"));
  });

  it("kugelaudio.search() is the gateway search on KUGELAUDIO_API_KEY", () => {
    expect(kugelaudio.search()).toMatchObject({ id: "kugelaudio", key: "KUGELAUDIO_API_KEY", search: expect.any(Function) });
  });
});
