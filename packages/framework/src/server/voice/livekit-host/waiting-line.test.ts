import { initializeLogger, voice } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTurnStreamEvent } from "../../../llm/types.js";
import { waitingLineFromTree } from "../../../waiting-line-settings.js";
import { createWaitingLine, type WaitingLine, type WaitingLineEvent, type WaitingLineOptions } from "./waiting-line.js";
import { waitingWording, type WaitingWording } from "./waiting-lines.js";

/**
 * When a waiting line plays and when it does not, on a fake clock: a caller's last word, a turn
 * that takes its time, and the reply's audio arriving on the session's output.
 */

const WORDING: WaitingWording = {
  opening: ["One moment.", "Let me check."],
  still: ["Still with you.", "Still checking."],
  apology: "Sorry, this takes long.",
};
const LINE_MS = 1000;
const RATE = 16_000;

const audio = (ms: number) => new AudioFrame(new Int16Array((RATE * ms) / 1000), RATE, 1, (RATE * ms) / 1000);

/** The session's output below the waiting line's: what really goes to the caller. */
class Sink extends voice.AudioOutput {
  frames = 0;
  constructor() {
    super(RATE, undefined, { pause: true });
  }
  override async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
    this.frames += 1;
  }
  clearBuffer(): void {}
}

/** A turn whose events the test hands out. */
function scriptedTurn() {
  const queue: (AgentTurnStreamEvent | null)[] = [];
  let wake: (() => void) | null = null;
  const push = (event: AgentTurnStreamEvent | null) => {
    queue.push(event);
    wake?.();
  };
  const events = (async function* () {
    for (;;) {
      while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      const event = queue.shift()!;
      if (event === null) return;
      yield event;
    }
  })();
  return {
    events,
    text: (delta: string) => push({ type: "delta", delta, text: delta }),
    tool: (name: string) => push({ type: "tool", ok: true, toolCall: { name, input: {} } } as unknown as AgentTurnStreamEvent),
    end: () => push(null),
  };
}

