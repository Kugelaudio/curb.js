# {{APP_NAME}}

A voice agent built with **curb.js**: React renders the agent's prompt, knowledge and
tools instead of HTML. It starts as **Juno**, a demo personal assistant, so you can try
the framework before you change anything.

## Run it

Sign in with `npx curb login`; there is no key to copy. Every curb command in this folder
then runs on your login: KugelAudio's EU-hosted LLM thinks, Kugel Ear listens and Kugel TTS
speaks. A deployed agent gets its access from KugelAudio. Prefer an API key (CI, a server)?
Set `KUGELAUDIO_API_KEY` in `.env`; it wins over the login. Another provider's key goes in
`.env` too, which `npm create curb.js` already wrote.

```bash
npx curb login            # sign in in the browser; Curb uses your login
npm run dev               # preview, chat and voice on http://127.0.0.1:4000
npx curb check            # types, render and warnings
npx curb say "Hallo"      # one caller turn in the terminal, no browser
npx curb test             # the conversations in src/agent/*.scenario.ts, pass or fail
```

## Meet Juno

Type or talk in the preview:

- **"Put buy milk on my list."** The `add_task` tool updates shared state, and the task
  list in Juno's context changes with it.
- **"What do you know about me?"** Juno reads the about-you skill, whose profile is
  `context/about-you.md`. Edit the file and ask again.
- **"Wrap up my day."** The `wrap_up_day` tool exists only once a task is done, so with
  nothing done she cannot.
- **"How do you work?"** Juno explains how she is built.

## Where things live

- `src/agent/agent.tsx`: the agent, where every conversation starts: its providers
  (`<Agent llm stt tts>`), system prompt, skills index, and the task list with its tools.
- `src/agent/<name>/skill.tsx`: one folder per skill, opened only when the conversation
  needs it.
- `context/`: markdown the skills read.

## Test it

`src/agent/*.scenario.ts` holds conversations that `npx curb test` plays in text: one with
scripted caller lines, which must always pass, and one with a simulated caller that a second
model plays. `npx curb test --runs 3` plays each three times and reports how often
it passed, what a judge found and how the agent talks. Text tests do not cover audio, timing or
interruptions: listen to a call in `npm run dev` for those.

`src/agent/calendar/calendar.scenario.ts` is a skill test: it starts inside the calendar skill
with a fixed date, fakes the skill's one tool, and is `hermetic`, so a tool it did not fake stops
the run instead of running. `npx curb test` keeps every model reply in a reply store, so a second
run with nothing changed answers from it and calls no model.

`.github/workflows/curb-test.yml` runs `curb check` and `curb test --hermetic` on every pull
request: every scenario fakes the tools it calls and checks the calls, so no test reaches a real
system. Give a new tool a fake in each scenario that may call it. The workflow fails until the
repository has `KUGELAUDIO_API_KEY` as a secret (Settings > Secrets and variables > Actions). It
keeps the reply store between runs only when you turn that on: with the repository variable
`CURB_REPLY_CACHE` set to `true` it uses the Actions cache, which any run in the repository can
read, a fork's pull request too, so do that only when the scenarios hold made-up data. For
anything private, use a remote reply store with a token (`CURB_REPLY_STORE_URL` and the secret
`CURB_REPLY_STORE_TOKEN`). Details: `node_modules/curb/docs/agent-guide/testing.md`.

## Deploy to KugelAudio

Hosted deploys accept this project, which installs Curb from npm. To run it on your own servers
instead, see `node_modules/curb/docs/agent-guide/hosting.md`.

```bash
npx curb login
npx curb secrets push
npx curb deploy
```

`deploy` prints the playground URL where you can call the live agent. Your `.env` is
never uploaded; `secrets push` sends its values and prints only their names. Details:
`node_modules/curb/docs/agent-guide/deploying.md`.

## Learn more

`AGENTS.md` briefs coding agents (and you) on the rules; `CLAUDE.md` imports it for
Claude Code. `.mcp.json` connects Claude Code to your KugelAudio account (sign in from
`/mcp`) and to the KugelAudio docs. The full guide is in
`node_modules/curb/docs/agent-guide/`.
