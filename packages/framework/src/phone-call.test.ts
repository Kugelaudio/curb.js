import { describe, expect, it } from "vitest";
import { callingNumber, isE164, isPhoneCall, isWithheldMarker, phoneCallInfo, phoneLineNumber } from "./phone-call.js";

/**
 * Whether a call is on the phone, and the caller's number when it is a real one: the two are
 * separate, so a withheld caller is still on the phone and a placeholder is never a number.
 */

describe("phoneLineNumber", () => {
  it("accepts the numbers a phone line reports, as given", () => {
    for (const value of ["+4989555000", "4989555000", "089 555000", "+49 (89) 555-000", "+1.510.555.0100", "112"]) {
      expect(phoneLineNumber(value)).toBe(value);
    }
    expect(phoneLineNumber("  +4989555000 ")).toBe("+4989555000");
  });

  it("refuses placeholders, words and impossible lengths", () => {
    for (const value of [
      "caller-7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "anonymous",
      "unknown",
      "sip:+4989555000@example.com",
      "",
      "  ",
      "12",
      "+1234567890123456",
      undefined,
    ]) {
      expect(phoneLineNumber(value)).toBeNull();
    }
  });

  it("knows the words a phone line sends for a withheld number", () => {
    expect(isWithheldMarker("anonymous")).toBe(true);
    expect(isWithheldMarker("Anonymous")).toBe(true);
    expect(isWithheldMarker("restricted")).toBe(true);
    expect(isWithheldMarker("unknown")).toBe(false);
    expect(isWithheldMarker("caller-1")).toBe(false);
  });
});

describe("isE164", () => {
  it("takes +, a non-zero digit and at most 15 digits", () => {
    expect(isE164("+4915112345678")).toBe(true);
    expect(isE164("4915112345678")).toBe(false);
    expect(isE164("+0151")).toBe(false);
    expect(isE164("+49 151 12345678")).toBe(false);
    expect(isE164("+1234567890123456")).toBe(false);
  });
});

describe("phoneCallInfo", () => {
  const to = "+493012345678";
  const from = "+4915112345678";

  it("a real caller number: the caller's number, the agent's line, and what the carrier said", () => {
    expect(phoneCallInfo({ fromE164: from, toE164: to, fromWithheld: false, carrierVerified: true })).toEqual({
      "call.channel": "phone",
      "caller.phoneNumber": from,
      "caller.phoneNumberWithheld": false,
      "call.agentNumber": to,
      "call.carrierVerified": true,
    });
  });

  it("a withheld number: no caller number, and says it is withheld", () => {
    expect(phoneCallInfo({ toE164: to, fromWithheld: true })).toEqual({
      "call.channel": "phone",
      "caller.phoneNumberWithheld": true,
      "call.agentNumber": to,
    });
  });

  it("an unknown number: no caller number, and not withheld", () => {
    expect(phoneCallInfo({ toE164: to, fromWithheld: false })).toEqual({
      "call.channel": "phone",
      "caller.phoneNumberWithheld": false,
      "call.agentNumber": to,
    });
  });

  it("an outbound call: the person is the called party, the agent the calling one", () => {
    expect(phoneCallInfo({ fromE164: to, toE164: from, fromWithheld: false }, "outbound")).toEqual({
      "call.channel": "phone",
      "caller.phoneNumber": from,
      "caller.phoneNumberWithheld": false,
      "call.agentNumber": to,
    });
  });
});

describe("isPhoneCall and callingNumber", () => {
  it("a withheld caller is on the phone, with no number to call back", () => {
    const info = phoneCallInfo({ toE164: "+493012345678", fromWithheld: true });
    expect(isPhoneCall(info)).toBe(true);
    expect(callingNumber(info)).toBeNull();
  });

  it("an unknown number is on the phone too", () => {
    expect(isPhoneCall({ "call.channel": "phone" })).toBe(true);
    expect(callingNumber({ "call.channel": "phone" })).toBeNull();
  });

  it("info with only a caller number (a test, an older host) is a phone call", () => {
    expect(isPhoneCall({ "caller.phoneNumber": "+491701234567" })).toBe(true);
    expect(callingNumber({ "caller.phoneNumber": "+491701234567" })).toBe("+491701234567");
  });

  it("a web caller, or a placeholder in place of a number, is not", () => {
    expect(isPhoneCall({ "caller.identity": "user" })).toBe(false);
    expect(isPhoneCall({ "caller.phoneNumber": "caller-7c9e6679" })).toBe(false);
    expect(callingNumber({ "caller.phoneNumber": "caller-7c9e6679" })).toBeNull();
  });
});

describe("a call block without the called party", () => {
  it("gives no agent number inbound, and no caller number outbound", () => {
    expect(phoneCallInfo({ fromE164: "+4915112345678", fromWithheld: false })).toEqual({
      "call.channel": "phone",
      "caller.phoneNumber": "+4915112345678",
      "caller.phoneNumberWithheld": false,
    });
    expect(phoneCallInfo({ fromE164: "+493012345678", fromWithheld: false }, "outbound")).toEqual({
      "call.channel": "phone",
      "caller.phoneNumberWithheld": false,
      "call.agentNumber": "+493012345678",
    });
  });
});
