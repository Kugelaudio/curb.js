import { HostTimeoutError, HostUnavailableError, type AppMessages } from "../../messages.js";

/**
 * What the cold transfer (`index.tsx`) and the warm one (`warm.ts`) share: the messages of the
 * host channel and the steps both take with them. See `docs/agent-guide/host-protocol.md`,
 * "Call transfer".
 */

/** Agent to host: dial the target into the call's room. */
export const CALL_TRANSFER_MESSAGE = "call.transfer";
/** Agent to host: dial the target into a consultation room first. Answered like `call.transfer`,
 * with the consultation room's ticket in the acceptance. */
export const CALL_TRANSFER_WARM_MESSAGE = "call.transfer.warm";
/** Agent to host: what the consultation decided. */
export const CALL_TRANSFER_DECIDE_MESSAGE = "call.transfer.decide";
/** Host to agent: what became of the dial. */
export const CALL_TRANSFER_RESULT_MESSAGE = "call.transfer.result";

/** How long the platform may take to accept or refuse a transfer (one collector pass). */
export const TRANSFER_REPLY_TIMEOUT_MS = 20_000;
/** The ring time the platform uses when the request names none. */
export const DEFAULT_TRANSFER_RING_TIMEOUT_SECONDS = 30;
/** How long after the ring time ends the result may take to arrive. */
export const TRANSFER_RESULT_MARGIN_MS = 30_000;

export const PHONE_CALLS_ONLY =
  "Call transfer works on phone calls only: this session has no phone caller " +
  "(a browser session, an API session or the curb dev preview).";

/** The refusal in a host's reply, with a message a developer can act on; null when it accepted. */
export function readRefusal(reply: Record<string, unknown>): { code: string; message: string } | null {
  if (typeof reply.code !== "string") return null;
  const platformMessage = typeof reply.message === "string" ? reply.message : "";
  if (reply.code === "upgrade_required") {
    const feature = typeof reply.feature === "string" ? reply.feature : "outbound-calls";
    return {
      code: reply.code,
      message: `Call transfer needs a paid plan (plan feature ${feature}).${platformMessage ? ` ${platformMessage}` : ""}`,
    };
  }
  if (reply.code === "transfer_unsupported_session") {
    return {
      code: reply.code,
      message: platformMessage ? `${PHONE_CALLS_ONLY} ${platformMessage}` : PHONE_CALLS_ONLY,
    };
  }
  return {
    code: reply.code,
    message: platformMessage || `the host refused the transfer with ${reply.code}.`,
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Say the request's announcement to the caller, to its end, before anything is dialed. One that
 * cannot be said (no voice output, a failed playback) is logged and the transfer goes on.
 */
export async function sayAnnouncement(
  audio: { announce(text: string): Promise<void> } | undefined,
  line: string | undefined,
  what: "call transfer" | "warm transfer",
  log: (line: string) => void,
): Promise<void> {
  if (line === undefined) return;
  if (!audio) {
    log(`[curb] ${what}: this call has no voice output, so the announcement was not said`);
    return;
  }
  try {
    await audio.announce(line);
  } catch (error) {
    // KEEP-JUSTIFIED: an announcement that failed to play must not keep the caller from
    // the person they asked for. The cause is logged; the transfer goes on.
    log(`[curb] ${what}: the announcement could not be played: ${errorText(error)}`);
  }
}

/** Ask the host for a transfer: its reply, or why none came when it neither accepted nor refused
 * in time. */
export async function askHostForTransfer(
  messages: AppMessages,
  name: string,
  payload: Record<string, unknown>,
): Promise<{ reply: Record<string, unknown> } | { noReply: string }> {
  try {
    return { reply: await messages.send.askHost(name, payload, { timeoutMs: TRANSFER_REPLY_TIMEOUT_MS }) };
  } catch (error) {
    if (error instanceof HostTimeoutError || error instanceof HostUnavailableError) return { noReply: error.message };
    throw error;
  }
}

/**
 * The host's `call.transfer.result` messages. Listen BEFORE asking: the result of a quick
 * failure may arrive in the same pass as the acceptance, and a result nobody listens for is
 * refused `no_handler`. `of` hands one transfer's results to `listener`, the one that came
 * before its acceptance named it first.
 */
export function transferResults(messages: AppMessages) {
  const early = new Map<string, Record<string, unknown>>();
  let watched: { transferId: string; listener: (result: Record<string, unknown>) => void } | null = null;
  const stop = messages.subscribe("host", CALL_TRANSFER_RESULT_MESSAGE, {
    onMessage: (result) => {
      if (!isRecord(result) || typeof result.transferId !== "string") return;
      if (watched === null) early.set(result.transferId, result);
      else if (watched.transferId === result.transferId) watched.listener(result);
    },
  });
  return {
    of(transferId: string, listener: (result: Record<string, unknown>) => void) {
      watched = { transferId, listener };
      const first = early.get(transferId);
      early.clear();
      if (first) listener(first);
    },
    stop,
  };
}
