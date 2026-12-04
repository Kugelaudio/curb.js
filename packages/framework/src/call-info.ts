/**
 * The caller and the call as typed objects, read from the session info keys documented in
 * `phone-call.ts` (`useCaller`, `useCall`). Pure: the hooks select with these, and a block or
 * a test can call them on an info snapshot.
 */
import { callingNumber, isPhoneCall } from "./phone-call.js";

/** Who is on the other end of the call (`useCaller`). */
export type CallerInfo = {
  /** The number the person on the phone is calling from, only when it is a real one: undefined
   * when they withheld it, when it is unknown, or when the call is not on a phone line. */
  readonly phoneNumber: string | undefined;
  /** True when the caller withheld their number. The call is still a phone call. */
  readonly phoneNumberWithheld: boolean;
};

/** The call itself (`useCall`). */
export type CallInfo = {
  /** True on a phone line, including a caller who withheld their number. */
  readonly onPhone: boolean;
  /** Who placed the call: `"outbound"` when the agent called out, `"inbound"` otherwise. */
  readonly direction: "inbound" | "outbound";
  /** The agent's own number on this call (the number that rang, or the one it called from),
   * when the host knows it. */
  readonly agentNumber: string | undefined;
  /** Whether the carrier verified the caller's number, on an inbound phone call whose host says;
   * undefined otherwise. Never grant access on an unverified number. */
  readonly carrierVerified: boolean | undefined;
};

export function callerInfo(info: Readonly<Record<string, unknown>>): CallerInfo {
  return {
    phoneNumber: callingNumber(info) ?? undefined,
    phoneNumberWithheld: info["caller.phoneNumberWithheld"] === true,
  };
}

export function callInfo(info: Readonly<Record<string, unknown>>): CallInfo {
  const agentNumber = info["call.agentNumber"];
  const carrierVerified = info["call.carrierVerified"];
  return {
    onPhone: isPhoneCall(info),
    direction: info["call.direction"] === "outbound" ? "outbound" : "inbound",
    agentNumber: typeof agentNumber === "string" && agentNumber !== "" ? agentNumber : undefined,
    carrierVerified: typeof carrierVerified === "boolean" ? carrierVerified : undefined,
  };
}
