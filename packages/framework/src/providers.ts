/**
 * `curb/providers`: the speech and LLM providers an agent talks through, as props.
 *
 *   import { kugelaudio } from "curb/providers";
 *   <Agent llm={kugelaudio.llm()} stt={kugelaudio.stt({ language: "de" })} tts={kugelaudio.tts({ voice: 42 })}>
 *
 * Every factory returns a plain, serializable descriptor `{ provider, kind, options }`.
 * Nothing here dials a vendor or reads a secret, so this module is browser-safe and the
 * same descriptor renders in the preview, the dev server and a hosted runner. The server
 * turns a descriptor into a LiveKit plugin or an AI SDK model (`server/voice/providers.ts`,
 * `llm/provider.ts`); credentials stay in the environment.
 */

import { AgentAuthoringError, AUTHORING_DIAGNOSTIC_CODES } from "./authoring.js";
import { kugelaudioSearch } from "./kugelaudio-search.js";
import { kugelTurnOptionsIssue, type KugelaudioTurnOptions, type TurnDescriptor } from "./turn-descriptor.js";

export type { KugelaudioTurnOptions, TurnDescriptor } from "./turn-descriptor.js";

/** The speech language when a provider's `language` option is not set. */
export const DEFAULT_VOICE_LANGUAGE = "en";

/** The KugelAudio voice of each language, by base language code. */
const DEFAULT_KUGEL_VOICES: Readonly<Record<string, number>> = {
  en: 1072, // female, conversational, declared en-NZ
  de: 1887, // female, conversational, native German (de-DE)
};

/**
 * The voice a `kugelaudio.tts()` without `voice` speaks with: the default voice of its
 * `language`, so an agent told to speak German sounds German. The base language decides
 * ("de" of "de-AT", the first of "de,en"); a language without a voice of its own, like no
 * language at all, gets the English voice.
 */
export function defaultKugelVoice(language?: string): number {
  const base = (language ?? DEFAULT_VOICE_LANGUAGE).split(",")[0]!.trim().toLowerCase().split(/[-_]/)[0]!;
  return DEFAULT_KUGEL_VOICES[base] ?? DEFAULT_KUGEL_VOICES[DEFAULT_VOICE_LANGUAGE]!;
}

/**
 * Model ids of KugelAudio's AI gateway that `kugelaudio.llm()` knows without asking it: your
 * editor offers them, and they need no lookup. Any other id the gateway serves works too, as
 * a plain string (`GET /v1/ai/models` lists the ones your organization may use). `"auto"` is
 * KugelAudio's own LLM, resolved by the gateway.
 */
export const KUGELAUDIO_LLM_MODELS = [
  "auto",
  "kugel-llm-1",
  "qwen3.8-27b",
  "mistral-medium-3.5-128b",
  "gpt-oss-120b",
  "gemma-4-31b",
  "gpt-5.4-mini",
  "gpt-6.1-terra",
] as const;
/** A model id of KugelAudio's AI gateway: one of {@link KUGELAUDIO_LLM_MODELS}, or any other id
 * it serves. */
export type KugelaudioLlmModel = (typeof KUGELAUDIO_LLM_MODELS)[number] | (string & {});
/** The model of a `kugelaudio.llm()` without `model`, which is also the agent's LLM when no
 * `llm` prop is given. */
export const DEFAULT_KUGELAUDIO_LLM_MODEL: KugelaudioLlmModel = "qwen3.8-27b";

/** A model of KugelAudio's AI gateway, billed to the project's `KUGELAUDIO_API_KEY` like its
 * speech. */
export type KugelaudioLlmOptions = {
  /** Default {@link DEFAULT_KUGELAUDIO_LLM_MODEL}. `"auto"`: KugelAudio's own LLM, which the
   * gateway picks and may move to a newer version without a change to the project. Any model
   * id the gateway serves works, known to {@link KUGELAUDIO_LLM_MODELS} or not. */
  model?: KugelaudioLlmModel;
  /** Sampling temperature, 0 to 2, sent as `temperature`. Lower is more repeatable; 0 picks
   * the likeliest word every time. Unset: the service's default for the model. */
  temperature?: number;
  /** Nucleus sampling, above 0 and at most 1, sent as `top_p`. Unset: the service's default. */
  topP?: number;
  /** A safe integer (`Number.isSafeInteger`), sent as `seed`. A fixed seed makes answers to
   * identical requests more repeatable; it is not a guarantee. Unset: the service's default. */
  seed?: number;
  /** How long a reasoning model (`"gpt-oss-120b"`, for one) thinks before it answers, sent as
   * `reasoning_effort`. Lower answers sooner. A model runs a value it lacks at the nearest one it
   * has, and a model that does not reason ignores it. Unset: nothing is sent, and the gateway
   * runs each model at its lowest effort, so a caller does not wait on long thinking. */
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** The most tokens one model request may produce, its reasoning included, sent as
   * `max_tokens`: a request that reaches it stops there. A cap below what the model reasons
   * leaves the turn without a word, so keep it at a few hundred or more. Unset: no cap but the
   * model's own. */
  maxOutputTokens?: number;
};

