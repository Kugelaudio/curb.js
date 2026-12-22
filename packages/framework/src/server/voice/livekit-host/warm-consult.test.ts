import { ParticipantKind } from "@livekit/rtc-node";
import { llm, voice, type VAD } from "@livekit/agents";
import { describe, expect, it, vi } from "vitest";
import type { ConsultTargetEvent } from "../../../blocks/transfer-call/warm.js";
import type { CallSessionStart, VoiceCallRoom } from "../call-room.js";
import type { VoiceProviders } from "../providers.js";
import type { CallParticipant } from "./call-opening.js";
import { createWarmTransferHost, joinConsultRoom, startConsultLeg } from "./warm-consult.js";

const TICKET = { url: "wss://realtime.example", token: "secret-token" };

function fakeRoom() {
  const log: string[] = [];
  const joined = new Set<(participant: CallParticipant | undefined) => void>();
  const left = new Set<(participant: CallParticipant | undefined) => void>();
  const lost = new Set<(reason: string) => void>();
  const present = new Map<string, CallParticipant>();
  let started: CallSessionStart | null = null;
  const room: VoiceCallRoom = {
    name: "consult-t-1",
    participants: () => present.values(),
    onParticipantConnected: (listener) => void joined.add(listener),
    onParticipantDisconnected: (listener) => void left.add(listener),
    onDisconnected: (listener) => void lost.add(listener),
    startSession: async (start) => {
      started = start;
      log.push("start");
    },
    publishTransferTrack: async () => {
      throw new Error("no transfer track in a consultation");
    },
    disconnect: async () => {
      log.push("disconnect");
      for (const listener of lost) listener("CLIENT_INITIATED");
    },
  };
  return {
    room,
    log,
    agent: () => started!.agent,
    join: (identity: string, kind = ParticipantKind.SIP) => {
      const participant = { identity, kind } as CallParticipant;
      present.set(identity, participant);
      for (const listener of joined) listener(participant);
    },
    leave: (identity: string) => {
      const participant = present.get(identity);
      present.delete(identity);
      for (const listener of left) listener(participant);
    },
    lose: (reason: string) => lost.forEach((listener) => listener(reason)),
  };
}

