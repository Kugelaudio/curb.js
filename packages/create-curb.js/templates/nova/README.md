# {{APP_NAME}}

A voice agent built with **curb.js**: React renders the agent's prompt, knowledge and tools
instead of HTML. It starts as **Nova**, who answers the phone for a made-up laser tag arena. The arena and
its bookings are made up: nothing is really booked. Replace them with your own.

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

- **"Eight of us, around seven. It's Ben's birthday."** Nova has the free times of the coming days in its context and offers one with `offer_times`, which speaks the offer from checked values, then calls `book_arena` once it has your name. That tool has `confirm`: Nova reads the booking back and books only after you heard it and said yes. It speaks the confirmation too and orders a cake whose flavour was already named. For a birthday with no flavour yet, Nova words the reply itself and asks about one. `check_free_times` is for later days.
- **"Yes, make it chocolate."** Nova calls `order_cake` for the game it just booked, which confirms the order itself.

## Where things live

- `src/agent/agent.tsx`: the agent: its providers (`<Agent llm stt tts>`), system prompt, opening line and tools.
- `src/agent/arena.ts`: the two arenas, the cake flavours, the booking rules and the arena's time zone; a time that has passed is neither offered nor booked. `offerTimes` and `bookedLine` speak their lines in English: translate them if you change the agent's language. Put your booking system here.

## Test it

`src/agent/*.scenario.ts` holds conversations that `npx curb test` plays in text: some with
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
