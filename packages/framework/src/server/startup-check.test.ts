import { describe, expect, it } from "vitest";
import { anthropic, azure, deepgram, kugelaudio, openai, openaiCompatible } from "../providers.js";
import {
  STARTUP_CHECK_MARKER,
  checkAgentStartup,
  checkProviders,
  formatStartupReport,
  type StartupFetch,
} from "./startup-check.js";

/**
 * The startup check against a stand-in network: an agent that cannot work says why before it
 * reports ready, and an agent whose caller speaks first needs no greeting to pass.
 */

const KEY = "sk-secret-value-that-must-never-print";

type Seen = { url: string; headers: Record<string, string>; method: string };

/** A fetch that answers each request with `status(url)`, or throws what it returns as an Error. */
function network(status: (url: string) => number | Error = () => 200): StartupFetch & { seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch = (async (input: string, init?: { headers?: Record<string, string>; method?: string }) => {
    seen.push({ url: input, headers: init?.headers ?? {}, method: init?.method ?? "GET" });
    const answer = status(input);
    if (answer instanceof Error) throw answer;
    return new Response(answer === 204 ? null : "{}", { status: answer });
  }) as unknown as StartupFetch & { seen: Seen[] };
  fetch.seen = seen;
  return fetch;
}

const kugel = { llm: kugelaudio.llm(), stt: kugelaudio.stt({ language: "en" }), tts: kugelaudio.tts({ voice: 1072 }) };

