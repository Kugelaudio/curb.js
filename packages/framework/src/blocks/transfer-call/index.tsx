import { useMemo } from "react";
import { AUTHORING_DIAGNOSTIC_CODES, AgentAuthoringError } from "../../authoring.js";
import { callTraceOf, type CallTrace } from "../../call-trace.js";
import type { AgentInfo, AgentInfoStore } from "../../info-store.js";
import { useAgentInfoStore } from "../../info-context.js";
import { useAppMessages, type AppMessages } from "../../messages.js";
import { isPhoneCall } from "../../phone-call.js";
import { afterPerson, type CallPath } from "../call-path.js";
import {
  checkTransferEndedOption,
  trackTransfer,
  untrackTransfer,
  type TrackedTransfer,
  type TransferEndedOption,
} from "./ended.js";
import { ToolInputError, type ToolResult } from "../../types.js";
import {
  CALL_TRANSFER_MESSAGE,
  CALL_TRANSFER_RESULT_MESSAGE,
  DEFAULT_TRANSFER_RING_TIMEOUT_SECONDS,
  PHONE_CALLS_ONLY,
  TRANSFER_REPLY_TIMEOUT_MS,
  TRANSFER_RESULT_MARGIN_MS,
  askHostForTransfer,
  isRecord,
  readRefusal,
  sayAnnouncement,
  transferResults,
} from "./protocol.js";
import {
  DEFAULT_CONSULT_TIMEOUT_SECONDS,
  MAX_CONSULT_TIMEOUT_SECONDS,
  MIN_CONSULT_TIMEOUT_SECONDS,
  warmTransfer,
  warmTransferHostOf,
  type WarmRequest,
  type WarmTransferHost,
} from "./warm.js";

/**
 * Call transfer: put the caller of a hosted phone call through to another number.
 *
 *   const transfer = useTransferCall();
 *   const { outcome } = await transfer({ to: "+493012345678" });
 *
 * Over the host channel: `call.transfer` asks the host to dial the target into the call's
 * room; the reply is `call.transfer.accepted` ({ transferId }) or `call.transfer.refused`
 * ({ code, message, feature? }); `call.transfer.result` ({ transferId, outcome, dialStatus })
 * follows once the target answered, did not, or the dial failed. Once the target is in the
 * room the voice host hands the call off (the agent stops listening and speaking) and takes
 * it back when the target leaves while the caller stays (`livekit-host/transfer-handoff.ts`),
 * or does what the request's `onEnded` decides instead (`ended.ts`).
 *
 * What the caller hears meanwhile comes from the voice host ({@link TransferAudio}, attached
 * per call by `livekit-host/host.ts`): the request's `announce`, played to its end before
 * anything is dialed, then a ringback tone until the outcome is known.
 *
 * With `warm`, the person at the number is asked first, in a consultation room the caller
 * cannot hear, and the caller is put through only on their yes (`warm.ts`).
 *
 * Browser-safe: no Node imports, because `src/index.ts` exports the hook and the tool.
 */

export { CALL_TRANSFER_MESSAGE, CALL_TRANSFER_RESULT_MESSAGE, DEFAULT_TRANSFER_RING_TIMEOUT_SECONDS, TRANSFER_REPLY_TIMEOUT_MS };
const MIN_RING_TIMEOUT_SECONDS = 10;
const MAX_RING_TIMEOUT_SECONDS = 60;

/** What `transfer` is asked to do. */
export interface TransferCallRequest {
  /** The number to put the caller through to, international format: "+493012345678". */
  to: string;
  /** How long the target's phone rings before the transfer counts as not answered:
   * a whole number of seconds from 10 to 60. Default 30. */
  ringTimeoutSeconds?: number;
  /** One sentence said to the caller before anything is dialed, e.g. "One moment, I am
   * connecting you to our sales team." It cannot be interrupted, and the dial starts once it
   * finished playing. Default: no announcement. */
  announce?: string;
  /** What happens when the person the caller was put through to hangs up while the caller
   * stays: `{ action: "end_call", goodbye? }`, `{ action: "continue", instruction? }`, or a
   * function returning one. Default: the agent takes the call back. */
  onEnded?: TransferEndedOption;
  /**
   * Ask the person at the number first. The caller hears the announcement, then hold audio;
   * the agent calls the number, says `brief` and listens. Their yes, in any words, puts the
   * caller through. A no, an unclear answer after one more question, a mailbox, or no answer
   * within `consultTimeoutSeconds` (10 to 120, default 45, from the end of the brief) ends their call,
   * and the agent is back with the caller with the outcome. That time is the person's: it stands
   * still while the agent speaks to them or reads a reply. Default: no consultation.
   */
  warm?: { brief: string; consultTimeoutSeconds?: number };
}

