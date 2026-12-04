/**
 * What an agent knows about a phone call: whether the call is on a phone line at all, and the
 * caller's number when there is a real one. The two are separate: a caller who withheld their
 * number is still on the phone, and a transfer still works for them.
 *
 * The info keys, the same on every route (`docs/agent-guide/voice-sessions.md`). The number keys
 * have one source per route: the host's `call` block, or on the LiveKit worker route the phone
 * line (`callerInfo` in `server/voice/livekit-host/call-opening.ts`).
 * - `call.channel`: `"phone"` on a phone line; absent otherwise.
 * - `caller.phoneNumber`: the number of the person on the phone, only when it is a real number.
 * - `caller.phoneNumberWithheld`: `true` when the caller withheld their number, `false` when the
 *   number's source says it is not; absent when the route has no number source.
 * - `call.agentNumber`: the agent's own number on this call, when known.
 * - `call.carrierVerified`: whether the carrier verified the caller's number, when the host says;
 *   inbound calls only.
 *
 * No imports: blocks (agent code) and the voice host both read it.
 */

/** The parties of a phone call as a host states them (`StartCallRequest.call`). */
export type PhoneCallParties = {
  /** The calling party, E.164. Absent when withheld or unknown. */
  readonly fromE164?: string | undefined;
  /** The called party, E.164. Absent only when it could not be determined. */
  readonly toE164?: string | undefined;
  /** True when the calling party withheld its number. */
  readonly fromWithheld: boolean;
  /** Whether the carrier verified `fromE164`, when the host knows. */
  readonly carrierVerified?: boolean | undefined;
};

/** `+`, a non-zero digit, at most 15 digits in all: the shape the host protocol requires. */
export const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

/**
 * A number as a phone line reports it (LiveKit's `sip.phoneNumber`), or null when the value is
 * not a phone number. Accepted as given, trimmed: E.164 (`+4989555000`), the same without the
 * `+` (`4989555000`), national formats (`089 555000`), with spaces, dots, dashes or
 * parentheses between the digits, and 3 to 15 digits in all. Anything with a letter is refused,
 * so a placeholder identity (`caller-1f2e…`), `anonymous` or `unknown` never becomes a number.
 */
export function phoneLineNumber(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "").length;
  return digits >= 3 && digits <= 15 ? trimmed : null;
}

/** What a phone line sends for a caller who withheld their number (RFC 3323 `anonymous`, and the
 * words carriers use for it). */
export function isWithheldMarker(value: string | undefined): boolean {
  return /^(anonymous|restricted|private|withheld)$/i.test(value?.trim() ?? "");
}

/**
 * The info a host's `call` block gives the agent. On an inbound call the person on the phone is
 * the calling party and the agent's number the called one; on an outbound call the other way
 * round.
 */
export function phoneCallInfo(
  call: PhoneCallParties,
  direction: "inbound" | "outbound" = "inbound",
): Record<string, string | boolean> {
  const outbound = direction === "outbound";
  const person = outbound ? call.toE164 : call.fromE164;
  const agent = outbound ? call.fromE164 : call.toE164;
  return {
    "call.channel": "phone",
    ...(person ? { "caller.phoneNumber": person } : {}),
    // An outbound call dials a number, so the person's number cannot be withheld from the agent.
    "caller.phoneNumberWithheld": !outbound && call.fromWithheld,
    ...(agent ? { "call.agentNumber": agent } : {}),
    // It describes `fromE164`, which on an outbound call is the agent's own number.
    ...(outbound || call.carrierVerified === undefined ? {} : { "call.carrierVerified": call.carrierVerified }),
  };
}

/**
 * Whether the conversation is on a phone line: the host or the phone line said so
 * (`call.channel`), or the info carries a caller number (info a test or an older host sets).
 * True for a caller who withheld their number.
 */
export function isPhoneCall(info: Readonly<Record<string, unknown>>): boolean {
  if (info["call.channel"] === "phone") return true;
  if (info["caller.phoneNumberWithheld"] === true) return true;
  return callingNumber(info) !== null;
}

/** The number the person on the phone is calling from, when it is a real one; null when it is
 * withheld, unknown or not a phone number. */
export function callingNumber(info: Readonly<Record<string, unknown>>): string | null {
  if (info["caller.phoneNumberWithheld"] === true) return null;
  const number = info["caller.phoneNumber"];
  return typeof number === "string" ? phoneLineNumber(number) : null;
}
