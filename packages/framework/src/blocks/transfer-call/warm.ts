import type { CallTrace } from "../../call-trace.js";
import type { AgentInfoStore } from "../../info-store.js";
import type { AgentRunRequest, AgentRunResponse } from "../../llm/types.js";
import type { AppMessages } from "../../messages.js";
import {
  consultDecisionRequest,
  readConsultDecision,
  type ConsultReading,
  type ConsultTurn,
} from "./consult-decision.js";
import { askTwice } from "./ask-twice.js";
import type { TransferAudio, TransferOutcome } from "./index.js";
import {
  CALL_TRANSFER_DECIDE_MESSAGE,
  CALL_TRANSFER_WARM_MESSAGE,
  DEFAULT_TRANSFER_RING_TIMEOUT_SECONDS,
  TRANSFER_RESULT_MARGIN_MS,
  askHostForTransfer,
  errorText,
  isRecord,
  readRefusal,
  sayAnnouncement,
  transferResults,
} from "./protocol.js";

/**
 * A warm transfer: the person at the transfer number is asked before the caller is put through.
 *
 * The caller hears the announcement, then hold audio; the agent stops listening to them. The
 * host dials the person into a consultation room the caller cannot hear (`call.transfer.warm`,
 * accepted with that room's ticket), the voice host joins the agent to it ({@link ConsultLeg}),
 * the agent says the brief, and the model reads each reply as one structured decision
 * (`consult-decision.ts`). A yes joins the person to the caller and hands the call off; anything
 * else ends their leg, and the agent takes the caller back with the outcome.
 *
 * How often a reply was unclear is counted here, never by the model: the first unclear reply is
 * asked again, the second declines. The consultation time is the person's: it starts once the
 * brief has played and runs only while they could be answering, never while the agent speaks or
 * the model reads, so a reply given in time always counts. The consultation as a whole ends
 * unanswered once it took that time and `capMs` more from the pickup.
 *
 * Browser-safe: what needs a room or a model comes from the voice host as a
 * {@link WarmTransferHost}, attached per call.
 */

/** What happens at the person's end of the consultation room. */
export type ConsultTargetEvent =
  | { type: "joined" }
  /** One finished reply of the person. `beganAt`: when they began to speak it (epoch ms), when
   * the leg heard that; a start of speech no turn followed is never named. */
  | { type: "turn"; text: string; beganAt?: number }
  | { type: "left" }
  /** The consultation room or its voice failed. */
  | { type: "lost"; message: string };

/** The agent's side of one consultation room. */
export interface ConsultLeg {
  /** Listen to the person's end. Events from before the first listener are delivered to it. */
  onTarget(listener: (event: ConsultTargetEvent) => void): () => void;
  /** Say `text` to the person; resolves once it played, or once they spoke over it or `signal`
   * aborted. */
  say(text: string, signal?: AbortSignal): Promise<void>;
  /** Leave the room. Never rejects. */
  close(): Promise<void>;
}

/** What the voice host of a live call lends a warm transfer. */
export interface WarmTransferHost {
  /** Start the hold audio for the caller. Returns its stop. */
  hold(): () => void;
  /** Stop the agent listening and replying to the caller. Returns what starts it again. */
  pause(): () => void;
  /** The caller hung up. Returns the unsubscribe. */
  onCallerLeft(listener: () => void): () => void;
  /** The person was put through and is with the caller. Returns the unsubscribe. */
  onHandedOff(listener: () => void): () => void;
  /** Leave the caller's call for good: the person is with the caller, and the call is theirs.
   * The agent says nothing more and takes no further turn; the session stays open until the
   * host of the call ends it. Never rejects. */
  leave(): Promise<void>;
  /** Join the consultation room with the host's ticket. Rejects when it cannot. */
  openConsult(ticket: { url: string; token: string }, transferId: string): Promise<ConsultLeg>;
  /** One request to the call's model (`AgentSession.ask`). */
  ask(request: AgentRunRequest, signal?: AbortSignal): Promise<AgentRunResponse>;
}

/** Keyed by the runtime's info store, whose identity is the runtime's. */
const warmHostByRuntime = new WeakMap<AgentInfoStore, WarmTransferHost>();

