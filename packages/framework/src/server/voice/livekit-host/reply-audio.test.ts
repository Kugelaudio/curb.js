import { initializeLogger, voice } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { describe, expect, it } from "vitest";
import { createReplyAudio, type ReplyAudioStart, type ReplySpeech } from "./reply-audio.js";

/** The call's side of the output: what arrived, in order, and a way to report a segment's playout. */
class Sink extends voice.AudioOutput {
  readonly log: string[] = [];
  constructor() {
    super(24_000, undefined, { pause: true });
  }
  override async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
    this.log.push("frame");
  }
  override flush(): void {
    super.flush();
    this.log.push("flush");
  }
  clearBuffer(): void {
    this.log.push("clear");
  }
  played(interrupted: boolean, playbackPosition = 1): void {
    this.onPlaybackFinished({ playbackPosition, interrupted });
  }
}

initializeLogger({ pretty: false, level: "silent" });

const frame = () => new AudioFrame(new Int16Array(480), 24_000, 1, 480);

function setup() {
  let current: string | undefined;
  const started: ReplyAudioStart[] = [];
  const sink = new Sink();
  const replies = createReplyAudio({
    currentSpeech: () => current,
    started: (start) => {
      started.push(start);
      sink.log.push(`start ${start.replyId}`);
    },
  });
  const output = replies.output(sink);
  const speech = (id: string): ReplySpeech & { chatItems: { id: string }[]; interrupted: boolean } => {
    const created = { id, chatItems: [] as { id: string }[], interrupted: false };
    replies.speechCreated(created);
    current = id;
    return created;
  };
  /** One segment of `frames` frames, flushed. */
  const segment = async (frames = 2) => {
    for (let i = 0; i < frames; i += 1) await output.captureFrame(frame());
    output.flush();
  };
  return { replies, output, sink, started, speech, segment, noSpeech: () => (current = undefined) };
}