/**
 * What the voice host of a live call lends a transfer, so the caller is never left in
 * silence. Attached per call with {@link attachTransferAudio}; absent on a call without a
 * voice host.
 */
export interface TransferAudio {
  /** Say `text` to the caller, not interruptible. Resolves once it finished playing. */
  announce(text: string): Promise<void>;
  /** Start the ringback tone. Returns its stop. */
  ringback(): () => void;
}

/** Keyed by the runtime's info store, whose identity is the runtime's. */
const transferAudioByRuntime = new WeakMap<AgentInfoStore, TransferAudio>();

/** Attach (or detach, with `null`) the voice host's {@link TransferAudio} to the runtime that
 * owns `info`. The voice host calls it when a call starts, after a rewind, and at call end. */
export function attachTransferAudio(info: AgentInfoStore, audio: TransferAudio | null): void {
  if (audio) transferAudioByRuntime.set(info, audio);
  else transferAudioByRuntime.delete(info);
}

/**
 * What became of a transfer. `answered`: the target picked up and the call is handed off.
 * `no_answer`, `busy`, `failed`: the caller is still with the agent. `declined`: a warm
 * transfer's person said no, or twice nothing clear. `refused`: nothing was dialed; `code` says
 * why (`upgrade_required`, `transfer_unsupported_session`, `transfer_unsupported_number`,
 * `transfer_in_progress`, `callback_phone_invalid`, `callback_destination_blocked`, and for a
 * warm transfer `warm_transfer_unsupported` or `consult_unavailable`). A failed transfer with
 * code `transfer_no_reply` got no reply or no result from the host in time.
 */
export interface TransferOutcome {
  outcome: "answered" | "declined" | "no_answer" | "busy" | "failed" | "refused";
  code?: string;
  message?: string;
  transferId?: string;
  /** A warm transfer's consultation: what the person at the number said, as heard. */
  targetReply?: string;
}

/** `useTransferCall()`. Never rejects for an outcome; throws `TypeError` for a bad request. */
export type TransferCall = (request: TransferCallRequest) => Promise<TransferOutcome>;

const DIAL_OUTCOMES = ["answered", "no_answer", "busy", "failed"] as const;

const WARM_UNSUPPORTED =
  "A warm transfer needs a voice call on a host that can join the agent to a consultation room; " +
  "this call has none. Transfer without warm, or run the call on such a host.";

/** What `transferCall` needs from its runtime. */
export interface TransferDeps {
  messages: AppMessages;
  info: () => AgentInfo;
  /** The call's audio, read when the transfer starts. */
  audio?: () => TransferAudio | undefined;
  /** The call's trace, read when the transfer starts: the transfer is a span in it. */
  trace?: () => CallTrace | undefined;
  error?: (line: string) => void;
  /** The voice host's side of a warm transfer, read when one starts. */
  warm?: () => WarmTransferHost | undefined;
  /** Where an accepted transfer is tracked until it ends unanswered, so the voice host applies
   * the request's `onEnded` once its target leaves (`ended.ts`). */
  tracking?: {
    track: (transfer: TrackedTransfer) => void;
    untrack: (transferId: string) => void;
  };
}

