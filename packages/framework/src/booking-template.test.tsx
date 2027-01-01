import type { ComponentType } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "./agent-session.js";
import { AgentSiteRuntime } from "./index.js";
import type { AgentRunResponse } from "./llm/types.js";
import { scripted } from "./test-fixtures/booking.js";

/** The booking starter books and cancels only on the caller's yes to the question it asked. */

const BOOKING = "../../create-curb.js/templates/booking/src/agent/agent.tsx";
let App: ComponentType;

beforeAll(async () => {
  // By a path in a constant: a literal import would put the template under this package's `rootDir`.
  ({ App } = await vi.importActual<{ App: ComponentType }>(BOOKING));
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2031-03-04T09:00:00Z") });
});

const step = (name: string, input: Record<string, unknown>): AgentRunResponse => ({ text: "", toolCalls: [{ id: name, name, input }] });
const text = (words: string): AgentRunResponse => ({ text: words, toolCalls: [] });
const book = step("book_appointment", { service: "haircut", date: "2031-03-05", time: "14:00", name: "Alex" });
const cancel = step("cancel_appointment", { id: "B-1" });
const ASKED = "A haircut on Wednesday, March 5 at 2 pm, under Alex. Shall I book it?";

const ran = (session: AgentSession, tool: string) =>
  session.messages.filter((message) => message.role === "tool" && message.toolName === tool && message.result.ok).length;

describe("the booking starter", () => {
  it("books and cancels only after a yes to its question", async () => {
    const { llm } = scripted([book, text("Booked as B-1."), cancel, text("It is cancelled.")]);
    const session = new AgentSession(new AgentSiteRuntime(<App />), llm);

    expect(await session.runTurn("A haircut tomorrow at two, I'm Alex.")).toBe(ASKED);
    expect(ran(session, "book_appointment")).toBe(0);
    await session.runTurn("Yes.");
    expect(ran(session, "book_appointment")).toBe(1);

    expect(await session.runTurn("Cancel it, please.")).toBe("Shall I cancel your haircut on Wednesday, March 5 at 2 pm?");
    expect(ran(session, "cancel_appointment")).toBe(0);
    await session.runTurn("Yes.");
    expect(ran(session, "cancel_appointment")).toBe(1);
  });
});
