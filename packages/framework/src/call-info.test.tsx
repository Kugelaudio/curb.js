import { describe, expect, it, vi } from "vitest";
import { callerInfo, callInfo } from "./call-info.js";
import {
  Agent, AgentSiteRuntime, Instruction, Text, useCall, useCaller, type CallerInfo, type CallInfo,
} from "./index.js";
import { phoneCallInfo } from "./phone-call.js";
import { createSemanticRoot } from "./reconciler.js";

describe("callerInfo", () => {
  it("reads a real number", () => {
    expect(callerInfo({ "call.channel": "phone", "caller.phoneNumber": "+4915112345678" })).toEqual({
      phoneNumber: "+4915112345678",
      phoneNumberWithheld: false,
    });
  });

  it("tells a withheld caller from an unknown one", () => {
    expect(callerInfo(phoneCallInfo({ fromWithheld: true, toE164: "+498912345" }))).toEqual({
      phoneNumber: undefined,
      phoneNumberWithheld: true,
    });
    expect(callerInfo(phoneCallInfo({ fromWithheld: false, toE164: "+498912345" }))).toEqual({
      phoneNumber: undefined,
      phoneNumberWithheld: false,
    });
  });

  it("never turns a placeholder identity into a number", () => {
    expect(callerInfo({ "caller.phoneNumber": "caller-1f2e3d" }).phoneNumber).toBeUndefined();
  });

  it("reads no caller off the phone", () => {
    expect(callerInfo({})).toEqual({ phoneNumber: undefined, phoneNumberWithheld: false });
  });
});

describe("callInfo", () => {
  it("reads an inbound phone call", () => {
    const info = phoneCallInfo({ fromE164: "+4915112345678", toE164: "+498912345", fromWithheld: false, carrierVerified: true });
    expect(callInfo(info)).toEqual({
      onPhone: true,
      direction: "inbound",
      agentNumber: "+498912345",
      carrierVerified: true,
    });
  });

  it("reads an outbound phone call, with no verification of the agent's own number", () => {
    const info = {
      ...phoneCallInfo({ fromE164: "+498912345", toE164: "+4915112345678", fromWithheld: false, carrierVerified: false }, "outbound"),
      "call.direction": "outbound",
    };
    expect(callInfo(info)).toEqual({
      onPhone: true,
      direction: "outbound",
      agentNumber: "+498912345",
      carrierVerified: undefined,
    });
  });

  it("is on the phone for a withheld caller", () => {
    expect(callInfo(phoneCallInfo({ fromWithheld: true })).onPhone).toBe(true);
  });

  it("reads a web call as inbound and off the phone", () => {
    expect(callInfo({ "call.agentNumber": "", "call.carrierVerified": "yes" })).toEqual({
      onPhone: false,
      direction: "inbound",
      agentNumber: undefined,
      carrierVerified: undefined,
    });
  });
});

describe("useCaller and useCall", () => {
  function callSite(callers: CallerInfo[], calls: CallInfo[]) {
    function CallerNumber() {
      const caller = useCaller();
      const call = useCall();
      callers.push(caller);
      calls.push(call);
      if (!call.onPhone) return null;
      if (caller.phoneNumber) return <Instruction>{`The caller is calling from ${caller.phoneNumber}.`}</Instruction>;
      if (caller.phoneNumberWithheld) return <Instruction>The caller withheld their number.</Instruction>;
      return null;
    }
    return () => (
      <Agent>
        <CallerNumber />
        <Text>Welcome.</Text>
      </Agent>
    );
  }

  it("re-render with the call's numbers as the host sets them", () => {
    const callers: CallerInfo[] = [];
    const calls: CallInfo[] = [];
    const runtime = new AgentSiteRuntime(callSite(callers, calls));
    expect(callers.at(-1)).toEqual({ phoneNumber: undefined, phoneNumberWithheld: false });
    expect(calls.at(-1)?.onPhone).toBe(false);

    const diff = runtime.updateInfo(phoneCallInfo({ fromE164: "+4915112345678", toE164: "+498912345", fromWithheld: false }));

    expect(diff.join("\n")).toContain("The caller is calling from +4915112345678.");
    expect(calls.at(-1)).toEqual({ onPhone: true, direction: "inbound", agentNumber: "+498912345", carrierVerified: undefined });
  });

  it("keep their objects while their keys are unchanged, compared by content", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const callers: CallerInfo[] = [];
    const calls: CallInfo[] = [];
    const runtime = new AgentSiteRuntime(callSite(callers, calls));
    runtime.updateInfo(phoneCallInfo({ fromWithheld: true, toE164: "+498912345" }));
    const caller = callers.at(-1);
    const call = calls.at(-1);

    expect(runtime.updateInfo({ "client.email": "max@example.com" })).toEqual([]);
    expect(callers.at(-1)).toBe(caller);
    expect(calls.at(-1)).toBe(call);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it.each([
    ["useCaller", useCaller],
    ["useCall", useCall],
  ] as const)("%s names itself when used outside an agent runtime", (name, hook) => {
    function Probe() {
      hook();
      return null;
    }
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => createSemanticRoot().render(<Probe />)).toThrow(`${name} must be used inside an agent runtime render.`);
    logged.mockRestore();
  });
});
