# Speech-to-speech models

A speech-to-speech model hears the caller and speaks by itself, in one model. Set it on `<Agent s2s>`
and the agent keeps its skills, tools and held actions: nothing else in the project changes.

## Add a model

KugelAudio Fluid (`kugelaudio.s2s()`) runs on the key the rest of a KugelAudio agent already uses.

1. Sign in with `npx curb login`, or put the key in `.env`:

   ```text
   KUGELAUDIO_API_KEY=...
   ```

2. Set the model on `<Agent>`, and remove `stt` and `tts`:

   ```tsx
   import { Agent } from "curb";
   import { kugelaudio } from "curb/providers";

   <Agent llm={kugelaudio.llm()} s2s={kugelaudio.s2s({ language: "de-DE" })}>
   ```

3. Run `npx curb check`, then call the agent with `npm run dev`.

`curb check` warns with `AGENT_S2S_SPEECH_PROVIDER_IGNORED` when `stt` or `tts` is still set. It lists
the model's key and the `llm` key, and no speech key: a call builds no speech provider. With
`kugelaudio.llm()` and `kugelaudio.s2s()` that is one key, `KUGELAUDIO_API_KEY`.

A voice moves over as it is: `kugelaudio.tts({ voice: 1930 })` becomes `kugelaudio.s2s({ voice: 1930 })`.

## Choose a model