describe("the waiting line", () => {
  let line: WaitingLine;
  let sink: Sink;
  let output: voice.AudioOutput;
  let played: { text: string; atMs: number; cut: boolean }[];
  let reported: WaitingLineEvent[];
  let logged: string[];
  let start: number;
  let speaksWith: object;

  const since = () => Date.now() - start;
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  function setup(overrides: Partial<WaitingLineOptions> = {}) {
    const texts = new WeakMap<AudioFrame, string>();
    line = createWaitingLine({
      times: { afterMs: 1500, againAfterMs: 4000 },
      wording: () => WORDING,
      voice: () => speaksWith,
      synthesize: async (text) => {
        const frame = audio(LINE_MS);
        texts.set(frame, text);
        return [frame];
      },
      play: (frames) => {
        const entry = { text: texts.get(frames[0]!)!, atMs: since(), cut: false };
        played.push(entry);
        let finish!: () => void;
        const done = new Promise<void>((resolve) => (finish = resolve));
        const timer = setTimeout(finish, LINE_MS);
        return {
          done,
          cut: () => {
            entry.cut = true;
            clearTimeout(timer);
            finish();
          },
        };
      },
      heardAfterMs: () => 224,
      blocked: () => false,
      speech: () => undefined,
      report: (event) => reported.push(event),
      log: (message) => logged.push(message),
      ...overrides,
    });
    output = line.output(sink);
  }

  /** The caller's last word is now, and the turn starts `after` it, as after endpointing. */
  async function callerAsks(after = 500, signal = new AbortController().signal) {
    line.callerSpeaking();
    start = Date.now();
    line.callerStopped(start);
    await pass(after);
    const turn = scriptedTurn();
    const consumed = (async () => {
      for await (const _event of line.watch(turn.events, signal)) void _event;
    })();
    await pass(0);
    return { ...turn, consumed };
  }

  /** Audio of the turn's reply reaches the session's output: its text passed through first. */
  async function speak(turn: { text: (delta: string) => void }, ms: number) {
    turn.text("Sure.");
    await pass(0);
    return { sent: output.captureFrame(audio(ms)) };
  }

  /** The model is done, and the session has sent all of the reply's audio. */
  async function finish(turn: { end: () => void; consumed: Promise<void> }) {
    turn.end();
    await turn.consumed;
    output.flush();
  }

  beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));
  beforeEach(() => {
    vi.useFakeTimers();
    sink = new Sink();
    played = [];
    reported = [];
    logged = [];
    speaksWith = {};
    start = Date.now();
    setup();
  });
  afterEach(() => {
    line.stop();
    vi.useRealTimers();
  });

  it("speaks 1.5 s after the last word and goes on, never more than 4 s quiet, until the answer", async () => {
    const turn = await callerAsks();
    await pass(999);
    expect(played).toEqual([]);
    await pass(26_500);
    const every = LINE_MS + 4000;
    expect(played.map(({ text, atMs }) => [text, atMs])).toEqual([
      ["One moment.", 1500],
      ["Still with you.", 1500 + every],
      ["Sorry, this takes long.", 1500 + 2 * every],
      ["Still checking.", 1500 + 3 * every],
      ["Still with you.", 1500 + 4 * every],
      ["Still checking.", 1500 + 5 * every],
    ]);
    expect(reported.slice(0, 3).map((event) => event.data)).toEqual([
      { line: 1, kind: "waiting", sinceCallerMs: 1500 },
      { line: 2, kind: "waiting", sinceCallerMs: 6500 },
      { line: 3, kind: "apology", sinceCallerMs: 11500 },
    ]);
    // The answer ends them.
    await (await speak(turn, 500)).sent;
    await finish(turn);
    await pass(30_000);
    expect(played).toHaveLength(6);
  });

  it("opens every turn with an opening line, and never says 'still' first", async () => {
    for (let asked = 0; asked < 3; asked++) {
      const turn = await callerAsks();
      await pass(7000);
      const { sent } = await speak(turn, 100);
      await pass(LINE_MS + 500);
      await sent;
      await finish(turn);
      await pass(100);
    }
    expect(played.map(({ text }) => text)).toEqual([
      "One moment.", "Still with you.",
      "Let me check.", "Still checking.",
      "One moment.", "Still with you.",
    ]);
  });

  it("starts no line once the answer's text is arriving", async () => {
    const turn = await callerAsks();
    turn.text("Here it is.");
    await pass(2000);
    expect(played).toEqual([]);
    await (await speak(turn, 500)).sent;
    await finish(turn);
    await pass(30_000);
    expect(played).toEqual([]);
  });

  it("still speaks within 5 s of the last word when text arrives and no audio follows", async () => {
    const turn = await callerAsks();
    await pass(900);
    turn.text("Here it is.");
    await pass(30_000);
    expect(played[0]!.atMs).toBe(1400 + 3000);
    expect(played[0]!.atMs).toBeLessThan(5000);
  });

  it("does not hold a line back for text said before a tool call", async () => {
    const turn = await callerAsks();
    turn.text("Let me look that up.");
    await pass(0);
    turn.tool("find_order");
    await pass(1000);
    expect(played.map(({ atMs }) => atMs)).toEqual([1500]);
  });

  it("keeps a short pause between a line and the answer behind it", async () => {
    const turn = await callerAsks();
    await pass(1200);
    const { sent } = await speak(turn, 500);
    // The line started at 1.5 s and ends a second later.
    await pass(2500 + 349 - 1700);
    expect(sink.frames).toBe(0);
    await pass(1);
    await sent;
    expect(sink.frames).toBe(1);
  });

  it("stops after two more lines when the model is done and no audio ever comes", async () => {
    const turn = await callerAsks();
    turn.text("Here it is.");
    turn.end();
    await turn.consumed;
    await pass(60_000);
    expect(played).toHaveLength(2);
  });

  it("says nothing before a quick reply", async () => {
    const turn = await callerAsks();
    await pass(300);
    await (await speak(turn, 2000)).sent;
    await finish(turn);
    await pass(30_000);
    expect(played).toEqual([]);
    expect(reported).toEqual([]);
    expect(sink.frames).toBe(1);
  });

  it("drops the line when the answer's audio arrives just as it is due", async () => {
    const turn = await callerAsks();
    await pass(999);
    await (await speak(turn, 2000)).sent;
    await pass(1);
    await finish(turn);
    await pass(30_000);
    expect(played).toEqual([]);
  });

  it("drops a line still being synthesized when the answer arrives", async () => {
    let ready!: (frames: AudioFrame[]) => void;
    setup({ synthesize: () => new Promise((resolve) => (ready = resolve)) });
    const turn = await callerAsks();
    await pass(1200);
    await (await speak(turn, 500)).sent;
    await finish(turn);
    ready([audio(LINE_MS)]);
    await pass(30_000);
    expect(played).toEqual([]);
  });

  it("says nothing when the caller starts to speak as the line is due", async () => {
    await callerAsks();
    await pass(900);
    line.callerSpeaking();
    // Too short to tell yet: the line waits.
    await pass(200);
    expect(played).toEqual([]);
    line.callerHeard();
    await pass(30_000);
    expect(played).toEqual([]);
  });

  it("neither cuts the line nor starts the silence over for a noise, or a pause of the output", async () => {
    await callerAsks();
    await pass(1200);
    line.callerSpeaking();
    await pass(100);
    line.callerStopped(Date.now());
    output.pause();
    output.resume();
    expect(played).toMatchObject([{ cut: false }]);
    await pass(30_000);
    expect(played[1]!.atMs).toBe(1500 + LINE_MS + 4000);
  });

  it("does not let a sound that is never heard as the caller hold a line back", async () => {
    await callerAsks();
    await pass(900);
    line.callerSpeaking();
    await pass(1000);
    expect(played).toMatchObject([{ atMs: 2000 }]);
  });

  it("stops the line for words too short to be heard, but not for words from before it", async () => {
    await callerAsks();
    line.callerSpeaking();
    line.callerStopped(Date.now());
    await pass(1200);
    // A late transcript of what was said before the line began.
    line.callerWords();
    expect(played).toMatchObject([{ cut: false }]);
    line.callerSpeaking();
    line.callerWords();
    expect(played).toMatchObject([{ cut: true }]);
  });

  it("does not count a line the room could not play, and says it later", async () => {
    let ready = false;
    const texts: number[] = [];
    setup({
      play: () => {
        if (!ready) return null;
        texts.push(since());
        return { done: Promise.resolve(), cut: () => {} };
      },
    });
    await callerAsks();
    await pass(3000);
    expect(reported).toEqual([]);
    ready = true;
    await pass(300);
    expect(texts).toHaveLength(1);
    expect(reported.map((event) => event.data)).toMatchObject([{ line: 1 }]);
  });

  it("stops the line when the caller speaks, and starts the silence over if nothing came of it", async () => {
    await callerAsks();
    await pass(1200);
    line.callerSpeaking();
    line.callerHeard();
    expect(played).toMatchObject([{ cut: true }]);
    await pass(2000);
    expect(played).toHaveLength(1);
    // Words that started no new turn: the turn still waiting is looked after again.
    line.callerStopped(Date.now());
    await pass(3999);
    expect(played).toHaveLength(1);
    await pass(6000);
    expect(played.length).toBeGreaterThan(1);
    expect(played[1]!.text).toBe("Still with you.");
  });

  it("holds the reply until the line playing has ended, and reports when its audio went out", async () => {
    const turn = await callerAsks();
    await pass(1200);
    const { sent } = await speak(turn, 500);
    await pass(0);
    expect(sink.frames).toBe(0);
    await pass(LINE_MS + 350);
    await sent;
    await finish(turn);
    expect(sink.frames).toBe(1);
    expect(played).toMatchObject([{ cut: false }]);
    expect(reported.at(-1)).toEqual({ name: "voice_waiting_ended", data: { lines: 1, sinceCallerMs: 2850 } });
    await pass(30_000);
    expect(played).toHaveLength(1);
  });

  it("sends nothing of a reply that was cut while it waited for the line", async () => {
    const turn = await callerAsks();
    await pass(1200);
    const { sent } = await speak(turn, 500);
    await pass(0);
    output.clearBuffer();
    await pass(0);
    await sent;
    expect(sink.frames).toBe(0);
  });

  it.each(["skip_turn", "end_call"])("says nothing, and stops the line playing, once the model calls %s", async (tool) => {
    const turn = await callerAsks();
    await pass(1200);
    turn.tool(tool);
    await pass(30_000);
    expect(played).toMatchObject([{ cut: true }]);
    turn.end();
    await turn.consumed;
    await pass(30_000);
    expect(played).toHaveLength(1);
  });

  it("speaks again after a long silence behind part of a reply", async () => {
    const turn = await callerAsks();
    await (await speak(turn, 1500)).sent;
    turn.tool("find_order");
    await pass(1500 + 3999);
    expect(played).toEqual([]);
    await pass(1);
    expect(played).toHaveLength(1);
  });

  it("keeps waiting for a reply whose text is ready and whose audio is not", async () => {
    const turn = await callerAsks();
    turn.text("Here it is.");
    turn.end();
    await turn.consumed;
    await pass(3000);
    expect(played).toHaveLength(1);
    const sent = output.captureFrame(audio(500));
    await pass(LINE_MS + 350);
    await sent;
    output.flush();
    await pass(30_000);
    expect(played).toHaveLength(1);
  });

  it("speaks again when the rest of a finished reply takes long to be synthesized", async () => {
    const turn = await callerAsks();
    await (await speak(turn, 500)).sent;
    turn.text("And the second part.");
    turn.end();
    await turn.consumed;
    await pass(500 + 4000);
    expect(played).toHaveLength(1);
  });

  it("adds nothing after a reply whose last text made no sound of its own", async () => {
    const turn = await callerAsks();
    await (await speak(turn, 500)).sent;
    turn.text("\u{1F642}");
    await finish(turn);
    await pass(30_000);
    expect(played).toEqual([]);
  });

  it("lets go of a reply that is cut before any of its audio", async () => {
    const abort = new AbortController();
    const turn = await callerAsks(500, abort.signal);
    turn.text("Here it is.");
    turn.end();
    await turn.consumed;
    abort.abort();
    await pass(30_000);
    expect(played).toEqual([]);
  });

  it("lets go of a turn that ends without a reply", async () => {
    const turn = await callerAsks();
    turn.end();
    await turn.consumed;
    await pass(30_000);
    expect(played).toEqual([]);
  });

  it("never says the same line twice in a row, from one turn to the next", async () => {
    for (let asked = 0; asked < 3; asked++) {
      const turn = await callerAsks();
      await pass(1100);
      const { sent } = await speak(turn, 100);
      await pass(LINE_MS + 350);
      await sent;
      await finish(turn);
      await pass(100);
    }
    expect(played.map(({ text }) => text)).toEqual(["One moment.", "Let me check.", "One moment."]);
  });

  it("measures from the last word, not from the turn's start", async () => {
    await callerAsks(2500);
    await pass(0);
    expect(played.map(({ atMs }) => atMs)).toEqual([2500]);
  });

  it("waits while no line may play", async () => {
    let blocked = true;
    setup({ blocked: () => blocked });
    await callerAsks();
    await pass(5000);
    expect(played).toEqual([]);
    blocked = false;
    await pass(300);
    expect(played).toHaveLength(1);
  });

  it("says nothing in a language it has no lines for", async () => {
    const synthesize = vi.fn(async () => [audio(LINE_MS)]);
    setup({ wording: () => null, synthesize });
    await callerAsks();
    await pass(30_000);
    expect(synthesize).not.toHaveBeenCalled();
    expect(played).toEqual([]);
  });

  it("leaves the silence when a line cannot be synthesized, and logs why", async () => {
    setup({
      synthesize: async () => {
        throw new Error("no voice");
      },
    });
    await callerAsks();
    await pass(30_000);
    expect(played).toEqual([]);
    expect(logged).toContain("waiting line not synthesized: no voice");
  });

  it("stops what plays and says no more once hushed", async () => {
    await callerAsks();
    await pass(1200);
    line.hush();
    await pass(30_000);
    expect(played).toMatchObject([{ cut: true }]);
    expect(played).toHaveLength(1);
  });
});

