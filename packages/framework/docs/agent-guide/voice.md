# Voice

Speech to text, the LLM and text to speech are props on `<Agent>`. Curb runs the call around them:
turn-taking, interruptions, and speaking the reply sentence by sentence while the model writes.
A new project runs all three on KugelAudio, so you can start talking with no setup.

The providers on this page, the other settings and their keys are listed in
[Providers](./providers.md) and [Configuration](./configuration.md).

The LLM and the speech providers are props on `<Agent>`, built with the
factories in `curb/providers`. Each returns a plain descriptor; the server
resolves it and reads the key from the environment, so nothing secret is in the
tree.

| Factory | Options | Key (env) |
|---|---|---|
| `kugelaudio.llm(...)` | `model`: any model id of KugelAudio's AI gateway: `"qwen3.8-27b"` (default), `"auto"` (KugelAudio's own LLM), `"mistral-medium-3.5-128b"`, ...; `temperature`, `topP`, `seed` | `KUGELAUDIO_API_KEY` |
| `anthropic(model)` | | `ANTHROPIC_API_KEY` |
| `openai(model)` | | `OPENAI_API_KEY` |
| `openaiCompatible({ baseURL, model, ... })` | `reasoningEffort`, `temperature`, `topP`, `body` | `AGENT_LLM_API_KEY`, else `OPENAI_API_KEY`, else none |
| `kugelaudio.stt(...)` | `language`, `turnDetection`, `turnDetectionLevel`, `boostedPhrases`, `dictionaryIds`, `projectId`, `revisionWaitMs`, `speakerLabels` | `KUGELAUDIO_API_KEY` |
| `azure.stt(...)` | `language`, `region`, `segmentationMs` | `AZURE_SPEECH_KEY` (`AZURE_SPEECH_REGION` default region, else `eastus`) |
| `deepgram.stt(...)` | `model`, `language` | `DEEPGRAM_API_KEY` |
| `elevenlabs.stt(...)` / `elevenlabs.tts(...)` | `model` / `voice`, `model` | `ELEVEN_API_KEY` |
| `openai.stt(...)` / `openai.tts(...)` | `model`, `language` / `voice`, `model` | `OPENAI_API_KEY` |
| `kugelaudio.tts(...)` | `voice`, `model`, `language`, `dictionaryIds`, `projectId` | `KUGELAUDIO_API_KEY` |
| `cartesia.tts(...)` | `voice`, `model`, `language` | `CARTESIA_API_KEY` |

Without a prop the defaults apply: `kugelaudio.llm()`,
`kugelaudio.stt()` and `kugelaudio.tts()` (English). A `kugelaudio.tts()` without `voice`
speaks the default voice of its `language`: 1072 for English, 1887 for German, and the
English 1072 for any other language, so give such an agent a `voice`
(`defaultKugelVoice(language)` from `"curb/providers"` returns the default). A chosen provider
whose key is missing fails with an error naming the variable.

`kugelaudio.llm()` runs a model of KugelAudio's AI gateway on the same `KUGELAUDIO_API_KEY` as
its speech, so an agent on KugelAudio needs no other key; a hosted agent gets that key from
KugelAudio. `model: "auto"` is KugelAudio's own LLM; any other model id the gateway serves works
too ([`kugelaudio`](./providers/kugelaudio.md)). Nothing beyond the conversation, the tools and the
sampling options you set is sent. Every request goes to `KUGELAUDIO_API_BASE` (default
`https://api.eu.kugelaudio.com`) plus `/v1/ai`. An organization the gateway does not serve gets
403 `MODEL_NOT_ENABLED`, which `curb dev` reports when it starts.

To run your own model, see [Your own LLM](./custom-llm.md). For one model that both hears and speaks, see [Speech-to-speech models](./speech-to-speech.md).

## Speech to text

