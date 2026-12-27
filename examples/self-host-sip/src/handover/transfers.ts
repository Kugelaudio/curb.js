/**
 * What happens to a call the agent hands to a person, step by step, with no LiveKit in it:
 * `livekit.ts` dials and connects the audio, the tests use a stand-in.
 *
 * The person is always dialled into a line of their own and connected only once they have
 * answered. LiveKit's SIP service puts a dialled number into its room while it is still ringing,
 * and an agent takes whoever joins for the person who answered.
 */
import { randomUUID } from "node:crypto";
import { resolveTarget } from "./settings";
import type { HostMessage, JournalRecord } from "./worker-events";

export type DialOutcome = "answered" | "no_answer" | "busy" | "failed";

/** One outgoing call, in a room of its own. */
export interface Line {
  /** Resolves when the person answered or the dial ended without them. Never rejects. */
  dial(number: string, ringTimeoutSeconds: number): Promise<DialOutcome>;
  /** Connect the line's audio with the consultation room. */
  joinConsult(): Promise<void>;
  /** Connect it with the caller, and leave the consultation. False when the caller is gone. */
  joinCall(): Promise<boolean>;
  /** Resolves when the person hung up, or the line was lost. */
  readonly personLeft: Promise<void>;
  /** Resolves when the caller hung up after `joinCall`. */
  readonly callerLeft: Promise<void>;
  /** Hang up, leave every room and remove the ones made for this transfer. Never rejects. */
  close(): Promise<void>;
}

export interface Telephony {
  /** Open a line for this transfer. With `consult`, also a consultation room and its ticket. */
  openLine(transfer: { transferId: string; callRoom: string; consult: boolean }): Promise<{ line: Line; consult?: { url: string; token: string } }>;
  /** End a call whose agent has left it, so nobody stays on a silent line. Never rejects. */
  endCallWithoutAgent(callRoom: string): Promise<void>;
}

export interface TransfersOptions {
  telephony: Telephony;
  send: (sessionId: string, message: HostMessage) => Promise<boolean>;
  allowedTargets: readonly string[];
  log: (message: string) => void;
  now?: () => number;
  /** Milliseconds per second of every limit; the tests shorten it. */
  secondMs?: number;
}

/** The agent gives up on a request after this long, so an older one is not worth dialling. */
const REQUEST_LIFETIME_MS = 20_000;
/** What the agent may need on top of the person's own time: its brief, and reading the replies. */
const CONSULT_MARGIN_SECONDS = 80;
/** The agent waits 45 s for the person after `connect`; one connected later would be too late. */
const CONNECT_LIMIT_SECONDS = 20;

const DIAL_STATUS: Record<DialOutcome, string> = { answered: "ANSWER", no_answer: "NOANSWER", busy: "BUSY", failed: "FAILED" };

