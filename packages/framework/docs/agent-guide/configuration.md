# Configuration

Curb reads everything below from the environment or the project's `.env`. How an agent behaves is set
in code, on [`<Agent>`](./components/agent.md) and in [`defineAgent`](./functions/define-agent.md).

## Provider keys

The environment holds only the keys of the providers the agent uses. A missing one fails with an error
naming it.

| Provider | Variable |
|---|---|
| `kugelaudio.llm()`, `kugelaudio.stt()`, `kugelaudio.tts()`, `kugelaudio.s2s()` | `KUGELAUDIO_API_KEY`. With `npx curb login`, a project on this machine needs none |
| `anthropic()` | `ANTHROPIC_API_KEY` |
| `openai()`, `openai.stt()`, `openai.tts()` | `OPENAI_API_KEY` |
| `openaiCompatible()` | `AGENT_LLM_API_KEY`, else `OPENAI_API_KEY`; optional |
| `openai.live()`, `openai.realtime()` | `OPENAI_API_KEY`, or the variable `apiKeyEnv` names |
| `azure.stt()` | `AZURE_SPEECH_KEY`; `AZURE_SPEECH_REGION` (default `eastus`) |
| `deepgram.stt()` | `DEEPGRAM_API_KEY` |
| `elevenlabs.stt()`, `elevenlabs.tts()` | `ELEVEN_API_KEY`, or `ELEVENLABS_API_KEY` |
| `cartesia.tts()` | `CARTESIA_API_KEY` |

`KUGELAUDIO_API_BASE` points the KugelAudio providers at another endpoint.

## Voice