/** One transfer, start to outcome. `useTransferCall` binds it to the rendering runtime. */
export async function transferCall(deps: TransferDeps, request: TransferCallRequest): Promise<TransferOutcome> {
  // A span from the request on. An answered transfer stays open until the agent has the call
  // back or the call ends, which the voice host reports (`call-trace.ts`).
  const warm = isRecord(request) && request.warm !== undefined;
  const to = typeof request?.to === "string" ? request.to.trim() : "";
  const callTrace = deps.trace?.();
  const span = warm ? callTrace?.transfer(to, { warm: true }) : callTrace?.transfer(to);
  try {
    const outcome = warm ? await askFirst(deps, request) : await dialTransfer(deps, request);
    span?.outcome(outcome.outcome);
    return outcome;
  } catch (error) {
    span?.outcome("failed");
    throw error;
  }
}

/** A warm transfer: the request checked, then `warm.ts`. */
async function askFirst(deps: TransferDeps, request: TransferCallRequest): Promise<TransferOutcome> {
  const payload = transferPayload(request);
  const warm = warmOptions(request);
  const announcement = announceLine(request);
  const logError = deps.error ?? ((line: string) => console.error(line));
  const refused = (code: string, message: string): TransferOutcome => {
    logError(`[curb] call transfer refused (${code}): ${message}`);
    return { outcome: "refused", code, message };
  };
  // A phone call, whether or not the caller's number is known: a withheld caller can be put through.
  if (!deps.messages.hostConnected || !isPhoneCall(deps.info())) {
    return refused("transfer_unsupported_session", PHONE_CALLS_ONLY);
  }
  const host = deps.warm?.();
  if (!host) return refused("warm_transfer_unsupported", WARM_UNSUPPORTED);
  // Once the person is put through, the agent leaves the call, so nobody is there to take it
  // back when they hang up: `onEnded` has nothing to decide.
  if (request.onEnded !== undefined) {
    logError("[curb] onEnded is not used by a warm transfer: the agent leaves the call once the person is put through.");
  }
  const warmRequest: WarmRequest = {
    ...payload,
    ...warm,
    ...(announcement === undefined ? {} : { announce: announcement }),
  };
  return warmTransfer(
    { messages: deps.messages, host, audio: deps.audio?.(), trace: deps.trace?.(), log: logError },
    warmRequest,
  );
}

async function dialTransfer(deps: TransferDeps, request: TransferCallRequest): Promise<TransferOutcome> {
  const payload = transferPayload(request);
  const announcement = announceLine(request);
  const logError = deps.error ?? ((line: string) => console.error(line));
  const refused = (code: string, message: string): TransferOutcome => {
    logError(`[curb] call transfer refused (${code}): ${message}`);
    return { outcome: "refused", code, message };
  };
  const noReply = (message: string, transferId?: string): TransferOutcome => {
    logError(`[curb] call transfer failed (transfer_no_reply): ${message}`);
    return { outcome: "failed", code: "transfer_no_reply", message, ...(transferId ? { transferId } : {}) };
  };

  // A phone call, whether or not the caller's number is known: a withheld caller can be put through.
  if (!deps.messages.hostConnected || !isPhoneCall(deps.info())) {
    return refused("transfer_unsupported_session", PHONE_CALLS_ONLY);
  }

  // Listening before asking, for the result of a quick failure.
  const results = transferResults(deps.messages);
  const audio = deps.audio?.();
  let stopRingback = () => {};
  // Tracked from the acceptance on: the target may join, and leave, before its answered
  // result arrives. Untracked on every other ending.
  let tracked: string | null = null;
  let answered = false;
  try {
    await sayAnnouncement(audio, announcement, "call transfer", logError);
    // From here until the outcome the caller hears a ringback, never silence.
    if (audio) stopRingback = audio.ringback();
    const asked = await askHostForTransfer(deps.messages, CALL_TRANSFER_MESSAGE, payload);
    if ("noReply" in asked) return noReply(`the host did not accept or refuse the transfer: ${asked.noReply}`);
    const { reply } = asked;

    const refusal = readRefusal(reply);
    if (refusal) return refused(refusal.code, refusal.message);
    if (typeof reply.transferId !== "string" || reply.transferId === "") {
      logError(`[curb] call transfer failed (transfer_invalid_reply): the host's reply names no transferId or code`);
      return {
        outcome: "failed",
        code: "transfer_invalid_reply",
        message: "The host's reply to call.transfer names no transferId or code.",
      };
    }

    const transferId = reply.transferId;
    deps.tracking?.track({ to: payload.to, transferId, onEnded: request.onEnded });
    tracked = transferId;
    const ringSeconds = request.ringTimeoutSeconds ?? DEFAULT_TRANSFER_RING_TIMEOUT_SECONDS;
    const waitMs = ringSeconds * 1000 + TRANSFER_RESULT_MARGIN_MS;
    const result = await new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), waitMs);
      results.of(transferId, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
    if (result === null) {
      return noReply(`no ${CALL_TRANSFER_RESULT_MESSAGE} for transfer ${transferId} within ${waitMs} ms`, transferId);
    }
    const outcome = DIAL_OUTCOMES.find((known) => known === result.outcome);
    const dialStatus = typeof result.dialStatus === "string" ? result.dialStatus : undefined;
    if (outcome === undefined) {
      logError(`[curb] call transfer ${transferId}: unknown outcome ${JSON.stringify(result.outcome)}, read as failed`);
      return { outcome: "failed", transferId, message: `Unknown transfer outcome ${JSON.stringify(result.outcome)}.` };
    }
    answered = outcome === "answered";
    return {
      outcome,
      transferId,
      ...(outcome === "failed" && dialStatus ? { message: `The transfer call failed (dial status ${dialStatus}).` } : {}),
    };
  } finally {
    stopRingback();
    results.stop();
    if (tracked !== null && !answered) deps.tracking?.untrack(tracked);
  }
}

