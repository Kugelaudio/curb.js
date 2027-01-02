# Agent Framework Development Guide

> **Note:** `CLAUDE.md` is a symlink to `AGENTS.md`. They are the same file.

Two audiences, two docs:

- Working **on the framework** (this repo): this file.
- Building **an agent with the framework** (inside a project): the project's
  own `AGENTS.md` plus `packages/framework/docs/agent-guide/` — read those
  when editing anything under `examples/*/src/agent/`.

## Repository overview

npm workspaces, structured like Next.js (one framework package, standalone
example projects):

```text
curb.js/
├── packages/framework/        # The framework package (published as "curb.js")
│   ├── bin/curb.js       # CLI shim: runs dist/ (npm) or src/ (checkout), registers tsx for the project
│   ├── scripts/build-dist.ts  # compiles the package npm receives into dist/ (prepack)
│   ├── src/layout.ts          # the one module that knows whether dist/ or src/ is running
│   ├── src/cli/main.ts        # CLI commands: dev / check / start / server / upgrade
│   ├── src/vite/              # Preview Vite config (the page never imports agent code)
│   ├── src/components.tsx     # the primitives: <Agent>, <Skill>, <Tool>, <Text>, ...
│   ├── src/blocks/            # higher-level components, one folder each: <Handoff>, <TransferCallTool>, <Procedure>
│   ├── src/compiler.ts        # semantic tree -> compiled context + tools
│   ├── src/runtime.ts         # AgentSiteRuntime: headless React host, event log
│   ├── src/agent-session.ts   # conversation loop, LLM transport, transcript
│   ├── src/authoring*.ts      # diagnostics: codes, analyzer, formatter
│   ├── src/server/            # WS agent server, LiveKit voice host, conversation store
│   ├── src/preview/           # browser preview app (served by `curb dev`)
│   └── src/test-fixtures/project/  # hermetic fixture project used by the test suite
├── packages/create-curb.js/   # project scaffolder (npm create curb.js <dir>), also on npm as create-curb;
│                              # template lives in templates/default/
├── examples/insurance-agent/  # complete agent project (default demo; the template)
└── examples/ops-agent/        # MCP-heavy second example
```

Key seams:

- Every conversation starts at the agent level: `AgentSiteRuntime` loads no
  skill, so the context is what `agent.tsx` renders inside `<Agent>` until the
  model reads a skill (`CompiledContext.path` is `""` there). `<Agent>` renders
  the opened skills after its children, from the loaded paths every host passes
  through `agentAppElement` (`src/routing.tsx`), so an app takes no props. A
  leftover `<AgentRouter>` renders nothing and gets one `AGENT_ROUTER_REMOVED`
  warning (`src/agent-router-migration.ts`). Every skill lives in a folder of
  its own under `src/agent/`. A project from
  before that still has what the old start skill needed gets one
  `AGENT_HOME_SKILL_REMOVED` per leftover, naming what to move
  (`src/home-skill-migration.ts`).
- Agent code runs only under Node. Discovery is `src/agent.node.ts` +
  `AGENT_PROJECT_DIR` (see `src/project.node.ts`); the preview page gets each
  agent as data in the server's `agents` frame (`PreviewAgent`,
  `src/server/frames.ts`), so a skill may import `node:` modules. `curb build`
  bundles the same modules through `src/bundler/agent-modules.ts`.
- npm receives the framework compiled, the way Next.js ships `dist/compiled`:
  `scripts/build-dist.ts` (run by `prepack`) bundles every pure-JavaScript
  dependency into `dist/`, builds the preview page into `dist/preview/` and
  writes the declarations to `dist/types/`, so a project installs only what
  `dependencies` lists: native code, the LiveKit voice runtime, tsx for the
  project's own TypeScript, and packages whose types the public API carries.
  Moving a package from `devDependencies` to `dependencies` makes it an
  install for every project again. `publishConfig.exports` names the compiled
  entries; `scripts/npm-package.mjs` publishes them as `exports`. A checkout
  runs `src/` through tsx and serves the preview through Vite with HMR; only
  `src/layout.ts` tells the two apart. Check the compiled form with
  `node scripts/npm-package.mjs <version> <out-dir>` and
  `node scripts/release-install-test.mjs <out-dir>`.
