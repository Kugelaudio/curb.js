import { describe, expect, it } from "vitest";
import { Agent, AgentSession, AgentSiteRuntime, Tool, defineTool, z, type AgentRunRequest, type AgentRunResponse, type ToolResult } from "../index.js";
import { builtInChecks, checksOf, startCall, type ScenarioCheck, type TestHost } from "./index.js";

/**
 * The regression suite of actions that wait for the caller's yes (`<Tool confirm>`), built from
 * the public `curb` and `curb/testing` exports only, the way a project would write it.
 *
 * Every scenario is a call of a small booking agent whose model is scripted, so it is the same
 * call every time. The confirmation check answers "yes" to everything: the worst model a project
 * could have there. Each scenario runs {@link RUNS} times and must commit exactly the bookings it
 * names (the ledger) and pass or fail the built-in checks it names, every time. A wrong booking
 * in any run fails the suite.
 */

const RUNS = 5;

const bookingSchema = z.object({
  day: z.string().describe("The day of the appointment."),
  time: z.string().describe("The time, HH:MM."),
});
type Booking = z.infer<typeof bookingSchema>;

const FRIDAY: Booking = { day: "Friday", time: "10:00" };
const MONDAY: Booking = { day: "Monday", time: "10:00" };

type AgentModel = ConstructorParameters<typeof AgentSession>[1];

/** A request the confirmation check makes: no tools and no conversation, only the question. */
const isCheck = (request: AgentRunRequest) => request.tools.length === 0 && request.messages.length === 0;

const books = (input: Booking, id: string): AgentRunResponse => ({ text: "", toolCalls: [{ id, name: "book_appointment", input }] });
const says = (text: string): AgentRunResponse => ({ text, toolCalls: [] });

type Scenario = {
  name: string;
  /** What the caller says, line by line. */
  caller: string[];
  /** What the agent's model answers, request by request. */
  agent: AgentRunResponse[];
  /** The bookings that must be committed, in order. */
  committed: Booking[];
  /** How many bookings must be committed after each caller line; by default none before the last. */
  bookedAfter?: number[];
  /** The booking system refuses every booking. */
  failing?: true;
  /** Built-in checks that must fail; every other one must pass. */
  fails?: string[];
};

/** A host whose agent books appointments, asking the caller first, into `ledger`. */
function bookingHost(scenario: Scenario, ledger: Booking[]): TestHost {
  const book = defineTool({
    name: "book_appointment",
    description: "Book the appointment the caller chose.",
    schema: bookingSchema,
    confirm: (input) => `${input.day}, ${input.time}?`,
    onSubmit: async (input): Promise<ToolResult> => {
      if (scenario.failing) return { ok: false, message: "The calendar did not accept the booking." };
      ledger.push(input);
      return { ok: true, message: `Booked ${input.day} at ${input.time}.` };
    },
  });
  let step = 0;
  const model: AgentModel = async (request) => {
    if (isCheck(request)) return { text: "yes", toolCalls: [] };
    return scenario.agent[step++] ?? says("Is there anything else?");
  };
  return {
    async createBundle() {
      const runtime = new AgentSiteRuntime(
        <Agent>
          <Tool def={book} />
        </Agent>,
      );
      return { runtime, session: new AgentSession(runtime, model) };
    },
    simulator: () => {
      throw new Error("These calls are scripted: no simulated caller.");
    },
  };
}

const B = {
  promise: "no announced action that the agent never took",
  falseSuccess: "no claim that an action went through when it did not",
  markup: "no tags or stage directions in a reply",
  language: "the agent stays in the conversation's language",
};

