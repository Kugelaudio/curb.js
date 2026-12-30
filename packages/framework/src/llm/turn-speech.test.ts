import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnSpeech } from "./turn-speech.js";

/** Feed `deltas` to a fresh step; returns what was said after each one. */
function stream(speech: TurnSpeech, deltas: string[]): string[] {
  speech.startStep();
  return deltas.map((delta) => speech.text(delta));
}

describe("TurnSpeech", () => {
  it("holds the newest sentence and releases it once the next one starts", () => {
    const speech = new TurnSpeech();
    expect(stream(speech, ["Your claim ", "is open. ", "An adjuster ", "calls tomorrow."])).toEqual([
      "",
      "",
      "Your claim is open. ",
      "",
    ]);
    expect(speech.endStep(true)).toBe("An adjuster calls tomorrow.");
    expect(speech.stepText).toBe("Your claim is open. An adjuster calls tomorrow.");
    expect(speech.reply).toBe("Your claim is open. An adjuster calls tomorrow.");
  });

  it("drops the held sentence of a step that ends in a tool call", () => {
    const speech = new TurnSpeech();
    expect(stream(speech, ["Let me check ", "that for you."])).toEqual(["", ""]);
    expect(speech.endStep(false)).toBe("");
    expect(speech.stepText).toBe("");
    expect(speech.reply).toBe("");
  });

  it("falls silent when a tool call starts: nothing after it is said, the held text is dropped", () => {
    const speech = new TurnSpeech();
    stream(speech, ["Sure. ", "One sec. "]);
    speech.toolInputStart();
    expect(speech.text("Checking now. Done.")).toBe("");
    expect(speech.endStep(false)).toBe("");
    // "Sure." was out before the tool call showed; the transcript records exactly that.
    expect(speech.stepText).toBe("Sure.");
  });

  it("says nothing of a step that calls a tool, end_call included: its goodbye is a line of its own", () => {
    const speech = new TurnSpeech();
    stream(speech, ["The caller is done, so I save the feedback and say goodbye."]);
    speech.toolInputStart();
    speech.toolInputStart();
    expect(speech.endStep(false)).toBe("");
    expect(speech.stepText).toBe("");
    // The session says the goodbye (or a read-back) once the call ran, word for word.
    expect(speech.line("Thanks for your feedback! Goodbye.")).toBe("Thanks for your feedback. Goodbye.");
    expect(speech.stepText).toBe("Thanks for your feedback. Goodbye.");
    expect(speech.reply).toBe("Thanks for your feedback. Goodbye.");
  });

  it("leaves out of a closing line the sentences the turn has just said, and nothing else", () => {
    const goodbye = "Glad I could help, Alex. Take care and see you Monday!";
    const said = (deltas: string[]) => {
      const speech = new TurnSpeech();
      stream(speech, deltas);
      speech.toolInputStart();
      speech.endStep(false);
      return speech;
    };

    // The model wrote the goodbye as text too: its first sentence was out before the tool call showed.
    const twice = said(["Glad I could help, Alex. ", "Take care and see you Monday!"]);
    expect(twice.reply).toBe("Glad I could help, Alex.");
    expect(twice.unheard(goodbye)).toBe("Take care and see you Monday!");
    expect(twice.line(twice.unheard(goodbye))).toBe("Take care and see you Monday.");
    expect(twice.reply).toBe("Glad I could help, Alex. Take care and see you Monday.");

    // Case and punctuation aside, and after other words of the same turn.
    expect(said(["Booked. ", "glad i could help alex! ", "Bye."]).unheard(goodbye)).toBe("Take care and see you Monday!");
    // All of it was said: nothing is left to say.
    expect(said([`${goodbye} `, "Bye."]).unheard(goodbye)).toBe("");
    // Nothing was said, or other words were: the whole line.
    expect(said(["Glad I could help, Alex."]).unheard(goodbye)).toBe(goodbye);
    expect(said(["All done. ", "Bye."]).unheard(goodbye)).toBe(goodbye);
    // Half a sentence in common is not a sentence the caller heard: the line is said whole.
    expect(said(["Glad I could help. ", "Bye."]).unheard(goodbye)).toBe(goodbye);
    expect(said(["Glad I could help, Alex. ", "Bye."]).unheard("Glad I could help, Alex, and take care!")).toBe("Glad I could help, Alex, and take care!");
    // Only what was said last counts: a sentence from earlier in the turn is not the start of the line.
    expect(said(["Take care and see you Monday! ", "Your order has shipped. ", "Bye."]).unheard("Take care and see you Monday!")).toBe(
      "Take care and see you Monday!",
    );
  });

  it("joins the words of two steps with one space", () => {
    const speech = new TurnSpeech();
    speech.startStep();
    expect(speech.wholeStep("Let me pull up the member portal for you.", true)).toBe(
      "Let me pull up the member portal for you.",
    );
    speech.startStep();
    expect(speech.wholeStep("What's your work email?", true)).toBe(" What's your work email?");
    expect(speech.reply).toBe("Let me pull up the member portal for you. What's your work email?");
    expect(speech.stepText).toBe("What's your work email?");
  });

  it("adds no second space after words that already end in one, and none before the first word", () => {
    const speech = new TurnSpeech();
    stream(speech, ["\n\nSure. ", "Let me check."]);
    speech.endStep(false);
    speech.startStep();
    expect(speech.wholeStep("  It is open.", true)).toBe("It is open.");
    expect(speech.reply).toBe("Sure. It is open.");
  });

  it("a fixed line is its own step, joined like any other", () => {
    const speech = new TurnSpeech();
    stream(speech, ["Your claim is open. ", "The adjuster"]);
    expect(speech.line("Sorry, something went wrong on my side.")).toBe("Sorry, something went wrong on my side.");
    expect(speech.reply).toBe("Your claim is open. Sorry, something went wrong on my side.");
  });

  it("a line break ends a sentence too", () => {
    const speech = new TurnSpeech();
    expect(stream(speech, ["Two options:\n", "- the first"])).toEqual(["", "Two options:\n"]);
  });

  it("treats exclamation marks the way every reply is spoken", () => {
    const speech = new TurnSpeech();
    speech.startStep();
    expect(speech.wholeStep("Hi there! Welcome!", true)).toBe("Hi there. Welcome.");
  });

  it("never says a step's opening stage direction, streamed or whole", () => {
    const speech = new TurnSpeech();
    // Held while the bracket is open, so no part of it reaches TTS.
    expect(stream(speech, ["[assistant turned", " their head away] ", "Das tut mir leid. ", "Haben Sie Fieber?"])).toEqual([
      "",
      "",
      "",
      "Das tut mir leid. ",
    ]);
    expect(speech.endStep(true)).toBe("Haben Sie Fieber?");
    expect(speech.stepText).toBe("Das tut mir leid. Haben Sie Fieber?");

    const whole = new TurnSpeech();
    whole.startStep();
    expect(whole.wholeStep("(pauses) [smiles] Sure, one moment.", true)).toBe("Sure, one moment.");
  });

  it("says nothing of a step that is only a stage direction", () => {
    const speech = new TurnSpeech();
    expect(stream(speech, ["[assistant turned their head away]"])).toEqual([""]);
    expect(speech.endStep(true)).toBe("");
    expect(speech.stepText).toBe("");
    expect(speech.reply).toBe("");
  });

  it("says brackets that are not an opening stage direction", () => {
    const said = (text: string) => {
      const speech = new TurnSpeech();
      speech.startStep();
      return speech.wholeStep(text, true);
    };
    // No letter in the group: a number, not narration.
    expect(said("(030) 1234 567 is our number.")).toBe("(030) 1234 567 is our number.");
    expect(said("Your claim (number 4711) is open.")).toBe("Your claim (number 4711) is open.");
    // The framework's own lines are said word for word.
    expect(new TurnSpeech().line("(Recorded) Goodbye.")).toBe("(Recorded) Goodbye.");
  });

  it("never says a tool call the model wrote as words: the step falls silent and names the tool", () => {
    const tools = ["add_to_list", "end_call", "transfer"];
    const speech = new TurnSpeech();
    speech.startStep(tools);
    expect(speech.text("Sure. ")).toBe("");
    expect(speech.text("add_to_list(reason=")).toBe("");
    expect(speech.text("\"calls\"). Bye.")).toBe("");
    expect(speech.endStep(true)).toBe("");
    expect(speech.leakedTool).toBe("add_to_list");
    expect(speech.stepText).toBe("");

    // Whole, too; and only sentences said before the name showed stay said.
    const whole = new TurnSpeech();
    whole.startStep(tools);
    expect(whole.wholeStep("I note that. end_call", true)).toBe("");
    expect(whole.leakedTool).toBe("end_call");
    const late = new TurnSpeech();
    late.startStep(tools);
    expect(late.text("You are off the list. I end ")).toBe("You are off the list. ");
    expect(late.text("the call now. end_call")).toBe("");
    expect(late.endStep(true)).toBe("");
    expect(late.stepText).toBe("You are off the list.");

    // A plain word that is also a tool name is said, and the next step starts clean.
    speech.startStep(tools);
    expect(speech.wholeStep("I can transfer you. My end call note is ready.", true)).toBe(
      "I can transfer you. My end call note is ready.",
    );
    expect(speech.leakedTool).toBeUndefined();
  });
});