/** The `reasoning_effort` values KugelAudio's AI gateway takes. */
const KUGELAUDIO_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Options of `kugelaudio.tts()`, all optional. Key: `KUGELAUDIO_API_KEY`. */
export type KugelaudioTtsOptions = {
  /** KugelAudio voice id. Default: the voice of `language`, {@link defaultKugelVoice}. */
  voice?: number;
  /** Kugel TTS model id. Default "kugel-3.5". */
  model?: string;
  /** ISO 639-1 language, e.g. "en", "de": how the text is read (dates, numbers) and, without
   * `voice`, which voice reads it. Default {@link DEFAULT_VOICE_LANGUAGE}. */
  language?: string;
  /** Pronunciation dictionaries to apply, by id. Requires {@link projectId}: dictionaries
   * belong to a KugelAudio project and the service refuses a selection without one. */
  dictionaryIds?: number[];
  /** KugelAudio project id, the number in your dashboard URL. Needed for `dictionaryIds`. */
  projectId?: number;
};
/** Kugel Ear 1 (`kugel-ear-1`), KugelAudio's speech-to-text. Key: `KUGELAUDIO_API_KEY`. */
export type KugelaudioSttOptions = {
  /** Language code(s) the caller speaks: "de", or "de,fr" to detect among several, expecting
   * the first. Unset: the service detects German or English. Supported: de, en, fr, it, es, pt,
   * nl, pl, ro. */
  language?: string;
  /** How the service ends a caller's turn: "kugelturn" (default, KugelTurn hears when the
   * speaker finished) or "vad" (after one second of pause). `defineAgent({ turnTaking })` is
   * the one place that sets who ends a turn, with this or any other speech-to-text; this
   * option stays for the service's fixed one-second pause. */
  turnDetection?: "kugelturn" | "vad";
  /** How readily KugelTurn ends a turn: "responsive" (default) or "conservative" (holds
   * longer through a pause mid-thought). Only with turnDetection "kugelturn". The same
   * setting as `kugelaudio.turn({ level })` in `defineAgent({ turnTaking })`; set one of them. */
  turnDetectionLevel?: "responsive" | "conservative";
  /** Names, brands and domain terms the recognizer should spell the way you write them. */
  boostedPhrases?: string[];
  /** Dictionaries whose words are used as vocabulary. Unset: every active dictionary of the
   * key's project; [] for none. */
  dictionaryIds?: number[];
  /** KugelAudio project whose dictionaries apply, the number in your dashboard URL. Unset: the
   * API key's own project. */
  projectId?: number;
  /** How long, in ms, a turn waits for the service's second, more accurate pass over it before
   * the agent answers from the first pass. Default 2000. Lower answers sooner, but a turn whose
   * second pass comes later is taken as first heard: long turns, names and numbers most. */
  revisionWaitMs?: number;
  /** Tell apart the people on the caller's side, as S1, S2, ... in the order they are first
   * heard. Each caller turn's speakers follow it in the call's record, a few seconds later, as
   * the event `curb.speakers`; the agent never waits for them. Default false. Not with
   * `defineAgent({ turnTaking: { endOfTurn: "pause" } })`. */
  speakerLabels?: boolean;
};
/** Options of `azure.stt()`, all optional. Key: `AZURE_SPEECH_KEY`. */
export type AzureSttOptions = {
  /** Recognition language(s), e.g. "en" or "en,de". Default {@link DEFAULT_VOICE_LANGUAGE}. */
  language?: string;
  /** Speech resource region. Default: `AZURE_SPEECH_REGION`, else "eastus". */
  region?: string;
  /** Trailing silence before Azure finalises an utterance, in ms. Default 300. */
  segmentationMs?: number;
};
/** Options of `deepgram.stt()`. Without `model`, the Deepgram plugin's default applies; of a
 * comma-separated `language`, only the first is used. */
export type DeepgramSttOptions = { model?: string; language?: string };
/** Options of `elevenlabs.stt()`. Without `model`, the ElevenLabs plugin's default applies. */
export type ElevenlabsSttOptions = { model?: string };
/** Options of `elevenlabs.tts()`. Without `voice` or `model`, the ElevenLabs plugin's default
 * applies. */
export type ElevenlabsTtsOptions = { voice?: string; model?: string };
/** Options of `cartesia.tts()`. Without `voice` or `model`, the Cartesia plugin's default
 * applies; of a comma-separated `language`, only the first is used. */