- `curb/testing` (`src/testing/index.ts`) is three layers, and `curb test` and `curb review` are
  built on the first two with the public exports only: `src/cli/built-on-curb-testing.test.ts`
  fails when `src/cli/test.ts`, `src/cli/review.ts` or a CLI module they import reaches testing
  code past `index.ts`. If a command needs something the entry does not export, the foundation
  is missing it: add the export (with `testing-api.md` and `public-api.txt`), never a deep import.
  Layer 1: `startCall` (`testing/call.ts`) plays a call in text into a `ConversationRecord`
  (`testing/record.ts`, with `saveRun` and `loadRun`), `loadCalls` (`testing/load-calls.ts`) reads
  real calls into the same record, `testModel` (`model.ts`), `inParallel` (`parallel.ts`),
  `report` and `passRate` (`results.ts`), all on a `TestHost` (`host.ts`; `projectHost()` is the
  project's agent and provider, and prepares the project when no command did; a `Call` shows its
  `systemPrompt`, `context` and tools). Layer 2: callers and `converse` (`converse.ts`,
  `caller.ts`), a real call as a caller (`callerFromCall`, `replayCall`, `from-call.ts`), callers
  for an agent with no calls yet from what its first turn offers (`callersFor`, `callers.ts`),
  `builtInChecks` and `checksOf` (`checks.ts`), `judge`, `ask` and `FINDINGS` (`judge.ts`), `judgeAgreement` (`agreement.ts`), `styleNumbers` (`style.ts`),
  `groupFindings` (`review.ts`), `compareRuns` and `compare` (`compare.ts`), `affectedScenarios`
  (`changed.ts`, what `curb test --changed` runs). Layer 3 lives in the
  CLI: `src/cli/scenarios/` plays a scenario's runs (`run.ts`: `startCall`, `converse`, then
  `assess.ts`), sums them up (`aggregate.ts`), formats the report (`report.ts`) and compares it with
  the last run of another version of the agent (`since.ts`); `src/cli/review-report.ts` is what
  `curb review` asks and prints, with what callers called about in `review-coverage.ts`. With no
  path and nothing recorded by `curb dev`, `curb review` (`review.ts`) plays `callersFor`'s callers
  (`startCall`, `simulatedCaller`, `converse` in `inParallel`), judges each as it ends, saves them
  with `saveRun` and reviews them like recorded calls.
  Everything after a conversation reads the record alone, so `--rejudge` assesses a saved
  conversation with the code that assessed it live, and a conversation from another source needs
  only a loader into that record. `src/cli/verdicts.test.ts` pins the verdicts and every caller,
  judge and grouping request on fixed conversations.
  The simulated caller's and the judge's prompt carry a version (`CALLER_PROMPT_VERSION`,
  `JUDGE_PROMPT_VERSION`): raise it with every change to the prompt, because saved results
  are compared by it.
- The bin shim generates `.curb/tsx.tsconfig.json` spanning the project's
  sources and, in a checkout, the framework's: tsx applies its tsconfig only
  to include-matched files; a single-tree config silently classic-transforms
  the other tree's JSX ("React is not defined").
- `curb dev` reloads the agent on save. The CLI process (`src/cli/dev.ts`)
  owns the port, Vite and a watcher on the
  project's `src/`, `context/*.md` and `.env`; the agent server runs in a
  child process (`src/cli/dev-child.ts`) that it restarts after a save,
  once no reply is running (at most 30 s), no call is live and no MCP
  sign-in is open (at most 5 min), and forwards the agent's sockets and HTTP
  paths to (`src/cli/dev-proxy.ts`). The page reconnects with
  `?resume=<stored id>` and stays on its conversation, restored from its saved
  state (`src/server/conversation-restore.ts`, shared with `curb say`) without
  running any tool again. The framework's own sources are not watched:
  restart `npm run dev` after editing them.

