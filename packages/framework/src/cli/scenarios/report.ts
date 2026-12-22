import type { ReplyStoreStats, RunComparison, ScenarioCheck, ScenarioConfirmation, ScenarioToolCall, ScenarioTurn } from "../../testing/index.js";
import { END_CALL_TOOL_NAME, SKIP_TURN_TOOL_NAME } from "../../types.js";
import type { FindingStats, ScenarioResult, ScenarioRun } from "./aggregate.js";
import { ACROSS_RUNS } from "./assess.js";
import { formatSince, markdownSince } from "./since.js";
import { styleLine } from "./style.js";
import type { RunUsage, TestModels, ThrottleStats } from "./types.js";

/**
 * A test run as people read it: the terminal report `curb test` prints, and the Markdown report
 * it writes to a file (`--report`) and to a GitHub job summary. Pure: every function turns
 * results into text.
 */

/** A scenario file that could not be loaded: reported as a failed scenario, never skipped. */
export type LoadFailure = { name: string; file: string; passed: false; error: string };

export type ScenarioReport = ScenarioResult | LoadFailure;

/** How a whole `curb test` ended, and the exit code that says so. */
export const TEST_EXIT_CODES = {
  /** Every scenario passed. */
  pass: 0,
  /** A scenario failed or could not be loaded; or there was none to run. */
  fail: 1,
  /** None failed, but too many runs of a scenario were errors to say that it passes. */
  error: 2,
  /** `--max-tokens` was reached: a request that needed the model was not sent, so the runs that
   * needed it say nothing. */
  limit: 3,
} as const;

export type TestOutcome = keyof typeof TEST_EXIT_CODES;

/** What `curb test --json` prints. `passed` and `scenarios` are as they always were. */
export type TestReport = {
  passed: boolean;
  scenarios: ScenarioReport[];
  outcome: TestOutcome;
  exitCode: number;
  durationMs: number;
  /** Which model played each part, as `provider:model`. */
  models: TestModels;
  callerPromptVersion: string;
  judgePromptVersion: string;
  /** Tokens of all runs together; null when no provider reported any. */
  usage: RunUsage | null;
  /** The saved run, relative to the project; null when there was nothing to save. */
  savedTo: string | null;
  /** The run whose conversations were checked again (`--rejudge`). */
  rejudgedFrom?: string;
  /** Set when the provider's rate limit slowed the run down: how often and how long it waited,
   * and how many conversations at a time it ended on. */
  throttled?: ThrottleStats & { concurrency: number };
  /** This run against the newest earlier run of another version of the agent that played its
   * scenarios: absent when there is none, and on a re-judge. */
  since?: RunComparison;
  /** What `--changed <ref>` picked: the ref, the commit the branch left it at, the files changed
   * since, and the scenarios it ran and skipped, each with why. Absent without `--changed`. */
  changed?: {
    since: string;
    base: string;
    files: string[];
    ran: Array<{ name: string; file: string; why: string }>;
    skipped: Array<{ name: string; file: string; why: string }>;
  };
  /** What the reply store answered: requests answered from it (`hits`) and sent to a model
   * (`misses`), the tokens those used and the tokens the answered ones had cost. Without a
   * store (`--live`, `--rejudge`), it is left out. */
  store?: ReplyStoreStats;
  /** Set when `--max-tokens` refused a request: the limit, the live tokens used, and how many
   * requests were not sent. */
  limit?: { maxTokens: number; liveTokens: number; refused: number };
};

/** What `curb test --dry` prints with --json: per scenario whether it would go live and from
 * where, and what the store answered meanwhile. */
export type DryReport = {
  dry: true;
  scenarios: Array<
    | {
        name: string;
        file: string;
        live: boolean;
        summary: string;
        runs: Array<{ run: number; from: { turn: number | null; role: string; changed: string } | null }>;
        /** For a scenario with `expectRuns`: whether the store answers every request of those
         * checks; "unknown" when a run would go live, since the checks read every run. */
        acrossRuns?: "stored" | "live" | "unknown";
      }
    | { name: string; file: string; error: string }
  >;
  store: ReplyStoreStats | null;
  exitCode: number;
};

export const isResult = (report: ScenarioReport): report is ScenarioResult => "runs" in report;