export type CartesiaTtsOptions = { voice?: string; model?: string; language?: string };
/** Options of `openai.tts()`. `voice` defaults to "alloy"; without `model`, the OpenAI plugin's
 * default applies. */
export type OpenaiTtsOptions = { voice?: string; model?: string };
/** Options of `openai.stt()`. Without `model`, the OpenAI plugin's default applies; of a
 * comma-separated `language`, only the first is used. */
export type OpenaiSttOptions = { model?: string; language?: string };
/** A JSON value, as a request body carries it. */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** The `reasoning_effort` values of the OpenAI API (openai-node's `ReasoningEffort`). Which of
 * them a model takes is up to its endpoint. */
const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Options of `openaiCompatible()`: `baseURL` and `model` are required, the rest tunes the
 * request. */
export type OpenaiCompatibleOptions = {
  /** The endpoint's OpenAI-compatible base URL, e.g. "http://127.0.0.1:11434/v1". Its key,
   * when it needs one, is `AGENT_LLM_API_KEY` (else `OPENAI_API_KEY`). */
  baseURL: string;
  /** The model id, as the endpoint names it. */
  model: string;
  /** How long a reasoning model thinks, sent as `reasoning_effort`. "none" switches thinking
   * off on endpoints that take it (OpenAI, among others). Unset: the endpoint's default. */
  reasoningEffort?: (typeof REASONING_EFFORTS)[number];
  /** Sampling temperature, 0 to 2, sent as `temperature`. Unset: the endpoint's default. */
  temperature?: number;
  /** Nucleus sampling, above 0 and at most 1, sent as `top_p`. Unset: the endpoint's default. */
  topP?: number;
  /** Extra request fields the endpoint accepts, sent as written, e.g. vLLM's
   * `{ top_k: 20, chat_template_kwargs: { enable_thinking: false } }`. A field set to undefined is left out. */
  body?: Record<string, JsonValue | undefined>;
};

/** A text-to-speech choice, as a `.tts()` factory returns it and the `tts` prop takes it. */
export type TtsDescriptor =
  | { provider: "kugelaudio"; kind: "tts"; options: KugelaudioTtsOptions }
  | { provider: "elevenlabs"; kind: "tts"; options: ElevenlabsTtsOptions }
  | { provider: "cartesia"; kind: "tts"; options: CartesiaTtsOptions }
  | { provider: "openai"; kind: "tts"; options: OpenaiTtsOptions };

/** A speech-to-text choice, as a `.stt()` factory returns it and the `stt` prop takes it. */
export type SttDescriptor =
  | { provider: "kugelaudio"; kind: "stt"; options: KugelaudioSttOptions }
  | { provider: "azure"; kind: "stt"; options: AzureSttOptions }
  | { provider: "deepgram"; kind: "stt"; options: DeepgramSttOptions }
  | { provider: "elevenlabs"; kind: "stt"; options: ElevenlabsSttOptions }
  | { provider: "openai"; kind: "stt"; options: OpenaiSttOptions };

/** A language model choice, as the `llm` prop takes it. */
export type LlmDescriptor =
  | { provider: "kugelaudio"; kind: "llm"; options: KugelaudioLlmOptions & { model: KugelaudioLlmModel } }
  | { provider: "anthropic"; kind: "llm"; options: { model: string } }
  | { provider: "openai"; kind: "llm"; options: { model: string } }
  | { provider: "openai-compatible"; kind: "llm"; options: OpenaiCompatibleOptions };

/** One web search result, as `<WebSearch>` hands it to the model. */
export type WebSearchResult = { title: string; url: string; snippet: string };

/**
 * The search behind `<WebSearch provider>`: `kugelaudio.search()` (the default), or an object of
 * your own with the same three members. `<WebSearch>` keeps the query schema, time limit, call
 * limit and failure handling for every provider: it aborts `signal` when the time is up, and a
 * search that throws, rejects or runs out of time becomes a failed result the model answers
 * around.
 */
export interface SearchProvider {
  /** Names the search in the developer log and in `curb check`: "kugelaudio", "my-search". */
  readonly id: string;
  /** The environment variable the search reads its key from. `curb check` lists it, `curb dev`
   * refuses to start without it, and `<WebSearch>` does not call `search` while it is unset. */
  readonly key?: string;
  /** At most `count` results for `query`. Stop when `signal` aborts. */
  search(query: string, options: { count: number; signal: AbortSignal }): Promise<WebSearchResult[]>;
}

/** OpenAI's speech-to-speech models. Key: `OPENAI_API_KEY`, or the variable `apiKeyEnv` names. */
export type OpenaiS2sOptions = {
  /** `openai.live()` only, on an endpoint that takes `expects_reply` on a commentary. The model
   * says each reply of the back office word for word, and the caller's next finished turn goes back
   * to `llm`, so the agent's procedure leads the call. */
  verbatim?: boolean;
  /** Defaults to "gpt-live-1" for `openai.live()` and LiveKit's default for `openai.realtime()`. */
  model?: string;
  /**
   * The language the call is in, as a language tag ("de", "de-DE"). The model's instructions
   * tell it to speak this language and carry Curb's rules for the back office in it, and the
   * lines Curb says itself (a failed turn) use it. Without it they are English.
   */
  language?: string;
  voice?: string;
  /** Another endpoint on the same protocol. */
  baseURL?: string;
  /**
   * The environment variable that holds the endpoint's key, read when a call starts; default
   * `OPENAI_API_KEY`. Set it when `baseURL` is another provider's endpoint whose key the project
   * already has, e.g. `apiKeyEnv: "EXAMPLE_API_KEY"`.
   */
  apiKeyEnv?: string;
};

/** The model of a `kugelaudio.s2s()` without `model`: KugelAudio Fluid. */
export const DEFAULT_KUGELAUDIO_S2S_MODEL = "fluid-1";

/** KugelAudio Fluid, KugelAudio's speech-to-speech model, as `<Agent s2s>`. Key:
 * `KUGELAUDIO_API_KEY`, which `npx curb login` supplies. */
export type KugelaudioS2sOptions = {
  /** Default {@link DEFAULT_KUGELAUDIO_S2S_MODEL}. */
  model?: string;
  /** The voice Fluid speaks with: a KugelAudio voice id, the same number `kugelaudio.tts({ voice })`
   * takes (`npx curb voices` lists them), or a voice name. Unset: the service's default. */
  voice?: number | string;
  /**
   * The language the call is in, as a language tag ("de", "de-DE"). The model's instructions
   * tell it to speak this language and carry Curb's rules for the back office in it, and the
   * lines Curb says itself (a failed turn) use it. Without it they are English.
   */
  language?: string;
  /** The model says each reply of the back office word for word, and the caller's next finished
   * turn goes back to `llm`, so the agent's procedure leads the call. */
  verbatim?: boolean;
  /** Another endpoint of the same API. Default: `KUGELAUDIO_API_BASE`, else
   * https://api.kugelaudio.com, plus `/v1`, read when a call starts. */
  baseURL?: string;
};

/** Which wire a model speaks decides how it hands work to Curb; the agent never sees the difference.
 * KugelAudio Fluid speaks the Live protocol. */
export type S2sDescriptor =
  | { provider: "openai"; kind: "s2s"; protocol: "live" | "realtime"; options: OpenaiS2sOptions }
  | {
      provider: "kugelaudio";
      kind: "s2s";
      protocol: "live";
      options: Omit<KugelaudioS2sOptions, "voice" | "model"> & { model: string; voice?: string };
    };

/** The providers a {@link TtsDescriptor} can name. */
export type TtsProviderId = TtsDescriptor["provider"];
/** The providers a {@link SttDescriptor} can name. */
export type SttProviderId = SttDescriptor["provider"];
/** The providers a {@link LlmDescriptor} can name. */
export type LlmProviderId = LlmDescriptor["provider"];

/** The provider props `<Agent>` and `<Skill>` accept. */
export type ProviderProps = {
  llm?: LlmDescriptor;
  stt?: SttDescriptor;
  tts?: TtsDescriptor;
};

/** What `<Agent>` accepts beyond the provider props of a `<Skill>`. With `s2s`, that model hears
 * the caller, decides when to speak and speaks; `stt` and `tts` are not used, and `llm` runs
 * skills and tools behind it. */
export type AgentProviderProps = ProviderProps & { s2s?: S2sDescriptor };

/** A scaffold placeholder create-curb.js was supposed to replace, e.g. `{{AGENT_MODEL}}`. */
const PLACEHOLDER = /\{\{\s*[A-Z0-9_]+\s*\}\}/;

/**
 * Refuse a model id that is empty or still a scaffold placeholder.
 *
 * WHY HERE. The id is identity-bearing: left as `{{AGENT_MODEL}}` it type-checks, bundles,
 * deploys, joins a room and fails on the first live turn as `not_found_error`. The factory
 * runs when the agent tree renders, which every host (dev server, `curb check`, `curb
 * build`'s render check, the hosted runner) does before a call, so the mistake surfaces
 * there instead of in a container log.
 */
function modelId(factory: string, model: string): string {
  if (typeof model !== "string" || model.trim() === "") {
    throw new AgentAuthoringError({
      code: AUTHORING_DIAGNOSTIC_CODES.invalidProp,
      severity: "error",
      message: `${factory}() needs a model id, got ${JSON.stringify(model)}.`,
      location: { source: "src/agent/agent.tsx", component: factory },
      fix: `Pass the model id, for example ${factory}("claude-haiku-5-5").`,
    });
  }
  if (PLACEHOLDER.test(model)) {
    throw new AgentAuthoringError({
      code: AUTHORING_DIAGNOSTIC_CODES.scaffoldPlaceholder,
      severity: "error",
      message: `${factory}(${JSON.stringify(model)}) still holds a scaffold placeholder, so the model names nothing real.`,
      location: { source: "src/agent/agent.tsx", component: factory },
      fix:
        `Replace ${JSON.stringify(model)} with a real model id like "claude-haiku-5-5". ` +
        "Projects created with `npm create curb.js` get this substituted during scaffolding; " +
        "a project copied out of templates/default does not.",
    });
  }
  return model;
}

/** Drop undefined options so equal settings compare and serialize equal. */
function defined<T extends object>(options: T | undefined): T {
  return Object.fromEntries(
    Object.entries(options ?? {}).filter(([, value]) => value !== undefined),
  ) as T;
}

/** An environment variable name as a shell and a dashboard accept it. */
/** Upper case only: `curb check` prints this name, and a pasted key can look like a lowercase one. */
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

/** `openai.live()` / `openai.realtime()` options; refused when `apiKeyEnv` names no variable. */
function s2sOptions(factory: string, options: OpenaiS2sOptions | undefined): OpenaiS2sOptions {
  const given = defined(options);
  const { apiKeyEnv } = given;
  if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== "string" || !ENV_NAME.test(apiKeyEnv))) {
    refuseOption(
      `${factory}() apiKeyEnv must name an environment variable, and this value does not look like one.`,
      `Pass the variable's name in capitals, not its value, for example ${factory}({ apiKeyEnv: "EXAMPLE_API_KEY" }).`,
      factory,
    );
  }
  const { language } = given;
  if (language !== undefined && (typeof language !== "string" || !LANGUAGE_TAG.test(language))) {
    refuseOption(
      `${factory}() language must be a language tag, and ${JSON.stringify(language)} is not one.`,
      `Pass the call's language as a tag, for example ${factory}({ language: "de" }) or "de-DE".`,
      factory,
    );
  }
  return given;
}

