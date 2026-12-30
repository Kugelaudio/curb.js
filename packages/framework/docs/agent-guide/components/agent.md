# `<Agent>`

The root of the tree. Everything the agent says and can do renders inside it.

```tsx
import { Agent } from "curb";

function Agent(props: AgentProps): ReactNode;
```

## Props

| Prop | Type | Default | What it does |
|---|---|---|---|
| `llm` | [LLM provider](../providers.md) | `kugelaudio.llm()` | The model |
| `stt` | [Speech-to-text provider](../providers.md) | `kugelaudio.stt()` | Speech recognition |
| `tts` | [Text-to-speech provider](../providers.md) | `kugelaudio.tts()` | The voice |
| `s2s` | [`kugelaudio.s2s()`](../providers/kugelaudio.md#kugelaudios2soptions) (KugelAudio Fluid), [`openai.live()`, `openai.realtime()`](../providers/openai.md) | none | A speech-to-speech model ([Speech-to-speech models](../speech-to-speech.md)) that hears the caller and speaks. `stt` and `tts` are then unused, and `llm` runs skills and tools behind it |
| `waitingLine` | `boolean \| { afterMs?: number, againAfterMs?: number }` | `false` | Whether a call says a short line while a reply takes long, so the caller does not sit in silence ([Waiting lines](../voice-sessions.md#waiting-lines)). `true` is `{ afterMs: 1500, againAfterMs: 4000 }`; both times are in milliseconds, at least 500 |
| `adjustable` | `{ client?: paths, host?: paths, clientLlmModels?: string[] }` | nothing | What the caller's page and the host may change during a call. Paths: `"tts.voice"`, `"tts.model"`, `"stt.language"`, `"llm"`. `clientLlmModels` lists the `kugelaudio.llm()` models a client may pick beyond KugelAudio's own ([Mid-call changes](../mid-call-changes.md)) |

A changed prop swaps that provider from the next render, also during a call.

## Example

```tsx
import { Agent, SystemPrompt } from "curb";
import { kugelaudio } from "curb/providers";

<Agent llm={kugelaudio.llm()} stt={kugelaudio.stt({ language: "de" })} tts={kugelaudio.tts({ language: "de" })}>
  <SystemPrompt>You answer calls for an insurance company.</SystemPrompt>
</Agent>
```

## Version history

| Version | Changes |
|---|---|
| v1.47.0 | `waitingLine` added |
| v1.39.0 | `s2s` takes `kugelaudio.s2s()`, KugelAudio Fluid |
| v1.31.0 | `adjustable` takes `clientLlmModels`; without it a client switches `kugelaudio.llm()` only to KugelAudio's own models and the agent's |
| v1.4.33 | `<Agent>` renders the skills a conversation opens |
| v1.2.6 | `llm`, `stt`, `tts` and `adjustable` added |
| v0.1.2 | `<Agent>` introduced |
