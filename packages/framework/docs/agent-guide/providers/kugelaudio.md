# `kugelaudio`

Runs on one key, `KUGELAUDIO_API_KEY`, which `npx curb login` supplies (a key you set in `.env` wins).

```ts
import { kugelaudio } from "curb/providers";

kugelaudio.llm(options?: KugelaudioLlmOptions): LlmDescriptor;
kugelaudio.search(): SearchProvider;
kugelaudio.s2s(options?: KugelaudioS2sOptions): S2sDescriptor;
kugelaudio.stt(options?: KugelaudioSttOptions): SttDescriptor;
kugelaudio.tts(options?: KugelaudioTtsOptions): TtsDescriptor;
kugelaudio.turn(options?: KugelaudioTurnOptions): TurnDescriptor;
```

## `kugelaudio.llm(options?)`

A model of KugelAudio's AI gateway, billed to the project's `KUGELAUDIO_API_KEY` like its speech.
Every request goes to the gateway at `KUGELAUDIO_API_BASE` (default `https://api.eu.kugelaudio.com`)
plus `/v1/ai`; the project needs no other model provider or key.

| Option | Type | Default | What it does |
|---|---|---|---|
| `model` | `KugelaudioLlmModel`: a model id of the gateway | `DEFAULT_KUGELAUDIO_LLM_MODEL` (`"qwen3.8-27b"`) | The model. `"auto"` is KugelAudio's own LLM, which the gateway picks and may move to a newer version. Your editor offers the ids in `KUGELAUDIO_LLM_MODELS`; any other id the gateway serves works as a plain string |
| `temperature` | `number`, 0 to 2 | the service's default for the model | Lower answers vary less between runs; 0 picks the likeliest word every time |
| `topP` | `number`, above 0 up to 1 | the service's default | Samples only from the likeliest words whose probabilities add up to `topP` |
| `seed` | `number`, a safe integer (`Number.isSafeInteger`) | the service's default | A fixed seed makes answers to identical requests more repeatable; it is not a guarantee |
| `reasoningEffort` | `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | each model's lowest effort | How long a reasoning model, such as `gpt-oss-120b`, thinks before it answers; sent as `reasoning_effort`. Lower answers sooner. A model runs a value it lacks at the nearest one it has ([below](#reasoning-models-on-a-call)) |
| `maxOutputTokens` | `number`, a whole number of at least 1 | no cap but the model's own | The most tokens one model request may produce, its reasoning included; sent as `max_tokens`. A request that reaches it stops there |

```tsx
<Agent llm={kugelaudio.llm({ model: "auto" })} />          // KugelAudio's own LLM
<Agent llm={kugelaudio.llm({ model: "gpt-oss-120b" })} />  // any model the gateway serves
```

`GET /v1/ai/models` on the gateway, with the project key as a bearer token, lists the models your
organization may use and what each is for. `kugelaudio.llm()` calls the gateway's
`/chat/completions`, so pick a model listed with that `endpoint`. `curb check` takes any id
without the network; `curb dev` asks the gateway for the model when it starts and names a model it
does not serve to your key, or serves on another endpoint.

Turn on web search with [`<WebSearch />`](../components/web-search.md), on the same key.

## `kugelaudio.search()`

Web search on KugelAudio's AI gateway (`/v1/ai/search` on `KUGELAUDIO_API_BASE`), the default of
[`<WebSearch provider>`](../components/web-search.md). It reads `KUGELAUDIO_API_KEY`; the gateway
searches with its own keys, and each search is billed once to your project.

```tsx
<WebSearch provider={kugelaudio.search()} />   // the same as <WebSearch />
```

For runs you compare, such as `curb test` against a changed prompt, pin the sampling:

```tsx
<Agent llm={kugelaudio.llm({ temperature: 0.7, topP: 0.8, seed: 42 })} />
```

### Reasoning models on a call

A reasoning model thinks before it speaks, and the caller hears nothing until it answers. Without
`reasoningEffort`, the gateway runs each model at its lowest effort. Raise it for a skill that
needs careful thought, and stop a request that runs on with `maxOutputTokens`:

```tsx
<Agent llm={kugelaudio.llm({ model: "gpt-oss-120b", maxOutputTokens: 600 })}>   {/* its lowest effort, "low" */}
  <Skills>
    <Skill
      path="/quote"
      description="Working out a price from several options."
      llm={kugelaudio.llm({ model: "gpt-oss-120b", reasoningEffort: "high", maxOutputTokens: 1200 })}
    >
      Quote
    </Skill>
  </Skills>