/** A language tag: "de", "de-DE", "pt-BR". */
const LANGUAGE_TAG = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;

/** `kugelaudio.s2s()` options as its descriptor holds them: a numeric voice becomes its id as a
 * string, the way the Live protocol names a voice. */
function kugelaudioS2sOptions(options: KugelaudioS2sOptions | undefined) {
  const factory = "kugelaudio.s2s";
  const { voice, model = DEFAULT_KUGELAUDIO_S2S_MODEL, baseURL, ...rest } = defined(options);
  if (voice !== undefined) {
    const valid = typeof voice === "number" ? Number.isSafeInteger(voice) && voice > 0 : typeof voice === "string" && voice.trim() !== "";
    if (!valid) {
      refuseOption(
        `${factory}() got voice ${JSON.stringify(voice)}, which is not a KugelAudio voice id.`,
        `Pass a voice id, for example ${factory}({ voice: 1887 }) (\`npx curb voices\` lists them), or leave it unset for the service's default.`,
        factory,
      );
    }
  }
  if (typeof model !== "string" || model.trim() === "" || /\s/.test(model)) {
    refuseOption(
      `${factory}() got model ${JSON.stringify(model)}, which is not a model id.`,
      `Leave model unset for ${JSON.stringify(DEFAULT_KUGELAUDIO_S2S_MODEL)} (KugelAudio Fluid), or pass another model id the service serves.`,
      factory,
    );
  }
  if (baseURL !== undefined && !/^(https?|wss?):\/\/[^\s/]+/.test(baseURL)) {
    refuseOption(
      `${factory}() got baseURL ${JSON.stringify(baseURL)}, which is not an http(s) URL.`,
      `Leave baseURL unset for KugelAudio's API (KUGELAUDIO_API_BASE, else https://api.kugelaudio.com, plus /v1), or pass a URL like "https://api.kugelaudio.com/v1".`,
      factory,
    );
  }
  const { language } = s2sOptions(factory, rest);
  return defined({
    ...rest,
    language,
    model,
    baseURL,
    voice: voice === undefined ? undefined : String(voice).trim(),
  });
}