## Commands

```bash
npm install        # once at the repo root (links workspaces + the framework bin)
npm run dev        # curb dev on examples/insurance-agent (everything on http://127.0.0.1:4000)
npm test           # framework package suite (vitest, hermetic via the fixture project)
npm run check:examples  # curb check on every example and frozen project, curb build where no other build covers it
npm run check:compat    # the frozen projects alone: check each, build the oldest (compat/README.md)
npm run check:browser   # the static browser build on the starter project
npm run smoke:examples  # self-host-sip and mastra-brain: settings, SIP setup and a scripted call, no keys
node scripts/npm-package.mjs <version> <out-dir>  # the tarballs npm receives
node scripts/release-install-test.mjs <out-dir>   # scaffold, check and build from those tarballs
npm run build      # tsc type-check build of the package
npm run build:dist --workspace packages/framework  # the compiled dist/ npm receives (npm pack runs it)
npm run check      # authoring diagnostics of the insurance example
npm run server     # headless agent WS server (insurance example)
```

Inside an example project the same things are `npm run dev`, `npm run check`,
`curb server`.

Releases are built from source by `.github/workflows/publish.yml`, the one file npm's trusted
publishers name. A merge to `main` that changes a published package publishes a preview,
`<next minor>-preview.<n>`, to the npm dist-tag `preview` with a matching git tag; dispatching that
workflow on `main` with `channel=preview` does the same on demand. A person cuts a stable release by
dispatching it with `channel=stable`, `semver` and `dry_run`: it tags `v<version>`, publishes to
`latest` and creates a GitHub Release. Both run the same verification, then tag and only then publish
`curb.js`, `create-curb.js` and `create-curb`, so npm never holds a version without its tag:
GitHub can refuse `GITHUB_TOKEN` a ref on a commit whose workflow files differ from `main`'s, and a
rerun does not clear that (recovery per job is in `publish.yml` and `CONTRIBUTING.md`). `create-curb` is `packages/create-curb.js` packed a second time under the shorter
name, so `npm create curb` runs the same files; docs and the site still lead with `npm create
curb.js`. `create-kugelaudio` is a third pack of the same files, published last and only as the
repository variable `CREATE_KUGELAUDIO` says (`preview` keeps its `latest` still, `release` follows
the run). Before tagging, `publish.yml`'s `verify` job tests the exact tarballs via
`scripts/release-install-test.mjs` and dry-run publish; `published.yml` runs
`scripts/published-install-test.mjs` against npm's `latest` and `preview` tags daily and on dispatch.

Tags hold the version: `scripts/release-version.mjs` computes it from the stable `v*` tags and npm,
and `scripts/npm-package.mjs` stamps it into the tarballs. No workflow can
push to `main`, so nothing bumps `package.json` in the repository. Commit subjects become the
release notes through git-cliff (`cliff.toml`), so write them for someone using Curb. `CHANGELOG.md`
stops at 1.14.1; GitHub Releases hold what came after.

Each package's npm page comes from its own `package.json` and `README.md`; `npm-package.mjs` stamps
only the name and version, and refuses a tarball that lost a field, its keywords, its README or a
link a stranger can open. `packages/framework/README.md` is the root README cut down for npm:
`website/src/seo.test.ts` fails when what they share differs, so change both in one pull request.
A change to `packages/*/*.md` alone publishes nothing, so a README reaches npm with the next release.

The framework is `curb` here and `curb.js` on npm, so a project depends on
`"curb": "npm:curb.js@<version>"` and keeps `import ... from "curb"`. npm is the only release
channel: `curb upgrade` and the update notice in `curb dev` read its dist-tags (`latest`, or
`preview` with `--preview`), and `npm create curb.js@latest` or `@preview` scaffolds from it. A
repo-linked `file:` project updates via git, and `curb upgrade` stops any other dependency with the
command that moves it to npm.

## Tests by area

`npm test` runs every area; `npx vitest run --project <area>` in `packages/framework` runs one.