/** The request's announcement, trimmed; undefined when it has none. TypeError for a blank one. */
function announceLine(request: TransferCallRequest): string | undefined {
  if (request.announce === undefined) return undefined;
  const line = typeof request.announce === "string" ? request.announce.trim() : "";
  if (!line) {
    throw new TypeError(
      `transfer() needs "announce", when given, as the sentence said to the caller before dialing, for example "One moment, I am connecting you to our sales team."; got ${JSON.stringify(request.announce)}.`,
    );
  }
  return line;
}

/** The announcement a `transfer_call` input carries, trimmed; undefined when it has none. */
export function transferAnnouncement(input: Record<string, unknown>): string | undefined {
  const line = typeof input.announce === "string" ? input.announce.trim() : "";
  return line || undefined;
}

/** The request's `warm`, checked: the brief trimmed. TypeError for a bad one. */
function warmOptions(request: TransferCallRequest): { brief: string; consultTimeoutSeconds?: number } {
  const warm: unknown = request.warm;
  const brief = isRecord(warm) && typeof warm.brief === "string" ? warm.brief.trim() : "";
  if (!brief) {
    throw new TypeError(
      'transfer() needs warm.brief as what the agent tells the person at the number before they take the call, for example ' +
        '"Hello, this is the booking assistant. I have Ms. Example on the line about a damaged parcel. Can you take the call now?"; ' +
        `got ${JSON.stringify(warm)}.`,
    );
  }
  const timeout = isRecord(warm) ? warm.consultTimeoutSeconds : undefined;
  if (
    timeout !== undefined &&
    (typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < MIN_CONSULT_TIMEOUT_SECONDS ||
      timeout > MAX_CONSULT_TIMEOUT_SECONDS)
  ) {
    throw new TypeError(
      `transfer() needs warm.consultTimeoutSeconds as a whole number from ${MIN_CONSULT_TIMEOUT_SECONDS} to ${MAX_CONSULT_TIMEOUT_SECONDS}; got ${JSON.stringify(timeout)}.`,
    );
  }
  return { brief, ...(timeout === undefined ? {} : { consultTimeoutSeconds: timeout }) };
}

/** Whether `value` reads as a phone number: digits with an optional leading +, spaces and
 * the usual separators. */
export function isPhoneNumber(value: string): boolean {
  return /^\+?[\d\s()./-]+$/.test(value) && /\d/.test(value);
}

