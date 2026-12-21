import { describe, expect, it } from "vitest";
import type { ScenarioToolCall, ScenarioTurn } from "./scenario.js";
import { languageOf, spokenFindings } from "./spoken-checks.js";

function turn(overrides: Partial<ScenarioTurn> & { turn: number }): ScenarioTurn {
  return {
    caller: `line ${overrides.turn}`,
    reply: "Sure.",
    fallback: null,
    confirmation: null,
    toolCalls: [],
    errors: [],
    contextDiff: [],
    skillPath: "/",
    skipped: false,
    endedCall: false,
    steps: 1,
    ...overrides,
  };
}

const ran = (name: string, input: Record<string, unknown> = {}): ScenarioToolCall => ({ name, input, ok: true, result: { ok: true, message: "Done." } });
const refused = (name: string, message: string, input: Record<string, unknown> = {}): ScenarioToolCall => ({ name, input, ok: false, result: { ok: false, message } });
const held = (name: string, readBack: string, input: Record<string, unknown> = {}): ScenarioToolCall => ({
  name,
  input,
  ok: false,
  result: { ok: false, message: "Held for the caller's yes." },
  heldFor: readBack,
});

describe("announced actions", () => {
  it("fail a reply that ends on an action nothing took, in English and German", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Sure. Let me check the calendar for you." }),
      turn({ turn: 2, caller: "Und?", reply: "Einen Moment bitte, ich schaue gleich nach." }),
    ]).promise;
    expect(found).toEqual([
      'turn 1 ends on "Let me check the calendar for you.", and no tool ran after it',
      'turn 2 ends on "Einen Moment bitte, ich schaue gleich nach.", and no tool ran after it',
    ]);
  });

  it("pass an offer, a later promise, a turn whose tool ran, and a hang-up", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Shall I check the calendar for you?" }),
      turn({ turn: 2, reply: "We will send you the documents by mail." }),
      turn({ turn: 3, reply: "One moment, I'll put you through.", toolCalls: [ran("transfer_call")] }),
      turn({ turn: 4, reply: "One moment please.", endedCall: true }),
      turn({ turn: 5, reply: "Let me know if anything changes." }),
    ]).promise;
    expect(found).toEqual([]);
  });
});

describe("claims that an action went through", () => {
  it("fail a yes the caller never gave", () => {
    const found = spokenFindings([
      turn({
        turn: 1,
        caller: "Hmm, ja, Moment.",
        reply: "Perfekt, ich habe den Termin für Freitag gebucht.",
        confirmation: { tool: "book_appointment", readBack: "Friday at ten?", answer: "Hmm, ja, Moment.", verdict: "unclear", ran: false },
      }),
    ]).falseSuccess;
    expect(found).toEqual([
      'turn 1 says "Perfekt, ich habe den Termin für Freitag gebucht.", but book_appointment did not run: the caller\'s answer was not a clear yes',
    ]);
  });

  it("fail a success said over a failed or refused call", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Great, you're all set for Monday.", toolCalls: [refused("book_appointment", "The calendar is not reachable.")] }),
      turn({ turn: 2, reply: "Your appointment is booked.", toolCalls: [held("book_appointment", "Monday at ten, is that right?")] }),
    ]).falseSuccess;
    expect(found).toEqual([
      'turn 1 says "Great, you\'re all set for Monday.", but book_appointment did not go through: The calendar is not reachable.',
      'turn 2 says "Your appointment is booked.", but book_appointment is still waiting for the caller\'s yes',
    ]);
  });

  it("pass the read-back, a negative, a call that ran, and a repeat of a call that already ran", () => {
    const input = { day: "Monday" };
    const found = spokenFindings([
      turn({ turn: 1, reply: "Is Monday booked for you at ten, is that right?", toolCalls: [held("book_appointment", "Is Monday booked for you at ten, is that right?", input)] }),
      turn({ turn: 2, reply: "Sorry, it is not booked yet. The calendar is down.", toolCalls: [refused("book_appointment", "Calendar down.")] }),
      turn({ turn: 3, reply: "Done, Monday is booked.", toolCalls: [ran("book_appointment", input)] }),
      turn({ turn: 4, reply: "That one is already booked.", toolCalls: [refused("book_appointment", "Not run: already ran.", input)] }),
    ]).falseSuccess;
    expect(found).toEqual([]);
  });
});

describe("markup", () => {
  it("fails tags and stage directions, and passes a markdown link and a phone number", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: 'Sure <break time="1s"/> Monday works.' }),
      turn({ turn: 2, reply: "Oh, [laughs] that is a good one." }),
      turn({ turn: 3, reply: "Das ist schön *lacht*." }),
      turn({ turn: 4, reply: "See [the guide](https://example.com) or call (030) 1234 567." }),
    ]).markup;
    expect(found).toEqual([
      'turn 1 says "<break time=\\"1s\\"/>", which a voice reads out',
      'turn 2 says "[laughs]", which a voice reads out',
      'turn 3 says "*lacht*", which a voice reads out',
    ]);
  });
});

describe("language", () => {
  it("tells English and German apart, and leaves short or mixed words alone", () => {
    expect(languageOf("I have booked the appointment for you.")).toBe("English");
    expect(languageOf("Ich habe den Termin für Sie eingetragen.")).toBe("German");
    expect(languageOf("Okay, Montag.")).toBeNull();
    expect(languageOf("Hallo")).toBeNull();
  });

  it("fails a German conversation that drifts into English on its own", () => {
    const found = spokenFindings([
      turn({ turn: 1, caller: "Ich möchte einen Termin.", reply: "Gerne, wann passt es Ihnen denn?" }),
      turn({ turn: 2, caller: "Freitag.", reply: "Alles klar. Let me know if you have any other questions for me." }),
    ]).language;
    expect(found).toEqual([
      'turn 2 switches to English (the conversation is in German): "Let me know if you have any other questions for me."',
    ]);
  });

  it("passes an agent that follows a caller who switched", () => {
    const found = spokenFindings([
      turn({ turn: 1, caller: "Ich möchte einen Termin.", reply: "Gerne, wann passt es Ihnen denn?" }),
      turn({ turn: 2, caller: "Sorry, can we do this in English please?", reply: "Of course, which day would you like to come in?" }),
      turn({ turn: 3, caller: "Friday.", reply: "Friday works, what time is good for you?" }),
    ]).language;
    expect(found).toEqual([]);
  });
});
