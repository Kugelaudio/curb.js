# Deploying

Curb runs anywhere Node runs. You have two ways to put an agent live:

| Where | How | Read |
|---|---|---|
| KugelAudio | `npx curb deploy`, with no servers of your own | This page |
| Your own servers | `curb start` or a built artifact | [Self-hosting](./hosting.md) |

Hosting on KugelAudio is switched on for an organization on request
(hello@kugelaudio.com); the starter plan's limits are in the
[KugelAudio docs](https://docs.kugelaudio.com/hosted-agents/plans-and-usage). Phone numbers, GitHub
deploys and how a hosted agent runs are in the
[KugelAudio docs](https://docs.kugelaudio.com/hosted-agents/quickstart).

Hosted deploys accept a project that installs Curb from npm, which is what `npm create curb.js`
creates. Four commands take it to a live agent on KugelAudio:

```bash
npm create curb.js my-agent
cd my-agent && npx curb login
npx curb secrets push
npx curb deploy
```

`deploy` ends by printing the agent's playground URL, where you can call it from the browser.

## `curb login`

Opens the KugelAudio sign-in page in your browser and waits up to five minutes for you to
confirm; the browser hands the sign-in back to the CLI on `127.0.0.1`.

Where the browser runs on another machine (an SSH session, a container, a cloud VM such as a
coding agent's on the web), `curb login` signs in with a code instead: it prints a link and a code
such as `ABCD-EFGH`; open the link in any browser, check the code and approve, and the CLI finishes
on its own. Nothing is pasted back; never paste a `127.0.0.1` link from the browser. `--device` asks
for this anywhere. A `curb login` stopped before you approve leaves the sign-in in
`~/.config/curb/pending-login.json` (mode 0600), and the next `curb login`, `curb deploy` or
`curb check` finishes it. Details, and what a blocked network says: [`curb login`](./cli/login.md).

| Flag | Meaning |
|---|---|
| `--url <web>` | Sign in to another KugelAudio app URL (default `https://www.kugelaudio.com`). Remembered for later logins. |
| `--no-open` | Print the sign-in URL without opening a browser (also `CURB_NO_OPEN=1`). |
| `--device` | Sign in with a code, from a browser on any machine. |

The session is stored in `~/.config/curb/credentials.json` (or `$XDG_CONFIG_HOME/curb/`),
readable only by you (mode 0600), and refreshed automatically when it expires.
`npx curb logout` revokes it and deletes the file.

Run in a Curb project, the sign-in page also asks which organization and project to create
an API key in ("Curb CLI on <computer>", revocable on the API keys page). The CLI keeps it
beside the session in `~/.config/curb/project-keys.json` (mode 0600), never in the project
and never printed, and saves that project in `.curb/link.json` when there is no link yet, so
the first `curb deploy` deploys there. Every Curb command in the project then runs on your
login: there is no key to copy. `npx curb logout` deletes the stored keys too.

Prefer an API key (CI, a server)? Set `KUGELAUDIO_API_KEY` in `.env` or the environment; it
wins over the login. With the key in `.env`, `curb login` creates no key.

## `curb secrets push`

Sets every variable in the project's `.env` on the agent's production environment: your
provider keys such as `ANTHROPIC_API_KEY` or `AZURE_SPEECH_KEY` when the agent uses `anthropic()` or `azure.stt()`.
KugelAudio provides `KUGELAUDIO_API_KEY` itself, so an agent on `kugelaudio.llm()`, `.stt()` and `.tts()` has
nothing to push. Values
are write-only: the command prints names, never values, and nothing can read them back.
New calls use the new values; no redeploy is needed.

| Flag | Meaning |
|---|---|
| `--file <path>` | Read another file instead of `.env`. |
| `--agent <id>` | Push to this agent instead of the linked one. |

Skipped on purpose: `KUGELAUDIO_API_KEY` and `KUGELAUDIO_API_BASE` (the platform provides
them), `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` (hosted calls get their own
media grant; keep them in `.env` for local `curb dev`), and empty values.

## `curb deploy`

Packs the project, uploads it, and makes it the agent's live production deployment:

```text
Packed 42 files (180.3 KiB unpacked, 51.2 KiB compressed).
Uploaded.
Revision rev_...
  build running
  build succeeded
  deployment candidate
  deployment active
Live. Try it in the playground: https://www.kugelaudio.com/dashboard/.../playground
```

| Flag | Meaning |
|---|---|
| `--agent <id>` | Deploy to this agent (and link the project to it). |
| `-m`, `--message <text>` | A short summary of this version, shown in the dashboard instead of `Version N`. |
| `--no-activate` | Build and prove the deployment starts, but leave the live one serving. |
| `--json` | For a program running the deploy: the progress goes to stderr, and stdout carries one line, the result as a JSON object. A failed deploy prints nothing on stdout and exits non-zero. |

With `--json`, stdout reads:

```json
{"revisionId":"<the revision deployed>","deploymentId":"<its deployment>","state":"active","playgroundUrl":"<the playground, when known>"}
```

`state` is `ready` with `--no-activate`.

**Name each version.** Pass a short imperative summary of what changed, and always do when a
coding agent deploys:

```bash
npx curb deploy -m "Greet callers in German"
```

Only the first line is sent, trimmed, and it can be at most 160 characters. A longer message is
refused, never cut, and so is one the platform rejects (`curb deploy` prints its reason and exits
non-zero). When the source has not changed, the deploy reuses the existing version and gives it
the new summary, and the output says so.

**Which agent.** The first `deploy` or `secrets push` in a project asks which of your agents
to use, or creates a new one, and saves the choice in `.curb/link.json`; later runs reuse it.
Without a terminal (CI, a coding agent), a first run with exactly one project and no agent
creates the agent, named after the directory; any other first run needs `--agent <id>`
and lists the ids, or with no agents and several projects says to run once in a terminal. Delete `.curb/link.json` to choose again.

**What is uploaded.** The project directory, minus `node_modules/`, `.git/`, `.curb/`,
`.data/`, `.mcp-auth/`, a top-level `dist/`, and every `.env` / `.env.*` file. The lockfile
is uploaded with the source, so keep it in the project. Limits, checked before anything is
uploaded:

| Limit | Value |
|---|---|
| Compressed archive | 50 MiB |
| Unpacked | 200 MiB |
| Files | 10,000 |
| Single file | 50 MiB |
| Directory depth | 8 |

Symlinks are kept when they point inside the project and refused when they point outside it.

**In an environment a host runs for you.** A host that runs your project for you (a
hosted workspace) does not sign you in there. It sets `CURB_PLATFORM_TOKEN_FILE` to a file
it keeps current with a short-lived token for one agent and one environment:

```json
{
  "token": "<a token for that agent and environment>",
  "expiresAt": "2026-10-27T19:00:00Z",
  "platformApiUrl": "https://agents.example.com",
  "tenantId": "<organisation id>",
  "projectId": "<the agent's platform project id>",
  "environmentId": "<the environment it deploys to>",
  "kugelaudioApiKey": "<a model key that expires with the token>",
  "kugelaudioApiBase": "https://api.example.com"
}
```

`curb deploy` then deploys there with that token, reads the file on every run, and never
asks which agent: `.curb/link.json` and `--agent` play no part. `curb login` and
`curb secrets push` are refused with the reason; set the agent's secrets in the dashboard.

When the file carries `kugelaudioApiKey` (and, optionally, `kugelaudioApiBase`), every Curb
command runs the project on that key unless `.env` or the environment sets
`KUGELAUDIO_API_KEY`: `curb dev`, `curb test`, `curb say` and the preview reach KugelAudio's
models with nothing to set. A running `curb dev` re-reads the file every 30 seconds, so it
moves onto each renewed key, and `curb check` lists the key as coming from the workspace.

## Errors you can fix

| Message starts with | What to do |
|---|---|
| `You are not signed in` / `Your KugelAudio session expired` | `npx curb login` |
| `The sign-in started by npx curb login is waiting for approval` | Open the link it names, approve the code, run the command again |
| `This machine cannot reach <web> (HTTP 403 from the network, ...)` | Allow the web's host in the environment's network settings, or use the KugelAudio MCP connector |
| `Your plan does not include ...` | Upgrade the organisation's plan in the dashboard, then run the command again. |
| `Uploading source is not enabled for this organisation` | Push the project to GitHub and connect the repository in the dashboard. |
| `Build ... failed` | Open the agent in the dashboard and read the build log. |
| `The platform refused this environment's token` / `The platform token ... expired` | Wait a minute: the host renews the token on its own. |

Any other refusal is printed with its HTTP status, error code and correlation id; quote the
correlation id when you contact support. Set `DEBUG=1` for a stack trace.

## Test every pull request before it deploys

Whatever deploys the agent, let a pull request reach it only after the tests passed. A new
project ships `.github/workflows/curb-test.yml`, which runs on every pull request:

1. `npx curb check`: types, the agent's render, and every scenario against the agent. This step
   needs no key, so it runs on a pull request from a fork too.
2. It restores the [reply store](./reply-store.md#in-ci) from the CI cache, once the repository
   variable `CURB_REPLY_CACHE` is `true`: any run in the repository can read that cache, so turn
   it on only for made-up test data, and use a remote store with a token for anything private.
3. `npx curb test --hermetic`: every scenario, and none of them runs a tool it did not fake, so a
   test never books, sends or charges anything. A scenario that calls a tool without a fake fails
   with `CURB_TEST_UNFAKED_TOOL`: give the tool a fake in that scenario. The starter's scenarios
   fake every tool they call and check the calls (`called`, `notCalled`).
4. With the cache turned on, it saves the reply store for the next run.

The test step needs the agent's LLM key as a repository secret (`KUGELAUDIO_API_KEY` for the
default model) and is skipped for a fork, which gets no secrets. Make the workflow a required check
of your main branch, and deploy from that branch only. With a reply store kept between runs, a pull
request that changes no prompt, skill or tool answers every request from the store and calls no
model, so the check costs nothing on a rerun. Another CI service runs the same two commands; keep `~/.cache/curb/replies` between its
runs to get the same saving.

## Test a change on a test copy first

Keep a second agent as a test copy. Deploy each change to it first, call it, and deploy
the same project to your live agent only once it works. Until then your live agent keeps
answering its numbers and widgets with the version it has.

**With your coding agent:** ask it to create the test copy (`agent_create`), give it the
same variables (`agent_set_secrets`), deploy the project to it and give you its
Playground link. Once your call works, ask it to deploy the same project to the live agent.

**From a terminal:**

```bash
cat .curb/link.json      # "agentId" is your live agent's id: note it
rm .curb/link.json
npx curb secrets push    # choose "Create a new agent" and name it, for example my-agent-test
npx curb deploy          # deploys the test copy and ends with its Playground link
```

`curb secrets push` prints the test copy's id when it creates it. Call the test copy in
its Playground. When it works, deploy the same project to the live agent:

```bash
npx curb deploy --agent <live-agent-id>
```

`--agent` also links the project to the agent you name, so name one on every `deploy`
and `secrets push` from then on: `--agent <test-agent-id>` first, then
`--agent <live-agent-id>`.

The test copy needs the same variables as the live agent. Its calls are billed like any
other (see [pricing](https://kugelaudio.com/pricing)). To call it from your phone, add
your phone to its [test line](https://docs.kugelaudio.com/hosted-agents/phone-numbers#call-your-agent-from-your-own-phone).

## Next steps

- [Connecting to a running agent](./connecting.md): how your app and your backend talk to it.
- [Upgrading](./upgrading.md): keep Curb up to date.
- [Goals and experiments](./goals-and-experiments.md): measure what works on real calls.
