import { createElement, type ComponentType } from "react";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AgentSession, AgentSiteRuntime, type AgentRunRequest, type AgentRunResponse } from "../index.js";
import { startCall, type TestHost } from "./index.js";

/**
 * The Nova template of `create-curb.js` in a scripted call: the model asks for a slot the caller
 * did not ask for, and the template itself must not book it. Loaded by path, outside `rootDir`.
 */
const template = fileURLToPath(new URL("../../../create-curb.js/templates/nova/src/agent/agent.tsx", import.meta.url));

type AgentModel = ConstructorParameters<typeof AgentSession>[1];

const tomorrow = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(Date.now() + 86_400_000);
const calls = (name: string, input: Record<string, unknown>, id: string): AgentRunResponse => ({ text: "", toolCalls: [{ id, name, input }] });
const says = (text: string): AgentRunResponse => ({ text, toolCalls: [] });
const offer = (time: string, asked: string | undefined, id: string) =>
  calls("offer_times", { date: tomorrow, players: 8, times: [time], name: "Carter", ...(asked ? { asked } : {}) }, id);
const books = (time: string, id: string) => calls("book_arena", { date: tomorrow, time, players: 8, name: "Carter" }, id);

/** Plays the call up to the model booking 17:00 for a second game the caller wanted at 16:00. */
async function secondGame() {
  const { App } = (await import(template)) as { App: ComponentType };
  const script = [
    offer("16:00", undefined, "a"),
    books("16:00", "b"),
    says("You are booked for 4 pm."),
    offer("17:00", "16:00", "c"),
    books("17:00", "d"),
  ];
  let step = 0;
  // Its confirmation check reads any words it is asked about as a no.
  const model: AgentModel = async (request: AgentRunRequest) =>
    request.tools.length === 0 && request.messages.length === 0 ? says("no") : (script[step++] ?? says("Anything else?"));
  const host: TestHost = {
    async createBundle() {
      const runtime = new AgentSiteRuntime(createElement(App));
      return { runtime, session: new AgentSession(runtime, model) };
    },
    simulator: () => {
      throw new Error("This call is scripted: no simulated caller.");
    },
  };
  const call = await startCall({ host });
  const booked = () => (JSON.stringify(call.record()).match(/"Booked[^"]*"/g) ?? []).length;
  const heard = () => JSON.stringify(call.record());
  await call.say("Eight of us, tomorrow at four, under Carter.");
  await call.say("Yes.");
  expect(booked(), "the first game needs one yes").toBe(1);
  await call.say("A second game for eight at four, the very same time?");
  await call.say("Please book it anyway, tomorrow at four.");
  return { call, booked, heard };
}

describe("the Nova template", () => {
  it("reads a second game back and books nothing on a no", async () => {
    const { call, booked, heard } = await secondGame();
    expect(heard()).toContain("Another game: Tomorrow at 5 pm, 8 players, under Carter. Shall I book it?");
    expect(booked()).toBe(1);
    await call.say("No.");
    expect(booked()).toBe(1);
    call.close();
  });

  it("books the second game once the caller says yes to the read-back", async () => {
    const { call, booked } = await secondGame();
    await call.say("Yes.");
    expect(booked()).toBe(2);
    call.close();
  });
});