/** The `call.transfer` payload, or a TypeError naming what is wrong with the request. */
export function transferPayload(request: TransferCallRequest): { to: string; ringTimeoutSeconds?: number } {
  if (!isRecord(request)) {
    throw new TypeError(
      'transfer() takes { to, ringTimeoutSeconds?, announce?, onEnded?, warm? }, for example transfer({ to: "+493012345678" }).',
    );
  }
  const to = typeof request.to === "string" ? request.to.trim() : "";
  if (!isPhoneNumber(to)) {
    throw new TypeError(
      `transfer() needs "to" as a phone number in international format, for example "+493012345678"; got ${JSON.stringify(request.to)}.`,
    );
  }
  const ring = request.ringTimeoutSeconds;
  if (
    ring !== undefined &&
    (!Number.isInteger(ring) || ring < MIN_RING_TIMEOUT_SECONDS || ring > MAX_RING_TIMEOUT_SECONDS)
  ) {
    throw new TypeError(
      `transfer() needs ringTimeoutSeconds as a whole number from ${MIN_RING_TIMEOUT_SECONDS} to ${MAX_RING_TIMEOUT_SECONDS}; got ${JSON.stringify(ring)}.`,
    );
  }
  checkTransferEndedOption(request.onEnded);
  return { to, ...(ring === undefined ? {} : { ringTimeoutSeconds: ring }) };
}

/**
 * Transfer the live phone call to another number. Stable across renders; safe in tool
 * handlers. See {@link TransferOutcome} for what it resolves with.
 *
 * ```tsx
 * const transfer = useTransferCall();
 * const { outcome } = await transfer({
 *   to: "+493012345678",
 *   ringTimeoutSeconds: 25,
 *   announce: "One moment, I am connecting you to our sales team.",
 * });
 * ```
 */
export function useTransferCall(): TransferCall {
  const messages = useAppMessages("useTransferCall");
  const info = useAgentInfoStore();
  if (info === null) throw new Error("useTransferCall must be used inside an agent runtime render.");
  return useMemo(
    () => (request: TransferCallRequest) =>
      transferCall(
        {
          messages,
          info: info.snapshot,
          audio: () => transferAudioByRuntime.get(info),
          trace: () => callTraceOf(info),
          warm: () => warmTransferHostOf(info),
          tracking: {
            track: (transfer) => trackTransfer(info, transfer),
            untrack: (transferId) => untrackTransfer(info, transferId),
          },
        },
        request,
      ),
    [messages, info],
  );
}

/** What the model reads after a transfer, so it can tell the caller in plain words. `warm`: the
 * transfer asked the person first, so once they are put through the agent has left the call and
 * no turn reads this: it is the record's account of what happened. */
export function transferToolResult(outcome: TransferOutcome, warm = false): ToolResult {
  const said = outcome.targetReply ? ` They said: "${outcome.targetReply}".` : "";
  // After a consultation the caller waited on hold for someone who could not take the call.
  const stayWithCaller =
    outcome.targetReply !== undefined || outcome.outcome === "declined"
      ? " The caller is back on the line with you: tell them, and offer a callback or another way to help."
      : " The caller is still on the line with you: tell them, and offer another way to help.";
  switch (outcome.outcome) {
    case "answered":
      return {
        ok: true,
        message:
          "The call was put through: the person at the transfer number answered and is now talking with the caller. " +
          (warm
            ? "You have left the call: it is theirs now, and you say nothing more."
            : "You are handed off: say nothing more and call skip_turn. If they leave while the caller stays, you will be told."),
      };
    case "declined":
      // They said no: a caller's "yes" or "hello" to the callback offer is no request to ask them again.
      return {
        ok: true,
        message:
          `The person at the transfer number cannot take the call now.${said}${stayWithCaller}` +
          " Do not transfer to them again in this call unless the caller asks you to try once more.",
      };
    case "no_answer":
      return {
        ok: true,
        message: outcome.targetReply
          ? `Nobody at the transfer number gave an answer in time.${said}${stayWithCaller}`
          : `Nobody answered at the transfer number.${stayWithCaller}`,
      };
    case "busy":
      return { ok: true, message: `The line at the transfer number was busy.${stayWithCaller}` };
    case "failed":
      return { ok: false, message: `The transfer call could not be connected.${said}${stayWithCaller}` };
    case "refused": {
      const why =
        outcome.code === "transfer_unsupported_session"
          ? "Calls can only be transferred on a phone call, and this is not one."
          : outcome.code === "warm_transfer_unsupported" || outcome.code === "consult_unavailable"
            ? "Asking the person at the transfer number first is not available on this call."
            : outcome.code === "transfer_in_progress"
              ? "Another transfer of this call is already under way."
              : outcome.code === "upgrade_required"
                ? "Transferring calls is not available on this agent's plan."
                : "The transfer was refused.";
      return { ok: false, message: `${why} Nobody was called.${stayWithCaller}` };
    }
  }
}

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "agent-block-transfer-call": { path: CallPath; children?: import("react").ReactNode };
    }
  }
}