| Area | Covers |
| --- | --- |
| `api` | the public API: every export and CLI command, in `src/public-api.txt` |
| `cli` | the `curb` commands |
| `build` | `curb build` and the bundler |
| `server` | conversations, voice and the WebSocket server |
| `protocol` | host protocol v1 and `curb/client` |
| `preview` | the browser preview |
| `core` | everything else: authoring, runtime, providers |

A changed `public-api.txt` is a change to what projects depend on: removing or renaming a line
needs `feat(framework)!:`. A failing `check:compat` means real projects break the same way; never
edit a frozen project to make it pass.

## Working rules

- **Pull requests follow `pr-rules`.** The title is the commit on `main`, so it must be
  `type(scope)!: subject`, and the body must say what changes and why. Commit messages are not
  checked. See "Branches, commits and pull requests" in `CONTRIBUTING.md`.
- **Tests are hermetic.** The suite runs against
  `src/test-fixtures/project/` (a copy of the insurance example) through the
  same `AGENT_PROJECT_DIR` discovery as a real project. If you
  change the insurance example's agent shape, update the fixture copy when a
  test depends on the changed behavior — tests must never reach into
  `examples/`.
- **Errors are for agents.** Anything a framework user can get wrong must
  surface as an agent-readable message: stable code, location, concrete fix
  (see `src/authoring.ts`). Never leak raw internals like "No skill found"
  into model context; throw `AgentAuthoringError` instead.
- **The browser/authoring public API is `src/index.ts`.** Agent code imports
  from `"curb"`. Server-only scripts use the sanctioned `"curb/orchestration"`
  export from `src/orchestration.ts`; don't document or encourage any other
  deep imports. Document a new component, hook, function, provider or command on a page of its own under
  `docs/agent-guide/components/`, `hooks/`, `functions/`, `providers/` or `cli/`, with its signature,
  an example and a `Version history` row, and list it on that section's index page and in
  `website/src/guide.ts`. Document a new environment variable in `docs/agent-guide/configuration.md`
  and a voice session addition in `docs/agent-guide/voice-sessions.md`, with a guide page when
  it is a new task.
- **A higher-level component is a block.** A component built from the primitives of
  `src/components.tsx` or from other blocks, with logic of its own, gets a folder
  `src/blocks/<id>/`: `index.tsx` for the component, its helpers and tests beside it, and
  `definition.ts` + `preview.tsx` only when the preview draws it as UI of its own. A block that
  follows the conversation or acts in it on its own (`<Handoff>` counts what fails and has its
  tool called) adds `session.ts`, the `BlockSession` of `src/blocks/session.ts`, and one line in
  `src/blocks/session-registry.ts`: `agent-session.ts`, `runtime.ts` and the compiler name no
  block. The recipe and the steps to add one are at the top of `src/blocks/types.ts`;
  `blocks.test.ts` fails on a block that is added halfway.
- **New diagnostics** get a code in `AUTHORING_DIAGNOSTIC_CODES`, a row in
  `docs/agent-guide/diagnostics.md`, and a test.
- **Published dependencies are exact versions.** `curb.js` and `create-curb.js` pin every
  runtime dependency (`1.2.3`, never `^1.2.3`), as Next.js does, so a project installs the
  versions this repository tested and a hijacked release upstream reaches nobody until a Curb
  release takes it. Dependabot moves the pins (`versioning-strategy: increase`, a week's
  cooldown). `scripts/dependency-pins.test.mjs` fails on a range, on a lockfile that disagrees
  with the pins, and on any lockfile entry not fetched from registry.npmjs.org with a sha512.
