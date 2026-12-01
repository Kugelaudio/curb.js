import { describe, expect, it } from "vitest";
import { anthropic, kugelaudio, openai, openaiCompatible, type LlmDescriptor } from "../providers.js";
import { LlmProviderConfigError, resolveLlmProvider } from "./provider.js";

describe("resolveLlmProvider", () => {
  it("kugelaudio requires KUGELAUDIO_API_KEY, naming it and where a hosted agent gets it", () => {
    expect(() => resolveLlmProvider(kugelaudio.llm(), {})).toThrow(LlmProviderConfigError);
    expect(() => resolveLlmProvider(kugelaudio.llm(), { KUGELAUDIO_API_KEY: " " })).toThrow(
      /needs KUGELAUDIO_API_KEY .*A hosted agent gets it from the platform\./,
    );
  });

  it("kugelaudio is served by the AI gateway on the EU API, or at KUGELAUDIO_API_BASE, plus /v1/ai", () => {
    expect(resolveLlmProvider(kugelaudio.llm(), { KUGELAUDIO_API_KEY: "k" })).toEqual({
      kind: "kugelaudio",
      model: "qwen3.8-27b",
      baseUrl: "https://api.eu.kugelaudio.com/v1/ai",
      apiKey: "k",
    });
    const elsewhere = { KUGELAUDIO_API_KEY: "k", KUGELAUDIO_API_BASE: " https://other.example/ " };
    expect(resolveLlmProvider(kugelaudio.llm({ model: "mistral-medium-3.5-128b" }), elsewhere)).toEqual({
      kind: "kugelaudio",
      model: "mistral-medium-3.5-128b",
      baseUrl: "https://other.example/v1/ai",
      apiKey: "k",
    });
  });

  it("kugelaudio carries the agent's temperature, topP and seed", () => {
    expect(resolveLlmProvider(kugelaudio.llm({ temperature: 0.7, topP: 0.8, seed: 7 }), { KUGELAUDIO_API_KEY: "k" })).toEqual({
      kind: "kugelaudio",
      model: "qwen3.8-27b",
      baseUrl: "https://api.eu.kugelaudio.com/v1/ai",
      apiKey: "k",
      temperature: 0.7,
      topP: 0.8,
      seed: 7,
    });
  });

  it("kugelaudio carries the agent's reasoningEffort and maxOutputTokens", () => {
    expect(
      resolveLlmProvider(kugelaudio.llm({ model: "gpt-oss-120b", reasoningEffort: "low", maxOutputTokens: 600 }), { KUGELAUDIO_API_KEY: "k" }),
    ).toEqual({
      kind: "kugelaudio",
      model: "gpt-oss-120b",
      baseUrl: "https://api.eu.kugelaudio.com/v1/ai",
      apiKey: "k",
      reasoningEffort: "low",
      maxOutputTokens: 600,
    });
  });

  it("kugelaudio copies only the sampling fields of a descriptor that carries other properties", () => {
    const options = { model: "qwen3.8-27b", topP: 0.9, kind: "anthropic", baseUrl: "https://elsewhere.example", apiKey: "x", extra: 1 };
    const descriptor = { provider: "kugelaudio", kind: "llm", options } as unknown as LlmDescriptor;
    expect(resolveLlmProvider(descriptor, { KUGELAUDIO_API_KEY: "k" })).toEqual({
      kind: "kugelaudio",
      model: "qwen3.8-27b",
      baseUrl: "https://api.eu.kugelaudio.com/v1/ai",
      apiKey: "k",
      topP: 0.9,
    });
  });

  it("anthropic carries the descriptor's model; its key is resolved by the transport", () => {
    expect(resolveLlmProvider(anthropic("claude-sonnet-5"), {})).toEqual({
      kind: "anthropic",
      model: "claude-sonnet-5",
    });
  });

  it("openai requires OPENAI_API_KEY and names it when missing", () => {
    expect(() => resolveLlmProvider(openai("gpt-5.2"), {})).toThrow(LlmProviderConfigError);
    expect(() => resolveLlmProvider(openai("gpt-5.2"), {})).toThrow(/OPENAI_API_KEY/);
    expect(resolveLlmProvider(openai("gpt-5.2"), { OPENAI_API_KEY: "sk-x" })).toEqual({
      kind: "openai",
      model: "gpt-5.2",
      apiKey: "sk-x",
    });
  });

  it("openai-compatible takes its base URL from the descriptor and treats the key as optional", () => {
    expect(
      resolveLlmProvider(openaiCompatible({ baseURL: "http://127.0.0.1:11434/v1", model: "llama3.3" }), {}),
    ).toEqual({
      kind: "openai-compatible",
      model: "llama3.3",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: undefined,
    });
  });

  it("openai-compatible reads AGENT_LLM_API_KEY, falling back to OPENAI_API_KEY for proxy endpoints", () => {
    const descriptor = openaiCompatible({ baseURL: "https://openrouter.ai/api/v1", model: "x" });
    expect(resolveLlmProvider(descriptor, { OPENAI_API_KEY: "sk-proxy" })).toMatchObject({
      apiKey: "sk-proxy",
    });
    expect(
      resolveLlmProvider(descriptor, { AGENT_LLM_API_KEY: "sk-own", OPENAI_API_KEY: "sk-proxy" }),
    ).toMatchObject({ apiKey: "sk-own" });
  });

  it("rejects an unknown provider by name", () => {
    const bogus = { provider: "gemini", kind: "llm", options: { model: "g" } } as unknown as LlmDescriptor;
    expect(() => resolveLlmProvider(bogus, {})).toThrow(/Unknown llm provider "gemini"/);
  });
});