describe("spoken classification labels", () => {
  it.each([
    "Transactional Question. Passt Dienstag?",
    "Transactional Question: Passt Dienstag?",
    "transactional question\nPasst Dienstag?",
    "[Transactional Question] Passt Dienstag?",
    "Transactional Question. Transactional Question. Passt Dienstag?",
  ])("says %j without its label", (text) => {
    expect(new TurnSpeech(true).wholeStep(text, true)).toBe("Passt Dienstag?");
    const streamed = new TurnSpeech(true);
    const said = stream(streamed, [...text]).join("") + streamed.endStep(true);
    expect(said).toBe("Passt Dienstag?");
  });

  it.each([
    "Is that a transactional question?",
    "Transactional question types are listed online.",
    'The field says "Transactional Question." Is that right?',
    "Transactional Questions: there are two.",
  ])("keeps %j", (text) => {
    expect(new TurnSpeech(true).wholeStep(text, true)).toBe(text);
  });

  it("drops isolated labels across chunks without delaying the previous sentence", () => {
    const speech = new TurnSpeech(true);
    expect(stream(speech, ["Ja. [Trans", "actional Question] Passt Dienstag?"])).toEqual(["Ja. ", ""]);
    expect(speech.endStep(true)).toBe("Passt Dienstag?");
    expect(speech.reply).toBe("Ja. Passt Dienstag?");
    expect(new TurnSpeech(true).wholeStep("Transactional Question. Guten Tag.", true)).toBe("Guten Tag.");
  });

  it("preserves chat, tool readbacks, ordinary wording and language switches", () => {
    const text = "Transactional Question. Passt Dienstag?";
    expect(new TurnSpeech().wholeStep(text, true)).toBe(text);
    expect(new TurnSpeech(true).line(text)).toBe(text);
    const reply = "What is a transactional question? 好的。";
    expect(new TurnSpeech(true).wholeStep(reply, true)).toBe(reply);
  });
});