interface Transfer {
  id: string;
  sessionId: string;
  decided: (decision: string) => void;
  decision: Promise<string>;
  sessionEnded: () => void;
  ended: Promise<void>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const seconds = (value: unknown, fallback: number, min: number, max: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

export function createTransfers(options: TransfersOptions) {
  const { telephony, send, allowedTargets, log } = options;
  const now = options.now ?? Date.now;
  const secondMs = options.secondMs ?? 1_000;
  const active = new Map<string, Transfer>();
  const running = new Set<Promise<void>>();
  /** Requests already taken, with the time after which a repeat is too old anyway. */
  const taken = new Map<string, number>();
  /** What an earlier run was asked is not dialled again: it may have answered already. */
  const startedAt = now();

  async function limit<T>(work: Promise<T>, limitSeconds: number): Promise<T | "late"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), limitSeconds * secondMs)));
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  const reply = (sessionId: string, inReplyTo: string, name: string, payload: Record<string, unknown>) =>
    send(sessionId, { id: `handover-${randomUUID()}`, name, payload, inReplyTo });

  async function run(sessionId: string, requestId: string, warm: boolean, payload: Record<string, unknown>): Promise<void> {
    const refuse = async (code: string, message: string) => {
      log(`${sessionId}: transfer refused (${code})`);
      await reply(sessionId, requestId, "call.transfer.refused", { code, message });
    };
    const target = resolveTarget(payload.to, allowedTargets);
    if ("code" in target) return refuse(target.code, target.message);

    const id = randomUUID().slice(0, 13);
    const decision = deferred<string>();
    const ended = deferred<void>();
    const transfer: Transfer = { id, sessionId, decision: decision.promise, decided: decision.resolve, ended: ended.promise, sessionEnded: ended.resolve };
    active.set(id, transfer);
    const note = (what: string) => log(`${sessionId}: transfer ${id} ${what}`);
    const result = (outcome: DialOutcome) => {
      note(outcome);
      return send(sessionId, { id: `handover-${id}-result`, name: "call.transfer.result", payload: { transferId: id, outcome, dialStatus: DIAL_STATUS[outcome] } });
    };

    let line: Line | undefined;
    let withCaller = false;
    try {
      let opened: Awaited<ReturnType<Telephony["openLine"]>>;
      try {
        opened = await telephony.openLine({ transferId: id, callRoom: sessionId, consult: warm });
      } catch (error) {
        note(`could not open a line: ${error instanceof Error ? error.message : String(error)}`);
        return await refuse(warm ? "consult_unavailable" : "handover_unavailable", "the host could not open a line for the transfer.");
      }
      line = opened.line;

      const accepted = await reply(sessionId, requestId, "call.transfer.accepted", { transferId: id, ...(opened.consult ? { consult: opened.consult } : {}) });
      // An agent that did not hear yes has told the caller it failed: nobody must ring now.
      if (!accepted) return note("dropped: the agent did not take the answer");

      note(warm ? "dialling, to ask first" : "dialling");
      // The agent can call it off while it rings: the caller hung up, or it could not join.
      const calledOff = Promise.race([ended.promise, decision.promise]).then(() => "called off" as const);
      const dialled = await Promise.race([line.dial(target.number, seconds(payload.ringTimeoutSeconds, 30, 5, 80)), calledOff]);
      if (dialled === "called off") return note("called off while ringing");
      if (dialled !== "answered") {
        await result(dialled);
        return;
      }

      if (warm) {
        await line.joinConsult();
        note("answered: the agent is asking them");
        const asked = await limit(
          Promise.race([decision.promise, ended.promise.then(() => "failed"), line.personLeft.then(() => "hung up")]),
          seconds(payload.consultTimeoutSeconds, 45, 5, 300) + CONSULT_MARGIN_SECONDS,
        );
        if (asked !== "connect") return note(`not put through (${asked})`);
      }

      withCaller = true;
      const joined = await limit(line.joinCall(), CONNECT_LIMIT_SECONDS);
      if (joined !== true) {
        // Off the line first: the agent takes the call back when it hears `failed`.
        withCaller = false;
        await line.close();
        await result("failed");
        return;
      }
      await result("answered");
      const who = await Promise.race([line.personLeft.then(() => "the person"), line.callerLeft.then(() => "the caller")]);
      note(`over: ${who} hung up`);
    } catch (error) {
      note(`failed: ${error instanceof Error ? error.message : String(error)}`);
      await line?.close();
      await result("failed");
    } finally {
      await line?.close();
      // After a warm transfer the agent has left: a caller whose line went away is alone.
      if (withCaller) await telephony.endCallWithoutAgent(sessionId);
      active.delete(id);
    }
  }

  return {
    /** How many transfers are ringing, being asked or talking. */
    active: () => active.size,

    /** Take one record of the worker's stream. Records can come twice. */
    onRecord(record: JournalRecord): void {
      const { body } = record;
      if (record.class === "conversation" && body.kind === "curb.ended") {
        for (const transfer of active.values()) if (transfer.sessionId === record.producer) transfer.sessionEnded();
        return;
      }
      if (record.class !== "host") return;
      const payload = (body.payload ?? {}) as Record<string, unknown>;
      if (body.name === "call.transfer.decide") {
        const transfer = active.get(String(payload.transferId));
        if (transfer?.sessionId === record.producer) transfer.decided(String(payload.decision));
        return;
      }
      if (body.name !== "call.transfer" && body.name !== "call.transfer.warm") return;

      const key = `${record.producer} ${String(body.id)}`;
      const expires = record.at + REQUEST_LIFETIME_MS;
      for (const [old, until] of taken) if (until <= now()) taken.delete(old);
      if (taken.has(key) || record.at < startedAt || expires <= now()) return;
      taken.set(key, expires);
      const work = run(record.producer, String(body.id), body.name === "call.transfer.warm", payload)
        .catch((error: unknown) => log(`${record.producer}: transfer failed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => running.delete(work));
      running.add(work);
    },

    /** Resolves when no transfer is left. */
    async idle(): Promise<void> {
      while (running.size > 0) await Promise.all(running);
    },
  };
}
