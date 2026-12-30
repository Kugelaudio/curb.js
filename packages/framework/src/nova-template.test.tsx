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
const book = (extras: { birthday?: boolean; flavourNamed?: boolean } = {}) =>
  call("book_arena", { date: DATE, time: "19:00", players: 8, name: "Ben", birthday: false, flavourNamed: false, ...extras });
const cake = (flavour: string) => call("order_cake", { booking: "N-1", cake: flavour });
const step = (...toolCalls: AgentRunResponse["toolCalls"]): AgentRunResponse => ({ text: "", toolCalls });
const BOOKED = "Tomorrow at 7 pm, 8 players, under Ben: you're booked";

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

    expect(await session.runTurn("Yes, under Ben.")).toBe(`${BOOKED}. Anything else?`);
    expect(asked()).toBe(1);
  });

  it("asks for the cake's flavour when it is someone's birthday", async () => {
    const { session, asked } = await afterTheOffer(step(book({ birthday: true })));

    expect(await session.runTurn("Yes, under Ben.")).toBe(`${BOOKED}. Would you like a birthday cake, and which flavour?`);
    expect(asked()).toBe(1);
  });

  it("says a cake order with its booking, after one model request", async () => {
    const { session, asked } = await afterTheOffer(step(book({ birthday: true })), step(cake("Chocolate")));
    await session.runTurn("Yes, under Ben.");

    expect(await session.runTurn("Chocolate.")).toBe(`${BOOKED}, and the Chocolate cake is ordered. Anything else?`);
    expect(asked()).toBe(2);
  });

  it("books and orders a cake named with the yes, in one request and one line", async () => {
    const { session, asked } = await afterTheOffer(step(book({ flavourNamed: true }), cake("chocolate")));

    expect(await session.runTurn("Yes, under Ben, with a chocolate cake.")).toBe(`${BOOKED}, and the chocolate cake is ordered. Anything else?`);
    expect(asked()).toBe(1);
    expect(results(session)).toEqual([true, true, true]);
  });

  it("lets the model order that cake in a step of its own", async () => {
    const { session, asked } = await afterTheOffer(step(book({ flavourNamed: true })), step(cake("a chocolate cake")));

    expect(await session.runTurn("Yes, under Ben, with a chocolate cake.")).toBe(`${BOOKED}, and the chocolate cake is ordered. Anything else?`);
    expect(asked()).toBe(2);
  });

  it.each([
    ["a booking with no number of players", call("book_arena", { ...book().input, players: 0 })],
    ["a cake with no flavour", cake("birthday cake")],
  ])("leaves %s to the model", async (_what, refused) => {
    const { session, asked } = await afterTheOffer(step(refused), { text: "Which was it?", toolCalls: [] });

    expect(await session.runTurn("Yes.")).toBe("Which was it?");
    expect(asked()).toBe(2);
  });
});