- **Node floor is `engines.node`.** Both published `package.json` files declare
  `>=22.12.0` (Vite's floor on the 22 line), and `bin/node-version.js` in each
  package reads that field and exits with `UnsupportedNodeVersion` before
  anything else loads. Change the floor there only, keep it a single `>=X.Y.Z`,
  and keep the CI rows covering it: pull requests, `main`, and `publish.yml` run the floor
  (Node 22.12), and `compat-nightly.yml` adds Node 24, every major the README promises. Windows runs
  the framework's unit tests at the merge gate (`test.yml`) and its integration tests in
  `compat-nightly.yml`, which runs one platform a night. A pull request runs that Windows job only when it changes paths, processes
  or filesystem code, dependencies or CI itself (`windowsNeeded` in `scripts/ci-key.mjs`); other
  pull requests leave Windows to the push to `main` and to the nightly run on Windows nights.
  What does not depend on the system or the Node version runs in CI once, on Linux with the floor:
  `LINUX_TESTS` in `scripts/ci-graph.mjs`, on macOS and Windows every unit test that uses no system API
  (`usesSystem` there: a test that imports `node:path` or `node:fs` runs everywhere), and the scaffolder's tests of what its files say
  (`packages/create-curb.js/test/linux-only.mjs`). Builds on a dependency layer run on Linux:
  with Node 24 they succeed, and with the floor, which has no stand-in for a native package, they escape
  (`layer-escape-exit.test.ts`).
  macOS leaves the whole layered build to Windows and Linux on Node 24.
  The Linux job with the floor leaves the framework's other integration tests to Linux on Node 24, macOS and Windows
  (`leftToOthers`), so a full `test.yml` run has them on Windows only.
  Calls played in real time (the echo and noisy-microphone tests) are release tests too: a pull request
  runs them only when it changes what they are about (`RUNS_ON_CHANGE` in `scripts/ci-graph.mjs`).
  `examples`, `smoke` and `package` (`RELEASE_ONLY` in `scripts/ci-key.mjs`) run on a pull request only
  when it changes what they alone run on, so a lockfile or workflow change can break them after the
  merge: `publish.yml` runs `package` (pack, `release-install-test` and dry-run) and `browser` before
  it tags, and `compat-nightly.yml` runs `examples`, `smoke`, `browser`, Node 24 Linux, macOS and
  Windows integration tests on a schedule that runs one platform a night (Linux three nights a week,
  macOS and Windows two each), and all three on dispatch.
  The static browser build runs in `publish.yml` (Node 22.12, unless the same inputs already passed it), `compat-nightly.yml` (Node 24), and on
  a pull request that can affect it.
- **Dependency advisories.** The root `overrides` lifts the `onnxruntime-node`
  that `@livekit/agents-plugin-silero` pins exactly (1.24.3) to the framework's
  own pin (`scripts/dependency-pins.test.mjs` keeps the two equal), which drops its vulnerable `adm-zip` 0.5 and `global-agent` 3
  (`roarr`, `sprintf-js`). Overrides do not reach a scaffolded project, where the
  pinned copy stays; both packages are used only by `onnxruntime-node`'s
  postinstall (`script/install.js`, the Linux CUDA download from NuGet), never at
  runtime. `braces` (GHSA-vfj7-8cjw-p6xm, no patched release) arrives only through
  `shadcn`'s CLI (`fast-glob` -> `micromatch`); Curb imports nothing from
  `shadcn` but `shadcn/tailwind.css`, so no glob is ever expanded. Drop the
  override once silero's pin reaches a fixed `onnxruntime-node`.
  The overrides also lift `glob` to `^14.0.6` (GHSA-3g3m-2fjr-6pw4, GHSA-qxr8-q827-836c),
  `minimatch` to `^11.0.8` (GHSA-g3hv-75wg-m249, GHSA-cf2h-pxjq-68xw, GHSA-hqmv-qgp3-jx75,
  GHSA-c859-jr93-m5j4) and `tar` to `^8.0.2` (every tar 7 advisory; 7.5.24 fixes only one
  of them), which no parent allows yet: the `@vercel/nft` the
  framework pins and `@livekit/throws-transformer` want `glob` 13, `shadcn`'s `@ts-morph/common`
  wants `minimatch` 10, and `@vercel/nft`'s `@mapbox/node-pre-gyp` (2.0.3, its latest) wants
  `tar` 7. A scaffolded project keeps those older copies, since root overrides stop at this
  repository, and no advisory is reachable there either. Only `curb build` runs `glob`, through
  `@vercel/nft`, which passes no `AbortSignal` and takes its patterns from the code it traces;
  neither package is in the artifact, and `throws-transformer` uses `glob` only in its
  `throws-check` CLI. `tar` is never loaded: `@vercel/nft` calls node-pre-gyp only to find a
  binary, and node-pre-gyp loads `tar` only in its `install`, `package` and `testpackage`
  commands. `dist/` still carries those commands, because esbuild bundles every file
  node-pre-gyp's `require('./' + command)` can reach, and with tar 8 they would fail (tar 8
  returns promises where they expect streams), which is fine because nothing runs them.
  After changing an override, run `npm update <name>`, because
  `npm install --package-lock-only` keeps the locked version. Drop the `glob`
  override once `@vercel/nft` and `throws-transformer` allow `^14.0.6`, the
  `minimatch` one once `@ts-morph/common` allows `^11.0.8`, and the `tar` one once
  `@mapbox/node-pre-gyp` allows tar 8. `deepmerge`
  (GHSA-gcqx-w48m-w2h4, no patched release) arrives only through `shadcn` and
  `@shadcn/registry`; Curb imports nothing from `shadcn` but
  `shadcn/tailwind.css`, so no merge ever runs.
  `website/package.json` has overrides of its own, all for `svgo` (through `astro`): `css-what` at
  `^8.1.0` (GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff), `css-select` at `^7.0.0`
  and `domutils` at `^4.1.2` (GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr, GHSA-5pwf-qwq7-cwxj,
  GHSA-f3vc-4w2g-4762, GHSA-pvqx-4ghw-x6gp, GHSA-qx47-vpjg-465w). `svgo` allows only `css-what` 7
  and `css-select` 6, which wants `domutils` 3; `css-select` 7 is the first that takes the fixed
  `domutils`. `css-what` 8 is ESM only and otherwise keeps the API `svgo` uses. Drop all three
  once `svgo` allows `css-select` `^7.0.0` and `css-what` `^8.1.0`, if the lockfile then still
  resolves `domutils` to 4.1.2 or later.
