import { describe, expect, it } from "vitest";
import { kugelaudio, openai } from "../../../providers.js";
import { endpoint } from "./voices.js";

describe("an <Agent s2s> model's connection", () => {
  it("connects KugelAudio Fluid to KugelAudio's API with KUGELAUDIO_API_KEY, which `curb login` supplies", () => {
    expect(endpoint(kugelaudio.s2s(), { KUGELAUDIO_API_KEY: "k" })).toEqual({ apiKey: "k", baseURL: "https://api.kugelaudio.com/v1" });
    expect(endpoint(kugelaudio.s2s(), { KUGELAUDIO_API_KEY: "k", KUGELAUDIO_API_BASE: "https://api.staging.test/" })).toEqual({
      apiKey: "k",
      baseURL: "https://api.staging.test/v1",
    });
    expect(endpoint(kugelaudio.s2s({ baseURL: "https://other.test/v1" }), { KUGELAUDIO_API_KEY: "k" }).baseURL).toBe("https://other.test/v1");
  });

  it("refuses to start without the key, and names how to get one", () => {
    expect(() => endpoint(kugelaudio.s2s(), { OPENAI_API_KEY: "k" })).toThrow(/KUGELAUDIO_API_KEY: run `npx curb login`/);
  });

  it("leaves OpenAI on its own endpoint and key", () => {
    expect(endpoint(openai.live(), { OPENAI_API_KEY: "o", KUGELAUDIO_API_KEY: "k" })).toEqual({ apiKey: "o" });
  });
});