| Descriptor | Model | Key | How the model hands work to the agent |
|---|---|---|---|
| [`kugelaudio.s2s()`](./providers/kugelaudio.md#kugelaudios2soptions) | KugelAudio Fluid (`fluid-1`), on the OpenAI Live protocol | `KUGELAUDIO_API_KEY` or `npx curb login` | It delegates a turn by itself |
| [`openai.live()`](./providers/openai.md) | OpenAI Live (`gpt-live-1`) | `OPENAI_API_KEY` | It delegates a turn by itself |
| [`openai.realtime()`](./providers/openai.md) | OpenAI Realtime | `OPENAI_API_KEY` | It calls one tool Curb gives it, `ask_back_office` |

The agent is written the same way on each. Every descriptor takes `language`, `voice` and `model`,
and `baseURL` for another endpoint on the same protocol. `kugelaudio.s2s()` and `openai.live()` take
`verbatim` too:

```tsx
<Agent llm={kugelaudio.llm()} s2s={kugelaudio.s2s({ language: "de-DE", voice: 1887, verbatim: true })}>
<Agent llm={anthropic("claude-sonnet-5-5")} s2s={openai.live()}>
<Agent llm={anthropic("claude-sonnet-5-5")} s2s={openai.realtime({ model: "my-model", voice: "marin" })}>
```

`kugelaudio.s2s()` connects to `KUGELAUDIO_API_BASE` (default `https://api.kugelaudio.com`) plus
`/v1`. On `openai.live()` and `openai.realtime()`, an endpoint of another provider takes that
provider's key. Name its variable with `apiKeyEnv`, and Curb reads it when a call starts and connects
with it; nothing is copied into `OPENAI_API_KEY`:

```tsx
<Agent s2s={openai.live({ model: "my-model", baseURL: "https://api.example.com/v1", apiKeyEnv: "EXAMPLE_API_KEY" })}>
```

`curb check` lists that variable as the model's key. Read keys in the descriptor's options like this,
never as `process.env.X` in the module: a hosted agent gets its secrets when a call starts.

## How a call runs

The model owns the call: the microphone, turn-taking, interruptions, the transcript and the speech.
It starts with the agent's [`<SystemPrompt>`](./components/system-prompt.md), the rules and facts
the agent renders outside its skills, and the list of its tools and skills. It answers small talk,
and any question those rules and facts answer, by itself and right away. It is told to say so when
neither they nor the list cover a question, but it may still hand such a question to `llm` first.

It hands over what needs a listed tool or skill (a question a skill is about included), the caller's
answer to a question of `llm`, and the end of the call. Curb then runs an ordinary turn on `llm`,
with the agent's skills, tools and held actions, and gives the model the outcome to say. So an agent
with `s2s` still needs `llm`, and that key too. `llm` has no `skip_turn` here: it hears only what is
handed over, so every hand-over ends in a tool call or a reply, and it is told to act on what it was
handed rather than ask the caller to confirm it again.

The model may hand a line over before the caller finished it. When the rest of that line comes in
within a few seconds, `llm` answers the whole line and the model says only that answer. When a reply
of `llm` asks the caller something and the model hands their answer over to nobody (a short "yes",
which none of the agent's tools needs), Curb takes that answer itself after 1.5 seconds, so a
confirmation always reaches the agent. An offer of more help ("Anything else I can do for you?")
waits for no answer, so what the caller says next is the model's to answer or hand over. On
`kugelaudio.s2s({ verbatim: true })` and `openai.live({ verbatim: true })` the endpoint hands the answer back on its own. A short rate limit
on `llm` is waited out, as on a cascaded call.

## Split the prompt between the model and `llm`

| What the agent renders | The model | `llm` |
| --- | --- | --- |
| `<SystemPrompt>` | yes | yes |
| [`<Instruction>`](./components/instruction.md) and [`<Text>`](./components/text.md) outside every skill | from the start, all of it | yes |
| A skill's name, description and tools | from the start, each description to its whole sentences within 320 characters | yes |
| A skill's text | once the skill is open, on `kugelaudio.s2s()` and `openai.live()` | once open |
| A skill's `<Instruction>` | no | once open |

So put the facts callers often ask about in a `<Text>` outside the skills: the model answers those
without a hand-over. State what you do not offer too ("Orders cannot be picked up in a store."),
because a question the agent says nothing about is the one it most often looks up for nothing. Put
the steps in an `<Instruction>`, and name the tool in each step that needs one, so the model knows
to hand that step over:

```tsx
<Agent llm={kugelaudio.llm()} s2s={kugelaudio.s2s()}>
  <SystemPrompt>You answer the phone for a bike shop. Be warm and brief.</SystemPrompt>
  <Instruction>To book a repair, ask for the bike model, then call book_repair with the first free slot.</Instruction>
</Agent>
```

A cascaded call reads both, as before.

When a tool changes a text, or a skill opens, the model on `kugelaudio.s2s()` or `openai.live()` gets the whole change as
silent context after that turn, split into appends at line and sentence ends, so it answers the next
question about it by itself. `openai.realtime()` has no silent context: there the model knows what the
agent rendered when the call started, and what `llm` told it since.

`<Agent s2s>` is set once for the whole agent. A `<Skill>` cannot change it, and neither can
`adjustable`.

## What changes on a call

- The model says the outcome in its own words, so a [`confirm`](./confirmations.md) read-back is not
  word for word. A held action runs only on what the caller said.
- A fixed first line and a goodbye are worded by the model too. The transcript and the call's record
  keep the fixed first line once, as written.
- A call cannot be transferred.
- The transcript holds what the caller and the model said, one caller message for each thing the
  caller said, however the model sent it in parts. A back-office reply is not in it, and on Realtime
  the model's request to the back office is marked as not the caller's.
- The call's record has the same entries as a cascaded call's: one turn per line of the caller's and
  the model's, and every tool the back office ran, with its arguments, what it answered, its skill
  and whether it ran or was held for the caller's yes.
- When the caller is done, the model hands that over and the agent runs `end_call`. A model may answer
  a goodbye by itself, so after a quiet spell following its line (`VOICE_SILENCE_FOLLOWUP_MS`, 6
  seconds by default), `llm` reads the transcript once and ends the call if it is over. That is one
  more `llm` call per long pause, at most one per line of the model's, and never while the caller is
  speaking or once they spoke after that line. Nothing that turn writes is said unless it ends the
  call.
- When the model keeps dropping the connection, Curb ends the call rather than leave the caller in
  silence.

## Testing

`curb say` and `curb test` run the turn on `llm`, so they test what the agent does, not when the model
hands a turn over or how it sounds. Listen to a call in `npm run dev` for that.

## Version history

| Version | Changes |
|---|---|
| v1.39.0 | `kugelaudio.s2s()` added: KugelAudio Fluid on `KUGELAUDIO_API_KEY` or `npx curb login` |
| v1.17.0 | `<Agent s2s>` added, on `openai.live()` and `openai.realtime()` |
