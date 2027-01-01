import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAnthropic } from "@ai-sdk/anthropic";
import { generateText, InvalidToolInputError, NoSuchToolError, type TextStreamPart, type ToolSet } from "ai";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentAuthoringError } from "../authoring.js";
import { kugelaudio, openai, openaiCompatible } from "../providers.js";
import {
  assertLlmCredential,
  mapToolCalls,
  readAgentStream,
  resetStrictToolsForTests,
  runAiSdkAgent,
  streamAiSdkAgent,
  warmLlmSdk,
  warnUnspokenStep,
  anthropicOptions,
} from "./ai-sdk.js";
import type { AgentRunRequest, AgentRunResponse, AgentStreamPart } from "./types.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

async function readAll(parts: unknown[]) {
  async function* source() {
    for (const part of parts) yield part as TextStreamPart<ToolSet>;
  }
  const stream = readAgentStream(source());
  const yielded: AgentStreamPart[] = [];
  for (let next = await stream.next(); ; next = await stream.next()) {
    if (next.done) return { yielded, response: next.value as AgentRunResponse };
    yielded.push(next.value);
  }
}

describe("readAgentStream", () => {
  it("passes text on as it streams and announces each tool call as soon as it opens", async () => {
    const { yielded, response } = await readAll([
      { type: "text-delta", id: "t1", text: "Let me check! " },
      { type: "tool-input-start", id: "c1", toolName: "lookup_order" },
      { type: "tool-input-delta", id: "c1", delta: '{"id":"7"}' },
      { type: "tool-call", toolCallId: "c1", toolName: "lookup_order", input: { id: "7" } },
    ]);

    expect(yielded).toEqual([
      { delta: "Let me check. ", text: "Let me check. " },
      { type: "tool-input-start", toolName: "lookup_order" },
    ]);
    expect(response).toEqual({
      text: "Let me check.",
      toolCalls: [{ id: "c1", name: "lookup_order", input: { id: "7" } }],
    });
  });

  it("fails the step on a provider error part instead of ending it empty", async () => {
    await expect(readAll([{ type: "error", error: new Error("overloaded_error") }])).rejects.toThrow("overloaded_error");
  });
});

describe("warmLlmSdk", () => {
  it("preloads SDK modules without requiring credentials", async () => {
    vi.stubEnv("KUGELAUDIO_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    await expect(warmLlmSdk(kugelaudio.llm())).resolves.toBeUndefined();
    await expect(warmLlmSdk(openai("gpt-5"))).resolves.toBeUndefined();
    await expect(warmLlmSdk(openaiCompatible({ model: "llama3.3", baseURL: "http://127.0.0.1:11434/v1" }))).resolves.toBeUndefined();
  });
});

describe("assertLlmCredential", () => {
  it("refuses an LLM whose key this process lacks, naming the variable", () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    let thrown: unknown;
    try {
      assertLlmCredential(openai("gpt-5"));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AgentAuthoringError);
    const { diagnostic } = thrown as AgentAuthoringError;
    expect(diagnostic.message).toContain('openai("gpt-5")');
    expect(diagnostic.message).toContain("OPENAI_API_KEY");
    expect(diagnostic.fix).toContain("OPENAI_API_KEY");
    // Where to get one, so the fix does not end at "set it".
    expect(diagnostic.fix).toContain("Get a key at https://platform.openai.com/api-keys. ");
  });

  it("passes when the key is set", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    expect(() => assertLlmCredential(openai("gpt-5"))).not.toThrow();
  });
});

