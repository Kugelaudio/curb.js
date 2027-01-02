import { PlayoutQueue, type PlayoutEvent } from "../../../preview/voice/pcm.js";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { initializeLogger, voice } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket, WebSocketServer } from "ws";
import { LOCAL_VOICE_INPUT_SAMPLE_RATE, LOCAL_VOICE_OUTPUT_SAMPLE_RATE } from "../../../local-voice-wire.js";
import { createLocalVoiceCall, LocalVoiceCalls, PageAudioInput, PageAudioOutput } from "./local-call-room.js";
import { createSynchronizer } from "./synchronizer.js";

/** 20 ms of silence at the agent's output rate. */
function outputFrame(): AudioFrame {
  const samples = LOCAL_VOICE_OUTPUT_SAMPLE_RATE / 50;
  return new AudioFrame(new Int16Array(samples), LOCAL_VOICE_OUTPUT_SAMPLE_RATE, 1, samples);
}

function finished(output: PageAudioOutput): Promise<{ playbackPosition: number; interrupted: boolean }> {
  return new Promise((resolve) => output.once(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, resolve));
}

/** The page's end of the socket: what the agent sent it, and a way to answer. */
class FakePage extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Array<Buffer | Record<string, unknown>> = [];
  closedWith: number | null = null;
  send(data: Buffer | string): void {
    this.sent.push(typeof data === "string" ? (JSON.parse(data) as Record<string, unknown>) : data);
  }
  close(code: number): void {
    this.closedWith = code;
    this.readyState = 3;
    this.emit("close");
  }
  say(message: Record<string, unknown>): void {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

// The voice host initializes the agents logger at import; these tests construct sinks alone.
initializeLogger({ pretty: false, level: "warn" });

afterEach(() => vi.restoreAllMocks());

/** What the server logged at error level, colour codes and all. */
function captureErrors(): ReturnType<typeof vi.spyOn> {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  return vi.spyOn(console, "error").mockImplementation(() => undefined);
}

describe("PageAudioOutput", () => {
  it("sends the voice as PCM and finishes a segment when the page says it played", async () => {
    const sent: unknown[] = [];
    const output = new PageAudioOutput((message) => sent.push(message));
    await output.captureFrame(outputFrame());
    await output.captureFrame(outputFrame());
    expect(sent).toHaveLength(2);
    expect(Buffer.isBuffer(sent[0])).toBe(true);
    expect((sent[0] as Buffer).byteLength).toBe((LOCAL_VOICE_OUTPUT_SAMPLE_RATE / 50) * 2);

    const done = finished(output);
    output.flush();
    expect(sent.at(-1)).toEqual({ type: "audio_flush" });
    output.report({ type: "playout_done", playedMs: 40 });
    await expect(done).resolves.toEqual({ playbackPosition: 0.04, interrupted: false });
  });

  it("cuts a barge-in at what the page reports played, not at what was pushed", async () => {
    const sent: unknown[] = [];
    const output = new PageAudioOutput((message) => sent.push(message));
    for (let i = 0; i < 10; i += 1) await output.captureFrame(outputFrame());

    const done = finished(output);
    output.clearBuffer();
    expect(sent.at(-1)).toEqual({ type: "audio_clear" });
    // The flush after a clear does not open a second wait on the same segment.
    output.flush();
    expect(sent.filter((message) => (message as { type?: string }).type === "audio_flush")).toHaveLength(0);
    output.report({ type: "playout_cleared", playedMs: 60 });
    await expect(done).resolves.toEqual({ playbackPosition: 0.06, interrupted: true });
  });

  it("falls back to the clock, loudly, when the page leaves mid-segment", async () => {
    const errors = captureErrors();
    const output = new PageAudioOutput(() => undefined);
    await output.captureFrame(outputFrame());
    const done = finished(output);
    output.flush();
    output.pageLeft();
    const event = await done;
    expect(event.playbackPosition).toBeLessThanOrEqual(0.02);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("the page left"));
  });

  it("plays a waiting line as a segment of its own, and holds the reply until the page played it", async () => {
    const sent: unknown[] = [];
    const output = new PageAudioOutput((message) => sent.push(message));
    const started = vi.fn();
    output.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, started);

    const aside = output.aside([outputFrame(), outputFrame()])!;
    expect(sent.at(-1)).toEqual({ type: "audio_flush" });
    const reply = output.captureFrame(outputFrame());
    const before = sent.length;
    expect(started).not.toHaveBeenCalled();

    output.report({ type: "playout_done", playedMs: 40 });
    await aside.done;
    await reply;
    expect(sent.length).toBe(before + 1);
    expect(started).toHaveBeenCalledTimes(1);
  });

  it("tells the page to drop a waiting line that is cut", async () => {
    const sent: unknown[] = [];
    const output = new PageAudioOutput((message) => sent.push(message));
    const aside = output.aside([outputFrame()])!;
    aside.cut();
    expect(sent.at(-1)).toEqual({ type: "audio_clear" });
    output.report({ type: "playout_cleared", playedMs: 0 });
    await aside.done;
  });

  it("leaves a line inside a reply out of what the page says of the reply played", async () => {
    const sent: unknown[] = [];
    const output = new PageAudioOutput((message) => sent.push(message));
    await output.captureFrame(outputFrame());
    await output.aside([outputFrame(), outputFrame()])!.done;
    await output.captureFrame(outputFrame());

    const done = finished(output);
    output.flush();
    // 20 ms of reply, the 40 ms line, 20 ms of reply.
    output.report({ type: "playout_done", playedMs: 80 });
    const { playbackPosition } = await done;
    expect(playbackPosition).toBeCloseTo(0.04, 3);
  });

  it("says when a waiting line cannot be played now", async () => {
    const output = new PageAudioOutput(() => undefined);
    await output.captureFrame(outputFrame());
    output.hold();
    expect(output.aside([outputFrame()])).toBeNull();
  });

  it("refuses audio at a rate the page does not play", async () => {
    const output = new PageAudioOutput(() => undefined);
    const wrong = new AudioFrame(new Int16Array(480), 48_000, 1, 480);
    await expect(output.captureFrame(wrong)).rejects.toThrow("24000 Hz mono");
  });
});

