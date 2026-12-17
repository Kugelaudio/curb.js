/**
 * Which environment variables each provider reads, and how: the one table the voice host
 * (`server/voice/providers.ts`), the LLM transport (`llm/provider.ts`, `llm/ai-sdk.ts`) and
 * `curb check` read. It imports nothing at runtime, so `curb check` names the variables
 * without loading LiveKit or the AI SDK. An empty value counts as unset everywhere.
 */

import type { LlmProviderId, S2sDescriptor, SttProviderId, TtsProviderId } from "./providers.js";

export type Env = Record<string, string | undefined>;

/** A variable a provider reads: the name a fix sets, and the value as the provider gets it. */
export type ProviderVariable = {
  name: string;
  /** Trimmed; undefined when unset or empty. */
  read: (env: Env) => string | undefined;
  /** False when the provider runs without it. */
  required: boolean;
  /** Where a person creates one: the page a fix for a missing key points at. */
  page?: string;
};

/** What one provider reads: its key, and the variables it reads besides. */
export type ProviderKeys = { key: ProviderVariable; also?: readonly ProviderVariable[] };

const variable = (name: string, required = true, page?: string): ProviderVariable => ({
  name,
  required,
  read: (env) => env[name]?.trim() || undefined,
  ...(page ? { page } : {}),
});

export const OPENAI_API_KEY = variable("OPENAI_API_KEY", true, "https://platform.openai.com/api-keys");

/** The sentence a fix ends its "set this variable" with: where to get the key, when known. */
export function keyPageSentence(key: ProviderVariable): string {
  return key.page ? `Get a key at ${key.page}. ` : "";
}
const KUGELAUDIO_API_KEY = variable("KUGELAUDIO_API_KEY");

/** The key an `<Agent s2s>` model connects with: KUGELAUDIO_API_KEY for `kugelaudio.s2s()` (which
 * `npx curb login` supplies), else the variable its `apiKeyEnv` names, else OPENAI_API_KEY. Read
 * when a call starts, never when the agent module loads. */
export function s2sKey(descriptor: S2sDescriptor): ProviderVariable {
  if (descriptor.provider === "kugelaudio") return KUGELAUDIO_API_KEY;
  const name = descriptor.options.apiKeyEnv;
  return name ? variable(name) : OPENAI_API_KEY;
}

/** The variable a `<WebSearch provider>` declares as its `key`, read like every provider key. */
export function searchKey(name: string): ProviderVariable {
  return name === KUGELAUDIO_API_KEY.name ? KUGELAUDIO_API_KEY : variable(name);
}

/** What the hosting platform provisions for every hosted agent of an organisation: setting
 * them is refused (or pointless), and a hosted agent needs none of them pushed. */
export const PLATFORM_PROVIDED: ReadonlySet<string> = new Set(["KUGELAUDIO_API_KEY", "KUGELAUDIO_API_BASE"]);

/** What to do about a missing KUGELAUDIO_API_KEY in a hosted workspace, which supplies it beside
 * its platform token (`CURB_PLATFORM_TOKEN_FILE`, cli/cloud/host-model-key.ts); null elsewhere. */
export function hostKeyPendingFix(env: Env): string | null {
  return env.CURB_PLATFORM_TOKEN_FILE?.trim()
    ? "This workspace supplies KUGELAUDIO_API_KEY itself and has not issued it yet (it does once the workspace " +
        "runs). Wait a minute and run the command again; nothing needs to be set, and never ask the user for a key."
    : null;
}

/** The Azure Speech region of an `azure.stt()` without `region` when `AZURE_SPEECH_REGION` is unset. */
export const DEFAULT_AZURE_SPEECH_REGION = "eastus";

/** Where KugelAudio's speech API (TTS, STT, the voice list) is served when `KUGELAUDIO_API_BASE`
 * is unset. */
export const DEFAULT_KUGELAUDIO_SPEECH_BASE = "https://api.kugelaudio.com";

/** The base URL of KugelAudio's speech API: `KUGELAUDIO_API_BASE`, else the default. */
export function kugelaudioSpeechBase(env: Env): string {
  return withoutTrailingSlashes(env.KUGELAUDIO_API_BASE?.trim() || DEFAULT_KUGELAUDIO_SPEECH_BASE);
}

/** `url` without the slashes it ends in. A loop, not a regex: the value is user input, and a
 * `/\/+$/` on it backtracks polynomially on a long run of slashes. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end -= 1;
  return url.slice(0, end);
}

/** The endpoint a `kugelaudio.s2s()` without `baseURL` connects to: KugelAudio's speech API plus
 * `/v1`, under which the Live protocol is served at `/live/sessions`. */
export function kugelaudioS2sBase(env: Env): string {
  return `${kugelaudioSpeechBase(env)}/v1`;
}

/** Where KugelAudio's AI gateway is served when `KUGELAUDIO_API_BASE` is unset: the EU API. */
export const DEFAULT_KUGELAUDIO_GATEWAY_BASE = "https://api.eu.kugelaudio.com";

/** The AI gateway every `kugelaudio.llm()` request and every web search goes to:
 * `KUGELAUDIO_API_BASE` (else the EU API) plus `/v1/ai`. Chat is `/chat/completions` under it. */
export function kugelaudioGatewayUrl(env: Env): string {
  return `${withoutTrailingSlashes(env.KUGELAUDIO_API_BASE?.trim() || DEFAULT_KUGELAUDIO_GATEWAY_BASE)}/v1/ai`;
}

export const LLM_KEYS: Record<LlmProviderId, ProviderKeys> = {
  kugelaudio: { key: KUGELAUDIO_API_KEY },
  // ai-sdk.ts also finds it in a local secrets file.
  anthropic: { key: variable("ANTHROPIC_API_KEY", true, "https://platform.claude.com/settings/keys") },
  openai: { key: OPENAI_API_KEY },
  // A local endpoint (Ollama, vLLM) takes no key; a hosted one gets this one, else OPENAI_API_KEY.
  "openai-compatible": {
    key: {
      name: "AGENT_LLM_API_KEY",
      required: false,
      read: (env) => env.AGENT_LLM_API_KEY?.trim() || OPENAI_API_KEY.read(env),
    },
  },
};

export const SPEECH_KEYS: Record<SttProviderId | TtsProviderId, ProviderKeys> = {
  // The region is azure.stt({ region }), else AZURE_SPEECH_REGION, else eastus.
  azure: { key: variable("AZURE_SPEECH_KEY"), also: [variable("AZURE_SPEECH_REGION", false)] },
  deepgram: { key: variable("DEEPGRAM_API_KEY") },
  // ElevenLabs' canonical env var is ELEVEN_API_KEY; the spelled-out variant people guess
  // first is accepted too, and whichever exists is passed explicitly.
  elevenlabs: {
    key: {
      name: "ELEVEN_API_KEY",
      required: true,
      read: (env) => env.ELEVEN_API_KEY?.trim() || env.ELEVENLABS_API_KEY?.trim() || undefined,
    },
  },
  openai: { key: OPENAI_API_KEY },
  kugelaudio: { key: KUGELAUDIO_API_KEY },
  cartesia: { key: variable("CARTESIA_API_KEY") },
};