</Agent>
```

What each model does with `reasoningEffort`:

| Model | Unset | What the values do |
|---|---|---|
| `gpt-oss-120b` | `"low"` | Its lowest is `"low"`: `"none"` and `"minimal"` run as `"low"` |
| `mistral-medium-3.5-128b` | `"none"` | It has `"none"` and `"high"`: `"minimal"` and `"low"` run as `"none"`, `"medium"` to `"max"` as `"high"`, which answers about 3 s later |
| `gpt-5.4-mini` | `"none"` | `"minimal"` runs as `"low"`, `"max"` as `"xhigh"` |
| `gpt-6.1-terra` | `"none"` | `"minimal"` runs as `"low"`, `"max"` as `"xhigh"`. With tools, which an agent always has, only `"none"` is taken: any other value is refused |
| `gemma-4-31b`, `qwen3.8-27b`, `kugel-llm-1`, `"auto"` | no reasoning | Ignored: these models answer without reasoning |

`"none"` asks for as little reasoning as the model allows; on every model above that is what
leaving the option unset does too.

Reasoning counts toward `maxOutputTokens`, so a cap below what the model reasons leaves the turn
without a word: keep it at a few hundred tokens or more. Curb does not show the reasoning; when a
request reasons and then says nothing, or reaches its output limit, the developer log says so with
its token counts:

```text
[curb] the model reached its output limit before it said anything (600 output tokens, 598 of them reasoning): raise maxOutputTokens, or lower reasoningEffort, in kugelaudio.llm().
```

## `kugelaudio.s2s(options?)`

KugelAudio Fluid (`fluid-1`), KugelAudio's speech-to-speech model, for
[`<Agent s2s>`](../speech-to-speech.md). Fluid hears the caller, decides when to speak and speaks;
`llm` runs the agent's skills and tools behind it. It runs on the same `KUGELAUDIO_API_KEY` (or
your `npx curb login`) as every other KugelAudio provider, and connects to `KUGELAUDIO_API_BASE`
(default `https://api.kugelaudio.com`) plus `/v1`, on the OpenAI Live protocol.

| Option | Type | Default | What it does |
|---|---|---|---|
| `voice` | `number` or `string` | the service's default | A KugelAudio voice id, the same number `kugelaudio.tts({ voice })` takes ([`npx curb voices`](../cli/voices.md) lists them), or a voice name |
| `language` | `string`, a language tag | English | The call's language (`"de"`, `"de-DE"`): the model is told to speak it, Curb's rules for the back office are written in it, and so are the lines Curb says itself |
| `model` | `string` | `DEFAULT_KUGELAUDIO_S2S_MODEL` (`"fluid-1"`) | The model |
| `verbatim` | `boolean` | `false` | The model says each reply of the back office word for word, and the caller's next finished turn goes back to `llm`, so the agent's procedure leads the call |
| `baseURL` | `string` | `KUGELAUDIO_API_BASE` + `/v1` | Another endpoint of the same API |

```tsx
<Agent llm={kugelaudio.llm()} s2s={kugelaudio.s2s({ language: "de-DE", voice: 1887 })} />
```

An agent moving from `stt` and `tts` keeps its voice: `kugelaudio.tts({ voice: 1930 })` becomes
`kugelaudio.s2s({ voice: 1930 })`, and `stt` and `tts` come off `<Agent>`. `curb check` lists
`KUGELAUDIO_API_KEY` as the model's key, and `curb dev` checks it before the first call.

## `kugelaudio.stt(options?)`

Kugel Ear 1.