/** How the whole run ended: a failure before errors. */
export function testOutcome(scenarios: readonly ScenarioReport[]): TestOutcome {
  const failed = scenarios.some((report) => ("error" in report ? true : isResult(report) && report.outcome === "fail"));
  if (failed) return "fail";
  return scenarios.some((report) => isResult(report) && report.outcome === "error") ? "error" : "pass";
}

/** A tool call as `curb test` and `curb say` print it: held, faked, ok, or refused with the reason. */
export function toolCallLine(call: ScenarioToolCall): string {
  const input = JSON.stringify(call.input);
  if (call.heldFor !== undefined) return `[tool ${call.name} held] ${input} -> runs on the caller's yes to "${call.heldFor}"`;
  const reason = !call.ok && call.result?.message ? ` -> ${call.result.message}` : "";
  return `[tool ${call.name} ${call.faked ? "faked" : call.ok ? "ok" : "refused"}] ${input}${reason}`;
}

/** The caller's answer to a held action as `curb test` and `curb say` print it: the verdict, the
 * words, and what became of the tool. */
export function confirmationLine({ tool, answer, verdict, ran, dropped }: ScenarioConfirmation): string {
  const outcome = ran
    ? "ran"
    : dropped
      ? "did not run and was dropped: a later yes runs nothing"
      : verdict === "unclear"
        ? "still waits for the caller's yes"
        : "did not run";
  return `[confirmation ${verdict}] ${JSON.stringify(answer)}: ${tool} ${outcome}`;
}

/** One turn as the report prints it: the caller's line, how it answered an action waiting for
 * the caller's yes, the agent's tool calls and errors, and what the caller heard. A hang-up or a
 * skipped turn shows as a marker, not as its tool call. */