/** Attach (or detach, with `null`) the voice host's {@link WarmTransferHost} to the runtime that
 * owns `info`. The voice host calls it when a call starts, after a rewind, and at call end. */
export function attachWarmTransferHost(info: AgentInfoStore, host: WarmTransferHost | null): void {
  if (host) warmHostByRuntime.set(info, host);
  else warmHostByRuntime.delete(info);
}

/** The warm transfer host of the call the runtime that owns `info` is on. */
export function warmTransferHostOf(info: AgentInfoStore): WarmTransferHost | undefined {
  return warmHostByRuntime.get(info);
}

/** How long the person has to answer when the request names nothing. That time is theirs: it
 * counts from the end of the agent's brief, and only while the agent neither speaks nor reads a
 * reply. */
export const DEFAULT_CONSULT_TIMEOUT_SECONDS = 45;
export const MIN_CONSULT_TIMEOUT_SECONDS = 10;
export const MAX_CONSULT_TIMEOUT_SECONDS = 120;

/** After `connect`: how long the agent waits for the host to put the person through before it
 * takes the caller back. Longer than a host needs to give up on moving them and hang them up, so
 * nobody is put through while the agent is talking to the caller again. */
export const CONNECT_WAIT_MS = 45_000;

/** The waits a warm transfer keeps, in milliseconds. Tests shorten them. */
export interface WarmTiming {
  /** How long the agent waits for the person's greeting before it says the brief. */
  greetingMs: number;
  /** From the person's pickup: how much longer than the consultation time the consultation may
   * take as a whole, the agent's lines and the model's readings included. */
  capMs: number;
  /** How long the model may take over one reply before the agent asks again. */
  readingMs: number;
  /** How long one request for a reading may take before the same request is sent a second time,
   * the first answer of the two being taken (`ask-twice.ts`). */
  secondReadingMs: number;
  /** After `connect`: how long the host may take to put the person through. */
  connectMs: number;
  /** How long after one of the agent's lines has played a reply that begins still counts as
   * begun before the person heard its end: about what the line's end and their voice take to
   * cross the phone line. */
  overlapMs: number;
  /** After the end: how long a late `call.transfer.result` is still taken. */
  lingerMs: number;
  /** The consultation room ended, or could not be joined, while the phone still rang: how long
   * the host's own result is awaited before the transfer fails. */
  resultWaitMs: number;
}

const TIMING: WarmTiming = {
  greetingMs: 2_500,
  capMs: 40_000,
  readingMs: 10_000,
  secondReadingMs: 4_000,
  connectMs: CONNECT_WAIT_MS,
  overlapMs: 300,
  lingerMs: 15_000,
  resultWaitMs: 15_000,
};

/** A validated warm transfer request. */
export interface WarmRequest {
  to: string;
  ringTimeoutSeconds?: number;
  consultTimeoutSeconds?: number;
  brief: string;
  announce?: string;
}

export interface WarmDeps {
  messages: AppMessages;
  host: WarmTransferHost;
  audio?: TransferAudio;
  trace?: CallTrace;
  log: (line: string) => void;
  timing?: Partial<WarmTiming>;
}

/** What a dial the host ended itself comes to, by the outcome it reports: the transfer's outcome,
 * the decision the call's record shows, and why. */
const DIAL_ENDS = {
  declined: ["declined", "decline", "declined"],
  no_answer: ["no_answer", "no_answer", "dial_no_answer"],
  busy: ["busy", "no_answer", "dial_busy"],
  failed: ["failed", "failed", "dial_failed"],
} as const;
const DIAL_RESULTS = ["answered", "declined", "no_answer", "busy", "failed"] as const;

type Timer = ReturnType<typeof setTimeout>;
/** What the agent tells the host with `call.transfer.decide`. */
type HostDecision = "connect" | "decline" | "no_answer" | "failed";
/** A transfer that ended without the person on the line, and why (`curb.transfer_consult_ended`). */
type Ended = { outcome: "declined" | "no_answer" | "busy" | "failed"; reason: string };
/** The end of a consultation: what the record says, and the host too unless it reported the end
 * itself (`send`). */
type Closing = { decision: HostDecision; reason: string; send: boolean };