| Option | Type | Default | What it does |
|---|---|---|---|
| `language` | `string` | detects German or English | `"de"`, or `"de,fr"` to detect among several, expecting the first. Supported: de, en, fr, it, es, pt, nl, pl, ro |
| `turnDetection` | `"kugelturn"`, `"vad"` | `"kugelturn"` | What ends a caller's turn inside the service: KugelTurn hears when the speaker finished; `vad` is the service waiting for a second of pause. To end turns on a pause you set, use `defineAgent({ turnTaking })` instead ([Turn-taking](../voice.md#turn-taking)) |
| `turnDetectionLevel` | `"responsive"`, `"conservative"` | `"responsive"` | `conservative` holds longer through a pause mid-thought. Only with `turnDetection: "kugelturn"`. The same setting as `kugelaudio.turn({ level })`; set one of the two |
| `boostedPhrases` | `string[]` | | Names and terms to spell the way you write them ([Pronunciation](../pronunciation.md)) |
| `dictionaryIds` | `number[]` | every active dictionary | Dictionaries used as vocabulary; `[]` for none |
| `projectId` | `number` | the key's project | The project whose dictionaries apply |
| `revisionWaitMs` | `number` | `2000` | How long, in ms, a turn waits for the service's second, more accurate pass before the agent answers from the first. Lower answers sooner, but a turn whose second pass comes later is taken as first heard, which costs long turns, names and numbers most |
| `speakerLabels` | `boolean` | `false` | Marks who spoke in each caller turn of the call record, see [Speaker labels](#speaker-labels) |

## `kugelaudio.tts(options?)`

| Option | Type | Default | What it does |
|---|---|---|---|
| `voice` | `number` | the voice of `language` | A KugelAudio voice id; [`npx curb voices`](../cli/voices.md) lists them |
| `model` | `string` | `"kugel-3.5"` | The TTS model |
| `language` | `string` | `"en"` | How text is read, and which voice reads it when `voice` is not set |
| `dictionaryIds` | `number[]` | | Pronunciation dictionaries. Needs `projectId` |
| `projectId` | `number` | | The number in your dashboard URL |

## `kugelaudio.turn(options?)`

KugelTurn, the model that hears when a caller has finished, for
`defineAgent({ turnTaking: { endOfTurn } })` ([Turn-taking](../voice.md#turn-taking)).

| Option | Type | Default | What it does |
|---|---|---|---|
| `level` | `"responsive"`, `"conservative"` | `"responsive"` | How readily KugelTurn ends a turn. `conservative` holds longer through a pause mid-thought |

KugelTurn runs inside `kugelaudio.stt()` and is on there without this. An agent with another
speech-to-text is refused with `kugelaudio.turn()`; it ends turns on a pause instead
(`endOfTurn: "pause"`).

## Example

```tsx
<Agent llm={kugelaudio.llm()} stt={kugelaudio.stt({ language: "de" })} tts={kugelaudio.tts({ language: "de" })} />
```

```tsx
export const agent = defineAgent({
  app: App,
  turnTaking: { endOfTurn: kugelaudio.turn({ level: "conservative" }) },
});
```

## Speaker labels

When several people share the caller's side of a call (a couple on speakerphone, a colleague who
takes over the phone), `speakerLabels: true` records who said what:

```tsx
stt: kugelaudio.stt({ speakerLabels: true }),
```

Each caller turn in the call record then says who spoke: `S1`, `S2` and so on, in the order they
were first heard. A turn in which more than one person spoke is also split into each person's words.
Your after-call code reads them as [`speaker_label` and `speaker_parts`](../after-call-code.md), and
your own host as the [`curb.speakers`](../host-protocol.md) event.

- The labels arrive a few seconds after the words, so they never slow down a reply, and the agent
  itself does not see them. A turn at the very end of a call can stay without one.
- A label belongs to one call. `S1` in two calls is not the same person, and no name is known.
- If the connection to speech-to-text drops during a call, people heard after it get new labels, so
  one person can have two. Two people never share one because of it.
- They need KugelAudio to decide when the caller has finished, which is the default. With
  `endOfTurn: "pause"` the agent refuses to start and says so.
- Who spoke when is personal data about everyone on the line. Tell callers, as you do about the
  transcript.

## Version history

| Version | Changes |
|---|---|
| v1.41.0 | `kugelaudio.stt()` takes `speakerLabels` |
| v1.39.0 | `kugelaudio.s2s()` added: KugelAudio Fluid as `<Agent s2s>`, on `KUGELAUDIO_API_KEY` or `npx curb login` |
| v1.36.0 | `kugelaudio.turn()` added: KugelTurn and its level, named in `defineAgent({ turnTaking })` |
| v1.36.0 | With `defineAgent({ turnTaking: { endOfTurn: "pause" } })`, `kugelaudio.stt()` leaves the end of a turn to Curb's voice detector |
| v1.35.0 | `kugelaudio.llm()` takes `reasoningEffort` and `maxOutputTokens`; the developer log names a request that reasoned and said nothing, or reached its output limit |
| v1.31.0 | `kugelaudio.search()` added |
| v1.31.0 | `kugelaudio.llm()` runs on KugelAudio's AI gateway (`/v1/ai`) and takes any model id it serves, typed for the known ones; `model: "auto"` is sent as written and is KugelAudio's own LLM |
| v1.26.1 | `kugelaudio.stt()` takes `revisionWaitMs` |
| v1.26.0 | `kugelaudio.llm()` takes `temperature`, `topP` and `seed`, and `model: "auto"`, which sends no model name so KugelAudio runs the model it picks for the account; a new project starts on `model: "auto"`, and `kugelaudio.llm()` without `model` still runs `qwen3.8-27b` |
| v1.11.9 | `kugelaudio.llm()` added |
| v1.4.33 | `kugelaudio.stt()` added |
| v1.2.6 | `kugelaudio.tts()` introduced |