export function formatTurn(turn: ScenarioTurn): string {
  const lines: string[] = [];
  if (turn.caller !== null) lines.push(`caller: ${turn.caller}`);
  if (turn.confirmation) lines.push(`  ${confirmationLine(turn.confirmation)}`);
  for (const call of turn.toolCalls) {
    if (call.ok && (call.name === END_CALL_TOOL_NAME || call.name === SKIP_TURN_TOOL_NAME)) continue;
    lines.push(`  ${toolCallLine(call)}`);
  }
  for (const error of turn.errors) lines.push(`  [error ${error.kind}] ${error.message}`);
  lines.push(`agent:  ${turn.reply || (turn.skipped ? "(silent: skip_turn)" : "(no reply)")}`);
  if (turn.endedCall) lines.push("  [the agent ended the call]");
  return `${lines.join("\n")}\n`;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const percent = (share: number | null) => (share === null ? "n/a" : `${Math.round(share * 100)}%`);
const callerTurns = (turns: readonly ScenarioTurn[]) => turns.filter((turn) => turn.caller !== null).length;
const VERDICT = { pass: "PASS", fail: "FAIL", error: "ERROR" } as const;

/** Where the judge pointed: `turn 3 "the words"`, or as much of it as it gave, and for a
 * question asked again the turn in which the caller had answered it. */
function evidenceText(turn: number | null, quote: string | null, earlierTurn?: number): string {
  const said = earlierTurn === undefined ? "" : `after the caller said it in turn ${earlierTurn}`;
  return [turn === null ? "" : `turn ${turn}`, quote ? JSON.stringify(quote) : "", said].filter(Boolean).join(" ");
}

/** How a check's line starts: a check the judge never answered is neither passed nor failed, and
 * a report-only one (`note`) fails nothing, as `report` prints them. */
const checkMark = (check: ScenarioCheck) => (check.notJudged ? "skip" : check.reportOnly ? "info" : check.pass ? "pass" : "FAIL");

/** A check that fails its run. */
const fails = (check: ScenarioCheck) => !check.pass && !check.notJudged && !check.reportOnly;

/** A check's name as its line shows it: a report-only one that did not pass says so. */
const shownName = (check: ScenarioCheck) => (check.reportOnly && !check.pass && !check.notJudged ? `${check.name} (did not pass)` : check.name);

function checkLines(checks: readonly ScenarioCheck[]): string[] {
  return checks.flatMap((check) => {
    const [first = "", ...more] = (check.detail ?? "").split("\n");
    const pointed = check.evidence ? evidenceText(check.evidence.turn, check.evidence.quote) : "";
    return [
      `  ${checkMark(check)}  ${shownName(check)}${first ? `: ${first}` : ""}${pointed ? ` (${pointed})` : ""}`,
      ...more.map((line) => `        ${line}`),
    ];
  });
}

/** One line per finding the judge found in a run, built-in or the scenario's own, with the turn and words that show it. */
function findingLines(run: Pick<ScenarioRun, "judge">): string[] {
  return (run.judge?.answers ?? [])
    .filter((answer) => answer.kind === "finding" && answer.answer === "yes")
    .map((answer) => `  find  ${answer.id}: ${evidenceText(answer.turn, answer.quote, answer.earlierTurn)} (${answer.reason})`);
}

/** The verdict line of a scenario: its outcome, and for an error the reason. */
function verdictLine(result: ScenarioResult, counted: string): string {
  const shown = result.runs.length === 1 ? result.runs[0] : undefined;
  const why = shown?.error ? `: ${shown.error.kind}: ${shown.error.message}` : "";
  return `${VERDICT[result.outcome]} ${result.name} (${counted}, ${seconds(result.durationMs)})${why}`;
}

/** What the reply store answered for a scenario: "stored", or from which turn it went live and why. */
const repliesLine = (result: ScenarioResult): string[] => (result.replies ? [`  replies  ${result.replies.summary}`] : []);

/** The report of a scenario that ran once, after its transcript: every check (a detail's further
 * lines indented under it), the judge's findings, the notes, then the scenario's verdict. */
export function formatChecks(result: ScenarioResult): string {
  const lines = [
    ...checkLines(result.checks),
    ...result.runs.flatMap(findingLines),
    ...result.notes.map((note) => `  note  ${note}`),
    ...repliesLine(result),
    verdictLine(result, `${callerTurns(result.turns)} caller turn(s)`),
  ];
  return `${lines.join("\n")}\n`;
}

/** One line for a finished run of a scenario that runs more than once. */
export function formatRunLine(run: ScenarioRun, runs: number): string {
  const head = `  run ${run.run}/${runs}`;
  const took = `(${callerTurns(run.turns)} caller turn(s), ${seconds(run.durationMs)})`;
  if (run.outcome === "pass") return `${head}  pass   ${took}\n`;
  if (run.error) return `${head}  error  ${run.error.kind}: ${run.error.message} ${took}\n`;
  const failed = run.checks.filter(fails).map((check) => check.name);
  return `${head}  FAIL   ${failed.join("; ")} ${took}\n`;
}

function runsLine(result: ScenarioResult): string {
  const { stats } = result;
  const completed = stats.passed + stats.failed;
  const parts = [
    `${stats.passed} of ${completed} completed run(s) passed (${percent(stats.passRate)})`,
    `needs ${percent(stats.minPassRate)}`,
    ...(stats.reliability === null ? [] : [`pass^${stats.runs} ${percent(stats.reliability)}`]),
    ...(stats.errors > 0 ? [`${stats.errors} error(s) (${percent(stats.errorRate)} of ${stats.ran}, at most ${percent(stats.maxErrorRate)})`] : []),
  ];
  return `  runs  ${parts.join(", ")}`;
}

function findingStatLine(finding: FindingStats): string {
  const [example] = finding.examples;
  const shown = example ? `, e.g. run ${example.run} ${evidenceText(example.turn, example.quote, example.earlierTurn)} (${example.reason})` : "";
  return `  find  ${finding.id}: ${finding.found} of ${finding.total} judged run(s) (${percent(finding.rate)})${shown}`;
}

/** A run's transcript and what failed in it, as a repeated scenario's report shows it. */
function runTranscript(run: ScenarioRun): string[] {
  const failed = run.checks.filter((check) => !check.pass);
  return [
    `  --- run ${run.run} (${run.error ? `error: ${run.error.kind}` : run.outcome})`,
    ...run.turns.flatMap((turn) => formatTurn(turn).trimEnd().split("\n")).map((line) => `  ${line}`),
    ...(run.error ? [`  error ${run.error.kind}: ${run.error.message}`] : []),
    ...checkLines(failed),
    ...findingLines(run),
  ];
}

/** Longest list of failed transcripts a repeated scenario prints; every run is in the saved run. */
const MAX_TRANSCRIPTS = 3;

/**
 * The report of a scenario that ran more than once, after its run lines: the rates, every check
 * with how many runs passed it, the judge's findings with theirs, the variants, the notes, the
 * transcripts of the first runs that did not pass, and the verdict.
 */
export function formatRepeated(result: ScenarioResult): string {
  const { stats } = result;
  const notPassed = result.runs.filter((run) => run.outcome !== "pass");
  const variants = result.variants.map((variant) => `${variant.experiment}=${variant.variant} ${variant.passed}/${variant.passed + variant.failed}${variant.errors > 0 ? ` (+${variant.errors} error(s))` : ""}`);
  const lines = [
    runsLine(result),
    ...result.checkStats.map((check) => {
      const unknown = check.unknown > 0 ? `, ${check.unknown} unknown` : "";
      const mark = check.reportOnly ? "info" : check.passed === check.total ? "pass" : "FAIL";
      return `  ${mark}  ${check.name}: ${check.passed}/${check.total} (${percent(check.passRate)}${unknown})`;
    }),
    ...checkLines(result.checks.filter((check) => check.name.startsWith("style: ") || check.name.startsWith(ACROSS_RUNS))),
    ...result.findings.filter((finding) => finding.found > 0).map(findingStatLine),
    ...(variants.length > 0 ? [`  variants passed  ${variants.join(" · ")}`] : []),
    ...result.notes.map((note) => `  note  ${note}`),
    ...notPassed.slice(0, MAX_TRANSCRIPTS).flatMap(runTranscript),
    ...(notPassed.length > MAX_TRANSCRIPTS ? [`  note  ${notPassed.length - MAX_TRANSCRIPTS} more run(s) did not pass; the saved run has every transcript`] : []),
    ...repliesLine(result),
    verdictLine(result, `${result.flaky ? "flaky: " : ""}${stats.passed}/${stats.passed + stats.failed} run(s) passed`),
  ];
  return `${lines.join("\n")}\n`;
}

const count = (value: number) => value.toLocaleString("en-US");

/** The tokens of a run on one line; empty when no provider reported any. `what` follows the
 * total: "tokens", or "live" beside what the reply store saved. */
export function usageLine(usage: RunUsage | null, what = "tokens"): string {
  if (!usage) return "";
  const parts = (["agent", "caller", "judge"] as const).flatMap((role) => {
    const used = usage[role];
    return used ? [`${role} ${count(used.inputTokens + used.cacheReadTokens + used.cacheWriteTokens)} in / ${count(used.outputTokens)} out`] : [];
  });
  return `${count(usage.totalTokens)} ${what} (${parts.join(" · ")})`;
}

/** The Tokens line: with a reply store, the live tokens and what the store saved; else the
 * tokens as they were. Empty when there is nothing to say. */
export function tokensLine(report: Pick<TestReport, "usage" | "store">): string {
  const { store } = report;
  if (!store) return usageLine(report.usage);
  const live = usageLine(report.usage, "live") || `${count(store.liveTokens)} live`;
  const asked = store.hits + store.misses;
  return `${live}, ${count(store.savedTokens)} saved by the reply store (${store.hits} of ${asked} request(s) answered from it)`;
}

/** Why the run stopped short: `--max-tokens` was reached. */
export function limitLine(limit: NonNullable<TestReport["limit"]>): string {
  return `Stopped at --max-tokens ${count(limit.maxTokens)}: the live requests used ${count(limit.liveTokens)} tokens, and ${limit.refused} request(s) were not sent to the model, so the runs that needed them ended as errors (exit code ${TEST_EXIT_CODES.limit}).`;
}

/** Why a run took longer than its conversations: the provider rate limited it. */
export function throttledLine(throttled: NonNullable<TestReport["throttled"]>): string {
  const { waits, waitedMs, concurrency } = throttled;
  return `Slowed down by the provider's rate limit: ${waits} wait(s), ${Math.round(waitedMs / 1000)} s, then ${concurrency} conversation(s) at a time.`;
}

const named = (reports: readonly ScenarioReport[]) => reports.map((report) => `${report.name} (${report.file})`).join(", ");

/** What ends the terminal report: the style numbers, the tokens, where the run is saved, and
 * one line that sorts the scenarios into passed, failed every run, flaky, and not assessed. */
/** What `--changed` ran and skipped, and why. */
function formatChanged(changed: NonNullable<TestReport["changed"]>): string[] {
  const total = changed.ran.length + changed.skipped.length;
  return [
    `Changed since ${changed.since} (${changed.base.slice(0, 7)}): ${changed.files.length} file(s); ran ${changed.ran.length} of ${total} scenario(s).`,
    ...changed.ran.map((entry) => `  ran      ${entry.name} (${entry.file}): ${entry.why}`),
    ...changed.skipped.map((entry) => `  skipped  ${entry.name} (${entry.file}): ${entry.why}`),
  ];
}

export function formatSummary(report: TestReport): string {
  const results = report.scenarios.filter(isResult);
  const lines: string[] = [""];
  if (results.some((result) => result.style.replies > 0)) {
    lines.push("Style (counted from the agent's replies):", ...results.map((result) => `  ${result.name}: ${styleLine(result.style)}`));
  }
  const tokens = tokensLine(report);
  if (tokens) lines.push(`Tokens: ${tokens}`);
  if (report.limit) lines.push(limitLine(report.limit));
  if (report.throttled) lines.push(throttledLine(report.throttled));
  if (report.savedTo) lines.push(`Saved: ${report.savedTo} (check it again without running the agent: npx curb test --rejudge latest)`);
  if (report.since) lines.push(...formatSince(report.since));
  if (report.changed) lines.push(...formatChanged(report.changed));
  if (lines.length > 1) lines.push("");

  // A flaky scenario is listed as flaky whether its rate was enough to pass or not.
  const sorted = { passed: [] as ScenarioReport[], failed: [] as ScenarioReport[], flaky: [] as ScenarioResult[], unassessed: [] as ScenarioReport[] };
  for (const entry of report.scenarios) {
    if (entry.passed) sorted.passed.push(entry);
    if (isResult(entry) && entry.flaky) sorted.flaky.push(entry);
    else if (isResult(entry) && entry.outcome === "error") sorted.unassessed.push(entry);
    else if (!entry.passed) sorted.failed.push(entry);
  }
  const parts = [
    `${sorted.passed.length} of ${report.scenarios.length} scenario(s) passed in ${seconds(report.durationMs)}.`,
    ...(sorted.failed.length > 0 ? [`Failed: ${named(sorted.failed)}`] : []),
    ...(sorted.flaky.length > 0
      ? [`Flaky (passed on some runs, failed on others): ${sorted.flaky.map((result) => `${result.name} (${result.file}) ${result.stats.passed}/${result.stats.passed + result.stats.failed}`).join(", ")}`]
      : []),
    ...(sorted.unassessed.length > 0 ? [`Not assessed (too many errors): ${named(sorted.unassessed)}`] : []),
  ];
  lines.push(parts.join(" "));
  return `${lines.join("\n")}\n`;
}

const cell = (text: string) => text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

function outcomeCell(report: ScenarioReport): string {
  if ("error" in report) return "fail (not loaded)";
  return report.flaky && !report.passed ? "fail (flaky)" : report.flaky ? "pass (flaky)" : report.outcome;
}

/** The transcripts of the runs that did not pass, folded, for one scenario. */
function markdownRuns(result: ScenarioResult): string[] {
  return result.runs
    .filter((run) => run.outcome !== "pass")
    .slice(0, MAX_TRANSCRIPTS)
    .flatMap((run) => [
      "<details>",
      `<summary>Run ${run.run}: ${run.error ? `error (${run.error.kind})` : run.outcome}</summary>`,
      "",
      "```text",
      ...runTranscript(run).slice(1).map((line) => line.replace(/^ {2}/, "")),
      "```",
      "",
      "</details>",
      "",
    ]);
}

/**
 * The run as Markdown: one table of every scenario with its rates, then, for each scenario that
 * did not simply pass, its checks, the judge's findings and the transcripts of the runs that
 * did not pass, then the style numbers and the tokens.
 */
export function markdownReport(report: TestReport): string {
  const results = report.scenarios.filter(isResult);
  const lines = [
    `## curb test: ${{ pass: "passed", fail: "failed", error: "too many errors", limit: "stopped at --max-tokens" }[report.outcome]}`,
    "",
    `${report.scenarios.filter((entry) => entry.passed).length} of ${report.scenarios.length} scenario(s) passed in ${seconds(report.durationMs)}.`,
    "",
    "| Scenario | Outcome | Runs passed | Pass rate | pass^k | Errors |",
    "|---|---|---|---|---|---|",
    ...report.scenarios.map((entry) => {
      if (!isResult(entry)) return `| ${cell(entry.name)} | ${outcomeCell(entry)} | | | | |`;
      const { stats } = entry;
      return `| ${cell(entry.name)} | ${outcomeCell(entry)} | ${stats.passed}/${stats.passed + stats.failed} | ${percent(stats.passRate)} | ${percent(stats.reliability)} | ${stats.errors} |`;
    }),
    "",
  ];

  for (const entry of report.scenarios) {
    if ("error" in entry) lines.push(`### ${entry.name}`, "", entry.error, "");
    else if (!entry.passed || entry.flaky || entry.findings.some((finding) => finding.found > 0) || entry.checks.some((check) => check.name.startsWith(ACROSS_RUNS))) {
      lines.push(`### ${entry.name}`, "", `\`${entry.file}\`, ${runsLine(entry).replace(/^ {2}runs {2}/, "")}`, "");
      const failing = entry.checkStats.filter((check) => check.passed < check.total);
      if (failing.length > 0) {
        const named = (check: (typeof failing)[number]) => (check.reportOnly ? `${check.name} (note, fails nothing)` : check.name);
        lines.push("| Check | Runs passed |", "|---|---|", ...failing.map((check) => `| ${cell(named(check))} | ${check.passed}/${check.total} |`), "");
      }
      const across = entry.checks.filter((check) => check.name.startsWith(ACROSS_RUNS));
      if (across.length > 0) {
        lines.push(
          "| Across runs | Result |",
          "|---|---|",
          ...across.map((check) => `| ${cell(check.name.slice(ACROSS_RUNS.length))} | ${cell(`${checkMark(check)}${check.detail ? `: ${check.detail}` : ""}`)} |`),
          "",
        );
      }
      const found = entry.findings.filter((finding) => finding.found > 0);
      if (found.length > 0) {
        lines.push(
          "| Judge finding | Runs | Evidence |",
          "|---|---|---|",
          ...found.map((finding) => {
            const [example] = finding.examples;
            const evidence = example ? `run ${example.run} ${evidenceText(example.turn, example.quote, example.earlierTurn)}: ${example.reason}` : "";
            return `| ${finding.id} | ${finding.found}/${finding.total} | ${cell(evidence)} |`;
          }),
          "",
        );
      }
      lines.push(...markdownRuns(entry));
    }
  }

  if (report.since) lines.push(...markdownSince(report.since, cell));
  if (results.some((result) => result.style.replies > 0)) {
    lines.push("### Style", "", "| Scenario | Counted from the agent's replies |", "|---|---|", ...results.map((result) => `| ${cell(result.name)} | ${cell(styleLine(result.style))} |`), "");
  }
  const models = (["agent", "caller", "judge"] as const).flatMap((role) => (report.models[role] ? [`${role} ${report.models[role]}`] : []));
  const footer = [
    ...(tokensLine(report) ? [tokensLine(report)] : []),
    ...(models.length > 0 ? [`models: ${models.join(", ")}`] : []),
    `judge prompt ${report.judgePromptVersion}, caller prompt ${report.callerPromptVersion}`,
    ...(report.savedTo ? [`saved to \`${report.savedTo}\``] : []),
  ];
  if (report.limit) lines.push(limitLine(report.limit), "");
  if (report.throttled) lines.push(throttledLine(report.throttled), "");
  lines.push(footer.join(" · "), "");
  return lines.join("\n");
}

/**
 * What `curb test --dry` prints: per scenario "stored", or from which turn it would go live and
 * why, the ones that would go live first, then a count. No model was called.
 */
export function formatDry(report: DryReport): string {
  const live = report.scenarios.filter((entry) => "live" in entry && entry.live);
  const lines = [
    "",
    `Dry run, no model called: ${live.length} of ${report.scenarios.length} scenario(s) would go live.`,
    ...report.scenarios.map((entry) => `  ${entry.name} (${entry.file}): ${"error" in entry ? `not loaded: ${entry.error}` : entry.summary}`),
  ];
  if (report.store) lines.push(`The reply store answered ${report.store.hits} request(s), ${count(report.store.savedTokens)} tokens.`);
  return `${lines.join("\n")}\n`;
}
