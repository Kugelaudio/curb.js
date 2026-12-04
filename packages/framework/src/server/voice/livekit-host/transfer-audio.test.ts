import { EventEmitter } from "node:events";
import { AudioFrame, ParticipantKind, RoomEvent, TrackSource, type Room, type TrackPublishOptions } from "@livekit/rtc-node";
import { TRANSFER_TARGET_IDENTITY_PREFIX } from "./transfer-handoff.js";
import { describe, expect, it } from "vitest";
import {
  HOLD_FREQUENCIES_HZ,
  RINGBACK_FREQUENCY_HZ,
  TRANSFER_AUDIO_SAMPLE_RATE,
  createTransferAudio,
  holdFrames,
  publishTransferTrack,
  ringbackFrames,
  roomTrack,
  type TransferAudioSink,
} from "./transfer-audio.js";

const RATE = TRANSFER_AUDIO_SAMPLE_RATE;

function take<T>(frames: Iterable<T>, count: number): T[] {
  const out: T[] = [];
  for (const frame of frames) {
    out.push(frame);
    if (out.length === count) break;
  }
  return out;
}

const samplesOf = (frames: AudioFrame[]) => frames.flatMap((frame) => [...frame.data]);
const peak = (samples: number[]) => samples.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);

/** A sink that records what reached it; its playout resolves when the test says so. */
function fakeSink() {
  const captured: AudioFrame[] = [];
  const events: string[] = [];
  let played: () => void = () => {};
  let playoutAsked: () => void = () => {};
  /** Resolves when the code under test starts waiting for playout: an event, not a sleep. */
  const waitingForPlayout = new Promise<void>((resolve) => (playoutAsked = resolve));
  const sink: TransferAudioSink = {
    captureFrame: async (frame) => {
      captured.push(frame);
      // Yield like a real source does, so a loop of captures interleaves with the test.
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    waitForPlayout: () => {
      events.push("waitForPlayout");
      const playout = new Promise<boolean>((resolve) => (played = () => resolve(true)));
      playoutAsked();
      return playout;
    },
    clearQueue: () => events.push("clearQueue"),
    close: async () => void events.push("close"),
  };
  return { sink, captured, events, waitingForPlayout, play: () => played() };
}

function speech(count: number): AudioFrame[] {
  return Array.from({ length: count }, () => new AudioFrame(new Int16Array(960).fill(1000), RATE, 1, 960));
}

async function* frames(list: AudioFrame[]) {
  yield* list;
}

function setup() {
  const fake = fakeSink();
  let published = 0;
  const audio = createTransferAudio({
    publish: async () => {
      published += 1;
      return fake.sink;
    },
    synthesize: () => frames(speech(3)),
    log: () => {},
  });
  return { ...fake, audio, published: () => published };
}

describe("one stream taking the track from another", () => {
  /** A track like LiveKit's: it refuses a frame while it is still taking another. */
  function strictSink() {
    let taking = false;
    const captured: AudioFrame[] = [];
    const sink: TransferAudioSink = {
      captureFrame: async (frame) => {
        if (taking) throw new Error("InvalidState - failed to capture frame");
        taking = true;
        // A full queue: the frame is taken once there is room for it.
        await new Promise((resolve) => setTimeout(resolve, 15));
        taking = false;
        captured.push(frame);
      },
      waitForPlayout: async () => true,
      clearQueue: () => {},
      close: async () => {},
    };
    return { sink, captured };
  }
  const withLog = (sink: TransferAudioSink) => {
    const logged: string[] = [];
    const audio = createTransferAudio({
      publish: async () => sink,
      synthesize: () => frames(speech(3)),
      log: (message) => logged.push(message),
    });
    return { audio, logged };
  };

  it("an announcement plays though the hold tone before it was still handing over a frame", async () => {
    const { sink, captured } = strictSink();
    const { audio, logged } = withLog(sink);
    audio.hold();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const before = captured.length;
    await audio.announce("I am putting you through.");
    // Every frame of the announcement was taken: the last three are its own, at speech level.
    expect(captured.length).toBeGreaterThanOrEqual(before + 3);
    expect(captured.slice(-3).every((frame) => frame.data[0] === 1000)).toBe(true);
    expect(logged).toEqual([]);
    await audio.close();
  });

  it("the ringback of a second transfer attempt plays right after the first attempt's was stopped", async () => {
    const { sink, captured } = strictSink();
    const { audio, logged } = withLog(sink);
    const stopFirst = audio.ringback();
    await new Promise((resolve) => setTimeout(resolve, 40));
    stopFirst();
    const before = captured.length;
    // What a handler does that tries another number at once, with no announcement in between.
    const stopSecond = audio.ringback();
    await new Promise((resolve) => setTimeout(resolve, 80));
    stopSecond();
    expect(logged).toEqual([]);
    expect(captured.length).toBeGreaterThan(before + 1);
    expect(captured.slice(before + 1).some((frame) => peak([...frame.data]) > 3000)).toBe(true);
    await audio.close();
  });

  it("a ringback plays though the hold tone before it was still handing over a frame", async () => {
    const { sink, captured } = strictSink();
    const { audio, logged } = withLog(sink);
    audio.hold();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const stopRingback = audio.ringback();
    await new Promise((resolve) => setTimeout(resolve, 80));
    stopRingback();
    expect(logged).toEqual([]);
    // The ringback's tone reached the track: a tenth of full scale, louder than the hold tone.
    expect(captured.some((frame) => peak([...frame.data]) > 3000)).toBe(true);
    await audio.close();
  });
});

describe("ringbackFrames", () => {
  it("rings the European way: 425 Hz, 1 s on, 4 s off, at about -20 dBFS", () => {
    const cadence = take(ringbackFrames(), 10 * (RATE / 960)); // two whole cycles of 20 ms frames
    const firstCycle = cadence.slice(0, cadence.length / 2);
    const on = samplesOf(firstCycle.slice(0, 50));
    const off = samplesOf(firstCycle.slice(50));
    expect(firstCycle.every((frame) => frame.sampleRate === RATE && frame.channels === 1)).toBe(true);
    expect(off.every((sample) => sample === 0)).toBe(true);
    // -20 dBFS: a tenth of full scale.
    expect(peak(on) / 32767).toBeGreaterThan(0.09);
    expect(peak(on) / 32767).toBeLessThanOrEqual(0.1);
    let crossings = 0;
    for (let i = 1; i < on.length; i += 1) if ((on[i - 1]! < 0) !== (on[i]! < 0)) crossings += 1;
    expect(Math.abs(crossings / 2 - RINGBACK_FREQUENCY_HZ)).toBeLessThanOrEqual(2);
    // The second cycle starts the tone again.
    expect(peak(samplesOf(cadence.slice(250, 300)))).toBeGreaterThan(0);
  });
});

describe("holdFrames", () => {
  it("plays two soft falling notes every 4 s, unlike a ringback", () => {
    const cycle = take(holdFrames(), 2 * 200); // two cycles of 4 s in 20 ms frames
    const first = samplesOf(cycle.slice(0, 200));
    expect(peak(first) / 32767).toBeGreaterThan(0.04);
    expect(peak(first) / 32767).toBeLessThanOrEqual(0.05);
    const crossingsIn = (samples: number[]) => {
      let crossings = 0;
      for (let i = 1; i < samples.length; i += 1) if ((samples[i - 1]! < 0) !== (samples[i]! < 0)) crossings += 1;
      return crossings;
    };
    // 240 ms per note: the first falls on frames 0-11, the second starts after a 60 ms gap.
    const high = samplesOf(cycle.slice(0, 12));
    const low = samplesOf(cycle.slice(15, 27));
    expect(Math.abs(crossingsIn(high) / 2 / 0.24 - HOLD_FREQUENCIES_HZ[0])).toBeLessThanOrEqual(5);
    expect(Math.abs(crossingsIn(low) / 2 / 0.24 - HOLD_FREQUENCIES_HZ[1])).toBeLessThanOrEqual(5);
    expect(samplesOf(cycle.slice(30, 200)).every((sample) => sample === 0)).toBe(true);
    expect(peak(samplesOf(cycle.slice(200, 212)))).toBeGreaterThan(0);
  });
});

describe("transfer audio", () => {
  it("holds until stopped", async () => {
    const { audio, captured, events } = setup();
    const stop = audio.hold();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(peak(samplesOf(captured))).toBeGreaterThan(0);
    stop();
    expect(events).toContain("clearQueue");
  });

  it("says the announcement and resolves only once it has played", async () => {
    const { audio, captured, events, waitingForPlayout, play, published } = setup();
    let done = false;
    const announced = audio.announce("One moment, I am connecting you.").then(() => (done = true));
    await waitingForPlayout;
    expect(captured).toHaveLength(3);
    expect(events).toEqual(["waitForPlayout"]);
    // Every pending callback has run; the announcement still waits on its playout.
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    play();
    await announced;
    expect(done).toBe(true);
    expect(published()).toBe(1);
  });

  it("rings until stopped, and the stop silences what is already queued", async () => {
    const { audio, captured, events } = setup();
    const stop = audio.ringback();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(captured.length).toBeGreaterThan(0);
    expect(peak(samplesOf(captured))).toBeGreaterThan(0);
    stop();
    expect(events).toContain("clearQueue");
    const after = captured.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(captured.length).toBeLessThanOrEqual(after + 1);
  });

  it("stops the ringback on stop() (hand off) and on close() (call end)", async () => {
    for (const end of ["stop", "close"] as const) {
      const { audio, captured, events } = setup();
      audio.ringback();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await (end === "stop" ? audio.stop() : audio.close());
      const after = captured.length;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(captured.length).toBeLessThanOrEqual(after + 1);
      expect(events).toContain("clearQueue");
      if (end === "close") {
        expect(events).toContain("close");
        // After the call ended nothing plays again.
        audio.ringback();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(captured.length).toBeLessThanOrEqual(after + 1);
      }
    }
  });

  it("publishes its track once, on prepare or first use", async () => {
    const { audio, published } = setup();
    await audio.prepare();
    await audio.prepare();
    audio.ringback()();
    expect(published()).toBe(1);
  });
});

describe("publishTransferTrack", () => {
  /** A connected room with a caller in it, whose agent publishes with `publish`, and that emits what the test says. */
  function fakeRoom(publish: (track: { name: string }, options: TrackPublishOptions) => void) {
    return Object.assign(new EventEmitter(), {
      isConnected: true,
      remoteParticipants: new Map([["caller", { identity: "caller", kind: ParticipantKind.STANDARD }]]),
      localParticipant: { publishTrack: async (track: { name: string }, options: TrackPublishOptions) => void publish(track, options) },
    }) as unknown as Room & EventEmitter;
  }

  it("publishes as a microphone, so a participant recording of the agent includes it", async () => {
    // LiveKit's participant egress records a participant's camera and microphone tracks only;
    // a track published without a source arrives as SOURCE_UNKNOWN and is left out of it.
    const published: { name: string; options: TrackPublishOptions }[] = [];
    const room = fakeRoom((track, options) => published.push({ name: track.name, options }));
    const sink = await publishTransferTrack(room);
    await sink.close();
    expect(published).toHaveLength(1);
    expect(published[0]?.name).toBe("transfer_audio");
    expect(published[0]?.options.source).toBe(TrackSource.SOURCE_MICROPHONE);
  });

  it("does not count a line the caller hung up on as played, and stops listening once closed", async () => {
    const room = fakeRoom(() => {});
    const sink = await publishTransferTrack(room);
    await sink.captureFrame(new AudioFrame(new Int16Array(960), 48_000, 1, 960));
    // A transfer target leaving is not the caller leaving.
    room.emit(RoomEvent.ParticipantDisconnected, { identity: `${TRANSFER_TARGET_IDENTITY_PREFIX}1`, kind: ParticipantKind.SIP });
    expect(await sink.waitForPlayout()).toBe(true);
    await sink.captureFrame(new AudioFrame(new Int16Array(960), 48_000, 1, 960));
    room.emit(RoomEvent.ParticipantDisconnected, { identity: "caller", kind: ParticipantKind.STANDARD });
    expect(await sink.waitForPlayout()).toBe(false);
    await sink.close();
    expect(room.listenerCount(RoomEvent.ParticipantDisconnected)).toBe(0);
  });

  it("does not count a line as played when the last caller left while its track was publishing", async () => {
    const room = fakeRoom(() => {
      room.remoteParticipants.delete("caller");
      room.emit(RoomEvent.ParticipantDisconnected, { identity: "caller", kind: ParticipantKind.STANDARD });
    });
    const sink = await publishTransferTrack(room);
    await sink.captureFrame(new AudioFrame(new Int16Array(960), 48_000, 1, 960));
    expect(await sink.waitForPlayout()).toBe(false);
    await sink.close();
  });

  it("stops listening when its track cannot be published", async () => {
    const room = fakeRoom(() => {
      throw new Error("no room");
    });
    await expect(publishTransferTrack(room)).rejects.toThrow("no room");
    expect(room.listenerCount(RoomEvent.ParticipantDisconnected)).toBe(0);
  });
});

describe("the room's track says whether it played to its end", () => {
  /** An `AudioSource` whose queue drains on `drain()`, and at once on a clear, as rtc-node's does. */
  function source() {
    let drain: () => void = () => {};
    return {
      drain: () => drain(),
      captureFrame: async () => {},
      waitForPlayout: () => new Promise<void>((resolve) => (drain = resolve)),
      clearQueue: () => drain(),
      close: async () => {},
    };
  }

  const inCall = (departures = () => 0, present = () => true) => ({ connected: () => true, present, departures });

  it("played, with the agent still in the room", async () => {
    const audio = source();
    const playout = roomTrack(audio, inCall()).waitForPlayout();
    audio.drain();
    await expect(playout).resolves.toBe(true);
  });

  it("cleared before its end", async () => {
    const track = roomTrack(source(), inCall());
    const playout = track.waitForPlayout();
    track.clearQueue();
    await expect(playout).resolves.toBe(false);
  });

  it("drained after the agent left the room", async () => {
    const audio = source();
    const playout = roomTrack(audio, { ...inCall(), connected: () => false }).waitForPlayout();
    audio.drain();
    await expect(playout).resolves.toBe(false);
  });

  it("drained after the caller hung up during it", async () => {
    const audio = source();
    let departures = 0;
    const track = roomTrack(audio, inCall(() => departures));
    await track.captureFrame(new AudioFrame(new Int16Array(960), 48_000, 1, 960));
    departures += 1;
    const playout = track.waitForPlayout();
    audio.drain();
    await expect(playout).resolves.toBe(false);
  });

  it("played to a caller who stayed, though another left before it began", async () => {
    const audio = source();
    let departures = 1;
    const track = roomTrack(audio, inCall(() => departures));
    departures += 1;
    await track.captureFrame(new AudioFrame(new Int16Array(960), 48_000, 1, 960));
    const playout = track.waitForPlayout();
    audio.drain();
    await expect(playout).resolves.toBe(true);
  });

  it("drained in a room the last caller had left before its first frame", async () => {
    const audio = source();
    const track = roomTrack(audio, inCall(undefined, () => false));
    await track.captureFrame(new AudioFrame(new Int16Array(960), 48_000, 1, 960));
    const playout = track.waitForPlayout();
    audio.drain();
    await expect(playout).resolves.toBe(false);
  });
});