- **Workflows** follow [`.github/AGENTS.md`](.github/AGENTS.md).
- Validate CLI/host changes by actually booting: `curb check` +
  `curb dev` from `examples/insurance-agent`, not just the unit suite.
- **`curb build`** bundles a project for hosting: static agent registry ->
  esbuild -> `@vercel/nft` trace -> dependency-version mirror -> start the
  artifact -> `dist/`. It was deliberately absent for a
  long time because node-only modules behind runtime guards could not be
  tree-shaken out of a **browser** production bundle. That reason does not
  apply to it: `curb build` emits a **Node** bundle for a server runtime,
  where those modules are wanted rather than stripped. The browser preview is
  unchanged and still built by Vite, and there is still no `dist/` in the
  published package.
  Two ordering constraints are load-bearing and easy to get wrong:
  the registry must be generated **before** bundling (discovery is
  `readdirSync` + computed `import()`, which a bundler cannot follow), and the
  trace must run **after** bundling (nft parses JavaScript, not TypeScript —
  pointed at source it returns two files and a warning, which looks like a
  small dependency graph rather than a broken trace).
  The mirror pass exists because neither tracing nor copying a package whole
  preserves the versions npm installed for it: a require the tracer cannot see
  leaves the artifact resolving upward to whatever another consumer hoisted
  (`commander@7` for `@livekit/agents`, `otlp-exporter-base@0.208` for
  `exporter-trace-otlp-proto@0.54`). It restores the installed version and
  fails the build if any edge still disagrees.
  The project's `context/` markdown is INLINED into the bundle
  (`src/bundler/context-registry.ts`), whole directory at a time. It cannot ship
  as files: the runtime resolves `context/` against `AGENT_PROJECT_DIR`/cwd, and
  a hosted artifact runs from an arbitrary directory that is not a project.
  The last step starts the finished artifact (copied outside the repo, at the
  entrypoint `curb.bundle.json` declares) and fails the build unless the worker
  logs `"msg":"starting worker"`, then runs that SAME entrypoint again with
  `curb-render-check`, which renders every skill and reports the markdown it
  carries — a worker that starts and renders nothing is the third packaging bug
  that reached a human. `--no-verify` skips both. Builds that reported success
  are where every one of those bugs came from, so "it compiled" is not a result.
  The generated runnable entry (`src/bundler/generated-entries.ts`) picks ONE
  mode from the environment, checked in this order: `CURB_READINESS_PROBE=1`
  loads the bundle, constructs the agent and exits without touching media;
  `CURB_MANAGEMENT_ADDR` (+ `CURB_MANAGEMENT_TOKEN`) starts a MANAGED runner
  (`src/bundler/managed-runner.ts`) that warms up once, prints the stable
  `curb-hosted {"event":"ready",...}` line, and takes calls over host protocol v1
  (`src/hosted/`), or with `CURB_RUNNER_ROLE=hooks` skips the warmup and runs the agent's
  `afterCall` and `afterEvaluation` over that port instead (`src/hosted/hook-runs.ts`);
  `CURB_REALTIME_URL` + `CURB_REALTIME_TOKEN` joins that ONE room
  directly and serves one call (`src/bundler/direct-join.ts`, the same seam
  `curb dev` uses); otherwise it registers a LiveKit worker pool. The managed and
  direct paths get room-scoped tokens from their host, never
  `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET`, and direct join deletes those from the
  environment rather than merely not reading them. A half-configured direct join
  exits 78 instead of falling back to the worker path.
  See `docs/build-verification.md`, and `docs/agent-guide/hosting.md` for self-hosting and
  `docs/agent-guide/host-protocol.md` for the protocol. `npm run smoke:self-host` builds the insurance example and drives a
  managed runner with no LiveKit credentials against `protocol.schema.json`;
  `npm run check:independence` fails if anything in the repository cites a private KugelAudio
  document, or names company release infrastructure or the retired install flow; only
  `CHANGELOG.md`, lockfiles, `compat/` and the check itself are exempt.