/** One warm transfer, from the announcement to its outcome. */
export async function warmTransfer(deps: WarmDeps, request: WarmRequest): Promise<TransferOutcome> {
  const { messages, host, audio, trace, log } = deps;
  const timing = { ...TIMING, ...deps.timing };

  // Whatever happens (in the room, from the host, on a timer, from the model) is queued and
  // handled one at a time, in order, by the loop at the end.
  const queue: Array<() => void> = [];
  let wake: (() => void) | null = null;
  const post = (handle: () => void) => {
    queue.push(handle);
    wake?.();
    wake = null;
  };
  const timers = new Set<Timer>();
  const after = (ms: number, handle: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      post(handle);
    }, ms);
    timers.add(timer);
    return timer;
  };
  const cancel = (timer: Timer | null) => {
    if (timer === null) return;
    clearTimeout(timer);
    timers.delete(timer);
  };

  // Where the transfer is, on one object so every handler reads the latest.
  const now: {
    /** Ringing, asking the person, waiting for the host to put them through, and the two ways
     * it is over: the person is with the caller, or the caller is back with the agent. */
    phase: "dialing" | "consulting" | "connecting" | "handed_off" | "ended";
    ended: Ended | null;
    /** In the consultation: waiting for the person's hello, saying the brief, listening. */
    stage: "greeting" | "briefing" | "listening";
    /** How many replies so far were unclear. */
    unclear: number;
    /** The person's time to answer, from the end of the brief: what is left of it, and since
     * when it runs (null while the agent speaks or the model reads). `run` numbers its stretches. */
    clock: { leftMs: number; since: number | null; run: number } | null;
    /** The model was too slow to read a reply once already. */
    slow: boolean;
    /** Replies of the person no reading covers yet, and when the earliest of them was heard. */
    unheard: number;
    replyAt: number | null;
    /** When the agent's latest line to the person finished playing. */
    lineEndedAt: number | null;
    /** A yes the person began over the agent's question was asked for again once already. */
    early: boolean;
    /** The person's latest reply began before the agent's line had played. */
    overlapped: boolean;
    leg: ConsultLeg | null;
    legClosed: boolean;
    /** The reading under way: when it started, how long the reply had waited by then, and
     * whether that reply began before the agent's line had played (`overlapped`). */
    asking: {
      seq: number;
      controller: AbortController;
      at: number;
      waitedMs: number;
      overlapped: boolean;
      timer: Timer;
    } | null;
    speaking: { seq: number; controller: AbortController } | null;
    /** An ended consultation waiting for its closing line (`seq`) to play before the host hears it. */
    closing: (Closing & { seq: number }) | null;
    /** The room ended before anyone answered: why the transfer fails if the host's result does not come. */
    roomGone: "join_failed" | "error" | null;
    answeredAt: number | null;
    gotResult: boolean;
    /** The transfer has its outcome: a consultation room joined from now on is left at once. */
    over: boolean;
  } = {
    phase: "dialing",
    ended: null,
    stage: "greeting",
    unclear: 0,
    clock: null,
    slow: false,
    unheard: 0,
    replyAt: null,
    lineEndedAt: null,
    early: false,
    overlapped: false,
    leg: null,
    legClosed: false,
    asking: null,
    speaking: null,
    closing: null,
    roomGone: null,
    answeredAt: null,
    gotResult: false,
    over: false,
  };
  const waits: Record<"dial" | "consult" | "greeting" | "cap" | "roomGone", Timer | null> = {
    dial: null,
    consult: null,
    greeting: null,
    cap: null,
    roomGone: null,
  };
  const consultMs = (request.consultTimeoutSeconds ?? DEFAULT_CONSULT_TIMEOUT_SECONDS) * 1000;
  const settled = () => now.phase === "ended" || now.phase === "handed_off";
  const closeLeg = () => {
    now.legClosed = true;
    void now.leg?.close();
  };

  // Listening before asking; what happens meanwhile waits in the queue for the loop.
  const results = transferResults(messages);
  const unsubscribers = [
    host.onCallerLeft(() => post(callerLeft)),
    host.onHandedOff(() => post(handedOff)),
  ];
  // The agent stops listening to the caller first, so nothing they say meanwhile starts a reply.
  const resume = host.pause();
  let stopHold = () => {};
  /** The transfer's id, once the host accepted it. */
  let transferId = "";
  let startedAt = 0;

  const turns: ConsultTurn[] = [];
  const targetLines: string[] = [];
  let seq = 0;

  /** Say `text` to the person; `said` follows once it played, was spoken over, or failed. */
  const say = (text: string) => {
    now.speaking?.controller.abort();
    const line = ++seq;
    const controller = new AbortController();
    now.speaking = { seq: line, controller };
    turns.push({ speaker: "agent", text });
    trace?.consult({ kind: "turn", transferId, speaker: "agent", text });
    if (!now.leg) post(() => said(line, "the consultation room is not joined"));
    else
      now.leg.say(text, controller.signal).then(
        () => post(() => said(line)),
        (error: unknown) => post(() => said(line, errorText(error))),
      );
    return line;
  };
  const stopReading = () => {
    if (!now.asking) return;
    now.asking.controller.abort();
    cancel(now.asking.timer);
    now.asking = null;
  };
  /** Ask the model what the person's replies so far mean; `decided` follows. */
  const read = () => {
    stopReading();
    const asked = ++seq;
    const controller = new AbortController();
    const at = Date.now();
    /** This reading, unless a newer one or the end of the consultation replaced it. */
    const mine = () => {
      if (now.asking?.seq !== asked) return null;
      const asking = now.asking;
      cancel(asking.timer);
      now.asking = null;
      return asking;
    };
    now.asking = {
      seq: asked,
      controller,
      at,
      waitedMs: at - (now.replyAt ?? at),
      overlapped: now.overlapped,
      timer: after(timing.readingMs, () => {
        const asking = mine();
        if (!asking) return;
        log(`[curb] warm transfer ${transferId}: reading the reply took longer than ${timing.readingMs} ms`);
        asking.controller.abort();
        tooSlow();
      }),
    };
    now.unheard = 0;
    // The consultation as it stands now: a second request asks the same thing.
    const reading = consultDecisionRequest(turns);
    askTwice((signal) => host.ask(reading, signal), {
      afterMs: timing.secondReadingMs,
      signal: controller.signal,
      // An answer without a decision does not end the reading while the other request runs.
      usable: (response) => readConsultDecision(response) !== null,
      onSecond: () =>
        log(`[curb] warm transfer ${transferId}: no reading after ${timing.secondReadingMs} ms; asking the model a second time`),
    }).then(
      ({ value, second }) =>
        post(() => {
          const asking = mine();
          if (asking) decided(readConsultDecision(value), asking, second);
        }),
      (error: unknown) =>
        post(() => {
          if (!mine()) return;
          log(`[curb] warm transfer ${transferId}: the model could not read the reply: ${errorText(error)}`);
          broke();
        }),
    );
  };

  /** Tell the host and the call's record how the consultation ended, and leave its room. */
  const finish = (closing: Closing) => {
    now.closing = null;
    // The caller left while the closing line played: nobody is there to put through.
    const callerGone = closing.decision === "connect" && now.ended?.reason === "caller_left";
    const decision = callerGone ? "failed" : closing.decision;
    if (closing.send) messages.send.toHost(CALL_TRANSFER_DECIDE_MESSAGE, { transferId, decision });
    trace?.consult({
      kind: "ended",
      transferId,
      decision,
      reason: callerGone ? "caller_left" : closing.reason,
      ...(now.answeredAt === null ? {} : { durationMs: Date.now() - now.answeredAt }),
    });
    closeLeg();
    if (decision === "connect")
      after(timing.connectMs, () => {
        if (now.phase === "connecting") fellThrough("connect_failed");
      });
  };
  /** The consultation is over: stop every wait, say `line` to the person when they should hear a
   * last word (they heard the question and replied), then {@link finish}. */
  const close = (closing: Closing, line?: string) => {
    for (const wait of Object.keys(waits) as Array<keyof typeof waits>) {
      cancel(waits[wait]);
      waits[wait] = null;
    }
    stopReading();
    if (line && now.leg) now.closing = { ...closing, seq: say(line) };
    else {
      now.speaking?.controller.abort();
      now.speaking = null;
      finish(closing);
    }
  };
  /** The transfer ends with `outcome`; the person's leg ends with `decision`. */
  const end = (
    outcome: Ended["outcome"],
    decision: HostDecision,
    reason: string,
    how: { send?: boolean; farewell?: string } = {},
  ) => {
    now.phase = "ended";
    now.ended = { outcome, reason };
    close({ decision, reason, send: how.send ?? true }, how.farewell);
  };
  /** After the yes: the transfer failed with the host already told to connect. */
  const fellThrough = (reason: string) => {
    now.phase = "ended";
    now.ended = { outcome: "failed", reason };
  };
  /** The model, the voice or the room failed. */
  const broke = () => {
    if (now.phase === "dialing" || now.phase === "consulting") end("failed", "failed", "error");
  };

  /** The consultation time: how long the person has to answer. It starts once the brief has
   * played, so the agent's own words never use it up. */
  const startClock = () => {
    if (now.clock === null && now.phase === "consulting") now.clock = { leftMs: consultMs, since: null, run: 0 };
  };
  /** Let the consultation time run only while the person could be answering: not while the agent
   * speaks to them, and not while the model reads what they said. Called after everything the
   * loop handles, so the time is theirs alone. */
  const syncClock = () => {
    const clock = now.clock;
    if (clock === null) return;
    const theirs = now.phase === "consulting" && now.speaking === null && now.asking === null;
    if (theirs && clock.since === null) {
      clock.since = Date.now();
      const run = ++clock.run;
      waits.consult = after(clock.leftMs, () => clockRanOut(run));
    } else if (!theirs && clock.since !== null) {
      clock.leftMs = Math.max(0, clock.leftMs - (Date.now() - clock.since));
      clock.since = null;
      cancel(waits.consult);
      waits.consult = null;
    }
  };
  /** The person's time ran out, in the stretch `run` of the clock. */
  const clockRanOut = (run: number) => {
    const clock = now.clock;
    // A stretch that ended meanwhile (the person spoke, the agent answers) is not this one.
    if (clock === null || clock.since === null || clock.run !== run) return;
    waits.consult = null;
    clock.leftMs = 0;
    clock.since = null;
    log(`[curb] warm transfer ${transferId}: the person did not answer within their ${consultMs} ms`);
    end("no_answer", "no_answer", "consult_timeout");
  };
  /** The consultation as a whole took too long, whatever is going on in it. */
  const tookTooLong = () => {
    waits.cap = null;
    if (now.phase !== "consulting") return;
    const what = now.asking ? "the model was reading a reply" : now.speaking ? "the agent was speaking" : "nobody was speaking";
    log(
      `[curb] warm transfer ${transferId}: the consultation took longer than ${consultMs + timing.capMs} ms from the pickup ` +
        `(${what}); it ends unanswered`,
    );
    end("no_answer", "no_answer", "consult_timeout");
  };

  /**
   * The room ended, or could not be joined. While the phone still rings, that is most often the
   * host ending the dial, and its result says how (no answer, busy) on a channel of its own that
   * may arrive later: it is awaited for a while before the transfer fails.
   */
  const roomEnded = (reason: "join_failed" | "error", what: string) => {
    if (now.phase === "consulting") end("failed", "failed", "error");
    if (now.phase !== "dialing" || now.roomGone) return;
    now.roomGone = reason;
    log(`[curb] warm transfer ${transferId}: ${what} while the phone still rang; waiting up to ${timing.resultWaitMs} ms for the host's result`);
    waits.roomGone = after(timing.resultWaitMs, () => {
      waits.roomGone = null;
      if (now.phase !== "dialing") return;
      log(`[curb] warm transfer ${transferId}: no result from the host within ${timing.resultWaitMs} ms`);
      end("failed", "failed", reason);
    });
  };
  const sayBrief = () => {
    cancel(waits.greeting);
    waits.greeting = null;
    now.stage = "briefing";
    say(request.brief);
  };
  const targetJoined = () => {
    if (now.phase !== "dialing") return;
    cancel(waits.dial);
    waits.dial = null;
    now.answeredAt = Date.now();
    trace?.consult({ kind: "answered", transferId, durationMs: now.answeredAt - startedAt });
    now.phase = "consulting";
    now.stage = "greeting";
    waits.cap = after(consultMs + timing.capMs, tookTooLong);
    waits.greeting = after(timing.greetingMs, () => {
      if (now.stage === "greeting" && now.phase === "consulting") sayBrief();
    });
  };
  /** One finished reply of the person. */
  const heard = (reply: string, beganAt?: number) => {
    const text = reply.trim();
    const began = beganAt ?? Date.now();
    if (!text || now.phase !== "consulting") return;
    // Words begun before the agent's line had played (or while it still plays) were not said to
    // what it asked: the person had not heard it to its end. The margin covers what the line's
    // end and their voice take to cross the phone line.
    const overlapped = now.speaking !== null || (now.lineEndedAt !== null && began < now.lineEndedAt + timing.overlapMs);
    now.overlapped = overlapped;
    turns.push({ speaker: "target", text, ...(overlapped ? { overlapped: true } : {}) });
    targetLines.push(text);
    trace?.consult({ kind: "turn", transferId, speaker: "target", text, ...(overlapped ? { overlapped: true } : {}) });
    // Their hello: the brief answers it, no decision yet.
    if (now.stage === "greeting") {
      sayBrief();
      return;
    }
    now.unheard += 1;
    now.replyAt ??= Date.now();
    // A reading of the words before these is stale: read them all again.
    if (now.asking !== null || !now.speaking) read();
  };
  const onTarget = (event: ConsultTargetEvent) => {
    if (event.type === "joined") targetJoined();
    else if (event.type === "turn") heard(event.text, event.beganAt);
    else if (event.type === "left") {
      if (now.phase === "consulting") end("declined", "decline", "target_left");
    } else {
      log(`[curb] warm transfer ${transferId}: the consultation room failed: ${event.message}`);
      roomEnded("error", "the consultation room ended");
    }
  };
  /** One line to the person finished: it played, they spoke over it, or it `failed`. */
  const said = (line: number, failed?: string) => {
    if (now.speaking?.seq === line) {
      now.speaking = null;
      now.lineEndedAt = Date.now();
    }
    if (now.closing !== null && line === now.closing.seq) {
      finish(now.closing);
      return;
    }
    if (failed) {
      log(`[curb] warm transfer ${transferId}: could not speak in the consultation room: ${failed}`);
      broke();
      return;
    }
    if (now.stage === "briefing") {
      now.stage = "listening";
      startClock();
    }
    if (now.unheard > 0 && !now.asking && now.phase === "consulting") read();
  };
  /** The model did not read a reply in time: its own delay, never the person's answer. Asked
   * again once, as after an unclear reply, but never counted as one, so two slow readings cannot
   * end as the person declining. */
  const tooSlow = () => {
    now.replyAt = null;
    if (now.phase !== "consulting") return;
    if (now.slow) end("failed", "failed", "error");
    else {
      now.slow = true;
      say(request.brief);
    }
  };
  /** The model's reading of the person's reply, or null when it decided nothing. */
  const decided = (
    reading: ConsultReading | null,
    asking: { at: number; waitedMs: number; overlapped: boolean },
    second: boolean,
  ) => {
    now.replyAt = null;
    // Whatever the words: a reply begun before the question had played is no answer to it. A no
    // or a mailbox is taken as it is. A yes is asked for again, with the short question the model
    // wrote: `again` is that question, or "" when it wrote none.
    const again = reading?.decision === "yes" && asking.overlapped ? (reading.ask ?? "") : null;
    const decision = again === null ? (reading?.decision ?? "unclear") : "unclear";
    // What the model called the reply and what it decided, for the record and the log:
    // `decision` is what the transfer takes, which is not always what the model said.
    const modelDecision = again === null ? reading?.modelDecision : "yes";
    const readMs = Date.now() - asking.at;
    log(
      `[curb] warm transfer ${transferId}: read the reply as ${decision} (reply ${reading?.reply ?? "not named"}` +
        `${reading?.greets === undefined ? "" : reading.greets ? ", greets" : ", no greeting"}` +
        `${modelDecision ? `, the model said ${modelDecision}` : ""}) in ${readMs} ms` +
        `${second ? " (the second request answered)" : ""}`,
    );
    if (now.phase !== "consulting") return;
    trace?.consult({
      kind: "decision",
      transferId,
      decision,
      attempt: now.unclear > 0 ? 2 : 1,
      readMs,
      waitedMs: asking.waitedMs,
      ...(reading?.reply ? { reply: reading.reply } : {}),
      ...(reading?.greets === undefined ? {} : { greets: reading.greets }),
      ...(modelDecision ? { modelDecision } : {}),
    });
    if (again !== null) {
      log(`[curb] warm transfer ${transferId}: the person's reply began before the agent's line had played, so it is no yes; asking again`);
      // Asked again once, never counted as unclear: the person did not fail to answer, the agent
      // could not take the answer. A second one must not end as the person declining either.
      if (now.early) end("failed", "failed", "spoken_over");
      else {
        now.early = true;
        say(again || request.brief);
      }
    } else if (decision === "yes") {
      now.phase = "connecting";
      close({ decision: "connect", reason: "confirmed", send: true }, reading?.say);
    }
    // A no ends with the model's line for it, which thanks the person and says goodbye. With a
    // goodbye of its own to write, the model has left that line empty: then the goodbye is said.
    else if (decision === "no") end("declined", "decline", "declined", { farewell: reading?.say ?? reading?.bye });
    else if (decision === "voicemail") end("no_answer", "no_answer", "voicemail");
    // Unclear: asked once more, and the second declines. The model's line for an unclear reply
    // asks again, or says what it wrongly decided (that the caller is put through), so the last
    // word is its goodbye, or nothing.
    else if (now.unclear > 0) end("declined", "decline", "unclear_twice", { farewell: reading?.bye });
    else {
      now.unclear = 1;
      // The model's line is said only where it has something to answer: a question the person
      // asked. For any other unclear reply, and for a yes that was not taken, its line cannot be
      // relied on (it has said that the caller is put through), so the agent asks its short
      // question again, or says the brief once more.
      const answers = reading?.reply === "question" && reading.modelDecision === undefined;
      say((answers ? (reading.say ?? reading.ask) : reading?.ask) ?? request.brief);
    }
  };
  /** The host's `call.transfer.result`: what became of the dial. */
  const dialResult = (result: Record<string, unknown>) => {
    const known = DIAL_RESULTS.find((outcome) => outcome === result.outcome);
    if (known === undefined)
      log(`[curb] warm transfer ${transferId}: unknown outcome ${JSON.stringify(result.outcome)}, read as failed`);
    const outcome = known ?? "failed";
    if (outcome === "failed" && typeof result.dialStatus === "string")
      log(`[curb] warm transfer ${transferId}: the dial failed (dial status ${result.dialStatus})`);
    if (settled()) return;
    if (outcome === "answered") {
      // The hand-off, which only follows `connect`: before it, it can only be a host reporting
      // that the person picked up, and nobody is with the caller.
      if (now.phase === "connecting") now.phase = "handed_off";
      else log(`[curb] warm transfer ${transferId}: the host reported "answered" before the agent asked it to connect; ignored`);
    } else if (now.phase === "connecting") fellThrough("connect_failed");
    // The host ended the person's leg itself: nothing to decide, only to record.
    else {
      const [ended, decision, reason] = DIAL_ENDS[outcome];
      end(ended, decision, reason, { send: false });
    }
  };
  function callerLeft() {
    if (now.phase === "dialing" || now.phase === "consulting") end("failed", "failed", "caller_left");
    // The host was told to connect already; the end of the caller's session ends the leg.
    else if (now.phase === "connecting") fellThrough("caller_left");
  }
  function handedOff() {
    if (now.phase === "connecting") now.phase = "handed_off";
  }

  try {
    await sayAnnouncement(audio, request.announce, "warm transfer", log);
    // From here until the outcome the caller hears hold audio, never silence.
    stopHold = host.hold();

    const asked = await askHostForTransfer(messages, CALL_TRANSFER_WARM_MESSAGE, {
      to: request.to,
      ...(request.ringTimeoutSeconds === undefined ? {} : { ringTimeoutSeconds: request.ringTimeoutSeconds }),
      ...(request.consultTimeoutSeconds === undefined ? {} : { consultTimeoutSeconds: request.consultTimeoutSeconds }),
    });
    if ("noReply" in asked) {
      const message = `the host did not accept or refuse the warm transfer: ${asked.noReply}`;
      log(`[curb] warm transfer failed (transfer_no_reply): ${message}`);
      return { outcome: "failed", code: "transfer_no_reply", message };
    }
    const { reply } = asked;
    const refusal = readRefusal(reply);
    if (refusal) {
      log(`[curb] warm transfer refused (${refusal.code}): ${refusal.message}`);
      return { outcome: "refused", ...refusal };
    }
    const id = typeof reply.transferId === "string" && reply.transferId !== "" ? reply.transferId : undefined;
    const consult = isRecord(reply.consult) ? reply.consult : {};
    if (id === undefined || typeof consult.url !== "string" || typeof consult.token !== "string") {
      // Whatever the host dialed is ended: without the room's ticket nobody can be asked.
      if (id) messages.send.toHost(CALL_TRANSFER_DECIDE_MESSAGE, { transferId: id, decision: "failed" });
      log(
        "[curb] warm transfer failed (transfer_invalid_reply): the host's reply names no transferId and consultation room, or no code",
      );
      return {
        outcome: "failed",
        code: "transfer_invalid_reply",
        message: "The host's reply to call.transfer.warm names no transferId and consult ticket, or no code.",
        ...(id ? { transferId: id } : {}),
      };
    }
    transferId = id;
    startedAt = Date.now();
    trace?.consult({ kind: "started", transferId: id });
    results.of(id, (result) => {
      now.gotResult = true;
      post(() => dialResult(result));
    });
    host.openConsult({ url: consult.url, token: consult.token }, id).then(
      (leg) => {
        // The transfer ended while the room was still being joined: nobody will use it, and
        // nothing reads the queue any more.
        if (now.over || now.legClosed) {
          void leg.close();
          return;
        }
        // Kept at once, so the end of the transfer closes it even if the loop never gets here.
        now.leg = leg;
        post(() => {
          // The consultation ended meanwhile, and closed the leg with it.
          if (now.legClosed) return;
          if (settled()) closeLeg();
          else unsubscribers.push(leg.onTarget((event) => post(() => onTarget(event))));
        });
      },
      (error: unknown) =>
        post(() => {
          log(`[curb] warm transfer ${id}: could not join the consultation room: ${errorText(error)}`);
          roomEnded("join_failed", "the consultation room could not be joined");
        }),
    );
    const ringSeconds = request.ringTimeoutSeconds ?? DEFAULT_TRANSFER_RING_TIMEOUT_SECONDS;
    waits.dial = after(ringSeconds * 1000 + TRANSFER_RESULT_MARGIN_MS, () => {
      waits.dial = null;
      if (now.phase === "dialing") end("no_answer", "no_answer", "dial_no_answer");
    });

    // Until there is an outcome and its closing line, if any, has played.
    while (!(settled() && now.closing === null)) {
      while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      queue.shift()!();
      syncClock();
    }

    const targetReply = targetLines.join(" ");
    const ended = now.ended;
    // Put through: the call is the caller's and the person's now. The agent leaves it before
    // this returns, so the model gets no turn in which it could say another word to them.
    if (!ended) await host.leave();
    return {
      outcome: ended ? ended.outcome : "answered",
      transferId: id,
      ...(targetReply ? { targetReply } : {}),
      ...(ended?.outcome === "failed" ? { message: failureMessage(ended.reason) } : {}),
    };
  } finally {
    now.over = true;
    const answered = now.phase === "handed_off";
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    stopHold();
    for (const unsubscribe of unsubscribers) unsubscribe();
    if (!now.legClosed) closeLeg();
    if (!answered) resume();
    // The host's own result may still be on its way; one nobody listens for is refused.
    if (now.gotResult || transferId === "") results.stop();
    else setTimeout(results.stop, timing.lingerMs);
  }
}

function failureMessage(reason: string): string {
  switch (reason) {
    case "join_failed":
      return "The agent could not join the consultation room.";
    case "connect_failed":
      return "The person agreed, but the host did not put them through.";
    case "spoken_over":
      return "The person spoke over the agent's question twice, so the agent could not take their answer.";
    case "caller_left":
      return "The caller hung up during the transfer.";
    case "dial_failed":
      return "The transfer call failed.";
    default:
      return "The consultation failed.";
  }
}