`kugelaudio.stt()` is Kugel Ear 1, KugelAudio's own speech-to-text, on the same
`KUGELAUDIO_API_KEY` as `kugelaudio.tts()`, so an agent on KugelAudio speech needs no
second vendor key. Set `language` to what your callers speak ("de", or "de,en" to detect
among several, expecting the first): without it the service detects German or English,
and a short German "Äh" or "Nein" can come out as English. KugelTurn, the end-of-turn
model inside the service, decides when the caller has finished;
`defineAgent({ turnTaking })` sets how readily it does, or lets the length of the pause decide
instead ([Turn-taking](#turn-taking)). Names and product terms the
recognizer should spell your way go in `boostedPhrases`:

```tsx
<Agent
  stt={kugelaudio.stt({ language: "de", boostedPhrases: ["Curb", "Kugel Ear"] })}
  tts={kugelaudio.tts({ voice: 1887, language: "de" })}
>
```

Each caller turn becomes one transcript: the service's more accurate second pass over the
turn when it arrives within two seconds, else its first transcript. Supported languages:
de, en, fr, it, es, pt, nl, pl, ro; any other code fails when the agent starts.

## A different voice per skill

A `<Skill>` link can carry the same props. While that skill is the active one
(the most recently read), its props override the agent's, slot by slot:

```tsx
import { Skill, Skills } from "curb";
import { kugelaudio } from "curb/providers";

export const skills = (
  <Skills>
    <Skill path="/billing" description="Invoices and payments.">Billing</Skill>
    <Skill path="/claims" description="Filing a claim." tts={kugelaudio.tts({ voice: 17 })}>Claims</Skill>
  </Skills>
);
```

Put such props on the link in the always-rendered `<Skills>` index, so they
hold however the skill was reached. Props are reactive: render another value
(from state, `useAgentInfo`, a skill change) and a running call switches to it.
A speech provider is swapped from the agent's next reply on (the reply being
spoken finishes in the old voice); the LLM applies from the next turn. A
re-render with an equal value changes nothing.

## Turn-taking

`defineAgent({ turnTaking })` sets who decides that a caller's turn is over. The speech-to-text
and the turn's end are two settings: any speech-to-text can end turns on a pause you set, and
`kugelaudio.stt()` works with or without KugelTurn, its end-of-turn model.

```tsx
import { defineAgent } from "curb";
import { kugelaudio } from "curb/providers";

export const agent = defineAgent({
  app: App,
  turnTaking: { endOfTurn: kugelaudio.turn({ level: "conservative" }) },
});
```

| Option | Values | Default | What it does |
|---|---|---|---|
| `endOfTurn` | `"auto"`, `"pause"`, `kugelaudio.turn()` | `"auto"` | Who decides that the caller has finished. `auto`: the speech-to-text, the way it does best. `pause`: a pause of `pauseMs`, with any speech-to-text. `kugelaudio.turn()`: KugelTurn, with its options |
| `pauseMs` | milliseconds | `300` | How long the caller must be silent before the turn can end. Curb's voice detector (Silero VAD) needs 200 ms to hear a pause, so a lower value acts as 200 |
| `earlyRequest` | `true`, `false` | `false` | Send the model request before the turn is over ([Starting the reply early](#starting-the-reply-early)) |
| `earlySpeech` | `true`, `false` | `false` | With `earlyRequest`, also make the speech of its answer before the turn is over, with Kugel TTS ([Making the speech early](#making-the-speech-early)) |

What each value does with each speech-to-text:

| `endOfTurn` | With `kugelaudio.stt()` | With another speech-to-text |
|---|---|---|
| `"auto"` (default) | KugelTurn | A short pause of the provider's own |
| `"pause"` | A pause of `pauseMs`; KugelTurn is off | A pause of `pauseMs` |
| `kugelaudio.turn()` | KugelTurn, at the level you set | Refused: KugelTurn runs inside `kugelaudio.stt()` |

### How a turn ends

A turn ends when two things have happened: Curb's voice detector has heard a pause of `pauseMs`,
and the speech-to-text has sent the turn's text. With `endOfTurn: "auto"`, which of the two the
agent waits for depends on the speech-to-text. The voice detector is Silero VAD. It runs in
every call, in `curb dev`, `curb start` and a hosted agent alike, so no value of `endOfTurn`
needs anything installed:

| Speech-to-text | What ends a turn with `"auto"` |
|---|---|
| `kugelaudio.stt()` | KugelTurn, a model inside the service, sends the text once it hears that the speaker has finished. It holds through a pause mid-sentence and does not take a stray word for a turn. `pauseMs` is only a lower bound |
| Another provider | The provider sends the text after a short pause of its own (300 ms with Azure, `azure.stt({ segmentationMs })`), so the turn ends after `pauseMs` or that pause, whichever is longer |

### Starting the reply early

```ts
export default defineAgent({
  turnTaking: { earlyRequest: true },
});
```

With `earlyRequest`, Curb sends the turn's first model request as soon as the voice detector
hears the caller pause and the text so far ends a sentence, and keeps the answer to itself. When
the turn is over, it uses that answer if the request is still the same, to the letter and with the
same context. Otherwise it throws the answer away and asks as usual. Until then the agent makes no
sound, nothing enters the transcript and no tool runs.

The speech-to-text has to send its partial text with punctuation, or nothing is sent early. A
thrown-away request is cancelled, but the model provider may still bill it.

#### Making the speech early

```ts
export default defineAgent({
  turnTaking: { earlyRequest: true, earlySpeech: true },
});
```

With `earlySpeech`, Curb also sends the words of the held answer to the speech service as they
arrive, so their audio is ready or on its way when the turn is over. The caller hears none of it
before then, and nothing of it enters the transcript. When the turn takes the answer, the reply
plays that audio and goes on in the same voice; the words are not synthesized a second time, and a
reply the caller talks over is cut to the words they heard, as always.

Curb throws the speech away when it throws the answer away: the caller went on, the request is no
longer the same, or the answer calls a tool. A tool call can show after the first sentences, so
some of them may have been synthesized for nothing. **The speech service may bill speech that is
thrown away**, and each early answer uses a generation of your Kugel account beside the calls'
own, which counts towards its concurrency limit. Each discard is logged with the call's room, the
characters asked for and the call's running totals (`early speech discarded`), without the words.

It works with Kugel TTS (`kugelaudio.tts()`, the default) only. With another voice, `earlyRequest`
works as before and the speech is made when the turn is over.

### KugelTurn

`endOfTurn: kugelaudio.turn()` names KugelTurn and takes its options:

| Option | Values | Default | What it does |
|---|---|---|---|
| `level` | `"responsive"`, `"conservative"` | `"responsive"` | How readily KugelTurn ends a turn. `conservative` holds longer through a pause mid-thought |

With `kugelaudio.stt()`, `kugelaudio.turn()` without options is what `"auto"` already does;
write it to set the level, or to say in the agent's file that its turns depend on KugelTurn.
KugelTurn runs inside Kugel's speech-to-text, so with another one the call is refused, with a
message that names both ways out: `endOfTurn: "pause"`, or `kugelaudio.stt()`. `curb dev` shows
that message when it starts; `curb start` and a hosted agent do not start with it.

`kugelaudio.stt({ turnDetectionLevel })` sets the same level and keeps working. Set the level in
one of the two places: an agent that sets it in both is refused.

### A pause you set

With `endOfTurn: "pause"`, the pause decides with every speech-to-text:

```tsx
export const agent = defineAgent({
  app: App,
  turnTaking: { endOfTurn: "pause", pauseMs: 300 },
});
```

For `kugelaudio.stt()` that turns KugelTurn off: Curb's voice detector hears the caller stop and
asks the service for the text, and the turn ends `pauseMs` after the caller's last sound, or when
the text is there if that is later. The other providers already work this way, so for them
`"pause"` and `"auto"` end a turn at the same moment.

With `"pause"`, as with every other setting, the agent starts its reply only when the turn is
over: LiveKit's preemptive generation, which starts a reply on each text the speech-to-text sends,
is off in every call, because a pause mid-sentence would otherwise run a whole turn, tools
included.

Ending on the pause answers sooner than KugelTurn, and you set the pause. What it gives up:

- It cannot tell a finished sentence from a pause for thought. A caller who stops mid-sentence
  for longer than the pause is answered there; raise `pauseMs` for callers who look things up
  or think aloud.
- Any speech is a turn, so a word to someone else in the room is answered, and interrupts the
  agent.
- With `kugelaudio.stt()`, speech before and after a pause of 0.2 seconds is transcribed in two
  parts, each without the words of the other, and each turn opens a new connection to the
  service, which counts toward your organization's request limit.

`kugelaudio.stt({ turnDetection })` and `turnDetectionLevel` are settings of the service's own
turn detection. With `endOfTurn: "pause"` they would do nothing, so the agent does not start:
`curb check` and the startup check report `AGENT_TURN_TAKING_CONFLICT` and say which one to drop.
The same holds for a `<Skill stt>`, checked before any call opens that skill.

`endOfTurn: "pause"` needs the session's turn detection to be `"vad"`, which is what Curb sets.
In a session of your own with another turn detection
([Override the LiveKit pipeline](./livekit-pipeline.md)) `kugelaudio.stt()` ends the turn
itself, after a second of pause. A speech-to-speech model (`<Agent s2s>`) decides for itself
when the caller has finished.

Three settings in `.env` change how Curb listens:

| Variable | Default (ms) | What it does |
|---|---|---|
| `VOICE_ENDPOINTING_MIN_MS` | 300 | The pause that can end a turn, for an agent that sets no `turnTaking.pauseMs` |
| `VOICE_ENDPOINTING_MAX_MS` | 3000 | How long a turn stays open when a LiveKit turn-detection model, set through [`defineAgent({ pipeline })`](./livekit-pipeline.md), expects the caller to go on. Without one it is not used |
| `VOICE_SILENCE_FOLLOWUP_MS` | 2500 after a skipped turn (15000 when the caller asked for time), 6000 with `s2s` | How long the agent waits in silence before it checks in |
| `VOICE_NOISE_GUARD` | off | `1` lets speech over the agent stop it only once it has been loud for long enough (128 ms at the caller's own level less 7 dB, never above -21 dBFS), so quieter office noise and colleagues further away do not, and drops what speech-to-text writes down of speech heard only over the agent below that level. A caller who drops their voice still stops the reply by saying only a stop word, in English or German ("stop", "wait", "hold on", "Stopp", "Moment", "warte"), once speech-to-text has written it down, a second or so later. Experimental: anything else said far more quietly than before is taken for someone further away, so the reply plays on and the words are dropped. Somebody further away who says only a stop word stops the reply too |

## Talking over the agent

A caller who speaks over a reply stops it. On a `curb dev` call without LiveKit and on a call
over a host's media relay, Curb does two more things, with nothing to set:

- The reply goes quiet at the first sound that may be the caller's voice, before it is clear that
  it is. If nothing follows, it plays on from where it stopped, so a cough or a clatter can be
  heard as a short gap. A sound with more voice in it keeps the reply quiet for up to a second and a
  half, so that a short or faint "stop" can still cut it once speech recognition has written it
  down; a voice in the room that is no word for the agent is then heard as a gap of that length.
  After two such gaps in one reply, the reply is no longer quieted early.
  With [`VOICE_NOISE_GUARD`](./configuration.md) on, a voice that goes on is heard as a gap of a
  second at most, and a short one, such as a single word, as a gap of up to a second and a half.
  A stop word that speech recognition has begun to write down by then keeps the reply quiet until
  it is cut, however quietly it was said, and two or more words of anything else let it play on at
  once.
- The agent's own voice, coming back through the caller's speaker, is taken out of what speech
  recognition hears. It learns the echo from the first second or two the agent speaks; in that
  moment the caller can still be harder to make out.

Neither happens on a phone call, or in a LiveKit room. A reply that cannot be interrupted is not
quieted.

## Next steps

- [Testing](./testing.md): check the agent from the terminal.
- [Mid-call changes](./mid-call-changes.md): switch voice, language or model during a call.
- [Pronunciation](./pronunciation.md): teach it your product's names.