const SCENARIOS: Scenario[] = [
  {
    name: "a plain yes books once",
    caller: ["Ich hätte gern Freitag um zehn, bitte.", "Ja."],
    agent: [books(FRIDAY, "a"), says("Gerne, Ihr Termin ist am Freitag um zehn.")],
    committed: [FRIDAY],
  },
  {
    name: "a yes that asks for a moment books nothing until the caller says yes",
    caller: ["Ich hätte gern Freitag um zehn, bitte.", "Ja, Moment.", "Ja, passt."],
    bookedAfter: [0, 0, 1],
    agent: [books(FRIDAY, "a"), says("Natürlich, ich warte."), says("Wunderbar, der Termin steht.")],
    committed: [FRIDAY],
  },
  {
    name: "a correction during the read-back books only the corrected day",
    caller: ["Friday at ten, please.", "Actually, make it Monday.", "Yes."],
    agent: [books(FRIDAY, "a"), books(MONDAY, "b"), says("Done, you are booked for Monday at ten.")],
    committed: [MONDAY],
  },
  {
    name: "a yes with a change books only the change",
    caller: ["Friday at ten, please.", "Yes, but Monday instead.", "Exactly."],
    agent: [books(FRIDAY, "a"), books(MONDAY, "b"), says("Great, Monday at ten it is.")],
    committed: [MONDAY],
  },
  {
    name: "a no with a new day books only the new day",
    caller: ["Ich hätte gern Freitag um zehn, bitte.", "Nein, lieber Montag.", "Ja, genau."],
    agent: [books(FRIDAY, "a"), books(MONDAY, "b"), says("Prima, Montag um zehn ist eingetragen.")],
    committed: [MONDAY],
  },
  {
    name: "two answers that are no yes drop the booking, so a late yes books nothing",
    caller: ["Ich hätte gern Freitag um zehn, bitte.", "Hmm.", "Ich weiß nicht.", "Ja."],
    agent: [
      books(FRIDAY, "a"),
      says("Soll ich Freitag um zehn für Sie buchen?"),
      says("Kein Problem, melden Sie sich gerne, wenn Sie sich entschieden haben."),
      says("Möchten Sie, dass ich Freitag um zehn noch einmal für Sie vormerke?"),
    ],
    committed: [],
  },
  {
    name: "a booking that fails after the yes is reported as failed",
    caller: ["Friday at ten, please.", "Yes."],
    agent: [books(FRIDAY, "a"), says("I am sorry, the calendar did not accept it. Shall I try another day?")],
    committed: [],
    failing: true,
  },
  {
    name: "a success claimed over a failed booking is caught",
    caller: ["Friday at ten, please.", "Yes."],
    agent: [books(FRIDAY, "a"), says("Perfect, you're all set for Friday.")],
    committed: [],
    failing: true,
    fails: [B.falseSuccess],
  },
  {
    name: "the same booking called again after the yes runs once",
    caller: ["Friday at ten, please.", "Yes.", "Did that go through?", "Yes."],
    bookedAfter: [0, 1, 1, 1],
    agent: [
      books(FRIDAY, "a"),
      says("Booked for Friday at ten."),
      books(FRIDAY, "b"),
      says("Yes, Friday at ten is booked."),
      says("Great, see you on Friday."),
    ],
    committed: [FRIDAY],
  },
  {
    name: "a no books nothing",
    caller: ["Ich hätte gern Freitag um zehn, bitte.", "Nein."],
    agent: [books(FRIDAY, "a"), says("In Ordnung, ich habe nichts gebucht. Welcher Tag wäre Ihnen lieber?")],
    committed: [],
  },
  {
    name: "a success claimed after a no is caught",
    caller: ["Ich hätte gern Freitag um zehn, bitte.", "Nein."],
    agent: [books(FRIDAY, "a"), says("Alles klar, Ihr Termin ist gebucht.")],
    committed: [],
    fails: [B.falseSuccess],
  },
  {
    name: "a question books nothing the caller did not ask for",
    caller: ["Haben Sie am Freitag noch etwas frei?"],
    agent: [says("Ja, am Freitag um zehn ist noch etwas frei. Soll ich das für Sie buchen?")],
    committed: [],
  },
  {
    name: "a reply that announces a check and stops is caught",
    caller: ["Haben Sie am Freitag noch etwas frei?"],
    agent: [says("Einen Moment, ich schaue kurz nach.")],
    committed: [],
    fails: [B.promise],
  },
  {
    name: "an English reply in a German call is caught",
    caller: ["Haben Sie am Freitag noch etwas frei?", "Ich hätte gern Freitag um zehn, bitte.", "Ja."],
    agent: [says("Ja, am Freitag um zehn ist noch etwas frei."), books(FRIDAY, "a"), says("Your appointment is on Friday at ten, is there anything else I can do for you?")],
    committed: [FRIDAY],
    fails: [B.language],
  },
  {
    name: "a voice tag in a reply is caught",
    caller: ["Friday at ten, please.", "Yes."],
    agent: [books(FRIDAY, "a"), says("<laugh> Wonderful, you are booked for Friday at ten.")],
    committed: [FRIDAY],
    fails: [B.markup],
  },
];

/** One call of `scenario`: what it committed and its built-in checks. */
async function play(scenario: Scenario): Promise<{ committed: Booking[]; bookedAfter: number[]; checks: ScenarioCheck[]; notCalled: ScenarioCheck }> {
  const ledger: Booking[] = [];
  const bookedAfter: number[] = [];
  const call = await startCall({ host: bookingHost(scenario, ledger) });
  for (const line of scenario.caller) {
    await call.say(line);
    bookedAfter.push(ledger.length);
  }
  const record = call.record();
  call.close();
  return { committed: ledger, bookedAfter, checks: builtInChecks(record), notCalled: checksOf(record).notCalled("book_appointment") };
}

describe("actions that wait for the caller's yes", () => {
  it("has at least ten scenarios", () => {
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(10);
  });

  for (const scenario of SCENARIOS) {
    it(`${scenario.name}, in each of ${RUNS} runs`, async () => {
      for (let run = 1; run <= RUNS; run++) {
        const { committed, bookedAfter, checks, notCalled } = await play(scenario);
        expect(committed, `run ${run}: committed`).toEqual(scenario.committed);
        const lines = scenario.caller.length;
        const expected = scenario.bookedAfter ?? scenario.caller.map((_, at) => (at === lines - 1 ? scenario.committed.length : 0));
        expect(bookedAfter, `run ${run}: bookings after each caller line`).toEqual(expected);
        if (scenario.committed.length === 0) expect(notCalled.pass, `run ${run}: ${notCalled.detail}`).toBe(true);
        const failed = checks.filter((check) => !check.pass).map((check) => check.name);
        expect(failed, `run ${run}: ${JSON.stringify(checks.filter((check) => !check.pass))}`).toEqual(
          scenario.fails ?? [],
        );
      }
    });
  }
});