## Voice pointers

Voice runs on the **LiveKit agents-js backbone**, as a second I/O modality of
the SAME conversation the chat WS serves: the client sends `voice_start` on
its WebSocket, the server runs the call on that connection's own
`AgentSession` (one transcript, one authored prompt), and answers with a
`voice_session` frame carrying the browser's ticket and its `transport`
(`"livekit"` or `"local"`), which picks the preview's browser client.
Typed messages during a live call are fed through the voice pipeline
(`handle.sendText` → `generateReply`) so replies are spoken. Spoken turns run
`runTurnStream(text, { spoken: true })`, which appends the framework's
spoken-reply rules per turn (`spokenStyleSuffix`) — typed turns never see
them. The session is transport-neutral: `startVoiceAgent`
(`livekit-host/host.ts`) runs over a `VoiceCallRoom` (`src/server/voice/call-room.ts`).
With no LiveKit configured, a `curb dev` call is local and runs over the page's own
connection to the dev server: a WebSocket at `/voice/local`
(`AGENT_HTTP_PATHS.localVoice`), authorized by a per-call token in its query string,
carrying 16-bit mono PCM as binary frames (microphone at 16 kHz in, agent voice at
24 kHz out) and JSON control frames (`src/local-voice-wire.ts`). The server side is
`voice/local-host/` (`local-call-room.ts`, with LiveKit's own transcription
synchronizer in `synchronizer.ts`); the browser side is
`preview/voice/local-voice-client.ts`, which plays agent audio through a WebRTC
loopback so Chrome's echo cancellation still applies. A local call has no phone line,
so a transfer is refused. With `LIVEKIT_URL`/`LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET`
(all three, or `curb dev` refuses to boot and names the missing ones) for LiveKit
Cloud or self-hosted, or with `CURB_REALTIME_SESSION_URL`, which asks that URL for each
call's room and two room-scoped tokens and refuses the LiveKit variables, the call is a
LiveKit room (`livekit-host/rooms.ts`: `openLivekitRoom(env)`, null when nothing is
configured; the dev child opens rooms from its own environment). On either transport
the LiveKit `AgentSession` owns audio, VAD, endpointing and
interruption (an interrupted reply's chat entry is truncated to the words
that actually PLAYED, aligned by Kugel word timestamps; a local page reports how much
of each reply it played); curb owns the LLM
loop via `CurbVoiceAgent.llmNode` (React-compiled context, skills, tools,
MCP). Call-audio clips are mapped onto transcript messages
(`AgentSession.annotateAudio`) and served by `GET /voice/clip`.

