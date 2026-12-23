# Mastra as the agent's brain

A shop's phone agent whose model is a [Mastra](https://mastra.ai) agent. Curb runs the call (voice,
turns, its own tools and the transcript); Mastra does the reasoning and runs its own tools.

- [`src/brain/mastra.ts`](./src/brain/mastra.ts): the Mastra agent and its `lookup_order` tool.
- [`src/brain/openai-bridge.ts`](./src/brain/openai-bridge.ts): turns Curb's chat requests into a
  Mastra `stream()` call and back. Curb's tools go to Mastra as client tools, so a call to one
  returns to Curb to run.
- [`src/brain/server.ts`](./src/brain/server.ts): serves it as an OpenAI-compatible endpoint
  (`npm run brain`, on `http://127.0.0.1:4111/v1`).
- [`src/agent/agent.tsx`](./src/agent/agent.tsx): the Curb agent, with the bridge as its model.

It needs Node 22.13 or newer, the oldest version `@mastra/core` supports (Curb itself runs on 22.12).

```bash
cp .env.example .env    # the model Mastra calls, and its key
npm run brain           # keep it running
npx curb check
npx curb test
npm run dev
```

The guide explains whose tools run where: [Mastra as the agent's brain](https://curbjs.com/docs/mastra/).