/** KugelAudio's providers: a language model, web search, text-to-speech, speech-to-text,
 * speech-to-speech (KugelAudio Fluid) and turn taking. */
export const kugelaudio = {
  /** A model of KugelAudio's AI gateway. Key: `KUGELAUDIO_API_KEY`; endpoint:
   * `KUGELAUDIO_API_BASE`, else https://api.eu.kugelaudio.com, plus `/v1/ai`. */
  llm: (options?: KugelaudioLlmOptions): LlmDescriptor => {
    const model = options?.model ?? DEFAULT_KUGELAUDIO_LLM_MODEL;
    // Any id: whether the gateway serves it to this key is the gateway's answer, at the
    // first request (and in `curb dev`'s startup check), so `curb check` needs no network.
    if (typeof model !== "string" || model.trim() === "" || /\s/.test(model)) {
      throw new AgentAuthoringError({
        code: AUTHORING_DIAGNOSTIC_CODES.invalidProp,
        severity: "error",
        message: `kugelaudio.llm() got model ${JSON.stringify(model)}, which is not a model id.`,
        location: { source: "src/agent/agent.tsx", component: "kugelaudio.llm" },
        fix:
          `Pass a model id of KugelAudio's AI gateway, for example ${KUGELAUDIO_LLM_MODELS.map((id) => JSON.stringify(id)).join(", ")}, ` +
          `or leave model unset for ${JSON.stringify(DEFAULT_KUGELAUDIO_LLM_MODEL)}.`,
      });
    }
    const { temperature, topP } = sampling("kugelaudio.llm", options ?? {});
    const seed = options?.seed;
    if (seed !== undefined && !Number.isSafeInteger(seed)) {
      refuseOption(
        `kugelaudio.llm() got seed ${String(seed)}, which is not a safe integer.`,
        "Pass a safe integer (Number.isSafeInteger), for example seed: 42, or leave it unset for the service's default.",
        "kugelaudio.llm",
      );
    }
    const reasoningEffort = options?.reasoningEffort;
    if (reasoningEffort !== undefined && !KUGELAUDIO_REASONING_EFFORTS.includes(reasoningEffort)) {
      refuseOption(
        `kugelaudio.llm() got reasoningEffort ${JSON.stringify(reasoningEffort)}, which the AI gateway does not take.`,
        `Use one of ${KUGELAUDIO_REASONING_EFFORTS.map((value) => JSON.stringify(value)).join(", ")}, ` +
          "or leave it unset for each model's lowest effort.",
        "kugelaudio.llm",
      );
    }
    const maxOutputTokens = options?.maxOutputTokens;
    if (maxOutputTokens !== undefined && !(Number.isSafeInteger(maxOutputTokens) && maxOutputTokens >= 1)) {
      refuseOption(
        `kugelaudio.llm() got maxOutputTokens ${String(maxOutputTokens)}, which is not a whole number of at least 1.`,
        "Pass a whole number, for example maxOutputTokens: 600 (reasoning counts toward it), or leave it unset for no cap.",
        "kugelaudio.llm",
      );
    }
    return {
      provider: "kugelaudio",
      kind: "llm",
      options: defined({ model, temperature, topP, seed, reasoningEffort, maxOutputTokens }),
    };
  },
  /** Web search on KugelAudio's AI gateway, the default of `<WebSearch provider>`. Key:
   * `KUGELAUDIO_API_KEY`; endpoint: `KUGELAUDIO_API_BASE`, else https://api.eu.kugelaudio.com,
   * plus `/v1/ai/search`. The gateway searches with its own keys. */
  search: (): SearchProvider => kugelaudioSearch(),
  tts: (options?: KugelaudioTtsOptions): TtsDescriptor => ({
    provider: "kugelaudio",
    kind: "tts",
    options: defined(options),
  }),
  stt: (options?: KugelaudioSttOptions): SttDescriptor => ({
    provider: "kugelaudio",
    kind: "stt",
    options: defined(options),
  }),
  /** KugelAudio Fluid as the agent's voice (`<Agent s2s>`): it hears the caller, decides when to
   * speak and speaks, and `llm` runs skills and tools behind it. Key: `KUGELAUDIO_API_KEY` (or
   * `npx curb login`); endpoint: `KUGELAUDIO_API_BASE`, else https://api.kugelaudio.com, plus `/v1`. */
  s2s: (options?: KugelaudioS2sOptions): S2sDescriptor => ({
    provider: "kugelaudio",
    kind: "s2s",
    protocol: "live",
    options: kugelaudioS2sOptions(options),
  }),
  /** KugelTurn, the model that hears when a caller has finished, for
   * `defineAgent({ turnTaking: { endOfTurn: kugelaudio.turn() } })`. It runs inside
   * `kugelaudio.stt()`, so it needs that speech-to-text. */
  turn: (options?: KugelaudioTurnOptions): TurnDescriptor => {
    const issue = kugelTurnOptionsIssue(options);
    if (issue) {
      refuseOption(
        issue,
        'Use kugelaudio.turn(), or kugelaudio.turn({ level: "responsive" | "conservative" }).',
        "kugelaudio.turn",
      );
    }
    return { provider: "kugelaudio", kind: "turn", options: defined(options) };
  },
};

