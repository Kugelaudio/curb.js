<div align="center">
  <h1>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-on-dark.svg">
      <img alt="Curb" src=".github/assets/logo-on-light.svg" width="220">
    </picture>
  </h1>
  <p><strong>Voice agents, ready for production.</strong></p>
  <p>Knowledge and behavior orchestration for voice agents.</p>
  <p><sub>
    <a href="#quickstart">Quickstart</a> ·
    <a href="#hosting">Hosting</a> ·
    <a href="#how-it-works">How it works</a> ·
    <a href="https://curbjs.com/docs/">Docs</a>
  </sub></p>
</div>

## Quickstart

You need Node.js 22.12 or newer, on Linux, macOS, or Windows.

```bash
npm create curb.js my-agent
cd my-agent
npx curb login         # sign in once in the browser
npm run dev            # open http://127.0.0.1:4000
```

`npm run dev` opens the **preview**, where you talk to your agent: type, or press **Start call**
and speak. The starter agent is **Juno**, a personal assistant. Ask her "how does this work?",
then make `src/agent/agent.tsx` your own, or open the folder in Claude Code or Cursor and
describe the agent you want.

### Optional CLI exception reporting

Set `CURB_POSTHOG_KEY` to a PostHog project ingestion key to report unexpected CLI
failures. Use `CURB_POSTHOG_HOST` for a different HTTPS ingestion endpoint. The
default is the PostHog EU endpoint. Reports contain the command name, a generic
error type, and available framework stack locations. Raw error messages and
local paths stay on the machine. Set `CURB_POSTHOG_CAPTURE_EXCEPTIONS=off` to disable
reporting even when a key is configured.

## What an agent looks like

A receptionist for a bike workshop, in `src/agent/agent.tsx`:

```tsx
import { useState } from "react";
import { Agent, GlobalTools, Skill, Skills, SystemPrompt, Tool, defineAgent, z } from "curb";
import { kugelaudio } from "curb/providers";

function App() {
  const [booked, setBooked] = useState<string>();

  return (
    <Agent llm={kugelaudio.llm()} stt={kugelaudio.stt()} tts={kugelaudio.tts()}>
      <SystemPrompt>
        You are Mia, the receptionist at Parkside Bikes. Keep your replies short.
      </SystemPrompt>

      {booked ? `Booked: ${booked}.` : "Free slots: Tuesday 9:00, Thursday 11:00."}

      <GlobalTools>
        <Tool
          name="book_repair"
          description="Book a repair appointment in a free slot."
          schema={z.object({ slot: z.string() })}
          onSubmit={({ slot }) => {
            setBooked(slot);
            return { ok: true, message: `Booked for ${slot}.` };
          }}
        />
        {booked && (
          <Tool
            name="cancel_booking"
            description="Cancel the caller's appointment."
            onCall={() => {
              setBooked(undefined);
              return { ok: true, message: "Cancelled." };
            }}
          />
        )}
      </GlobalTools>

      <Skills>
        <Skill path="/prices">Repair prices</Skill>
      </Skills>
    </Agent>
  );
}

export const agent = defineAgent({ app: App });
```