describe("PageAudioOutput, held for a sound that may be the caller", () => {
  type Sent = Buffer | { type: string };
  const kinds = (sent: Sent[]) => sent.map((message) => (Buffer.isBuffer(message) ? "pcm" : message.type));
  const bytes = (sent: Sent[]) => sent.reduce((sum, message) => sum + (Buffer.isBuffer(message) ? message.byteLength : 0), 0);
  const frameBytes = (LOCAL_VOICE_OUTPUT_SAMPLE_RATE / 50) * 2;

  /** An output that has sent ten frames, 200 ms. */
  async function speaking() {
    const sent: Sent[] = [];
    const output = new PageAudioOutput((message) => sent.push(message));
    for (let i = 0; i < 10; i += 1) await output.captureFrame(outputFrame());
    return { sent, output };
  }

  it("silences the page, then plays on from where it stopped", async () => {
    const { sent, output } = await speaking();
    expect(output.hold()).toBe(true);
    expect(sent.at(-1)).toEqual({ type: "audio_clear" });
    sent.length = 0;
    await output.captureFrame(outputFrame());
    output.report({ type: "playout_cleared", playedMs: 60 });
    expect(sent).toEqual([]);

    const done = finished(output);
    output.release();
    // The 140 ms the page dropped, and the frame that came while it was silent.
    expect(bytes(sent)).toBe(8 * frameBytes);
    output.flush();
    output.report({ type: "playout_done", playedMs: 160 });
    await expect(done).resolves.toEqual({ playbackPosition: 0.22, interrupted: false });
  });

  it("waits for the page to say what it played before playing on", async () => {
    const { sent, output } = await speaking();
    output.hold();
    sent.length = 0;
    output.release();
    expect(sent).toEqual([]);
    output.report({ type: "playout_cleared", playedMs: 200 });
    // Nothing left to play: only the silence that keeps the page's segment open.
    expect(kinds(sent)).toEqual(["pcm"]);
    sent.length = 0;
    await output.captureFrame(outputFrame());
    expect(kinds(sent)).toEqual(["pcm"]);
  });

  it("flushes what it held when the reply had already been flushed", async () => {
    const { sent, output } = await speaking();
    output.flush();
    output.hold();
    output.report({ type: "playout_cleared", playedMs: 100 });
    sent.length = 0;
    output.release();
    expect(kinds(sent)).toEqual(["pcm", "pcm", "pcm", "pcm", "pcm", "audio_flush"]);
  });

  it("cuts a held reply at what was played before the hold", async () => {
    const { sent, output } = await speaking();
    output.hold();
    output.report({ type: "playout_cleared", playedMs: 60 });
    const done = finished(output);
    sent.length = 0;
    output.clearBuffer();
    await expect(done).resolves.toEqual({ playbackPosition: 0.06, interrupted: true });
    expect(bytes(sent)).toBe(0);
  });

  /** An output and a page that answers as the real one does: from its `PlayoutQueue`, and not at
   * all to a clear or a flush with no segment open. */
  function withPage() {
    const queue = new PlayoutQueue(LOCAL_VOICE_OUTPUT_SAMPLE_RATE);
    const answers: PlayoutEvent[] = [];
    const sent: Sent[] = [];
    const output: PageAudioOutput = new PageAudioOutput((message) => {
      sent.push(message);
      if (Buffer.isBuffer(message)) return queue.enqueue(new Float32Array(message.byteLength / 2));
      if (message.type === "audio_flush") queue.flush();
      if (message.type === "audio_clear") {
        const cleared = queue.clear();
        if (cleared) answers.push(cleared);
      }
    });
    /** The page plays `ms` of what it has, and everything it has to say reaches the server. */
    const play = (ms: number) => {
      const event = queue.render(new Float32Array((ms * LOCAL_VOICE_OUTPUT_SAMPLE_RATE) / 1000));
      if (event) answers.push(event);
      for (const { type, playedMs } of answers.splice(0))
        output.report({ type: type === "drained" ? "playout_done" : "playout_cleared", playedMs });
    };
    const say = async (frames: number) => {
      for (let i = 0; i < frames; i += 1) await output.captureFrame(outputFrame());
    };
    return { output, sent, play, say, queue };
  }

  it("is not thrown off by a reply that drained just before the hold's clear", async () => {
    const { output, play, say, queue } = withPage();
    await say(5);
    const first = finished(output);
    output.flush();
    // The page drains; its report is still on the way when the hold goes out.
    const drained = queue.render(new Float32Array(LOCAL_VOICE_OUTPUT_SAMPLE_RATE))!;
    output.hold();
    output.report({ type: "playout_done", playedMs: drained.playedMs });
    await expect(first).resolves.toMatchObject({ interrupted: false });

    await say(10);
    const second = finished(output);
    play(60);
    output.clearBuffer();
    play(0);
    await expect(second).resolves.toEqual({ playbackPosition: 0.06, interrupted: true });
  });

  it.each(["flush", "clear", "hold"] as const)("still gets an answer to a %s after playing on with nothing left", async (next) => {
    const { output, play, say } = withPage();
    await say(5);
    // Everything pushed has played; the segment stays open for a slow voice.
    play(100);
    output.hold();
    output.release();
    play(0);
    const done = finished(output);
    if (next === "flush") {
      output.flush();
      play(100);
      await expect(done).resolves.toEqual({ playbackPosition: 0.1, interrupted: false });
      return;
    }
    if (next === "hold") {
      output.hold();
      play(0);
      output.release();
      await say(1);
    }
    output.clearBuffer();
    play(0);
    await expect(done).resolves.toMatchObject({ interrupted: true });
  });

  it("plays on by the clock when the hold's clear is never answered", async () => {
    vi.useFakeTimers();
    try {
      const { sent, output } = await speaking();
      output.hold();
      sent.length = 0;
      output.release();
      await vi.advanceTimersByTimeAsync(500);
      expect(bytes(sent)).toBeGreaterThan(0);
      // An answer that comes after all is not a barge-in.
      const done = finished(output);
      output.flush();
      output.report({ type: "playout_cleared", playedMs: 0 });
      output.report({ type: "playout_done", playedMs: 200 });
      await expect(done).resolves.toMatchObject({ interrupted: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["cut while held", "cut after playing on"])("stops pacing the words while held: %s", async (when) => {
    const { output, play, say } = withPage();
    let pacing = true;
    output.pacing = { pause: () => void (pacing = false), resume: () => void (pacing = true) };
    let pacingAtCut: boolean | undefined;
    output.once(voice.AudioOutput.EVENT_PLAYBACK_FINISHED, () => void (pacingAtCut = pacing));
    await say(10);
    play(60);
    output.hold();
    expect(pacing).toBe(false);
    play(0);
    if (when === "cut after playing on") {
      output.release();
      expect(pacing).toBe(true);
    }
    const done = finished(output);
    output.clearBuffer();
    play(0);
    await done;
    expect(pacingAtCut).toBe(when === "cut after playing on");
    expect(pacing).toBe(true);
  });

  it("has nothing to hold before and after a reply", async () => {
    const output = new PageAudioOutput(() => undefined);
    expect(output.hold()).toBe(false);
    await output.captureFrame(outputFrame());
    const done = finished(output);
    output.flush();
    output.report({ type: "playout_done", playedMs: 20 });
    await done;
    expect(output.hold()).toBe(false);
  });
});

describe("PageAudioInput", () => {
  it("turns the page's PCM frames into 16 kHz audio frames for the session", async () => {
    const input = new PageAudioInput();
    const reader = input.stream.getReader();
    input.push(Buffer.from(new Int16Array([1, -2, 3, -4]).buffer));
    const { value } = await reader.read();
    expect(value?.sampleRate).toBe(LOCAL_VOICE_INPUT_SAMPLE_RATE);
    expect(Array.from(value?.data ?? [])).toEqual([1, -2, 3, -4]);
    expect(() => input.push(Buffer.alloc(3))).toThrow("not 16-bit PCM");
    reader.releaseLock();
    await input.close();
  });
});

describe("createLocalVoiceCall", () => {
  it("has the page as its one participant while its socket is attached", () => {
    captureErrors();
    const call = createLocalVoiceCall("local-test");
    const joined = vi.fn();
    const left = vi.fn();
    call.room.onParticipantConnected(joined);
    call.room.onParticipantDisconnected(left);
    expect([...call.room.participants()]).toEqual([]);

    const page = new FakePage();
    call.attach(page as unknown as WebSocket);
    expect([...call.room.participants()]).toEqual([{ identity: "browser" }]);
    expect(joined).toHaveBeenCalledTimes(1);

    page.close(1000);
    expect([...call.room.participants()]).toEqual([]);
    expect(left).toHaveBeenCalledTimes(1);
  });

  it("plays the agent's own track on the page, at the page's rate, until the page says it played", async () => {
    captureErrors();
    const call = createLocalVoiceCall("local-track");
    const page = new FakePage();
    call.attach(page as unknown as WebSocket);
    const track = await call.room.publishTransferTrack();

    // 100 ms of the line at the 48 kHz a TTS voice is resampled to for the track.
    for (let i = 0; i < 5; i += 1) await track.captureFrame(new AudioFrame(new Int16Array(960).fill(1000), 48_000, 1, 960));
    let played: boolean | undefined;
    const playout = track.waitForPlayout().then((outcome) => (played = outcome));
    await vi.waitFor(() => expect(page.sent.at(-1)).toEqual({ type: "audio_flush" }));
    const pcm = page.sent.filter((message): message is Buffer => Buffer.isBuffer(message));
    const samples = pcm.reduce((total, chunk) => total + chunk.byteLength / 2, 0);
    expect(samples).toBeGreaterThan(LOCAL_VOICE_OUTPUT_SAMPLE_RATE * 0.09);
    expect(samples).toBeLessThanOrEqual(LOCAL_VOICE_OUTPUT_SAMPLE_RATE * 0.1);
    expect(played).toBeUndefined();

    page.say({ type: "playout_done", playedMs: 100 });
    await playout;
    expect(played).toBe(true);
    await call.room.disconnect();
    await expect(call.room.publishTransferTrack()).rejects.toThrow("has ended");
  });

  it("logs a malformed frame from the page instead of ending the call", () => {
    const errors = captureErrors();
    const call = createLocalVoiceCall("local-bad");
    const page = new FakePage();
    call.attach(page as unknown as WebSocket);
    page.say({ type: "nonsense" });
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("Unknown local voice message"));
    expect(page.closedWith).toBeNull();
  });
});

describe("the agent's own track on a local call, played only when the page says so", () => {
  async function playing() {
    captureErrors();
    const call = createLocalVoiceCall("local-cut");
    const page = new FakePage();
    call.attach(page as unknown as WebSocket);
    const track = await call.room.publishTransferTrack();
    await track.captureFrame(outputFrame());
    const playout = track.waitForPlayout();
    await vi.waitFor(() => expect(page.sent.at(-1)).toEqual({ type: "audio_flush" }));
    return { page, track, playout };
  }

  it("a page that cleared it did not play it", async () => {
    const { page, playout } = await playing();
    page.say({ type: "playout_cleared", playedMs: 5 });
    await expect(playout).resolves.toBe(false);
  });

  it("a page that left did not play it", async () => {
    const { page, playout } = await playing();
    page.close(1001);
    await expect(playout).resolves.toBe(false);
  });

  it.each([
    ["took over from the first", () => {}],
    ["came after the first had closed", (first: FakePage) => first.close(1001)],
  ])("a page that %s mid-line did not hear all of it, though it says it played", async (_case, between) => {
    captureErrors();
    const call = createLocalVoiceCall("local-replaced");
    const first = new FakePage();
    call.attach(first as unknown as WebSocket);
    const track = await call.room.publishTransferTrack();
    await track.captureFrame(outputFrame());
    between(first);
    const second = new FakePage();
    call.attach(second as unknown as WebSocket);
    await track.captureFrame(outputFrame());
    const playout = track.waitForPlayout();
    await vi.waitFor(() => expect(second.sent.at(-1)).toEqual({ type: "audio_flush" }));
    second.say({ type: "playout_done", playedMs: 40 });
    await expect(playout).resolves.toBe(false);

    // The next line went to the new page alone: its word counts again.
    await track.captureFrame(outputFrame());
    const next = track.waitForPlayout();
    await vi.waitFor(() => expect(second.sent.filter((m) => !Buffer.isBuffer(m) && m.type === "audio_flush")).toHaveLength(2));
    second.say({ type: "playout_done", playedMs: 20 });
    await expect(next).resolves.toBe(true);
  });

  it("a page that came after the first closed before the line began did not hear its start, though it says it played", async () => {
    captureErrors();
    const call = createLocalVoiceCall("local-dropped");
    const first = new FakePage();
    call.attach(first as unknown as WebSocket);
    const track = await call.room.publishTransferTrack();
    first.close(1001);
    await track.captureFrame(outputFrame()); // to no page
    const second = new FakePage();
    call.attach(second as unknown as WebSocket);
    await track.captureFrame(outputFrame());
    const playout = track.waitForPlayout();
    await vi.waitFor(() => expect(second.sent.at(-1)).toEqual({ type: "audio_flush" }));
    second.say({ type: "playout_done", playedMs: 20 });
    await expect(playout).resolves.toBe(false);
  });

  it("a page that never answered did not play it, however long ago it was sent", async () => {
    vi.useFakeTimers();
    try {
      const { playout } = await playing();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(playout).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LocalVoiceCalls.upgrade", () => {
  it("hands a socket only to the call whose token it carries", () => {
    const calls = new LocalVoiceCalls();
    const call = calls.open();
    const handleUpgrade = vi.fn();
    const wss = { handleUpgrade } as unknown as WebSocketServer;
    const socket = { end: vi.fn() } as unknown as Duplex & { end: ReturnType<typeof vi.fn> };
    const request = (query: string) => ({ url: `/voice/local?${query}` }) as IncomingMessage;

    calls.upgrade(wss, request(`call=${call.id}&token=wrong`), socket, Buffer.alloc(0));
    expect(handleUpgrade).not.toHaveBeenCalled();
    expect(socket.end).toHaveBeenCalledWith(expect.stringContaining("404"));

    calls.upgrade(wss, request(`call=${call.id}&token=${call.token}`), socket, Buffer.alloc(0));
    expect(handleUpgrade).toHaveBeenCalledTimes(1);

    calls.close(call.id);
    calls.upgrade(wss, request(`call=${call.id}&token=${call.token}`), socket, Buffer.alloc(0));
    expect(handleUpgrade).toHaveBeenCalledTimes(1);
  });
});

describe("createSynchronizer", () => {
  it("loads LiveKit's transcription synchronizer from the installed @livekit/agents", async () => {
    const output = new PageAudioOutput(() => undefined);
    const text = { captureText: vi.fn(async () => undefined), flush: vi.fn(), onAttached: vi.fn(), onDetached: vi.fn() };
    const synchronizer = await createSynchronizer(output, text);
    expect(synchronizer.audioOutput).toBeInstanceOf(voice.AudioOutput);
    expect(synchronizer.textOutput).toBeDefined();
    await synchronizer.close();
  });
});