/** Azure Speech as the agent's speech-to-text. Key: `AZURE_SPEECH_KEY`. The region is the
 * `region` option, else `AZURE_SPEECH_REGION`, else "eastus". */
export const azure = {
  stt: (options?: AzureSttOptions): SttDescriptor => ({
    provider: "azure",
    kind: "stt",
    options: defined(options),
  }),
};

/** Deepgram as the agent's speech-to-text. Key: `DEEPGRAM_API_KEY`. Needs
 * `@livekit/agents-plugin-deepgram` installed in the project. */
export const deepgram = {
  stt: (options?: DeepgramSttOptions): SttDescriptor => ({
    provider: "deepgram",
    kind: "stt",
    options: defined(options),
  }),
};

/** ElevenLabs' text-to-speech and speech-to-text. Key: `ELEVEN_API_KEY`, or
 * `ELEVENLABS_API_KEY`. Needs `@livekit/agents-plugin-elevenlabs` installed in the project. */
export const elevenlabs = {
  tts: (options?: ElevenlabsTtsOptions): TtsDescriptor => ({
    provider: "elevenlabs",
    kind: "tts",
    options: defined(options),
  }),
  stt: (options?: ElevenlabsSttOptions): SttDescriptor => ({
    provider: "elevenlabs",
    kind: "stt",
    options: defined(options),
  }),
};