Whatever `<Agent>` renders is what the model knows and can do right now. `cancel_booking` exists
only once a slot is booked, so the model cannot call it before. `/prices` is a
[skill](https://curbjs.com/docs/agents-and-skills/): the model opens it when the caller asks what a
repair costs.

## Hosting

There are two ways to put your agent live. Run the commands yourself, or ask your coding agent
to: the project's `AGENTS.md` tells it how.

### On KugelAudio Cloud

KugelAudio Cloud builds and hosts the agent, with phone numbers, call logs and scaling handled for you.

1. Write to [hello@kugelaudio.com](mailto:hello@kugelaudio.com) to have hosting switched on for your organization.
2. Deploy:

```bash
npx curb secrets push   # send your .env keys to the hosted agent
npx curb deploy         # build and go live, prints a playground link
```

[deploying.md](packages/framework/docs/agent-guide/deploying.md) has the flags and limits.

### On your own servers

A Curb agent runs anywhere Node runs, with your own LiveKit and your own provider keys.

1. Set `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`.
2. Start the agent:

```bash
npm start
```

To ship it to a server, `npx curb build` packs the project into one self-contained directory.
[hosting.md](packages/framework/docs/agent-guide/hosting.md) covers all the ways to run an agent.

## How it works

The agent is React components, written by you or your coding agent:

- who it is, in a system prompt
- what it can do, as tools: functions with typed input
- what it knows, in skills and plain markdown
- conversations to keep as tests

Curb runs everything else:

- speech-to-text, the LLM and text-to-speech, each swappable in one line
- turn-taking, interruptions and pauses on a live call
- the model's request on every turn, with only the instructions and tools your state allows
- a preview where you talk to the agent and see what the model saw

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/how-it-works-dark.svg">
    <img alt="How curb.js works: the caller talks to curb.js, which handles the voice and turns your React app into the agent's context. Speech-to-text, LLM and text-to-speech are swappable." src=".github/assets/how-it-works-light.svg" width="760">
  </picture>
</p>

Your components are the prompt. Curb renders them the way React renders UI, and the output
is the model's request: instructions, knowledge and tools. When your state changes, the request
changes with it, and a tool your code does not render is not in it.

## Skills

Skills load only when needed. A skill is one topic in a folder of its own. The model sees
its description and opens it when the call gets there, so an agent with 50 skills still sends
a small prompt.

The `/prices` skill of the agent above is a description and a component:

```tsx
// src/agent/prices/skill.tsx
import { Instruction, Text, type SkillMeta } from "curb";

export const meta: SkillMeta = {
  title: "Repair prices",
  description: "Use when the caller asks what a repair costs.",
};

export default function Prices() {
  return (
    <>
      <Instruction>Quote prices only from the list below.</Instruction>
      <Text src="prices.md" />
    </>
  );
}
```

`prices.md` is plain markdown in the project's `context/` folder. Edit it, save, and the agent
quotes the new prices.

From there an agent grows like any React app:
[shared state](https://curbjs.com/docs/state/), [step-by-step procedures](https://curbjs.com/docs/procedures/),
[confirmations](https://curbjs.com/docs/confirmations/) and [tools from any MCP server](https://curbjs.com/docs/mcp/).

## Providers

Every provider is a prop. Speech-to-text, the LLM and text-to-speech are set on `<Agent>`,
hosted or self-hosted. Swapping one is a single line.

The defaults run speech-to-text, the LLM and text-to-speech on KugelAudio, so
`curb login` is all the setup you need. Flags to `npm create curb.js` pick
Anthropic, OpenAI, Azure, Deepgram, ElevenLabs, Cartesia or any OpenAI-compatible
endpoint instead.

## Improve it with your coding agent

A new project comes with an `AGENTS.md`, so Claude Code or Cursor can run these commands and
improve the agent from a real conversation:

- `npm run dev`: talk to the agent, replay a call with its audio, and see what the model saw on every turn.
- `npx curb check`: type-checks the project and explains how to fix each mistake.
- `npx curb say "Do you have a slot on Tuesday?"`: one caller turn in the terminal, with the reply and the tool calls.
- `npx curb test`: runs whole conversations as tests, with no microphone.

## Package name

The package is `curb.js`, not `curb`. `curb` on npm is an unrelated templating
package, so `npm i curb` installs the wrong thing. Start with `npm create curb.js`
rather than `npm i curb.js`: the project depends on the framework through an alias,
`"curb": "npm:curb.js@<version>"`, and your code imports from `"curb"`.

## Documentation

The docs live on [curbjs.com](https://curbjs.com/docs/):

- [Installation](https://curbjs.com/docs/installation/): create a project and talk to it.
- [How Curb works](https://curbjs.com/docs/how-it-works/): from a React render to a spoken reply.
- [Agents and skills](https://curbjs.com/docs/agents-and-skills/): structure what an agent knows.
- [Tools](https://curbjs.com/docs/tools/): give it things to do.
- [Providers](https://curbjs.com/docs/providers/): swap the LLM, speech-to-text or text-to-speech.
- [Testing](https://curbjs.com/docs/testing/): simulate conversations before they reach a caller.
- [Self-hosting](https://curbjs.com/docs/hosting/): run an agent on your own servers.

## Status and contributing

curb.js is in active development and its APIs may still change. Feedback is very welcome:
[CONTRIBUTING.md](CONTRIBUTING.md) says where questions, bugs and pull requests go, and how this
repository is laid out.

## License

curb.js is licensed under the [Apache License 2.0](LICENSE).
Copyright 2026 KugelAudio GmbH. Third-party components and their licenses are
listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