describe("mapToolCalls", () => {
  it("keeps valid calls as they are", () => {
    expect(mapToolCalls([{ toolCallId: "c1", toolName: "ping", input: { a: 1 } }])).toEqual([
      { id: "c1", name: "ping", input: { a: 1 } },
    ]);
  });

  it("keeps an unknown-tool call and says what went wrong, so the model can correct it", () => {
    const [call] = mapToolCalls([
      {
        toolCallId: "c2",
        toolName: "book_flight",
        input: { to: "BER" },
        invalid: true,
        error: new NoSuchToolError({ toolName: "book_flight", availableTools: ["ping"] }),
      },
    ]);
    expect(call).toEqual({
      id: "c2",
      name: "book_flight",
      input: { to: "BER" },
      error: 'Unknown tool "book_flight". Call only the tools you currently have.',
    });
  });

  it("feeds back the validation detail of an invalid input, with unparsable input as {}", () => {
    const [call] = mapToolCalls([
      {
        toolCallId: "c3",
        toolName: "ping",
        input: "{not json",
        invalid: true,
        error: new InvalidToolInputError({
          toolName: "ping",
          toolInput: "{not json",
          cause: new Error("Unexpected token n"),
          message: "Invalid input for tool ping: Unexpected token n",
        }),
      },
    ]);
    expect(call?.input).toEqual({});
    expect(call?.error).toContain('Invalid input for "ping": Invalid input for tool ping: Unexpected token n');
    expect(call?.error).toContain("matches its schema");
  });
});

/** A local OpenAI-compatible chat endpoint that records each request body and answers
 * "Hallo." (as SSE when the request streams). `refuseStrict`: a request with a strict tool is
 * refused as a grammar the endpoint cannot compile, as vLLM's answer to an unsupported pattern. */
async function fakeChatEndpoint({ refuseStrict = false }: { refuseStrict?: boolean } = {}) {
  const bodies: Record<string, unknown>[] = [];
  const requests: { path: string | undefined; authorization: string | undefined }[] = [];
  /** The client port of each request: the same port twice means the connection was reused. */
  const clientPorts: (number | undefined)[] = [];
  const server: Server = createServer((req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization });
    clientPorts.push(req.socket.remotePort);
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      if (refuseStrict && strictTools(body).some(Boolean)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid grammar specification: 'triggers'", type: "BadRequestError", code: 400 } }));
        return;
      }
      const head = { id: "c1", created: 0, model: body.model };
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunks = [
          { ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Hallo." }, finish_reason: null }] },
          { ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ];
        // The usage chunk comes only when the request asks for it, as on a real endpoint.
        const asked = (body.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;
        const usage = { ...head, object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8, prompt_tokens_details: { cached_tokens: 3 } } };
        res.end(`${[...chunks, ...(asked ? [usage] : [])].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ...head,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "Hallo." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8, prompt_tokens_details: { cached_tokens: 3 } },
        }),
      );
    });
  });
  // A real front end holds an idle connection far longer than node:http's 5 s, and many send
  // no Keep-Alive hint (node:http sends one, and undici would follow it): 0 does both.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    baseURL: `http://127.0.0.1:${port}/v1`,
    bodies,
    requests,
    clientPorts,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      }),
  };
}

/** Each tool's `strict` in a request body, undefined where it is not sent. */
function strictTools(body: Record<string, unknown>): (boolean | undefined)[] {
  return ((body.tools ?? []) as { function: { strict?: boolean } }[]).map((entry) => entry.function.strict);
}

const turn: AgentRunRequest = {
  systemPrompt: "You answer the phone.",
  skillTitle: "",
  stateSnapshot: [],
  tools: [
    {
      id: "lookup",
      name: "lookup_customer",
      description: "Find a customer.",
      inputSchema: { type: "object", properties: { number: { type: "string" } }, required: ["number"] },
      scope: "global",
    },
  ],
  messages: [{ role: "user", content: "Hallo, wer bist du?" }],
};

async function drain(stream: AsyncGenerator<AgentStreamPart, AgentRunResponse>): Promise<AgentRunResponse> {
  for (let next = await stream.next(); ; next = await stream.next()) {
    if (next.done) return next.value;
  }
}