/** Cartesia as the agent's text-to-speech. Key: `CARTESIA_API_KEY`. Needs
 * `@livekit/agents-plugin-cartesia` installed in the project. */
export const cartesia = {
  tts: (options?: CartesiaTtsOptions): TtsDescriptor => ({
    provider: "cartesia",
    kind: "tts",
    options: defined(options),
  }),
};

/** Anthropic Claude as the agent's LLM. Key: `ANTHROPIC_API_KEY`. Curb turns thinking off, because
 * a caller hears it as a pause. Claude Opus 5.5 and 5.6, Sonnet 5.6 and Fable 5 cannot turn it off:
 * they run at the lowest effort, and `curb check` warns. */
export function anthropic(model: string): LlmDescriptor {
  return { provider: "anthropic", kind: "llm", options: { model: modelId("anthropic", model) } };
}

/** OpenAI: `openai(model)` is the LLM; `openai.tts()` / `openai.stt()` the speech
 * providers. Key: `OPENAI_API_KEY`. */
export const openai = Object.assign(
  (model: string): LlmDescriptor => ({
    provider: "openai",
    kind: "llm",
    options: { model: modelId("openai", model) },
  }),
  {
    tts: (options?: OpenaiTtsOptions): TtsDescriptor => ({
      provider: "openai",
      kind: "tts",
      options: defined(options),
    }),
    stt: (options?: OpenaiSttOptions): SttDescriptor => ({
      provider: "openai",
      kind: "stt",
      options: defined(options),
    }),
    /** OpenAI Live as the agent's voice (`<Agent s2s>`). */
    live: (options?: OpenaiS2sOptions): S2sDescriptor => ({
      provider: "openai",
      kind: "s2s",
      protocol: "live",
      options: { model: "gpt-live-1", ...s2sOptions("openai.live", options) },
    }),
    /** OpenAI Realtime as the agent's voice (`<Agent s2s>`). */
    realtime: (options?: Omit<OpenaiS2sOptions, "verbatim">): S2sDescriptor => ({
      provider: "openai",
      kind: "s2s",
      protocol: "realtime",
      options: s2sOptions("openai.realtime", options),
    }),
  },
);

/** Any OpenAI-compatible endpoint (Ollama, vLLM, OpenRouter, …) as the agent's LLM. */
export function openaiCompatible(options: OpenaiCompatibleOptions): LlmDescriptor {
  if (typeof options?.baseURL !== "string" || options.baseURL.trim() === "") {
    refuseOption(
      `openaiCompatible() needs a baseURL, got ${JSON.stringify(options?.baseURL)}.`,
      'Pass the endpoint, for example openaiCompatible({ baseURL: "http://127.0.0.1:11434/v1", model: "llama3.3" }).',
    );
  }
  const { reasoningEffort } = options;
  const { temperature, topP } = sampling("openaiCompatible", options);
  if (reasoningEffort !== undefined && !REASONING_EFFORTS.includes(reasoningEffort)) {
    refuseOption(
      `openaiCompatible() got reasoningEffort ${JSON.stringify(reasoningEffort)}, which is not a reasoning_effort value.`,
      `Use one of ${REASONING_EFFORTS.map((value) => JSON.stringify(value)).join(", ")}; "none" switches thinking ` +
        "off where the endpoint supports it. The endpoint's documentation lists the values each model takes.",
    );
  }
  return {
    provider: "openai-compatible",
    kind: "llm",
    options: defined({
      baseURL: options.baseURL,
      model: modelId("openaiCompatible", options.model),
      reasoningEffort,
      temperature,
      topP,
      body: requestBody(options.body),
    }),
  };
}