describe("which reply the agent's audio is", () => {
  it("names each segment before its first frame, by the speech playing it", async () => {
    const t = setup();
    t.speech("speech_a");
    await t.segment();
    // A reply with a tool call speaks again within the same speech.
    await t.segment(1);
    t.speech("speech_b");
    await t.segment(1);
    expect(t.sink.log).toEqual([
      "start speech_a", "frame", "frame", "flush",
      "start speech_a.2", "frame", "flush",
      "start speech_b", "frame", "flush",
    ]);
    expect(t.started).toEqual([
      { replyId: "speech_a", speechId: "speech_a" },
      { replyId: "speech_a.2", speechId: "speech_a" },
      { replyId: "speech_b", speechId: "speech_b" },
    ]);
  });

  it("gives audio no speech plays an ID of its own, never another reply's", async () => {
    const t = setup();
    t.noSpeech();
    await t.segment(1);
    await t.segment(1);
    expect(t.started.map((s) => s.replyId)).toEqual(["reply_1", "reply_2"]);
  });

  it("names the segment that was cut for an interrupted reply", async () => {
    const t = setup();
    const a = t.speech("speech_a");
    await t.segment();
    t.sink.played(false);
    const b = t.speech("speech_b");
    await t.segment();
    t.output.clearBuffer();
    t.sink.played(true);
    b.chatItems.push({ id: "item_b" });
    a.chatItems.push({ id: "item_a" });
    expect(t.replies.interruptedReply("item_b")).toBe("speech_b");
    // It played to its end: there is nothing of it to bind a cut to.
    expect(t.replies.interruptedReply("item_a")).toBeNull();
    expect(t.replies.interruptedReply("unknown")).toBeNull();
    // The same by speech, for a reply LiveKit committed no item of.
    expect(t.replies.interruptedSpeech("speech_b")).toBe("speech_b");
    expect(t.replies.interruptedSpeech("speech_a")).toBeNull();
  });

  it("keeps a frame between a clear and its flush in the cut segment", async () => {
    const t = setup();
    const a = t.speech("speech_a");
    await t.output.captureFrame(frame());
    t.output.clearBuffer();
    // One more frame was already on its way when the reply was cut.
    await t.output.captureFrame(frame());
    t.output.flush();
    t.sink.played(true);
    const b = t.speech("speech_b");
    await t.segment();
    t.output.clearBuffer();
    t.sink.played(true);
    a.chatItems.push({ id: "item_a" });
    b.chatItems.push({ id: "item_b" });
    expect(t.started.map((s) => s.replyId)).toEqual(["speech_a", "speech_b"]);
    expect(t.replies.interruptedReply("item_a")).toBe("speech_a");
    expect(t.replies.interruptedReply("item_b")).toBe("speech_b");
  });

  it("names none when the reply was cut before its next step spoke", async () => {
    const t = setup();
    const a = t.speech("speech_a");
    await t.segment();
    t.sink.played(false);
    // The tool ran, then the caller spoke before the second step's audio began.
    t.output.clearBuffer();
    a.chatItems.push({ id: "step_1" }, { id: "step_2" });
    expect(t.replies.interruptedReply("step_2")).toBeNull();
  });

  it("keeps each segment's loudest level apart, also once the next reply plays", async () => {
    const t = setup();
    const level = (speechDbfs: number) => ({ speechDbfs, thresholdDbfs: -21 });
    t.speech("speech_a");
    await t.segment();
    t.replies.heard(level(-30));
    t.replies.heard(level(-12));
    t.replies.heard(level(-25));
    // Still playing: a cut with no ID yet is this segment's.
    expect(t.replies.levelOf(null, "speech_a")).toEqual(level(-12));
    t.sink.played(false);
    // The step after its tool call has not spoken: the earlier one's level is not it.
    expect(t.replies.levelOf(null, "speech_a")).toBeUndefined();
    t.speech("speech_b");
    await t.segment();
    t.replies.heard(level(-15));
    expect(t.replies.levelOf("speech_a", "speech_a")).toEqual(level(-12));
    expect(t.replies.levelOf("speech_b", "speech_b")).toEqual(level(-15));
    // Stopped before it spoke, or no speech known.
    expect(t.replies.levelOf(null, "speech_c")).toBeUndefined();
    expect(t.replies.levelOf(null, undefined)).toBeUndefined();
  });

  it("names the reply a pause stopped, once", async () => {
    const t = setup();
    t.speech("speech_a");
    await t.segment();
    t.output.pause();
    t.output.resume();
    expect(t.replies.pausedReply()).toBe("speech_a");
    expect(t.replies.pausedReply()).toBeNull();
  });

  it("names the reply a pause held back from its first frame, and none for a pause nothing followed", async () => {
    const t = setup();
    t.speech("speech_a");
    await t.segment();
    t.sink.played(false);
    t.output.pause();
    expect(t.replies.pausedReply()).toBeNull();
    t.output.pause();
    t.speech("speech_b");
    await t.segment(1);
    expect(t.replies.pausedReply()).toBe("speech_b");
  });

  it("counts none of a reply as reaching the caller when its audio arrives while the output is paused", async () => {
    const t = setup();
    const reply = t.speech("speech_a");
    t.output.pause();
    await t.segment(1);
    expect(t.replies.reached("speech_a")).toBe(false);
    // LiveKit lets the output play again before it drops the audio of a speech it interrupted.
    reply.interrupted = true;
    t.output.resume();
    t.output.clearBuffer();
    expect(t.replies.reached("speech_a")).toBe(false);
  });

  it("counts a reply a pause held back as reaching the caller once the output plays again", async () => {
    const t = setup();
    t.speech("speech_a");
    t.output.pause();
    await t.segment(1);
    t.output.resume();
    expect(t.replies.reached("speech_a")).toBe(true);
  });

  it("counts a segment cut with nothing played as unheard, and a turn with any segment played as heard", async () => {
    const t = setup();
    t.speech("speech_a");
    await t.segment();
    t.sink.played(true, 0);
    expect(t.replies.reached("speech_a")).toBe(false);
    t.speech("speech_b");
    await t.segment();
    t.sink.played(false);
    await t.segment();
    t.sink.played(true, 0);
    expect(t.replies.reached("speech_b")).toBe(true);
  });
});