describe("checkProviders", () => {
  it("passes a configuration whose keys every provider accepts", async () => {
    const fetch = network();
    const problems = await checkProviders({ providers: kugel, env: { KUGELAUDIO_API_KEY: KEY }, fetch });
    expect(problems).toEqual([]);
    // One key, asked once per endpoint it is used on, with the key as a bearer token.
    expect(fetch.seen.map((request) => request.url).sort()).toEqual([
      "https://api.eu.kugelaudio.com/v1/ai/models/qwen3.8-27b",
      "https://api.kugelaudio.com/v1/voices/1072",
    ]);
    expect(fetch.seen.every((request) => request.headers.Authorization === `Bearer ${KEY}`)).toBe(true);
  });

  it("checks KugelAudio Fluid's key on KugelAudio's speech API, and asks for no speech providers beside it", async () => {
    const fetch = network();
    const providers = { ...kugel, s2s: kugelaudio.s2s({ voice: 1930 }) };
    expect(await checkProviders({ providers, env: { KUGELAUDIO_API_KEY: KEY }, fetch })).toEqual([]);
    expect(fetch.seen.map((request) => request.url).sort()).toEqual([
      "https://api.eu.kugelaudio.com/v1/ai/models/qwen3.8-27b",
      "https://api.kugelaudio.com/v1/voices?limit=1",
    ]);
    const missing = await checkProviders({ providers, env: {}, fetch: network() });
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ setting: "KUGELAUDIO_API_KEY", reason: "missing" });
    expect(missing[0]!.message).toMatch(/curb login/);
  });

  it("fails a missing key, naming the variable and how to set it, without asking the network", async () => {
    const fetch = network();
    const problems = await checkProviders({ providers: kugel, env: {}, fetch });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ setting: "KUGELAUDIO_API_KEY", reason: "missing" });
    expect(problems[0]!.message).toMatch(/KUGELAUDIO_API_KEY is not set/);
    expect(problems[0]!.message).toMatch(/curb login|\.env/);
    expect(fetch.seen).toEqual([]);
  });

  it("skips a missing key when told to, for a runner that receives its keys later", async () => {
    const problems = await checkProviders({ providers: kugel, env: {}, fetch: network(), missingKeys: "skip" });
    expect(problems).toEqual([]);
  });

  it("fails a key the provider refuses, and never prints the key", async () => {
    const problems = await checkProviders({
      providers: kugel,
      env: { KUGELAUDIO_API_KEY: KEY },
      fetch: network(() => 401),
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ setting: "KUGELAUDIO_API_KEY", reason: "rejected" });
    expect(problems[0]!.message).toMatch(/refused KUGELAUDIO_API_KEY \(HTTP 401\)/);
    expect(JSON.stringify(problems)).not.toContain(KEY);
    expect(formatStartupReport(problems).join("\n")).not.toContain(KEY);
  });

  it("asks the AI gateway for the agent's model, and names a model it does not serve to this key", async () => {
    const problems = await checkProviders({
      providers: { ...kugel, llm: kugelaudio.llm({ model: "some-new-model" }) },
      env: { KUGELAUDIO_API_KEY: KEY },
      fetch: network((url) => (url.endsWith("/v1/ai/models/some-new-model") ? 404 : 200)),
    });
    expect(problems).toEqual([
      expect.objectContaining({ setting: 'kugelaudio.llm({ model: "some-new-model" })', reason: "not_found" }),
    ]);
    expect(problems[0]!.message).toMatch(/GET \/v1\/ai\/models/);
  });

  it("names a model the gateway serves only on another endpoint than the one kugelaudio.llm() calls", async () => {
    const fetch = (async (input: string) =>
      new Response(
        JSON.stringify(
          input.endsWith("/v1/ai/models/other-format-model")
            ? { id: "other-format-model", kugelaudio: { endpoint: "/another/endpoint" } }
            : { id: "x", kugelaudio: { endpoint: "/chat/completions" } },
        ),
        { status: 200 },
      )) as unknown as StartupFetch;
    const ok = await checkProviders({ providers: { ...kugel, llm: kugelaudio.llm({ model: "gpt-oss-120b" }) }, env: { KUGELAUDIO_API_KEY: KEY }, fetch });
    expect(ok).toEqual([]);
    const problems = await checkProviders({
      providers: { ...kugel, llm: kugelaudio.llm({ model: "other-format-model" }) },
      env: { KUGELAUDIO_API_KEY: KEY },
      fetch,
    });
    expect(problems).toEqual([
      expect.objectContaining({ setting: 'kugelaudio.llm({ model: "other-format-model" })', reason: "not_found" }),
    ]);
    expect(problems[0]!.message).toMatch(/serves "other-format-model" on \/another\/endpoint, not on \/chat\/completions/);
  });

  it('lists the models for "auto", which the gateway resolves per request', async () => {
    const fetch = network();
    await checkProviders({ providers: { ...kugel, llm: kugelaudio.llm({ model: "auto" }) }, env: { KUGELAUDIO_API_KEY: KEY }, fetch });
    expect(fetch.seen.map((request) => request.url)).toContain("https://api.eu.kugelaudio.com/v1/ai/models");
  });

  it("says the gateway does not serve the organization yet instead of calling a good key refused", async () => {
    const fetch = (async (input: string) =>
      input.includes("/v1/ai/")
        ? new Response(JSON.stringify({ error: { code: "MODEL_NOT_ENABLED", message: "not enabled" } }), { status: 403 })
        : new Response("{}", { status: 200 })) as unknown as StartupFetch;
    const problems = await checkProviders({ providers: kugel, env: { KUGELAUDIO_API_KEY: KEY }, fetch });
    expect(problems).toEqual([expect.objectContaining({ setting: "KUGELAUDIO_API_KEY", reason: "rejected" })]);
    expect(problems[0]!.message).toMatch(/does not serve this key's organization yet/);
    expect(problems[0]!.message).not.toMatch(/Replace KUGELAUDIO_API_KEY|curb login/);
  });

  it("fails a key a <WebSearch provider> declares when it is unset, and asks nothing about it", async () => {
    const fetch = network();
    const search = [{ provider: "intranet", key: "INTRANET_TOKEN" }];
    const problems = await checkProviders({ providers: { ...kugel, search }, env: { KUGELAUDIO_API_KEY: KEY }, fetch });
    expect(problems).toEqual([
      expect.objectContaining({ setting: "INTRANET_TOKEN", reason: "missing", message: expect.stringMatching(/^INTRANET_TOKEN is not set/) }),
    ]);
    expect(fetch.seen.some((request) => request.url.includes("intranet"))).toBe(false);
    expect(await checkProviders({ providers: { ...kugel, search }, env: { KUGELAUDIO_API_KEY: KEY, INTRANET_TOKEN: "t" }, fetch })).toEqual([]);
  });

  it("fails kugelaudio.turn() with a speech-to-text that has no KugelTurn, and asks the network nothing about it", async () => {
    const env = { KUGELAUDIO_API_KEY: KEY, DEEPGRAM_API_KEY: KEY };
    const other = { ...kugel, stt: deepgram.stt() };
    const problems = await checkProviders({ providers: { ...other, endOfTurn: kugelaudio.turn() }, env, fetch: network() });
    expect(problems).toEqual([
      expect.objectContaining({ setting: "turnTaking.endOfTurn", reason: "invalid_agent" }),
    ]);
    expect(problems[0]!.message).toMatch(/needs kugelaudio\.stt\(\)/);
    // A runner that receives its keys later is refused all the same: no key repairs it.
    expect(
      await checkProviders({ providers: { ...other, endOfTurn: kugelaudio.turn() }, env: {}, fetch: network(), missingKeys: "skip" }),
    ).toHaveLength(1);
    // What every speech-to-text runs with, and KugelTurn where it lives.
    for (const endOfTurn of [undefined, "auto", "pause"] as const) {
      expect(await checkProviders({ providers: { ...other, endOfTurn }, env, fetch: network() })).toEqual([]);
    }
    expect(await checkProviders({ providers: { ...kugel, endOfTurn: kugelaudio.turn() }, env, fetch: network() })).toEqual([]);
    expect(await checkProviders({ providers: { ...kugel, endOfTurn: "pause" }, env, fetch: network() })).toEqual([]);
  });

  it("fails a pause beside a Kugel turn setting, which would do nothing", async () => {
    const env = { KUGELAUDIO_API_KEY: KEY };
    for (const stt of [kugelaudio.stt({ turnDetection: "kugelturn" }), kugelaudio.stt({ turnDetectionLevel: "conservative" })]) {
      const problems = await checkProviders({ providers: { ...kugel, stt, endOfTurn: "pause" }, env, fetch: network() });
      expect(problems).toEqual([expect.objectContaining({ setting: "turnTaking.endOfTurn", reason: "invalid_agent" })]);
      expect(problems[0]!.message).toMatch(/would do nothing; drop it/);
      expect(await checkProviders({ providers: { ...kugel, stt, endOfTurn: "auto" }, env, fetch: network() })).toEqual([]);
    }
  });

  it("fails a voice the speech service does not have", async () => {
    const problems = await checkProviders({
      providers: kugel,
      env: { KUGELAUDIO_API_KEY: KEY },
      fetch: network((url) => (url.includes("/voices/") ? 404 : 200)),
    });
    expect(problems).toEqual([
      expect.objectContaining({ setting: "kugelaudio.tts({ voice: 1072 })", reason: "not_found" }),
    ]);
    expect(problems[0]!.message).toMatch(/curb voices/);
  });

  it("fails a model the provider does not serve", async () => {
    const problems = await checkProviders({
      providers: { llm: anthropic("claude-nonexistent"), stt: deepgram.stt(), tts: kugelaudio.tts() },
      env: { ANTHROPIC_API_KEY: KEY, DEEPGRAM_API_KEY: KEY, KUGELAUDIO_API_KEY: KEY },
      fetch: network((url) => (url.includes("anthropic") ? 404 : 200)),
    });
    expect(problems).toEqual([
      expect.objectContaining({ setting: 'anthropic("claude-nonexistent")', reason: "not_found" }),
    ]);
  });

  it("fails a provider that does not answer in time, naming the host", async () => {
    const problems = await checkProviders({
      providers: { llm: openaiCompatible({ baseURL: "http://10.0.0.9:8000/v1", model: "local" }), stt: azure.stt(), tts: kugelaudio.tts() },
      env: { AZURE_SPEECH_KEY: KEY, KUGELAUDIO_API_KEY: KEY },
      fetch: network((url) => (url.startsWith("http://10.0.0.9") ? new Error("connect ECONNREFUSED") : 200)),
    });
    expect(problems).toEqual([expect.objectContaining({ reason: "unreachable", setting: "openaiCompatible baseURL" })]);
    expect(problems[0]!.message).toMatch(/10\.0\.0\.9:8000/);
  });

  it("asks again when a connection drops, so one lost socket does not refuse a working agent", async () => {
    let dropped = false;
    const fetch = network((url) => {
      if (dropped || !url.includes("/v1/ai/models/")) return 200;
      dropped = true;
      return new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
    });
    expect(await checkProviders({ providers: kugel, env: { KUGELAUDIO_API_KEY: KEY }, fetch })).toEqual([]);
    expect(fetch.seen.filter((request) => request.url.includes("/v1/ai/models/"))).toHaveLength(2);
  });

  it("reports a provider that never answers after three requests, and a refused key after one", async () => {
    const down = network(() => new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }));
    const providers = { llm: openai("gpt-5-mini"), stt: openai.stt(), tts: openai.tts() };
    const problems = await checkProviders({ providers, env: { OPENAI_API_KEY: KEY }, fetch: down });
    expect(problems).toEqual([expect.objectContaining({ reason: "unreachable" })]);
    expect(problems[0]!.message).toContain("ECONNREFUSED");
    const timesAsked = (asked: typeof down, part: string) => asked.seen.filter(({ url }) => url.endsWith(part)).length;
    expect(timesAsked(down, "/v1/models/gpt-5-mini")).toBe(3);

    const refused = network(() => 401);
    await checkProviders({ providers, env: { OPENAI_API_KEY: KEY }, fetch: refused });
    expect(timesAsked(refused, "/v1/models/gpt-5-mini")).toBe(1);
  });

  it("gives all requests to one provider the one time limit", async () => {
    let asked = 0;
    const silent = ((_url: string, init: { signal: AbortSignal }) => {
      asked += 1;
      if (asked === 1) return Promise.reject(new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } }));
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    }) as unknown as StartupFetch;
    const problems = await checkProviders({
      providers: { llm: openai("gpt-5-mini") },
      env: { OPENAI_API_KEY: KEY },
      fetch: silent,
      timeoutMs: 400,
    });
    expect(asked).toBe(2);
    expect(problems[0]!.message).toContain("no answer within 0.4 s");
  });

  it("checks Azure's key in the region it is used in", async () => {
    const fetch = network();
    await checkProviders({
      providers: { llm: openai("gpt-5-mini"), stt: azure.stt({ region: "westeurope" }), tts: openai.tts() },
      env: { AZURE_SPEECH_KEY: KEY, OPENAI_API_KEY: KEY },
      fetch,
    });
    const azureRequest = fetch.seen.find((request) => request.url.includes("westeurope"));
    expect(azureRequest).toMatchObject({ method: "POST", headers: { "Ocp-Apim-Subscription-Key": KEY } });
  });

  it("counts a provider's own outage as no reason to refuse the agent", async () => {
    const problems = await checkProviders({
      providers: kugel,
      env: { KUGELAUDIO_API_KEY: KEY },
      fetch: network(() => 503),
    });
    expect(problems).toEqual([]);
  });
});

describe("checkAgentStartup", () => {
  it("starts the fixture agent when its keys are set and accepted", async () => {
    const report = await checkAgentStartup({
      env: { KUGELAUDIO_API_KEY: KEY, AZURE_SPEECH_KEY: KEY },
      fetch: network(),
    });
    expect(report.problems).toEqual([]);
  });

  it("refuses the fixture agent with its key missing, naming it in one line", async () => {
    const report = await checkAgentStartup({ env: { AZURE_SPEECH_KEY: KEY }, fetch: network() });
    expect(report.problems.map((problem) => problem.setting)).toEqual(["KUGELAUDIO_API_KEY"]);
    const lines = formatStartupReport(report.problems);
    expect(lines[0]).toMatch(/^curb: startup check failed: KUGELAUDIO_API_KEY is not set/);
    expect(lines.at(-1)!.startsWith(`${STARTUP_CHECK_MARKER} `)).toBe(true);
    expect(JSON.parse(lines.at(-1)!.slice(STARTUP_CHECK_MARKER.length + 1))).toMatchObject({
      ok: false,
      problems: [{ setting: "KUGELAUDIO_API_KEY", reason: "missing" }],
    });
  });
});
