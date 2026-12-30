import type { ComponentType } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "./agent-session.js";
import { AgentSiteRuntime } from "./index.js";
import type { AgentRunResponse } from "./llm/types.js";
import { scripted } from "./test-fixtures/booking.js";

/** The Nova starter's booking tools confirm in words of their own, with no second model request. */

const NOVA = "../../create-curb.js/templates/nova/src/agent/agent.tsx";
let App: ComponentType;

beforeAll(async () => {
  // By a path in a constant: a literal import would put the template under this package's `rootDir`.
  ({ App } = await vi.importActual<{ App: ComponentType }>(NOVA));
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2031-03-04T09:00:00Z") });
});

const DATE = "2031-03-05";
const call = (name: string, input: Record<string, unknown>) => ({ id: name, name, input });
const offer = call("offer_times", { date: DATE, players: 8, times: ["19:00"] });
const book = (extras: { birthday?: boolean; cake?: string; time?: string; name?: string; players?: number } = {}) =>
  call("book_arena", { date: DATE, time: "19:00", players: 8, name: "Ben", birthday: false, ...extras });
const cake = (flavour: string) => call("order_cake", { booking: "N-1", cake: flavour });
const step = (...toolCalls: AgentRunResponse["toolCalls"]): AgentRunResponse => ({ text: "", toolCalls });
const BOOKED = "Tomorrow at 7 pm, 8 players, under Ben: you're booked";
const CAKE = `${BOOKED}, and your cake is ordered. Flavour:`;

/** Nova after it offered 7 pm, with the model's steps for the caller's yes. */
async function afterTheOffer(...steps: AgentRunResponse[]) {
  const { llm, requests } = scripted([step(offer), ...steps]);
  const session = new AgentSession(new AgentSiteRuntime(<App />), llm);
  await session.runTurn("Eight of us tomorrow at seven.");
  const before = requests.length;
  return { session, asked: () => requests.length - before };
}

const results = (session: AgentSession) =>
  session.messages.flatMap((message) => (message.role === "tool" ? [message.result.ok] : []));

describe("Nova's confirmations", () => {
  it("says a booking itself, after one model request", async () => {
    const { session, asked } = await afterTheOffer(step(book()));

    expect(await session.runTurn("Yes, under Ben.")).toBe(`${BOOKED}.`);
    expect(asked()).toBe(1);
  });

  it.each([
    ["it is someone's birthday", book({ birthday: true })],
    ["the caller named a cake but no flavour", book({ cake: "a birthday cake" })],
  ])("asks for the cake's flavour when %s", async (_why, booking) => {
    const { session, asked } = await afterTheOffer(step(booking));

    expect(await session.runTurn("Yes, under Ben.")).toBe(`${BOOKED}. Would you like a birthday cake, and which flavour?`);
    expect(asked()).toBe(1);
  });

  it("says a cake order with its booking, after one model request", async () => {
    const { session, asked } = await afterTheOffer(step(book({ birthday: true })), step(cake("Chocolate")));
    await session.runTurn("Yes, under Ben.");

    expect(await session.runTurn("Chocolate.")).toBe(`${CAKE} Chocolate.`);
    expect(asked()).toBe(2);
  });

  it("books and orders a cake named with the yes, in one call and one line", async () => {
    const { session, asked } = await afterTheOffer(step(book({ birthday: true, cake: "chocolate" })));

    expect(await session.runTurn("Yes, under Ben, with a chocolate cake.")).toBe(`${CAKE} chocolate.`);
    expect(asked()).toBe(1);
  });

  // The flavour is the caller's own words, whatever the model hands over.
  it.each([
    ["chocolate, please", "chocolate, please"],
    ["chocolate cake please", "chocolate cake please"],
    ["a chocolate one.", "a chocolate one"],
    ["cake with strawberries!", "cake with strawberries"],
  ])("says the flavour %j in a whole sentence", async (flavour, said) => {
    const { session } = await afterTheOffer(step(book({ cake: flavour })));

    expect(await session.runTurn("Yes, under Ben.")).toBe(`${CAKE} ${said}.`);
  });

  it("runs a cake order the model asks for beside the booking", async () => {
    const { session, asked } = await afterTheOffer(step(book(), cake("chocolate")));

    expect(await session.runTurn("Yes, under Ben, with a chocolate cake.")).toBe(`${BOOKED}. ${CAKE} chocolate.`);
    expect(asked()).toBe(1);
    expect(results(session)).toEqual([true, true, true]);
  });

  it("makes both bookings of one step and says both", async () => {
    const two = call("offer_times", { date: DATE, players: 8, times: ["19:00", "20:00"] });
    const { llm, requests } = scripted([step(two), step(book(), book({ time: "20:00", name: "Ada" }))]);
    const session = new AgentSession(new AgentSiteRuntime(<App />), llm);
    await session.runTurn("Two games for eight tomorrow evening.");

    expect(await session.runTurn("Both, under Ben and Ada.")).toBe(`${BOOKED}. Tomorrow at 8 pm, 8 players, under Ada: you're booked.`);
    expect(requests).toHaveLength(2);
    expect(results(session)).toEqual([true, true, true]);
  });

  it("leaves a step with a question beside the booking to the model", async () => {
    const question = call("check_free_times", { date: "2031-03-20", players: 8 });
    const { session, asked } = await afterTheOffer(step(book(), question), { text: "Booked. That day is free too.", toolCalls: [] });

    expect(await session.runTurn("Yes, under Ben. And the twentieth?")).toBe("Booked. That day is free too.");
    expect(asked()).toBe(2);
  });

  it.each([
    ["a booking with no number of players", [book({ players: 0 })]],
    ["a cake with no flavour", [cake("birthday cake")]],
    ["a booking beside a cake with no flavour", [book(), cake("birthday cake")]],
  ])("leaves %s to the model", async (_what, calls) => {
    const { session, asked } = await afterTheOffer(step(...calls), { text: "Which was it?", toolCalls: [] });

    expect(await session.runTurn("Yes.")).toBe("Which was it?");
    expect(asked()).toBe(2);
  });
});