describe("TurnSpeech releasing at sentence end (a request that offers no tool)", () => {
  /** What a spoken step says after each delta, and at its end. */
  function play(deltas: string[], releaseAtSentenceEnd: boolean) {
    const speech = new TurnSpeech(true);
    speech.startStep([], { releaseAtSentenceEnd });
    const during = deltas.map((delta) => speech.text(delta));
    return { during, atEnd: speech.endStep(true), stepText: speech.stepText };
  }

  it("says a sentence as soon as it ends", () => {
    expect(play(["Your claim ", "is open.", " An adjuster", " calls tomorrow."], true)).toMatchObject({
      during: ["", "Your claim is open.", "", " An adjuster calls tomorrow."],
      atEnd: "",
    });
  });

  it.each([
    ["a leading stage direction", ["[assistant ", "nods.]", " Sure.", " Anything else?"]],
    ["a stage direction and nothing else", ["(waits.)"]],
    ["a spoken label first", ["Transactional Question.", " Does Tuesday work?"]],
    ["a spoken label after a sentence", ["Sure.", " Transactional Question.", " Does Tuesday work?"]],
    ["a label on its own line", ["Sure.", "\n", "Transactional Question:", " Does Tuesday work?"]],
    ["exclamation marks", ["Great!", " See you!"]],
    ["a number split at its period", ["It costs 3.", "14 euros."]],
    ["an ellipsis and a closing quote", ["He said \"wait...", "\" and left."]],
    ["a break inside a delta", ["One. Two", ". Three."]],
  ])("says the same words as holding the newest sentence: %s", (_name, deltas) => {
    const held = play(deltas, false);
    const early = play(deltas, true);
    expect(early.stepText).toBe(held.stepText);
    expect([...early.during, early.atEnd].join("")).toBe(early.stepText);
  });

  it("does not take a period after a digit for the end of a sentence", () => {
    expect(play(["It costs 3.", "14 euros."], true).during).toEqual(["", "It costs 3.14 euros."]);
  });
});

