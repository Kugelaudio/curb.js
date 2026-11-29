# `curb test`

Runs `src/**/*.scenario.ts`, or those matching a filter, in text, and reports pass or fail per
scenario ([Testing](../testing.md#3-curb-test-do-whole-conversations-work)).

```bash
npx curb test [filter] [options]
```

## Options

| Option | What it does |
|---|---|
| `--runs <n>` | Runs every scenario `n` times, 1 to 100, in place of its own `runs`, and reports rates. A scripted scenario must pass every run unless it sets `minPassRate` |
| `--concurrency <k>` | Conversations at a time, across all scenarios and their runs. Default 4, at most 16. The report keeps the scenarios' order |
| `--caller-model <id>` | The model that plays the caller: a model of the agent's provider, or `<provider>:<model>` with `openai`, `anthropic` or `kugelaudio`. Default: a small model of the agent's provider |
| `--judge-model <id>` | The same for the judge |
| `--report <file>` | Also writes the report as Markdown. `GITHUB_STEP_SUMMARY` gets it too |
| `--rejudge <run>` | Checks the conversations of a [saved run](../test-runs.md) again without running the agent: `latest`, a run's id, or a file |
| `--changed <ref>` | Runs only the scenarios a change since `<ref>` can affect ([below](#only-what-a-change-affects)). `<ref>` is a branch or commit, such as `origin/main` |
| `--hermetic` | Runs every scenario [hermetic](../testing.md#hermetic-runs): a call of a tool without a fake ends the run as an error before the tool runs, and MCP tools come from `mcp.tools.json` without contacting a server |
| `--live` | Sends every request to the model: no [reply store](#the-reply-store), and the real clock instead of the fixed one. What `curb test` did before it had a store |
| `--dry` | Calls no model: lists which scenarios would go live, from which turn, and what changed ([below](#the-reply-store)). Saves nothing |
| `--max-tokens <n>` | Starts no live request once the live requests used `n` tokens. The runs that needed one end as errors, and the exit code is 3 |
| `--json` | Prints one JSON object |

## The reply store

A request the [reply store](../testing-api.md#reply-store) answered before is answered again
without a model, on a fixed clock, so an unchanged scenario costs nothing and a changed one pays
only from where it changed. Each scenario's report says which:

```text
  replies  stored
  replies  live from turn 2 (system prompt changed)
  replies  live from turn 3 (the caller's words changed) in 2 of 5 runs
```

The turn is where the first request the store could not answer came in: `the opening` for the
agent's first words, and after the last turn `the judge` or `the end of the call`. What changed compares that request, part by part, with the
same request of the newest [saved run](../test-runs.md): `model`, `model settings`, `system prompt`,
`tools`, `context`, or the first message that differs (`the caller's words`, `a tool result`, `an
earlier reply`). A request of the simulated caller says so (`caller: the agent's words changed`).
With no saved run to compare with it says `no earlier run to compare with`.

The Tokens line splits what went to a model from what the store saved:

```text
Tokens: 1,840 live (agent 1,612 in / 96 out · judge 120 in / 12 out), 9,310 saved by the reply store (41 of 47 request(s) answered from it)
```

`--json` holds the same as `store: { hits, misses, liveTokens, savedTokens }`, each scenario's
`replies: { stored, live, summary }`, and each saved conversation's `replies: { stored, live, from,
requests }`. Without a store (`--live`, `--rejudge`) these are left out.

`--dry` plays every run as far as the store answers it and stops at the first request it cannot,
calling no model, so it costs nothing and says what a real run would pay for:

```text
Dry run, no model called: 1 of 2 scenario(s) would go live.
  orders (src/agent/orders/orders.scenario.ts): live from turn 2 (context changed)
  greets (src/agent/greets.scenario.ts): stored
```

A scenario's checks across its runs (`expectRuns`) are played on the store too: when one of their
`model()` requests is not in it, the scenario says `live in the checks across runs`, and `--json`
gives it `acrossRuns: "live"`; when a run would go live itself, those checks are not played and
are `"unknown"`, since they read every run. `--dry` writes nothing to any store either: a reply the remote store
answers is not copied into the local one. A real run says the same of a scenario whose checks
across runs went to a model, and counts their requests in its `replies`.

The scenarios a change since the last commit can affect (as [`--changed`](#only-what-a-change-affects)
decides, against `HEAD`) run first, so the ones most likely to differ report soonest; `--changed`
itself still runs only those.

`--max-tokens <n>` caps a run's live tokens: once the requests that went to a model used `n`, no
further request starts, and each run that needed one ends as an error, so it says nothing about the
agent, even when the request was one a simulated caller could do without. It holds for
`--rejudge` as well, whose judge requests count. When the checks across a scenario's runs (`expectRuns`) need a
request the limit refused, they show as `across runs: not made`, and the scenario is an error
unless its runs failed it. The report says where it stopped, and the exit code is 3. The store's hits cost nothing and do
not count.

## Since the last version

After a run, `curb test` looks for the newest saved run of another version of the agent that played
every scenario this one played (by file and name), and prints one block after `Saved:`:

```text
Since 20261027T101502118Z-k3f9 (uncommitted changes, 2 hours ago):
  asks for the order once  1/5 (20%) -> 5/5 (100%)  better
  reads the hours          1/1 (100%) -> 1/1 (100%)  too few runs to tell
```

Another version is another hash of the agent's sources: the files under `src/` and `context/`,
without scenarios and tests ([`agentVersion`](../test-runs.md#the-file)), so editing a scenario is
no new version. The heading names the earlier run, its commit or `uncommitted changes`, and its
age. Each line is a scenario's passed runs of its completed ones then and now, and a verdict:
`better` or `worse` when Fisher's exact test puts the difference below p = 0.1, `too few runs to
tell` when even every run failing then and passing now would not be that clear (as with three
runs a side), and `no clear change` otherwise. `--json` holds it as `since`, the Markdown report as
a table. Nothing is printed on the first run, outside a git repository, and on `--rejudge`.
[`compareRuns`](../testing-api.md#compareruns) makes the same comparison of any two runs.

## Only what a change affects

`--changed <ref>` runs only the scenarios that the files changed since `<ref>` can affect: changed,
added, deleted or renamed since the commit where the branch left `<ref>`, committed or not, plus new
files git does not ignore. Each changed file decides on its own:

| Changed | Runs |
|---|---|
| A file in a skill's folder (the deepest folder above it with a `skill.tsx`) | The scenarios in that folder, those whose saved runs opened that skill or one under it, and every scenario no saved run played |
| The skill's `skill.tsx`, where its `meta` changed | Every scenario: `meta` is how every conversation is offered the skill |
| `agent.tsx`, any other file under `src/` or `context/`, `package.json`, `package-lock.json` | Every scenario |
| A scenario file | That scenario |
| Tests, dot files, anything else outside `src/` and `context/` | Nothing |

A skill's tools are offered only while it is open, so a saved run that opened a skill also covers its
tools. Which skills a scenario opened comes from every run in `.curb/test-runs/`: the more runs there
are, the fewer scenarios run for nothing. A filter still applies: `npx curb test orders --changed
origin/main` runs only affected scenarios that match it. The report lists what ran and what was
skipped, each with why; `--json` holds it as `changed`:

```text
Changed since origin/main (3f1c2ab): 2 file(s); ran 1 of 3 scenario(s).
  ran      orders (src/agent/orders/orders.scenario.ts): it sits in src/agent/orders, which changed
  skipped  greets (src/agent/greets.scenario.ts): its saved runs opened no skill
  skipped  refunds (src/agent/billing/refunds.scenario.ts): its saved runs opened only billing
```

Nothing affected is a pass with no scenario run. This saves time on a pull request, but it cannot be
airtight: a model may open a skill on one run that it never opened before. Run every scenario on
`main` or nightly as well. In CI, `actions/checkout` needs `fetch-depth: 0` so git can find
`<ref>`, and `.curb/test-runs/` from earlier runs (`actions/cache`) for skipping anything at all
([In CI](../testing.md#in-ci)). [`affectedScenarios`](../testing-api.md#affectedscenarios) makes the
same choice from any list of files.

## Exit codes

| Code | When |
|---|---|
| 0 | Every scenario passed |
| 1 | A scenario failed or could not be loaded, or no scenario was found or matched |
| 2 | None failed, but too many runs of a scenario were errors |
| 3 | `--max-tokens` was reached: a request that needed a model was not sent |

## Example

```bash
npx curb test claims
npx curb test --runs 5
npx curb test --rejudge latest --judge-model openai:gpt-5.2
npx curb test --changed origin/main
npx curb test --dry
npx curb test --max-tokens 50000
npx curb test --live
```

## Version history

| Version | Changes |
|---|---|
| v1.30.0 | `--hermetic`, and a scenario's `hermetic` |
| v1.30.0 | A fake for a tool the agent does not have is an error before the first turn, no longer a note after the run |
| v1.30.0 | `--live`, `--dry` and `--max-tokens <n>` (exit code 3); each scenario reports `stored` or from which turn it went live and why; the Tokens line and `--json` (`store`) split live tokens from those the reply store saved; the scenarios a change can affect run first |
| v1.27.0 | `--changed <ref>` runs only the scenarios a change since `<ref>` can affect |
| v1.27.0 | The judge does not count `claimed_without_tool` when the tool it names ran and succeeded by then (judge prompt 4). The simulated caller ends the call once its goal is done, also when the agent asks whether there is anything else (caller prompt 4) |
| v1.25.0 | `--runs` runs scripted scenarios that many times too |
| v1.25.0 | A provider that keeps timing out ends the run within about two deadlines, and a scenario with too many errors to be assessed starts no more runs |
| v1.25.0 | The report compares a run with the last run of another version of the agent (`since`) |
| v1.25.0 | A scenario's own findings, notes, checks across runs (`across runs:`) and a caller function are reported |
| v1.25.0 | Repeated runs with rates, the judge's findings, style numbers, saved runs and `--rejudge`, a Markdown report, and exit code 2 |
| v1.4.33 | `curb test` introduced |