describe("<Agent waitingLine>", () => {
  const agent = (waitingLine?: unknown) =>
    waitingLineFromTree({ type: "agent-site", props: { waitingLine }, children: [] } as unknown as Parameters<typeof waitingLineFromTree>[0]);

  it("is off unless asked for, with 1.5 s and 4 s when it is", () => {
    expect(agent()).toBeNull();
    expect(agent(false)).toBeNull();
    expect(agent(true)).toEqual({ afterMs: 1500, againAfterMs: 4000 });
    expect(agent({ afterMs: 2000 })).toEqual({ afterMs: 2000, againAfterMs: 4000 });
  });

  it.each([1500, "on", [], { after: 1000 }, { afterMs: 100 }, { againAfterMs: Number.NaN }])("refuses %j", (value) => {
    expect(() => agent(value)).toThrow("<Agent> got waitingLine=");
  });
});

describe("the lines", () => {
  const of = (tts?: string, stt?: string) => waitingWording({ tts: { language: tts }, stt: { language: stt } });

  it("are in the call's language", () => {
    expect(of("de-DE")!.opening[0]).toBe("Einen Moment, bitte.");
    expect(of("en-US")!.opening[0]).toBe("One moment, please.");
    expect(of(undefined, "de-DE,en-US")).toBe(of("de"));
    // Neither set: English, as the default voice is.
    expect(of()).toBe(of("en"));
  });

  it("are missing, not English, for a language without them", () => {
    expect(of("ja-JP")).toBeNull();
  });

  it("differ from each other in every language", () => {
    for (const language of ["en", "de", "fr", "it", "es", "pt", "nl", "pl", "ro"]) {
      const wording = of(language)!;
      const all = [...wording.opening, ...wording.still, wording.apology];
      expect(new Set(all).size).toBe(all.length);
    }
  });
});