/**
 * Request fields Curb or the AI SDK write themselves, with what sets each. A copy in `body`
 * would not be sent as written: `@ai-sdk/openai-compatible` spreads the extra fields after
 * `model`, `temperature` and `top_p` (so they would override the descriptor) and before
 * `reasoning_effort`, `verbosity`, `messages` and the tools (so they would be dropped), reads
 * its camelCase options itself, and sets `stream` per call.
 */
const RESERVED_BODY_FIELDS: Readonly<Record<string, string>> = {
  model: "the `model` option",
  messages: "Curb, from the conversation",
  tools: "Curb, from the tools the agent renders",
  tool_choice: "Curb",
  stream: "Curb",
  stream_options: "Curb",
  temperature: "the `temperature` option",
  top_p: "the `topP` option",
  reasoning_effort: "the `reasoningEffort` option",
  reasoningEffort: "the `reasoningEffort` option",
  verbosity: "the AI SDK",
  textVerbosity: "the AI SDK",
  strictJsonSchema: "the AI SDK",
};

/** The descriptor's `body`: a plain object of JSON fields, none of them reserved. Unset
 * fields are dropped and an empty body is no body, so equal requests compare equal. */
function requestBody(body: unknown): Record<string, JsonValue> | undefined {
  if (body === undefined) return undefined;
  if (!isPlainObject(body)) {
    refuseOption(
      `openaiCompatible() got body ${Array.isArray(body) ? "as an array" : JSON.stringify(body)}; it is an object of extra request fields.`,
      "Pass the fields the endpoint accepts as an object, for example body: { top_k: 20 }.",
    );
  }
  const fields = defined(body);
  for (const [key, value] of Object.entries(fields)) {
    const owner = Object.prototype.hasOwnProperty.call(RESERVED_BODY_FIELDS, key) ? RESERVED_BODY_FIELDS[key] : undefined;
    if (owner !== undefined) {
      refuseOption(
        `openaiCompatible() got body.${key}, a request field that ${owner} sets.`,
        owner.startsWith("the `")
          ? `Remove ${key} from body and use ${owner} instead.`
          : `Remove ${key} from body; ${owner} writes that field itself, so a value here would not reach the endpoint as written.`,
      );
    }
    const path = nonJsonPath(value, `body.${key}`);
    if (path !== null) {
      refuseOption(
        `openaiCompatible() got ${path}, which is not a JSON value, so it cannot be sent to the endpoint.`,
        "Use strings, finite numbers, booleans, null, arrays and plain objects in body.",
      );
    }
  }
  return Object.keys(fields).length > 0 ? (fields as Record<string, JsonValue>) : undefined;
}

/** The path of the first value under `value` that JSON cannot carry unchanged, or null. */
function nonJsonPath(value: unknown, path: string): string | null {
  if (value === null || typeof value === "string" || typeof value === "boolean") return null;
  if (typeof value === "number") return Number.isFinite(value) ? null : path;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const inner = nonJsonPath(item, `${path}[${index}]`);
      if (inner !== null) return inner;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const inner = nonJsonPath(item, `${path}.${key}`);
      if (inner !== null) return inner;
    }
    return null;
  }
  return path;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** `temperature` and `topP` of an LLM factory, refused outside the ranges the OpenAI API takes. */
function sampling(
  factory: "openaiCompatible" | "kugelaudio.llm",
  options: { temperature?: number; topP?: number },
): { temperature?: number; topP?: number } {
  const { temperature, topP } = options;
  if (temperature !== undefined && !(typeof temperature === "number" && temperature >= 0 && temperature <= 2)) {
    refuseOption(
      `${factory}() got temperature ${String(temperature)}, outside 0 to 2.`,
      "Pass a number from 0 to 2, for example temperature: 0.7, or leave it unset for the endpoint's default.",
      factory,
    );
  }
  if (topP !== undefined && !(typeof topP === "number" && topP > 0 && topP <= 1)) {
    refuseOption(
      `${factory}() got topP ${String(topP)}, outside the range above 0 up to 1.`,
      "Pass a number above 0 and at most 1, for example topP: 0.8, or leave it unset for the endpoint's default.",
      factory,
    );
  }
  return { temperature, topP };
}

function refuseOption(message: string, fix: string, component = "openaiCompatible"): never {
  throw new AgentAuthoringError({
    code: AUTHORING_DIAGNOSTIC_CODES.invalidProp,
    severity: "error",
    message,
    location: { source: "src/agent/agent.tsx", component },
    fix,
  });
}
