# {{APP_NAME}}

A voice agent built with **curb.js**: React renders the agent's prompt, knowledge and tools
instead of HTML. It starts as **Milo**, who runs a home by voice. **The devices are pretend until you connect
real ones**: Milo says so at the start of every call.

## Run it

Sign in with `npx curb login`; there is no key to copy. Every curb command in this folder then
runs on your login. Prefer an API key (CI, a server)? Set `KUGELAUDIO_API_KEY` in `.env`.

```bash
npx curb login            # sign in in the browser; Curb uses your login
npm run dev               # preview, chat and voice on http://127.0.0.1:4000
npx curb check            # types, render and warnings
npx curb say "Hello"      # one caller turn in the terminal, no browser
npx curb test             # the conversations in src/agent/*.scenario.ts, pass or fail
```

## Try it

- **"We're watching a film. Make it cosy."** Milo calls `set_lights`, `set_blinds` and `play_film`.
- **"Wake me at seven, gently."** Milo calls `set_wake_up`: the blinds open over the ten minutes before.

## Where things live

- `src/agent/agent.tsx`: the agent: its providers (`<Agent llm stt tts>`), system prompt, opening line and tools.
- `src/agent/home.ts`: the pretend rooms. Connect your smart home in the tools and drop the word "pretend" once it is real.

## Test it

`src/agent/*.scenario.ts` holds conversations that `npx curb test` plays in text: one with
scripted caller lines, which must always pass, and one with a simulated caller that a second
model plays. `npx curb test --runs 3` plays each three times and reports how often
it passed, what a judge found and how the agent talks. Text tests do not cover audio, timing or
interruptions: listen to a call in `npm run dev` for those.

`.github/workflows/curb-test.yml` runs `curb check` and `curb test` on every pull request, and
fails until the repository has `KUGELAUDIO_API_KEY` as a secret (Settings > Secrets and variables > Actions).

## Deploy to KugelAudio

```bash
npx curb login
npx curb secrets push
npx curb deploy
```

`deploy` prints the playground URL where you can call the live agent. Your `.env` is never
uploaded; `secrets push` sends its values and prints only their names.

## Learn more

`AGENTS.md` briefs coding agents (and you) on the rules; `CLAUDE.md` imports it for Claude Code.
The full guide is in `node_modules/curb/docs/agent-guide/`.