/** `<TransferCallTool>`: a ready tool the model calls to put the caller through to `to`. */
export interface TransferCallToolProps {
  /** The number the caller is put through to, international format: "+493012345678". */
  to: string;
  /** The tool's name. Default "transfer_call". */
  name?: string;
  /** When the model should call it. The default says what it does and how long it waits. */
  description?: string;
  /** How long the target's phone rings, 10 to 60 seconds. Default 30. */
  ringTimeoutSeconds?: number;
  /** What happens when the person hangs up while the caller stays; see
   * {@link TransferCallRequest.onEnded}. Default: the agent takes the call back. */
  onEnded?: TransferEndedOption;
  /** Ask the person at the number first: the tool then also takes a `brief` the model writes,
   * said to them before they take the call. `{ consultTimeoutSeconds }` (10 to 120, default 45)
   * is their time to answer once the brief has played, not counting what the agent takes to speak
   * or to read a reply.
   * Default: no consultation. */
  warm?: boolean | { consultTimeoutSeconds?: number };
}

const BRIEF_DESCRIPTION =
  "What the tool says to the person at the transfer number before they take the call, in their language: who is " +
  "calling, what about, and what was already done, ending with whether they can take the call now. For example " +
  '"Hello, this is the booking assistant. I have Ms. Example on the line about a damaged parcel; the order number is ' +
  'checked. Can you take the call now?" Pass it here and do not say it yourself: the caller does not hear it.';

/**
 * A ready tool that transfers the phone call to `to` and tells the model what happened
 * (answered, nobody answered, busy, failed, refused), so it can tell the caller.
 *
 * ```tsx
 * <TransferCallTool to="+493012345678" description="Put the caller through to the claims team when they ask for a person." />
 * <TransferCallTool to="+493012345678" onEnded={{ action: "end_call", goodbye: "Thank you for calling. Goodbye!" }} />
 * <TransferCallTool to="+493012345678" warm />
 * ```
 */