| Variable | Default | What it does |
|---|---|---|
| `VOICE_ENDPOINTING_MIN_MS` | `300` | The pause that can end a turn, for an agent that sets no `turnTaking.pauseMs`. With `kugelaudio.stt()` KugelTurn ends the turn, so this is only a lower bound unless the agent sets `turnTaking: { endOfTurn: "pause" }` ([Turn-taking](./voice.md#turn-taking)) |
| `VOICE_ENDPOINTING_MAX_MS` | `3000` | How long a turn stays open when a LiveKit turn-detection model expects the caller to go on. Without one it is not used |
| `VOICE_SILENCE_FOLLOWUP_MS` | `2500` after a skipped turn, `6000` with `s2s` | Silence before the agent checks in |
| `CURB_VOICE_GUARD_TRACE` | off | `1` logs opt-in guard decisions and local or relay playout acknowledgements as `voice-timing` records with a per-call ID and process-monotonic millisecond clock. It also records, for each model request of a spoken turn, when it was sent, first answered and ended, how many tools it offered, and when each sentence was held, released or dropped. Records include detector levels and echo classifications; they contain no audio or transcript text. |
| `CURB_VOICE_EARLY_RELEASE` | off | `1` says a sentence as soon as it ends on a model request that offers no tool, instead of holding the newest one until the reply ends. It changes nothing on an ordinary call today: every agent without `s2s` is offered `skip_turn`, and a live call adds `end_call`. |
| `VOICE_NOISE_GUARD` | off | `1` lets speech over the agent stop it only once it has been loud for long enough (128 ms at the caller's own level less 7 dB, never above -21 dBFS), so quieter office noise and colleagues further away do not, and drops what speech-to-text writes down of speech heard only over the agent below that level. A caller who drops their voice still stops the reply by saying only a stop word, in English or German ("stop", "wait", "hold on", "Stopp", "Moment", "warte"), which cuts it once speech-to-text has written it down, a second or two later. Kugel Ear is then also told to expect "Warte" (added to `boostedPhrases`) unless its `language` leaves German out, since a quiet one otherwise comes out as "Valter". On a `curb dev` call without LiveKit and on a call over a host's media relay, the reply [goes quiet at the first sound](./voice.md#talking-over-the-agent) of the word; on a phone call and in a LiveKit room it plays on until then. Experimental: anything else said far more quietly than before is taken for someone further away, so the reply plays on and the words are dropped. Somebody further away who says only a stop word stops the reply too |
| `CURB_LOG_CALL_TEXT` | off; `1` in `curb dev` | `1` prints what the caller said in the `voice` log lines (`stt turn: "…"`). Otherwise they carry only its length (`stt turn: [34 chars]`), so a deployed agent's logs hold no speech. `0` turns it off in `curb dev` |

## LiveKit

| Variable | What it does |
|---|---|
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Your LiveKit server or Cloud project. All three, or `curb dev` names what is missing |
| `CURB_REALTIME_SESSION_URL` | Asks this URL for each call's room and tokens, in place of the three above |
| `CURB_AGENT_NAME` | The name a worker registers under. Default: the `name` in `package.json` |
| `CURB_UI_SECRET` | Secret shared with your [interactive UI token issuer](./interactive-ui.md#authorize-the-browser). At least 32 random bytes. Unset leaves the UI protocol disabled |
| `LIVEKIT_AGENTS_LOG_LEVEL` | Log level of the LiveKit agent runtime. Default `warn` |

## Running

| Variable | Default | What it does |
|---|---|---|
| `PORT`, `WS_PORT` | `4000` | The port. `WS_PORT` wins. An explicit port is used exactly; otherwise `curb dev` takes the next free one |
| `WS_HOST` | `127.0.0.1` | The address to listen on |
| `AGENT_DEFAULT` | the first by name | The agent a project with several starts with |
| `AGENT_LLM_TIMEOUT_MS` | `60000` | How long a model may take to answer. On a call, a request the provider rate limits is sent again after the pause it asks for, for up to 15 seconds, within this time; only then does the caller hear the fallback line |
| `KUGEL_CONVERSATIONS_DB` | a local file | Where conversations are recorded. `off` turns it off ([The preview](./preview.md#recorded-conversations)) |
| `CURB_NO_OPEN` | | `1` keeps `curb dev` from opening the browser |
| `CURB_NO_UPDATE_CHECK` | | `1` keeps `curb check`, `curb deploy` and `curb info` from asking npm whether a newer Curb is out (`CURB_OUTDATED`). `CI` does the same |
| `CURB_NPM_REGISTRY` | `https://registry.npmjs.org` | Where `curb upgrade` looks for new versions. Set it to a mirror |
| `CURB_REPLY_STORE_DIR` | `$XDG_CACHE_HOME/curb/replies`, else `~/.cache/curb/replies` | Where `curb test` keeps the model replies it has had ([Reply store](./testing-api.md#reply-store)) |
| `CURB_REPLY_STORE_URL`, `CURB_REPLY_STORE_TOKEN` | | A [remote reply store](./reply-store.md) `curb test` reads and writes beside the local one, and its bearer token |
| `CURB_TEST_NOW` | `2026-06-03T15:00:00Z` | The date and time the agent sees in `curb test` when a scenario sets no `now` |
| `MCP_SERVERS_FILE` | `mcp.servers.json` | The servers added in the preview |
| `MCP_AUTH_DIR` | `.mcp-auth` | Where MCP sign-ins are stored |
| `MCP_<ID>_TOKEN` | | A bearer token for the MCP server with that id |

Browser WebSocket connections to `curb dev` and `curb server` must have an HTTP or HTTPS
origin on `localhost`, `127.0.0.1`, `[::1]`, or the configured listening host (`WS_HOST`).
Other browser origins, including `null` origins, receive HTTP 403. Native clients that omit
`Origin` can still connect. A preview served through a tunnel with a different hostname
is refused by this policy.

## Runner

These apply to a built artifact, and to `curb dev` and `curb start` with a management port
([Self-hosting](./hosting.md)).

| Variable | What it does |
|---|---|
| `CURB_MANAGEMENT_ADDR` | `host:port` for host protocol v1. Absent means not managed |
| `CURB_MANAGEMENT_TOKEN` | The bearer token, one per runner. Required with the address |
| `CURB_MAX_SESSIONS` | Concurrent calls. Default `1` |
| `CURB_RUNNER_ROLE` | `hooks` for a [hook runner](./hosting.md#hook-runner). `calls` or absent means a runner that takes calls. Anything else stops it at startup |
| `CURB_DEPLOYMENT_ID` | Optional: which deployment this runner is |
| `CURB_CONFIGURATION_VERSION` | Optional: a positive integer |
| `CURB_REALTIME_URL`, `CURB_REALTIME_TOKEN` | Join this one room directly and serve one call |
| `CURB_SESSION_ID` | The call's id on a direct join. Default: the room name |
| `CURB_READINESS_PROBE` | `1` loads the bundle, builds the agent and exits |
| `CURB_READINESS_STARTUP` | `1` beside the probe also runs the [startup check](./hosting.md#startup-check): exit 0 when the agent can work, 78 with the reason when it cannot |
| `CURB_READINESS_GREETING` | `1` beside the probe also runs the startup check, then says the agent's greeting in its own voice and exits at the first audio. An agent whose caller speaks first passes with no greeting |
| `CURB_STARTUP_CHECK` | `off` starts the worker or a managed runner without the [startup check](./hosting.md#startup-check), for a machine that holds no working provider keys |

## `package.json`

```json
{
  "curb": {
    "requiredRuntimeSecrets": ["KUGELAUDIO_API_KEY"]
  }
}
```

`curb build` writes these names into `curb.bundle.json`. A deployment or call then fails before a
runner starts when one cannot be resolved ([Self-hosting](./hosting.md)).

## Next steps

- [CLI](./cli.md): every command.
- [Self-hosting](./hosting.md): the ways to run an agent.