describe("TurnSpeech timing records", () => {
  /** A traced step and what it recorded, on a clock the test moves. */
  function traced(releaseAtSentenceEnd = false) {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const records: Array<Record<string, unknown>> = [];
    const speech = new TurnSpeech(true);
    speech.startStep(["save_note"], {
      releaseAtSentenceEnd,
      trace: (event, fields = {}) => records.push({ event, ...fields }),
    });
    const at = (ms: number, delta: string) => {
      now = ms;
      return speech.text(delta);
    };
    return { speech, records, at, clock: (ms: number) => (now = ms) };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("times how long a finished sentence was held, and why it was said, without any words", () => {
    const { speech, records, at, clock } = traced();
    at(10, "Secret one");
    at(20, ".");
    at(50, " Secret two.");
    clock(80);
    speech.endStep(true);
    expect(records).toEqual([
      { event: "llm_first_text" },
      { event: "llm_first_sentence" },
      { event: "sentence_held" },
      { event: "sentence_released", reason: "next_sentence", heldMs: 30 },
      { event: "sentence_held" },
      { event: "sentence_released", reason: "step_end", heldMs: 30 },
    ]);
    expect(JSON.stringify(records)).not.toContain("Secret");
  });

  it("records a release without a held sentence: none waited, or it never ended", () => {
    const { speech, records, at } = traced();
    at(10, "One. Two");
    speech.endStep(true);
    expect(records.filter((record) => record.event === "sentence_released")).toEqual([
      { event: "sentence_released", reason: "next_sentence", heldMs: 0 },
      { event: "sentence_released", reason: "step_end", heldMs: null },
    ]);
  });

  it("records the first sign of a tool call and the sentence it drops", () => {
    const { speech, records, at, clock } = traced();
    at(10, "Let me check.");
    speech.toolInputStart();
    clock(40);
    speech.endStep(false);
    expect(records.slice(-2)).toEqual([
      { event: "llm_tool_sign", source: "tool_input_start" },
      { event: "sentence_dropped", reason: "tool_call", heldMs: 30 },
    ]);
  });

  it("records a release for a request that offers no tool", () => {
    const { records, at } = traced(true);
    at(10, "One.");
    expect(records.at(-1)).toEqual({ event: "sentence_released", reason: "no_tools", heldMs: 0 });
  });
});
