# Mastra as the agent's brain

Keep your reasoning, memory and tools in a [Mastra](https://mastra.ai) agent and let Curb run the
call around it: the voice, turn-taking, interruptions, confirmations and the transcript. A small
bridge serves the Mastra agent as an OpenAI-compatible endpoint, and the Curb agent uses it as its
model with [`openaiCompatible`](./providers/openai-compatible.md). The whole setup is
[`examples/mastra-brain`](https://github.com/Kugelaudio/curb.js/tree/main/examples/mastra-brain),
which CI type-checks and calls with a scripted model on every change to it.

```text
caller  <->  Curb (voice, turns, Curb tools)  --chat completions-->  bridge  ->  Mastra agent (its tools, memory)
```

## Run it

Mastra needs Node 22.13 or newer; Curb alone runs on 22.12.

```bash
cd examples/mastra-brain
cp .env.example .env    # set MASTRA_MODEL_BASE_URL, MASTRA_MODEL and the keys
npm run brain           # serves the Mastra agents on http://127.0.0.1:4111/v1
npx curb dev            # in a second terminal: talk to the agent
```

## The Curb side

The agent's model is the bridge. The model name picks the Mastra agent:

```tsx
const brain = openaiCompatible({
  baseURL: process.env.BRAIN_URL ?? "http://127.0.0.1:4111/v1",
  model: "support-brain",
});

export function App() {
  return (
    <Agent llm={brain}>
      <SystemPrompt>You answer the phone for Example Shop. Help callers with their orders.</SystemPrompt>
    </Agent>
  );
}
```

Everything you render still reaches the model: the bridge passes Curb's system prompt, context and
conversation to Mastra, which puts its own `instructions` first.

## Whose tools run where

Each turn, Curb sends the tools the agent offers right now, like `end_call`, a skill's tools or a
`<Tool>` you render. The bridge hands them to Mastra as client tools:

| Tool | Runs in | What follows |
|---|---|---|
| A Mastra tool (`createTool` on the Mastra agent) | Mastra, inside its loop | Mastra reads the result and goes on, all within one Curb turn |
| A Curb tool (`<Tool>`, `end_call`, `read_skill`, ...) | Curb | Mastra stops and the bridge returns the call to Curb, which runs it with its confirmations and limits, records it and asks again |

So a tool that needs the caller's yes, a limit, or to change what the agent renders belongs in
Curb; a lookup that only feeds the answer can live in Mastra.

## The bridge

[`src/brain/openai-bridge.ts`](https://github.com/Kugelaudio/curb.js/blob/main/examples/mastra-brain/src/brain/openai-bridge.ts)
is the whole translation, about 130 lines you can copy:

- OpenAI messages become AI SDK messages (`tool_calls` become `tool-call` parts, `tool` messages
  `tool-result` parts), and Curb's tools become Mastra `clientTools` through
  `z.fromJSONSchema`;
- `agent.stream()` runs with those client tools; its `text-delta` chunks stream back as content,
  and a `tool-call` of a Curb tool comes back as an OpenAI `tool_calls` delta with
  `finish_reason: "tool_calls"`;
- usage is summed over Mastra's steps and reported when Curb asks for it;
- an `AbortSignal` goes to `agent.stream()`, so when Curb drops the request (the caller
  interrupted, or it timed out) no further model step or Mastra tool starts.

`src/brain/server.ts` serves it on `POST /v1/chat/completions`, streaming or not. A turn that
fails reaches Curb as a failure: an error status when it fails before the first word, and an error
event and a dropped connection when the reply had started, never a reply that just stops. It listens on
`127.0.0.1` only: put it behind your own authentication before another host reaches it. Curb
sends `AGENT_LLM_API_KEY` as the bearer token, so that is the key to check.

## Test it

The example's scenario plays a call in text: Mastra looks the order up with its own tool, and the
agent hangs up with Curb's `end_call`.

```ts
export default scenario({
  name: "answers an order question with Mastra's tool and hangs up with Curb's",
  turns: ["Hi, where is my order A-1001?", "Great, that's all. Bye!"],
  expect: ({ said, endedCall }) => [said(/shipped/i), said(/thursday/i), endedCall()],
});
```

Run `npm run brain`, then `npx curb test`. A Mastra tool runs inside the model call, so check its
effect in what the agent said, not with `called()`.

## Limits

- Curb's transcript holds the conversation and the Curb tools it ran. The steps Mastra took inside a
  turn (its tool calls and results) stay in Mastra: keep them with Mastra's memory or tracing.
- Curb sends the whole conversation every turn. With Mastra memory on, give it the turn's newest
  messages only, or it stores the conversation twice.
- Latency adds up: every Mastra step before the first word is time the caller waits. Keep its tools
  fast, and keep `maxSteps` low.

## Next steps

- [Your own LLM](./custom-llm.md): any other model behind an OpenAI-compatible endpoint.
- [Tools](./tools.md): what a Curb tool can do that a model-side tool cannot.