describe("anthropicOptions", () => {
  it.each([
    ["claude-haiku-5-5", { type: "disabled" }, undefined],
    ["claude-sonnet-5-5", { type: "between_tools" }, undefined],
    ["claude-sonnet-5-6", { type: "adaptive" }, "low"],
    ["claude-opus-5-6", { type: "adaptive" }, "low"],
    ["claude-opus-5-5", undefined, "low"],
    ["claude-fable-5-2", undefined, "low"],
  ])("asks %s for the least thinking it accepts", async (model, thinking, effort) => {
    let body: { thinking?: unknown; output_config?: { effort?: string } } = {};
    const provider = createAnthropic({
      apiKey: "test",
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response("{}", { status: 400 });
      },
    });
    await expect(
      generateText({ model: provider(model), prompt: "hi", maxRetries: 0, providerOptions: { anthropic: anthropicOptions(model) } }),
    ).rejects.toThrow();
    // Left out, a model that always thinks uses its only mode, adaptive.
    if (thinking) expect(body.thinking).toMatchObject(thinking);
    else expect(body.thinking).toBeUndefined();
    expect(body.output_config?.effort).toBe(effort);
  });
});

describe("openaiCompatible request body", () => {
  it("sends reasoning_effort, the sampling fields and the extra body fields beside Curb's own", async () => {
    vi.stubEnv("AGENT_LLM_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    const endpoint = await fakeChatEndpoint();
    try {
      const llm = openaiCompatible({
        baseURL: endpoint.baseURL,
        model: "qwen3.8-27b",
        reasoningEffort: "none",
        temperature: 0.7,
        topP: 0.8,
        body: { top_k: 20, chat_template_kwargs: { enable_thinking: false } },
      });
      const streamed = await drain(streamAiSdkAgent(turn, { llm }));
      const generated = await runAiSdkAgent(turn, { llm });

      expect(streamed.text).toBe("Hallo.");
      expect(generated.text).toBe("Hallo.");
      expect(endpoint.bodies).toHaveLength(2);
      for (const body of endpoint.bodies) {
        expect(body).toMatchObject({
          model: "qwen3.8-27b",
          reasoning_effort: "none",
          temperature: 0.7,
          top_p: 0.8,
          top_k: 20,
          chat_template_kwargs: { enable_thinking: false },
        });
        expect(body).not.toHaveProperty("reasoningEffort");
        expect(body.messages).toContainEqual({ role: "user", content: "Hallo, wer bist du?" });
        expect((body.tools as { function: { name: string } }[]).map((tool) => tool.function.name)).toEqual([
          "lookup_customer",
        ]);
      }
      expect(endpoint.bodies[0]).toMatchObject({ stream: true });
      expect(endpoint.bodies[1]).not.toHaveProperty("stream");
    } finally {
      await endpoint.close();
    }
  });

  it("sets the cap on a headless turn and reports provider usage once", async () => {
    vi.stubEnv("AGENT_LLM_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    const endpoint = await fakeChatEndpoint();
    const onUsage = vi.fn();
    try {
      const llm = openaiCompatible({ baseURL: endpoint.baseURL, model: "qwen3.8-27b" });
      await runAiSdkAgent(turn, { llm, maxOutputTokens: 80, onUsage });
      expect(endpoint.bodies[0]).toMatchObject({ max_tokens: 80 });
      expect(onUsage).toHaveBeenCalledExactlyOnceWith({
        inputTokens: 4,
        outputTokens: 1,
        cacheReadTokens: 3,
        cacheWriteTokens: undefined,
      });
    } finally {
      await endpoint.close();
    }
  });

  it("asks a streamed step for its usage only when someone listens, and reports it once", async () => {
    vi.stubEnv("AGENT_LLM_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    const endpoint = await fakeChatEndpoint();
    const onUsage = vi.fn();
    try {
      const llm = openaiCompatible({ baseURL: endpoint.baseURL, model: "qwen3.8-27b" });
      await drain(streamAiSdkAgent(turn, { llm }));
      expect(endpoint.bodies[0]).not.toHaveProperty("stream_options");

      const streamed = await drain(streamAiSdkAgent(turn, { llm, onUsage }));
      expect(streamed.text).toBe("Hallo.");
      expect(endpoint.bodies[1]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
      expect(onUsage).toHaveBeenCalledExactlyOnceWith({
        inputTokens: 4,
        outputTokens: 1,
        cacheReadTokens: 3,
        cacheWriteTokens: undefined,
      });
    } finally {
      await endpoint.close();
    }
  });

  it("sends none of them when the descriptor sets none, leaving the endpoint's defaults", async () => {
    vi.stubEnv("AGENT_LLM_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    const endpoint = await fakeChatEndpoint();
    try {
      await runAiSdkAgent(turn, { llm: openaiCompatible({ baseURL: endpoint.baseURL, model: "qwen3.8-27b" }) });
      const [body] = endpoint.bodies;
      for (const field of ["reasoning_effort", "temperature", "top_p", "top_k", "chat_template_kwargs"]) {
        expect(body).not.toHaveProperty(field);
      }
    } finally {
      await endpoint.close();
    }
  });
});

describe("kugelaudio.llm request", () => {
  it("posts the conversation to the AI gateway at KUGELAUDIO_API_BASE/v1/ai with the KugelAudio key, and no thinking field or sampling field it was not given", async () => {
    const endpoint = await fakeChatEndpoint();
    vi.stubEnv("KUGELAUDIO_API_BASE", `${endpoint.origin}/`);
    vi.stubEnv("KUGELAUDIO_API_KEY", "test-kugel-key");
    try {
      const streamed = await drain(streamAiSdkAgent(turn, { llm: kugelaudio.llm() }));
      const generated = await runAiSdkAgent(turn, { llm: kugelaudio.llm({ model: "mistral-medium-3.5-128b" }) });

      expect(streamed.text).toBe("Hallo.");
      expect(generated.text).toBe("Hallo.");
      expect(endpoint.requests).toEqual([
        { path: "/v1/ai/chat/completions", authorization: "Bearer test-kugel-key" },
        { path: "/v1/ai/chat/completions", authorization: "Bearer test-kugel-key" },
      ]);
      expect(endpoint.bodies.map((body) => body.model)).toEqual(["qwen3.8-27b", "mistral-medium-3.5-128b"]);
      for (const body of endpoint.bodies) {
        expect(Object.keys(body).sort()).toEqual(
          body.stream
            ? ["messages", "model", "stream", "tool_choice", "tools"]
            : ["messages", "model", "tool_choice", "tools"],
        );
        expect(body.messages).toContainEqual({ role: "user", content: "Hallo, wer bist du?" });
      }
    } finally {
      await endpoint.close();
    }
  });

  it('sends model "auto" as written, for the gateway to resolve to KugelAudio\'s own LLM, and any other id as written too', async () => {
    const endpoint = await fakeChatEndpoint();
    vi.stubEnv("KUGELAUDIO_API_BASE", endpoint.origin);
    vi.stubEnv("KUGELAUDIO_API_KEY", "test-kugel-key");
    try {
      const llm = kugelaudio.llm({ model: "auto", temperature: 0.7 });
      const streamed = await drain(streamAiSdkAgent(turn, { llm }));
      const generated = await runAiSdkAgent(turn, { llm });
      await runAiSdkAgent(turn, { llm: kugelaudio.llm({ model: "a-model-the-types-do-not-know" }) });

      expect(streamed.text).toBe("Hallo.");
      expect(generated.text).toBe("Hallo.");
      expect(endpoint.requests.map((request) => request.path)).toEqual([
        "/v1/ai/chat/completions",
        "/v1/ai/chat/completions",
        "/v1/ai/chat/completions",
      ]);
      expect(endpoint.bodies[0]).toMatchObject({ model: "auto", stream: true, temperature: 0.7 });
      expect(endpoint.bodies[1]).toMatchObject({ model: "auto", temperature: 0.7 });
      expect(endpoint.bodies[2]).toMatchObject({ model: "a-model-the-types-do-not-know" });
    } finally {
      await endpoint.close();
    }
  });

  it("sends every tool strict, so the endpoint decodes its arguments under the schema", async () => {
    const endpoint = await fakeChatEndpoint();
    vi.stubEnv("KUGELAUDIO_API_BASE", endpoint.origin);
    vi.stubEnv("KUGELAUDIO_API_KEY", "test-kugel-key");
    try {
      await drain(streamAiSdkAgent(turn, { llm: kugelaudio.llm() }));
      await runAiSdkAgent(turn, { llm: kugelaudio.llm() });
      // Another OpenAI-compatible endpoint may not take it: no strict there.
      await runAiSdkAgent(turn, { llm: openaiCompatible({ baseURL: endpoint.baseURL, model: "m" }) });

      expect(endpoint.bodies.map(strictTools)).toEqual([[true], [true], [undefined]]);
    } finally {
      await endpoint.close();
    }
  });

  it("sends temperature, top_p and seed when the agent sets them", async () => {
    const endpoint = await fakeChatEndpoint();
    vi.stubEnv("KUGELAUDIO_API_BASE", `${endpoint.origin}/`);
    vi.stubEnv("KUGELAUDIO_API_KEY", "test-kugel-key");
    try {
      const llm = kugelaudio.llm({ temperature: 0.7, topP: 0.8, seed: 42 });
      await drain(streamAiSdkAgent(turn, { llm }));
      await runAiSdkAgent(turn, { llm });
      expect(endpoint.bodies).toHaveLength(2);
      for (const body of endpoint.bodies) {
        expect(body).toMatchObject({ model: "qwen3.8-27b", temperature: 0.7, top_p: 0.8, seed: 42 });
        expect(body).not.toHaveProperty("reasoning_effort");
      }
    } finally {
      await endpoint.close();
    }
  });

  it("sends the agent's reasoning_effort and max_tokens, and neither when it sets none", async () => {
    const endpoint = await fakeChatEndpoint();
    vi.stubEnv("KUGELAUDIO_API_BASE", endpoint.origin);
    vi.stubEnv("KUGELAUDIO_API_KEY", "test-kugel-key");
    try {
      const llm = kugelaudio.llm({ model: "gpt-oss-120b", reasoningEffort: "high", maxOutputTokens: 600 });
      await drain(streamAiSdkAgent(turn, { llm }));
      await runAiSdkAgent(turn, { llm });
      // A caller's own cap (a judge's, say) goes before the model's.
      await runAiSdkAgent(turn, { llm, maxOutputTokens: 80 });
      await drain(streamAiSdkAgent(turn, { llm: kugelaudio.llm({ model: "gpt-oss-120b" }) }));
      await runAiSdkAgent(turn, { llm: kugelaudio.llm() });
      await drain(streamAiSdkAgent(turn, { llm: kugelaudio.llm({ reasoningEffort: "minimal" }) }));

      expect(endpoint.bodies).toHaveLength(6);
      for (const body of endpoint.bodies.slice(0, 2)) {
        expect(body).toMatchObject({ model: "gpt-oss-120b", reasoning_effort: "high", max_tokens: 600 });
      }
      expect(endpoint.bodies[2]).toMatchObject({ reasoning_effort: "high", max_tokens: 80 });
      // Unset: the gateway runs the model at its lowest effort, with no cap but the model's own.
      for (const body of endpoint.bodies.slice(3, 5)) {
        expect(body).not.toHaveProperty("reasoning_effort");
        expect(body).not.toHaveProperty("max_tokens");
      }
      expect(endpoint.bodies[5]).toMatchObject({ reasoning_effort: "minimal" });
    } finally {
      await endpoint.close();
    }
  });

  it("says in the log why a step left the turn without words, and nothing when it answered", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const step = (outputTokens: number, reasoningTokens: number | undefined) => ({ outputTokens, outputTokenDetails: { reasoningTokens } });
    const usage = step(600, 598);

    warnUnspokenStep({ text: "", toolCalls: 0, finishReason: "length", usage });
    warnUnspokenStep({ text: "Gern, ich", toolCalls: 0, finishReason: "length", usage });
    warnUnspokenStep({ text: " ", toolCalls: 0, finishReason: "stop", usage: step(40, 40) });
    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      "[curb] the model reached its output limit before it said anything (600 output tokens, 598 of them reasoning): raise maxOutputTokens, or lower reasoningEffort, in kugelaudio.llm().",
      "[curb] the model's reply was cut off at its output limit (600 output tokens, 598 of them reasoning).",
      "[curb] the model reasoned and then said nothing (40 output tokens, 40 of them reasoning).",
    ]);

    warn.mockClear();
    warnUnspokenStep({ text: "Gern.", toolCalls: 0, finishReason: "stop", usage });
    warnUnspokenStep({ text: "", toolCalls: 1, finishReason: "tool-calls", usage });
    // An empty step from a model that reports no reasoning (a scripted test model) is not news.
    warnUnspokenStep({ text: "", toolCalls: 0, finishReason: "stop", usage: step(600, undefined) });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("sends a step again without strict when the endpoint refuses a tool's grammar, and every later one too", async () => {
    resetStrictToolsForTests();
    const endpoint = await fakeChatEndpoint({ refuseStrict: true });
    vi.stubEnv("KUGELAUDIO_API_BASE", endpoint.origin);
    vi.stubEnv("KUGELAUDIO_API_KEY", "test-kugel-key");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const streamed = await drain(streamAiSdkAgent(turn, { llm: kugelaudio.llm() }));
      const generated = await runAiSdkAgent(turn, { llm: kugelaudio.llm() });

      expect(streamed.text).toBe("Hallo.");
      expect(generated.text).toBe("Hallo.");
      expect(endpoint.bodies.map(strictTools)).toEqual([[true], [undefined], [undefined]]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      resetStrictToolsForTests();
      await endpoint.close();
    }
  });

  it("sends the next turn over the same connection when the caller took longer than the default dispatcher's idle limit", async () => {
    const endpoint = await fakeChatEndpoint();
    vi.stubEnv("KUGELAUDIO_API_BASE", `${endpoint.origin}/`);
    vi.stubEnv("KUGELAUDIO_API_KEY", "test-kugel-key");
    // Install a short-idle default dispatcher (100 ms) and record it as Node's default, the way
    // bin/dispatcher-snapshot.js does at CLI startup: falling back to globalThis.fetch closes the
    // socket after 100 ms, while keepAliveFetch keeps it open past 250 ms without a 6 s real sleep.
    const nodeDefault = Symbol.for("curb.nodeDefaultDispatcher");
    const previous = getGlobalDispatcher();
    const shortDefault = new Agent({ keepAliveTimeout: 100, keepAliveMaxTimeout: 100 });
    setGlobalDispatcher(shortDefault);
    (globalThis as Record<symbol, unknown>)[nodeDefault] = shortDefault;
    try {
      await drain(streamAiSdkAgent(turn, { llm: kugelaudio.llm() }));
      await new Promise((resolve) => setTimeout(resolve, 250));
      await drain(streamAiSdkAgent(turn, { llm: kugelaudio.llm() }));

      expect(endpoint.clientPorts).toHaveLength(2);
      expect(endpoint.clientPorts[1]).toBe(endpoint.clientPorts[0]);
    } finally {
      delete (globalThis as Record<symbol, unknown>)[nodeDefault];
      setGlobalDispatcher(previous);
      await shortDefault.close();
      await endpoint.close();
    }
  }, 15_000);

  it("refuses a session without KUGELAUDIO_API_KEY, saying a hosted agent gets it from the platform", () => {
    vi.stubEnv("KUGELAUDIO_API_KEY", "");
    vi.stubEnv("AGENT_PROJECT_DIR", "/tmp/my-agent");

    let thrown: unknown;
    try {
      assertLlmCredential(kugelaudio.llm());
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AgentAuthoringError);
    const { message, fix } = (thrown as AgentAuthoringError).diagnostic;
    expect(message).toBe(
      'The agent\'s llm is kugelaudio.llm({ model: "qwen3.8-27b" }), which needs KUGELAUDIO_API_KEY, and this process does not have it. No session can start without it.',
    );
    expect(fix).toContain("Run `npx curb login` in the project");
    expect(fix).not.toContain("Set KUGELAUDIO_API_KEY");
    expect(fix).toContain("A hosted agent gets it from the platform.");
    expect(fix).not.toContain("secrets push");
  });
});