export function TransferCallTool({ to, name, description, ringTimeoutSeconds, onEnded, warm }: TransferCallToolProps) {
  const transfer = useTransferCall();
  const request: TransferCallRequest = {
    to,
    ...(ringTimeoutSeconds === undefined ? {} : { ringTimeoutSeconds }),
    ...(onEnded === undefined ? {} : { onEnded }),
  };
  const asksFirst = warm === true || isRecord(warm);
  const consultTimeoutSeconds = isRecord(warm) ? warm.consultTimeoutSeconds : undefined;
  try {
    transferPayload(request);
    if (warm !== undefined && typeof warm !== "boolean" && !isRecord(warm)) {
      throw new TypeError(`warm takes true or { consultTimeoutSeconds }; got ${JSON.stringify(warm)}.`);
    }
    // The brief comes from the model at call time; the timeout is the author's, checked now.
    if (asksFirst) warmOptions({ to, warm: { brief: "-", ...(consultTimeoutSeconds === undefined ? {} : { consultTimeoutSeconds }) } });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    // A wrong prop is the author's to fix, before the model can ever call the tool.
    throw new AgentAuthoringError({
      code: AUTHORING_DIAGNOSTIC_CODES.invalidProp,
      severity: "error",
      message: error.message,
      location: { component: "TransferCallTool" },
      fix:
        'Pass to="+493012345678" (international format) and, if at all, ringTimeoutSeconds from 10 to 60 and ' +
        'onEnded={{ action: "end_call", goodbye: "Goodbye!" }} or { action: "continue", instruction }, and warm or ' +
        "warm={{ consultTimeoutSeconds }} from 10 to 120.",
    });
  }
  const ring = ringTimeoutSeconds ?? DEFAULT_TRANSFER_RING_TIMEOUT_SECONDS;
  const toolName = name ?? "transfer_call";
  const path: CallPath = {
    title: "Transfer call",
    note: name ?? "A direct line to one number",
    tool: toolName,
    tools: [toolName],
    startsWhen: [description ?? "The caller wants to speak to a person"],
    ring: asksFirst
      ? {
          title: `Asks ${to} first`,
          note:
            `The caller waits on hold. It rings up to ${ring} seconds, then the person has ` +
            `${consultTimeoutSeconds ?? DEFAULT_CONSULT_TIMEOUT_SECONDS} seconds to answer.`,
        }
      : { title: `Rings ${to}`, note: `Up to ${ring} seconds, at any time` },
    taken: {
      when: asksFirst ? "They say yes" : "Someone answers",
      title: "The caller is put through",
      note: afterPerson(onEnded),
    },
    notTaken: {
      when: asksFirst ? "No, or no reply" : "No answer",
      title: "The agent is back",
      note: "It tells the caller what happened.",
    },
  };
  // The JSON Schema is written out, as end_call's is, so a missing or blank announcement gets
  // a refusal that says what to send instead of a generic missing-field line.
  return (
    <agent-block-transfer-call path={path}>
      <agent-tool
        name={toolName}
        description={
          description ??
          (asksFirst
            ? "Put the caller through to a person, asking them first. The tool says your announcement to the caller, " +
              `who then hears hold audio while it calls the transfer number (it rings up to ${ring} seconds) and says ` +
              "your brief to the person. If they agree, they take over the call and you stop speaking; if not, you are " +
              "back with the caller and told what happened. Call it only when the caller wants to speak to a person."
            : "Put the caller through to a person. The tool says your announcement to the caller, who then hears a " +
              `ringback while the transfer number rings (up to ${ring} seconds); when someone answers they take over ` +
              "the call and you stop speaking. Call it only when the caller wants to speak to a person.")
        }
        inputSchema={{
          type: "object",
          properties: {
            announce: {
              type: "string",
              description:
                "The one sentence the tool says to the caller before connecting them, in their language, " +
                'for example "One moment, I am connecting you to our sales team." Pass it here and do not say it ' +
                "yourself: the caller hears it in full before the dial starts.",
            },
            ...(asksFirst ? { brief: { type: "string", description: BRIEF_DESCRIPTION } } : {}),
          },
          required: asksFirst ? ["announce", "brief"] : ["announce"],
          additionalProperties: false,
        }}
        onCall={async (input) => {
          const announce = transferAnnouncement(input);
          if (!announce) {
            throw new ToolInputError(
              `${toolName} needs announce: the one sentence the tool says to the caller before connecting them, in their language, ` +
                `for example "One moment, I am connecting you to our sales team." Nobody was called; call ${toolName} again with it.`,
            );
          }
          if (!asksFirst) return transferToolResult(await transfer({ ...request, announce }));
          const brief = typeof input.brief === "string" ? input.brief.trim() : "";
          if (!brief) {
            throw new ToolInputError(
              `${toolName} needs brief: ${BRIEF_DESCRIPTION} Nobody was called; call ${toolName} again with it.`,
            );
          }
          return transferToolResult(
            await transfer({
              ...request,
              announce,
              warm: { brief, ...(consultTimeoutSeconds === undefined ? {} : { consultTimeoutSeconds }) },
            }),
            true,
          );
        }}
      />
    </agent-block-transfer-call>
  );
}