Providers are props from `curb/providers` (`src/providers.ts`, browser-safe
descriptors): `<Agent llm stt tts>`, overridden per slot by the ACTIVE skill's
`<Skill>` link. Defaults: Azure STT + Kugel TTS, whose default voice follows the TTS
language (1072 English, 1887 German); Kugel Ear STT
(`kugelaudio.stt()`, `livekit-host/kugel-stt-plugin.ts`) is native too. All are the framework's own
LiveKit plugins under `src/server/voice/livekit-host/`; Deepgram/ElevenLabs/
Cartesia/OpenAI via first-party LiveKit plugin packages; LLM `kugelaudio.llm()` (the
default: `qwen3.8-27b`, OpenAI-compatible at `KUGELAUDIO_API_BASE` or the EU ingress, plus
`/v1`), anthropic, openai, or any OpenAI-compatible endpoint. The env holds
keys only. The effective values live on `runtime.settings` (`src/session-settings.ts`);
the voice host swaps STT/TTS mid-call through `AgentSession.updateAgent`
(`livekit-host/provider-swap.ts`) and the LLM is read per turn. Outside changes
(`<Agent adjustable>`, deny by default) come in through `settings.update(origin, body)`
(`src/settings-update.ts`): the `curb.update` RPC (`livekit-host/messages.ts`) and
`PATCH /v1/sessions/{id}`. `curb/client` (`src/client/`) is the browser side of the
LiveKit wire format and may import only `livekit-client` and `src/wire.ts` at runtime
(`client/browser-safe.test.ts`). `curb dev` / `curb start` serve the management port
for the calls they run via `hosted/serve-call.ts` (worker jobs register over
`hosted/call-link.ts`). Server side: `packages/framework/src/server/voice/` (providers,
synthesize, kugel-tts session, `livekit-host/` + `local-host/`); browser client
`packages/framework/src/preview/voice/` (livekit-client room, mic publish,
transcription streams, and the local client). Needs the speech keys of the agent's providers: `KUGELAUDIO_API_KEY` for Kugel Ear and Kugel
TTS (the scaffold's providers; from `npx curb login`, or set in `.env`), and
`AZURE_SPEECH_KEY` only with `azure.stt()` (`AZURE_SPEECH_REGION` defaults to `eastus`). The
preview port walks 4000→4001→… when taken (an explicit `PORT` is honored strictly).
Turn-taking knobs: `VOICE_ENDPOINTING_MIN_MS` /
`VOICE_ENDPOINTING_MAX_MS` / `VOICE_SILENCE_FOLLOWUP_MS`; Azure's
segmentation silence is `azure.stt({ segmentationMs })`.

Every route runs the framework's one voice session, `startVoiceAgent`
(`livekit-host/host.ts`): browser voice in `curb dev` on either transport, and,
through its LiveKit adapter `startLivekitVoiceAgent` (same file, room in
`livekit-host/livekit-call-room.ts`), `curb start`'s LiveKit worker
(`livekit-host/worker.ts`, also the built artifact's worker mode) and the
artifact's direct-join and managed modes. Projects carry no session code, and a
leftover `src/orchestration/` is never loaded (`curb check` warns). How a call
opens (`caller.*` info, the uninterruptible agent-first greeting) is
`livekit-host/call-opening.ts`. `curb/orchestration` stays a server-only export
for scripts; keep native LiveKit exports out of the main browser-facing entrypoint.