function fakeSession(log: string[]) {
  let finishPlayout: () => void = () => {};
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const session = {
    on: (event: string, listener: (event: unknown) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    say: vi.fn((text: string) => {
      log.push(`say ${text}`);
      const playout = new Promise<void>((resolve) => (finishPlayout = resolve));
      return {
        interrupt: () => {
          log.push("interrupt");
          finishPlayout();
        },
        waitForPlayout: () => playout,
      };
    }),
    close: async () => void log.push("session closed"),
  };
  return {
    session: session as unknown as voice.AgentSession,
    played: () => finishPlayout(),
    /** The session reports one of its events. */
    emit: (event: string, payload: unknown) => (listeners.get(event) ?? []).forEach((listener) => listener(payload)),
  };
}

const providers = (log: string[]) =>
  ({
    stt: { close: async () => void log.push("stt closed") },
    tts: { close: async () => void log.push("tts closed") },
  }) as unknown as VoiceProviders;

async function leg() {
  const fake = fakeRoom();
  const voiceSession = fakeSession(fake.log);
  const consult = await startConsultLeg({
    room: fake.room,
    providers: providers(fake.log),
    vad: {} as VAD,
    env: {},
    log: (line) => fake.log.push(line),
    createSession: () => voiceSession.session,
  });
  const events: ConsultTargetEvent[] = [];
  return { fake, voiceSession, consult, events, listen: () => consult.onTarget((event) => events.push(event)) };
}

const userTurn = (text: string) => llm.ChatMessage.create({ role: "user", content: text });

describe("joinConsultRoom", () => {
  it("joins a LiveKit room or a relay call as the ticket's URL says", async () => {
    const { room } = fakeRoom();
    const connectLivekit = vi.fn(async () => ({ room, disconnect: async () => {} }));
    const openRelay = vi.fn(async () => ({ room, disconnect: async () => {} }));
    await expect(joinConsultRoom(TICKET, "t-1", { connectLivekit, openRelay })).resolves.toBe(room);
    expect(connectLivekit).toHaveBeenCalledWith(TICKET);
    await joinConsultRoom({ url: "curb-relay+wss://relay.example", token: "x" }, "t-1", { connectLivekit, openRelay });
    expect(openRelay).toHaveBeenCalledTimes(1);
  });

  it("gives up after the join time and leaves a room that is joined too late, never naming the token", async () => {
    vi.useFakeTimers();
    try {
      let joined: (value: { room: VoiceCallRoom; disconnect(): Promise<void> }) => void = () => {};
      const disconnect = vi.fn(async () => {});
      const joining = joinConsultRoom(TICKET, "t-1", {
        timeoutMs: 1000,
        connectLivekit: () => new Promise((resolve) => (joined = resolve)),
      });
      const failed = expect(joining).rejects.toThrow(/consultation room .* took longer than 1 s/);
      await vi.advanceTimersByTimeAsync(1000);
      await failed;
      await joining.catch((error: Error) => expect(error.message).not.toContain("secret-token"));
      joined({ room: fakeRoom().room, disconnect });
      await vi.advanceTimersByTimeAsync(0);
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startConsultLeg", () => {
  it("tells of the person's arrival, each turn and their leaving, kept until someone listens", async () => {
    const { fake, events, listen } = await leg();
    fake.join("sip_consult-1");
    await expect(fake.agent().onUserTurnCompleted(new llm.ChatContext(), userTurn(" Yes, put them through. "))).rejects.toBeInstanceOf(
      voice.StopResponse,
    );
    listen();
    fake.leave("sip_consult-1");
    expect(events).toEqual([{ type: "joined" }, { type: "turn", text: "Yes, put them through." }, { type: "left" }]);
  });

  describe("when the person began to speak", () => {
    const state = (newState: "speaking" | "listening") => ({ oldState: newState === "speaking" ? "listening" : "speaking", newState });
    const turn = async (consult: Awaited<ReturnType<typeof leg>>, text: string) => {
      await consult.fake.agent().onUserTurnCompleted(new llm.ChatContext(), userTurn(text)).catch(() => {});
    };
    const at = (iso: string) => vi.setSystemTime(new Date(iso));
    const speaks = (consult: Awaited<ReturnType<typeof leg>>, newState: "speaking" | "listening") =>
      consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state(newState));
    const transcribed = (consult: Awaited<ReturnType<typeof leg>>, transcript: string) =>
      consult.voiceSession.emit(voice.AgentSessionEventTypes.UserInputTranscribed, { transcript, isFinal: false });

    it("comes with the turn those words complete", async () => {
      vi.useFakeTimers();
      try {
        const consult = await leg();
        consult.listen();
        consult.fake.join("sip_consult-1");
        at("2026-01-01T10:00:00.000Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("speaking"));
        at("2026-01-01T10:00:00.400Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("listening"));
        at("2026-01-01T10:00:01.200Z");
        await turn(consult, "Ja, hallo?");
        expect(consult.events).toEqual([
          { type: "joined" },
          { type: "turn", text: "Ja, hallo?", beganAt: Date.parse("2026-01-01T10:00:00.000Z") },
        ]);
        // The next turn starts anew: with no start heard, it names none.
        await turn(consult, "Yes.");
        expect(consult.events.at(-1)).toEqual({ type: "turn", text: "Yes." });
      } finally {
        vi.useRealTimers();
      }
    });

    it("is forgotten when no turn followed it: a cough during a line is not the start of the answer after it", async () => {
      vi.useFakeTimers();
      try {
        const consult = await leg();
        consult.listen();
        consult.fake.join("sip_consult-1");
        // A cough while the agent speaks: speech starts and stops, and no turn comes of it.
        at("2026-01-01T10:00:03.000Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("speaking"));
        at("2026-01-01T10:00:03.300Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("listening"));
        // The answer, ten seconds later.
        at("2026-01-01T10:00:13.000Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("speaking"));
        at("2026-01-01T10:00:13.600Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("listening"));
        at("2026-01-01T10:00:14.000Z");
        await turn(consult, "Yes, put them through.");
        expect(consult.events.at(-1)).toEqual({
          type: "turn",
          text: "Yes, put them through.",
          beganAt: Date.parse("2026-01-01T10:00:13.000Z"),
        });

        // The same cough, and an answer whose start was not heard at all: no start is named.
        at("2026-01-01T10:00:20.000Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("speaking"));
        at("2026-01-01T10:00:20.300Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("listening"));
        at("2026-01-01T10:00:30.000Z");
        await turn(consult, "Yes.");
        expect(consult.events.at(-1)).toEqual({ type: "turn", text: "Yes." });
      } finally {
        vi.useRealTimers();
      }
    });

    it("is the answer's own when a cough near the end of a line came a second before it", async () => {
      vi.useFakeTimers();
      try {
        const consult = await leg();
        consult.listen();
        consult.fake.join("sip_consult-1");
        // A short burst with no words in it, just before the agent's line ends at :10.
        at("2026-01-01T10:00:09.600Z");
        speaks(consult, "speaking");
        at("2026-01-01T10:00:09.800Z");
        speaks(consult, "listening");
        // The yes, a second after the line: a turn of the cough's would long have ended.
        at("2026-01-01T10:00:11.000Z");
        speaks(consult, "speaking");
        at("2026-01-01T10:00:11.500Z");
        speaks(consult, "listening");
        at("2026-01-01T10:00:12.000Z");
        await turn(consult, "Yes.");
        expect(consult.events.at(-1)).toEqual({ type: "turn", text: "Yes.", beganAt: Date.parse("2026-01-01T10:00:11.000Z") });
      } finally {
        vi.useRealTimers();
      }
    });

    it("is kept for words whose turn comes late, however long after and whatever they say meanwhile", async () => {
      vi.useFakeTimers();
      try {
        const consult = await leg();
        consult.listen();
        consult.fake.join("sip_consult-1");
        // Words over the agent's line: speech recognition has heard them, their turn is not complete.
        at("2026-01-01T10:00:09.000Z");
        speaks(consult, "speaking");
        at("2026-01-01T10:00:09.500Z");
        transcribed(consult, "Ja");
        at("2026-01-01T10:00:09.800Z");
        speaks(consult, "listening");
        // They speak again two seconds later, before that turn has come.
        at("2026-01-01T10:00:11.800Z");
        speaks(consult, "speaking");
        at("2026-01-01T10:00:12.100Z");
        await turn(consult, "Ja, hallo?");
        expect(consult.events.at(-1)).toEqual({ type: "turn", text: "Ja, hallo?", beganAt: Date.parse("2026-01-01T10:00:09.000Z") });
      } finally {
        vi.useRealTimers();
      }
    });

    it("is the first start when they pause inside what they say", async () => {
      vi.useFakeTimers();
      try {
        const consult = await leg();
        consult.listen();
        consult.fake.join("sip_consult-1");
        at("2026-01-01T10:00:00.000Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("speaking"));
        at("2026-01-01T10:00:00.300Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("listening"));
        at("2026-01-01T10:00:00.800Z");
        consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, state("speaking"));
        at("2026-01-01T10:00:01.500Z");
        await turn(consult, "Ja ... hallo?");
        expect(consult.events.at(-1)).toMatchObject({ beganAt: Date.parse("2026-01-01T10:00:00.000Z") });
      } finally {
        vi.useRealTimers();
      }
    });

    describe("is when the speech began, not when the detector confirmed it", () => {
      /** The detector reports a start once 150 ms of speech are confirmed, a frame later. */
      const CONFIRMED_AFTER_MS = 160;
      /** The agent's line ended here; the transfer's overlap margin is 300 ms (`warm.ts`). */
      const lineEndedAt = Date.parse("2026-01-01T10:00:10.000Z");
      const OVERLAP_MS = 300;
      const backdated = (newState: "speaking" | "listening", speechTimestamp: number) => ({
        ...state(newState),
        speechTimestamp,
        createdAt: Date.now(),
      });

      it.each([
        ["just before the overlap limit, and is taken as spoken over the line", 290, true],
        ["just after the overlap limit, and is taken as an answer to it", 310, false],
      ])("a reply begun %s", async (_, beganAfterLineMs, overlapped) => {
        vi.useFakeTimers();
        try {
          const consult = await leg();
          consult.listen();
          consult.fake.join("sip_consult-1");
          const began = lineEndedAt + beganAfterLineMs;
          vi.setSystemTime(began + CONFIRMED_AFTER_MS);
          consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, backdated("speaking", began));
          vi.setSystemTime(began + 900);
          consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, backdated("listening", began + 600));
          await turn(consult, "Yes.");
          const { beganAt } = consult.events.at(-1) as { beganAt?: number };
          expect(beganAt).toBe(began);
          expect(beganAt! < lineEndedAt + OVERLAP_MS).toBe(overlapped);
        } finally {
          vi.useRealTimers();
        }
      });

      it("forgets a wordless burst from when it ended, not from when its end was reported", async () => {
        vi.useFakeTimers();
        try {
          const consult = await leg();
          consult.listen();
          consult.fake.join("sip_consult-1");
          // A cough from :09.600 to :09.800, its end reported after the detector's silence.
          at("2026-01-01T10:00:09.760Z");
          consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, backdated("speaking", Date.parse("2026-01-01T10:00:09.600Z")));
          at("2026-01-01T10:00:10.050Z");
          consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, backdated("listening", Date.parse("2026-01-01T10:00:09.800Z")));
          // The answer begins 850 ms after the cough's sound ended (a turn of its own would have
          // ended 800 ms after it), but 760 ms after both were reported.
          at("2026-01-01T10:00:10.810Z");
          consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, backdated("speaking", Date.parse("2026-01-01T10:00:10.650Z")));
          at("2026-01-01T10:00:11.500Z");
          consult.voiceSession.emit(voice.AgentSessionEventTypes.UserStateChanged, backdated("listening", Date.parse("2026-01-01T10:00:11.300Z")));
          await turn(consult, "Yes.");
          expect(consult.events.at(-1)).toEqual({ type: "turn", text: "Yes.", beganAt: Date.parse("2026-01-01T10:00:10.650Z") });
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  it("takes a person already in the room, and never an agent, as the person", async () => {
    const fake = fakeRoom();
    fake.join("agent-observer", ParticipantKind.AGENT);
    fake.join("sip_consult-1");
    const voiceSession = fakeSession(fake.log);
    const consult = await startConsultLeg({
      room: fake.room,
      providers: providers(fake.log),
      vad: {} as VAD,
      env: {},
      log: () => {},
      createSession: () => voiceSession.session,
    });
    const events: ConsultTargetEvent[] = [];
    consult.onTarget((event) => events.push(event));
    fake.leave("agent-observer");
    expect(events).toEqual([{ type: "joined" }]);
  });

  it("speaks interruptibly, stops a line on abort, and closes everything once", async () => {
    const { fake, voiceSession, consult, events, listen } = await leg();
    listen();
    const said = consult.say("Can you take a call about a parcel?");
    expect(voiceSession.session.say).toHaveBeenCalledWith("Can you take a call about a parcel?", { allowInterruptions: true });
    voiceSession.played();
    await said;
    const controller = new AbortController();
    const second = consult.say("Shall I put them through?", controller.signal);
    controller.abort();
    await second;
    expect(fake.log).toContain("interrupt");
    await Promise.all([consult.close(), consult.close()]);
    expect(fake.log.filter((line) => line === "disconnect")).toHaveLength(1);
    expect(fake.log).toEqual(expect.arrayContaining(["session closed", "stt closed", "tts closed"]));
    // Its own leaving is not the room being lost.
    expect(events).toEqual([]);
  });

  it("reports a room lost under it", async () => {
    const { fake, events, listen } = await leg();
    listen();
    fake.lose("SERVER_SHUTDOWN");
    expect(events).toEqual([{ type: "lost", message: "the agent lost the consultation room (SERVER_SHUTDOWN)" }]);
  });
});

describe("createWarmTransferHost", () => {
  it("passes the call's facts to whoever listens", () => {
    const host = createWarmTransferHost({
      hold: () => () => {},
      pause: () => () => {},
      ask: async () => ({ text: "", toolCalls: [] }),
      openConsult: async () => {
        throw new Error("unused");
      },
      leave: async () => {},
    });
    const heard: string[] = [];
    const stop = host.onCallerLeft(() => heard.push("caller left"));
    host.onHandedOff(() => heard.push("handed off"));
    host.callerLeft();
    host.handedOff();
    stop();
    host.callerLeft();
    expect(heard).toEqual(["caller left", "handed off"]);
  });
});
