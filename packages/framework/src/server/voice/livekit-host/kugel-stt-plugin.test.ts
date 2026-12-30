import { APIStatusError, initializeLogger, stt } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { turnLabels, type TurnSpeakers } from "./speaker-labels.js";
import { finalBoundaryMs } from "./turn-boundary.js";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import {
  KugelSTT,
  KugelSttError,
  kugelSttConfigFrame,
  kugelSttUrl,
  type KugelSttPluginConfig,
} from "./kugel-stt-plugin.js";

initializeLogger({ pretty: false, level: "silent" });

/** A stand-in for /v1/audio/transcriptions/stream: records what the client sends, and lets a
 * test send server frames or refuse the upgrade. */
class FakeAsrServer {
  private wss!: WebSocketServer;
  port = 0;
  socket: ServerSocket | null = null;
  /** Upgrades completed so far: a retry shows up as a second connection. */
  connections = 0;
  received: Record<string, unknown>[] = [];
  /** Every connection's socket, and the frames it received, oldest connection first. */
  sockets: ServerSocket[] = [];
  receivedBy: Record<string, unknown>[][] = [];
  /** What the service does on end_of_speech. By default the last turn is over and it closes
   * normally; a test of a turn the client ends sends that turn's frames first. */
  onEndOfSpeech: (socket: ServerSocket) => void = (socket) => socket.close(1000);
  authorization: string | undefined;
  refuseWith: number | null = null;

  /** `autoPong: false` plays a half-open connection that never answers a ping. */
  async start(options: { autoPong?: boolean } = {}): Promise<void> {
    this.wss = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      autoPong: options.autoPong ?? true,
      verifyClient: (_info, done) =>
        this.refuseWith === null ? done(true) : done(false, this.refuseWith, "refused"),
    });
    await new Promise<void>((resolve) => this.wss.once("listening", resolve));
    this.port = (this.wss.address() as { port: number }).port;
    this.wss.on("connection", (socket, request) => {
      this.socket = socket;
      this.connections += 1;
      this.authorization = request.headers.authorization;
      const received: Record<string, unknown>[] = [];
      this.sockets.push(socket);
      this.receivedBy.push(received);
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
        this.received.push(frame);
        received.push(frame);
        if (frame.type === "end_of_speech") this.onEndOfSpeech(socket);
      });
    });
  }

  /** Sends to the newest connection, once it has sent its config frame. */
  async send(frame: Record<string, unknown>): Promise<void> {
    await this.until(() => this.socket !== null && this.received.some((f) => f.type === "config"));
    this.socket!.send(JSON.stringify(frame));
  }

  close(code: number): void {
    this.socket?.close(code);
  }

  async until(predicate: () => boolean): Promise<void> {
    for (let i = 0; i < 1000 && !predicate(); i += 1) await new Promise((r) => setTimeout(r, 2));
    expect(predicate()).toBe(true);
  }

  async stop(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}

const final = (text: string, reason = "model_end_of_turn") => ({
  type: "partial",
  partial_text: text,
  is_final: true,
  model: "kugel-ear-1",
  turn_end_reason: reason,
});
const revision = (text: string) => ({
  type: "alternatives",
  partial_text: text,
  revises_final: true,
  language: "de",
  word_alternatives: [],
});

/** 20 ms of 16 kHz silence. */
const frame = () => new AudioFrame(new Int16Array(320), 16000, 1, 320);

describe("kugel stt plugin", () => {
  let server: FakeAsrServer;
  let config: KugelSttPluginConfig;

  beforeEach(async () => {
    server = new FakeAsrServer();
    await server.start();
    config = { apiBase: `http://127.0.0.1:${server.port}`, apiKey: "test-key", language: ["de"] };
  });
  afterEach(async () => {
    await server.stop();
  });

  /** Opens a stream, feeds it audio, and collects its events until it closes. */
  function open(overrides: Partial<KugelSttPluginConfig> = {}, maxRetry = 0, timeoutMs = 1000) {
    const plugin = new KugelSTT({ ...config, ...overrides });
    const errors: Error[] = [];
    plugin.on("error", (event: { error: Error }) => errors.push(event.error));
    // No retries unless a test asks: a retryable failure would otherwise reconnect for seconds.
    const stream = plugin.stream({ connOptions: { maxRetry, retryIntervalMs: 0, timeoutMs } });
    const events: stt.SpeechEvent[] = [];
    const done = (async () => {
      for await (const event of stream) events.push(event);
    })();
    const feeder = setInterval(() => {
      // KEEP-JUSTIFIED: pushing into a stream the test already closed is not under test.
      try {
        stream.pushFrame(frame());
      } catch {}
    }, 5);
    const close = async () => {
      clearInterval(feeder);
      stream.endInput();
      await done;
    };
    return { stream, events, errors, done, close, stop: () => clearInterval(feeder) };
  }

  it("builds the stream URL and a config frame with only what is set", () => {
    expect(kugelSttUrl("https://api.kugelaudio.com/")).toBe("wss://api.kugelaudio.com/v1/audio/transcriptions/stream");
    expect(kugelSttUrl("http://127.0.0.1:8000")).toBe("ws://127.0.0.1:8000/v1/audio/transcriptions/stream");
    expect(kugelSttConfigFrame({ apiBase: "x", apiKey: "k" })).toEqual({
      type: "config",
      sample_rate: 16000,
      model: "kugel-ear-1",
      word_alternatives: false,
    });
    expect(
      kugelSttConfigFrame({
        apiBase: "x",
        apiKey: "k",
        language: ["de", "en"],
        turnDetection: "kugelturn",
        turnDetectionLevel: "conservative",
        boostedPhrases: ["Beispiel GmbH"],
        dictionaryIds: [],
        projectId: 42,
      }),
    ).toEqual({
      type: "config",
      sample_rate: 16000,
      model: "kugel-ear-1",
      word_alternatives: false,
      language: ["de", "en"],
      turn_detection: "kugelturn",
      turn_detection_level: "conservative",
      boosted_phrases: ["Beispiel GmbH"],
      dictionary_ids: [],
      project_id: 42,
    });
    expect(() => new KugelSTT({ apiBase: "x", apiKey: "k", turnDetection: "vad", turnDetectionLevel: "responsive" })).toThrow(
      KugelSttError,
    );
  });

  it("runs the service without its turn model when the session ends the turn, and lets LiveKit flush the stream", () => {
    // `defineAgent({ turnTaking: { endOfTurn: "pause" } })`. The service drops stretches without
    // speech in "vad" mode and still ends a turn after a second of pause, should the session
    // never flush.
    expect(kugelSttConfigFrame({ apiBase: "x", apiKey: "k", sessionEndsTurn: true }).turn_detection).toBe("vad");
    expect(new KugelSTT({ apiBase: "x", apiKey: "k", sessionEndsTurn: true }).capabilities.manualFlush).toBe(true);
    for (const turnDetection of [undefined, "kugelturn", "vad"] as const) {
      expect(new KugelSTT({ apiBase: "x", apiKey: "k", ...(turnDetection ? { turnDetection } : {}) }).capabilities.manualFlush).toBe(false);
    }
    // The service's own turn options would do nothing then: say so instead of dropping them.
    expect(() => new KugelSTT({ apiBase: "x", apiKey: "k", sessionEndsTurn: true, turnDetectionLevel: "responsive" })).toThrow(
      /endOfTurn: "pause".*turnDetectionLevel/,
    );
    expect(() => new KugelSTT({ apiBase: "x", apiKey: "k", sessionEndsTurn: true, turnDetection: "kugelturn" })).toThrow(
      /endOfTurn: "pause".*turnDetection/,
    );
    // A value the plugin does not know would otherwise be left out of the frame without a word.
    expect(() => new KugelSTT({ apiBase: "x", apiKey: "k", turnDetection: "manual" as "vad" })).toThrow(/turnDetection/);
  });

  it("refuses a revision wait that is not a number of milliseconds, at construction", () => {
    for (const revisionWaitMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, "500" as unknown as number]) {
      expect(() => new KugelSTT({ apiBase: "x", apiKey: "k", revisionWaitMs })).toThrow(/revisionWaitMs/);
    }
    expect(new KugelSTT({ apiBase: "x", apiKey: "k", revisionWaitMs: 0 }).config.revisionWaitMs).toBe(0);
  });

  it("authenticates, sends the config, then base64 PCM16 audio chunks", async () => {
    const call = open();
    await server.until(() => server.received.length >= 3);
    expect(server.authorization).toBe("Bearer test-key");
    expect(server.received[0]).toEqual({
      type: "config",
      sample_rate: 16000,
      model: "kugel-ear-1",
      word_alternatives: false,
      language: "de",
    });
    const chunk = server.received[1] as { type: string; audio_b64: string };
    expect(chunk.type).toBe("audio_chunk");
    expect(Buffer.from(chunk.audio_b64, "base64").length).toBe(1600); // 50 ms at 16 kHz
    await call.close();
    expect(server.received.at(-1)).toEqual({ type: "end_of_speech" });
  });

  it("ends a stream that carried no audio without sending end_of_speech", async () => {
    // A call no caller joined: the stream ends before any audio. end_of_speech on an empty
    // stream is a protocol error (1008), seen every ~40 s from an automated check.
    const plugin = new KugelSTT(config);
    const stream = plugin.stream({ connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 } });
    const done = (async () => {
      for await (const _event of stream) {
        // no events expected
      }
    })();
    await server.until(() => server.received.some((f) => f.type === "config"));
    stream.endInput();
    await done;
    expect(server.received.map((f) => f.type)).toEqual(["config"]);
  });

  it.each([120, undefined, -1, 30_000, "120"])("bounds server time %s on a revised final", async (cost) => {
    const call = open();
    await server.until(() => server.received.length >= 1);
    const before = performance.now();
    await server.send({ ...final("Stepp"), decision_to_final_ms: cost });
    await server.send(revision("Step."));
    await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT));
    const after = performance.now();
    await call.close();
    const event = call.events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)!;
    const processing = cost === 120 ? 120 : 0;
    expect(finalBoundaryMs.get(event)).toBeGreaterThanOrEqual(before - processing);
    expect(finalBoundaryMs.get(event)).toBeLessThanOrEqual(after - processing);
    expect(event.alternatives?.[0]?.text).toBe("Step.");
  });

  it.each([
    [undefined, false],
    ["0", false],
    ["1", true],
  ])("prints the caller's words only with CURB_LOG_CALL_TEXT=1 (%s)", async (setting, printed) => {
    vi.stubEnv("CURB_LOG_CALL_TEXT", setting);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const call = open();
      await server.until(() => server.received.length >= 1);
      await server.send(final("ist max mustermann"));
      await server.send(revision("Ich bin Max Mustermann."));
      await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.END_OF_SPEECH));
      await call.close();
      const lines = log.mock.calls.flat().join("\n");
      expect(/mustermann/i.test(lines)).toBe(printed);
      expect(lines).toContain(printed ? 'stt turn: "Ich bin Max Mustermann."' : "stt turn: [23 chars]");
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("joins a revised transcript to the sent voiced frame without logging its words", async () => {
    vi.stubEnv("CURB_VOICE_TIMING", "1");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const id = "0123456789abcdef0123456789abcdef";
    const call = open();
    try {
      await server.until(() => server.received.some((frame) => frame.type === "audio_chunk"));
      expect(server.received[0]?.report_utterance_timing).toBe(true);
      await server.send({
        ...final("private fixture phrase"),
        utterance_timing: {
          utterance_id: id, last_voiced_sample: 799,
          frame_received_ms: 40, frame_processed_ms: 45, final_handoff_ms: 300,
        },
        turn_end_inference_ms: 12,
      });
      await server.send(revision("private revised fixture phrase"));
      await server.until(() => call.events.some((event) => event.type === stt.SpeechEventType.FINAL_TRANSCRIPT));
      expect(call.events.find((event) => event.type === stt.SpeechEventType.FINAL_TRANSCRIPT)?.requestId).toBe(id);
      const diagnostics = log.mock.calls.flat().filter((line) => String(line).includes("voice-timing")).join("\n");
      expect(diagnostics).toContain(id);
      expect(diagnostics).toContain('"asrScoringMs":12');
      expect(diagnostics).not.toContain("private");
    } finally {
      await call.close();
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("takes the revision as the turn's text and reports partials as interim", async () => {
    const call = open();
    await server.until(() => server.received.length >= 1);
    await server.send({ type: "partial", partial_text: "Meine Mail", is_final: false });
    await server.send(final("ist max mustermann"));
    await server.send(revision("Meine E-Mail ist max.mustermann@example.de."));
    await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.END_OF_SPEECH));
    await call.close();
    expect(call.events.map((e) => [e.type, e.alternatives?.[0]?.text])).toEqual([
      [stt.SpeechEventType.START_OF_SPEECH, undefined],
      [stt.SpeechEventType.INTERIM_TRANSCRIPT, "Meine Mail"],
      [stt.SpeechEventType.FINAL_TRANSCRIPT, "Meine E-Mail ist max.mustermann@example.de."],
      [stt.SpeechEventType.END_OF_SPEECH, undefined],
    ]);
  });

  it("takes the revision the service sends with word_alternatives off before the wait ends", async () => {
    const call = open({ revisionWaitMs: 60_000 });
    await server.until(() => server.received.length >= 1);
    await server.send(final("Name ist Sofia heute"));
    // The frame as the service sends it with word_alternatives false.
    await server.send({
      type: "alternatives",
      partial_text: "mein Name ist Sofia heute",
      new_words: [],
      word_alternatives: [],
      revises_final: true,
      language: "German",
      entities: [],
      hints: { entity_in_progress: false },
      raw_transcript: "mein Name ist Sofia heute",
      is_final: false,
    });
    await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT));
    await call.close();
    expect(call.events.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT).map((e) => e.alternatives?.[0]?.text)).toEqual([
      "mein Name ist Sofia heute",
    ]);
  });

  it("takes a revision sent without word alternatives, whatever its type, before the wait ends", async () => {
    const call = open({ revisionWaitMs: 60_000 });
    await server.until(() => server.received.length >= 1);
    await server.send(final("hier ist max"));
    await server.send({ type: "partial", partial_text: "Hallo, hier ist Max.", revises_final: true, language: "de" });
    await server.send(final("danke"));
    await server.send({ type: "revision", partial_text: "Danke.", revises_final: true });
    await server.until(() => call.events.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT).length >= 2);
    await call.close();
    expect(call.events.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT).map((e) => e.alternatives?.[0]?.text)).toEqual([
      "Hallo, hier ist Max.",
      "Danke.",
    ]);
  });

  it("drops an empty turn together with the words its revision invents", async () => {
    const call = open();
    await server.until(() => server.received.length >= 1);
    await server.send(final("", "silence_timeout"));
    await server.send(revision("Okay."));
    await server.send(final("Ja"));
    await server.send(revision("Ja."));
    await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT));
    await call.close();
    expect(call.events.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT).map((e) => e.alternatives?.[0]?.text)).toEqual([
      "Ja.",
    ]);
  });

  it("lets the fast final stand when no revision arrives in time, and drops the late revision", async () => {
    const call = open({ revisionWaitMs: 50 });
    await server.until(() => server.received.length >= 1);
    await server.send(final("Hallo"));
    await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT));
    await server.send(revision("Hallo, hier ist Max."));
    await server.send(final("Danke"));
    await server.send(revision("Danke."));
    await server.until(() => call.events.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT).length >= 2);
    await call.close();
    expect(call.events.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT).map((e) => e.alternatives?.[0]?.text)).toEqual([
      "Hallo",
      "Danke.",
    ]);
  });

  it("fails the stream when the connection is refused", async () => {
    server.refuseWith = 403;
    const call = open();
    await call.done;
    call.stop();
    expect(call.errors.map((e) => e.message)).toEqual([expect.stringMatching(/refused the connection: HTTP 403/)]);
  });

  it("fails the stream on an error frame", async () => {
    const call = open();
    await server.until(() => server.received.length >= 1);
    await server.send({ error: "Unsupported language", error_code: "VALIDATION_ERROR", code: 422 });
    await call.done;
    call.stop();
    expect(call.errors.map((e) => e.message)).toEqual([expect.stringMatching(/refused the stream: Unsupported language/)]);
  });

  it("fails the stream on a turn_end_reason the protocol does not define", async () => {
    const call = open();
    await server.until(() => server.received.length >= 1);
    await server.send(final("Hallo", "made_up"));
    await call.done;
    call.stop();
    expect(call.errors.map((e) => e.message)).toEqual([expect.stringMatching(/unknown turn_end_reason "made_up"/)]);
  });

  it("retries after a server-side error frame and its 1011 close, then hears the next turn", async () => {
    const call = open({}, 1);
    await server.send({ error: "ASR stream failed", error_code: "INTERNAL_ERROR", code: 500 });
    server.close(1011);
    await server.until(() => server.connections === 2);
    await server.until(() => server.received.filter((f) => f.type === "config").length === 2);
    await server.send(final("Hallo"));
    await server.send(revision("Hallo."));
    await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT));
    await call.close();
    expect(call.errors).toEqual([]);
    expect(call.events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)?.alternatives?.[0]?.text).toBe("Hallo.");
  });

  it("keeps a final that arrived right before a restart close, and reconnects", async () => {
    const call = open({}, 1);
    await server.send(final("Meine Nummer ist 0171"));
    server.close(1012);
    await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT));
    await server.until(() => server.connections === 2);
    await call.close();
    expect(call.errors).toEqual([]);
    expect(call.events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)?.alternatives?.[0]?.text).toBe(
      "Meine Nummer ist 0171",
    );
  });

  it("keeps a final still waiting for its revision when the stream fails, and retries", async () => {
    const call = open({ revisionWaitMs: 60_000 }, 1);
    await server.send(final("Meine Nummer ist 0171"));
    await server.send({ error: "ASR stream failed", error_code: "INTERNAL_ERROR", code: 500 });
    await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT));
    await server.until(() => server.connections === 2);
    await call.close();
    expect(call.errors).toEqual([]);
    expect(call.events.find((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT)?.alternatives?.[0]?.text).toBe(
      "Meine Nummer ist 0171",
    );
  });

  it("does not retry a refused request (a 4xx error frame)", async () => {
    const call = open({}, 1);
    await server.send({ error: "Unsupported language", error_code: "VALIDATION_ERROR", code: 422 });
    await call.done;
    call.stop();
    expect(server.connections).toBe(1);
    expect(call.errors).toHaveLength(1);
  });

  it("drops a turn whose revision is empty", async () => {
    const call = open();
    await server.send(final("äh"));
    await server.send(revision(""));
    await server.send(final("Ja"));
    await server.send(revision("Ja."));
    await server.until(() => call.events.some((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT));
    await call.close();
    expect(call.events.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT).map((e) => e.alternatives?.[0]?.text)).toEqual([
      "Ja.",
    ]);
  });

  it("fails an attempt whose upgrade never completes instead of waiting forever", async () => {
    // Accepts TCP, never answers the HTTP upgrade: a stalled proxy or an overloaded ingress.
    const stalled = createServer(() => {});
    await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
    const port = (stalled.address() as { port: number }).port;
    const call = open({ apiBase: `http://127.0.0.1:${port}` }, 0, 150);
    const started = Date.now();
    await call.done;
    call.stop();
    stalled.closeAllConnections();
    await new Promise<void>((resolve) => stalled.close(() => resolve()));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(call.errors.map((e) => e.message)).toEqual([expect.stringMatching(/connection failed/)]);
  });

  it("reconnects when the server stops answering pings", async () => {
    await server.stop();
    server = new FakeAsrServer();
    await server.start({ autoPong: false });
    const call = open({ apiBase: `http://127.0.0.1:${server.port}`, pingIntervalMs: 50 }, 1);
    await server.until(() => server.connections === 2);
    await call.close();
  });

  describe("when the session ends the turn", () => {
    const finals = (events: stt.SpeechEvent[]) =>
      events.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT).map((e) => e.alternatives?.[0]?.text);
    /** The service's answer to end_of_speech: the turn's fast final, its revision, a normal close. */
    const deliver = (fast: string, revised: string | null) => (socket: ServerSocket) => {
      socket.send(JSON.stringify(final(fast, "client_end_of_speech")));
      if (revised !== null) socket.send(JSON.stringify(revision(revised)));
      socket.close(1000);
    };

    it("ends the turn with end_of_speech on a flush and moves the audio to a new socket", async () => {
      server.onEndOfSpeech = deliver("ich habe eine Frage", "Ich habe eine Frage.");
      const call = open({ sessionEndsTurn: true });
      await server.until(() => server.received.some((f) => f.type === "audio_chunk"));
      call.stream.flush();
      await server.until(() => finals(call.events).length === 1);
      await server.until(() => server.connections === 2 && (server.receivedBy[1]?.length ?? 0) >= 3);
      expect(finals(call.events)).toEqual(["Ich habe eine Frage."]);
      expect(server.receivedBy[0]!.at(-1)).toEqual({ type: "end_of_speech" });
      expect(server.receivedBy[0]!.filter((f) => f.type === "end_of_speech")).toHaveLength(1);
      expect(server.receivedBy[1]!.slice(0, 2).map((f) => f.type)).toEqual(["config", "audio_chunk"]);
      expect(server.receivedBy[1]![0]!.turn_detection).toBe("vad");
      // The next turn is heard on the new socket.
      server.onEndOfSpeech = deliver("danke", "Danke.");
      call.stream.flush();
      await server.until(() => finals(call.events).length === 2);
      await server.until(() => server.connections === 3);
      server.onEndOfSpeech = (socket) => socket.close(1000);
      await call.close();
      expect(finals(call.events)).toEqual(["Ich habe eine Frage.", "Danke."]);
      expect(call.errors).toEqual([]);
    });

    it("lets the fast final stand when the service closes the socket before a revision", async () => {
      server.onEndOfSpeech = deliver("Ja genau", null);
      const call = open({ sessionEndsTurn: true, revisionWaitMs: 60_000 });
      await server.until(() => server.received.some((f) => f.type === "audio_chunk"));
      call.stream.flush();
      await server.until(() => finals(call.events).length === 1);
      server.onEndOfSpeech = (socket) => socket.close(1000);
      await call.close();
      expect(finals(call.events)).toEqual(["Ja genau"]);
      expect(call.errors).toEqual([]);
    });

    it("keeps a turn the service ended itself after its own pause", async () => {
      // The session did not flush (its detector missed the speech): the service's own second
      // of pause ends the turn, and the socket stays open.
      const call = open({ sessionEndsTurn: true });
      await server.until(() => server.received.some((f) => f.type === "audio_chunk"));
      await server.send(final("hallo", "silence_timeout"));
      await server.send(revision("Hallo."));
      await server.until(() => finals(call.events).length === 1);
      expect(server.connections).toBe(1);
      await call.close();
      expect(finals(call.events)).toEqual(["Hallo."]);
      expect(call.errors).toEqual([]);
    });

    it("sends nothing on a flush before any audio", async () => {
      const plugin = new KugelSTT({ ...config, sessionEndsTurn: true });
      const stream = plugin.stream({ connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 } });
      const done = (async () => {
        for await (const _event of stream) {
          // no events expected
        }
      })();
      await server.until(() => server.received.some((f) => f.type === "config"));
      stream.flush();
      stream.pushFrame(frame());
      stream.pushFrame(frame());
      stream.pushFrame(frame());
      await server.until(() => server.received.some((f) => f.type === "audio_chunk"));
      expect(server.connections).toBe(1);
      expect(server.received.some((f) => f.type === "end_of_speech")).toBe(false);
      stream.endInput();
      await done;
    });

    it("still takes the ended turn when the next socket is refused, then fails the attempt", async () => {
      server.onEndOfSpeech = (socket) => setTimeout(() => deliver("meine Nummer", "Meine Nummer ist 0171.")(socket), 50);
      const call = open({ sessionEndsTurn: true });
      await server.until(() => server.received.some((f) => f.type === "audio_chunk"));
      server.refuseWith = 429;
      call.stream.flush();
      await call.done;
      call.stop();
      expect(finals(call.events)).toEqual(["Meine Nummer ist 0171."]);
      expect(call.errors.map((e) => e.message)).toEqual([expect.stringMatching(/refused the connection: HTTP 429/)]);
    });

    it.each([
      ["that never connected", false, 1],
      ["that had connected", true, 0],
    ])("reports a refusal ahead of the retry only for a call %s", async (_name, connectFirst, reported) => {
      server.refuseWith = connectFirst ? null : 429;
      const plugin = new KugelSTT(config);
      const early: unknown[] = [];
      plugin.on("error", (event) => {
        if (event.recoverable && event.error instanceof APIStatusError) early.push(event);
      });
      const stream = plugin.stream({ connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 } });
      const done = (async () => {
        for await (const _event of stream) {
          // no events expected
        }
      })();
      if (connectFirst) {
        await server.until(() => server.connections === 1);
        server.refuseWith = 429;
        server.close(1011);
        stream.endInput();
        await done;
        const next = plugin.stream({ connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 } });
        for await (const _event of next) {
          // refused: the stream ends without an event
        }
      } else {
        await done;
      }
      expect(early).toHaveLength(reported);
    });

    it("retries when the service fails the turn it was asked to end", async () => {
      server.onEndOfSpeech = (socket) => socket.close(1011);
      const call = open({ sessionEndsTurn: true }, 1);
      await server.until(() => server.received.some((f) => f.type === "audio_chunk"));
      call.stream.flush();
      // The socket opened for the next turn, then the retry's.
      await server.until(() => server.connections === 3);
      server.onEndOfSpeech = (socket) => socket.close(1000);
      await call.close();
      expect(call.errors).toEqual([]);
    });

    it("still takes the ended turn when the next socket fails while it is delivered, then retries", async () => {
      // The fast final comes at once; the revision and the close only after the new socket failed.
      server.onEndOfSpeech = (socket) => {
        socket.send(JSON.stringify(final("meine Nummer", "client_end_of_speech")));
        setTimeout(() => {
          socket.send(JSON.stringify(revision("Meine Nummer ist 0171.")));
          socket.close(1000);
        }, 300);
      };
      const call = open({ sessionEndsTurn: true, revisionWaitMs: 60_000 }, 1);
      await server.until(() => server.received.some((f) => f.type === "audio_chunk"));
      call.stream.flush();
      await server.until(() => server.connections === 2 && (server.receivedBy[1]?.length ?? 0) >= 1);
      server.onEndOfSpeech = (socket) => socket.close(1000);
      server.sockets[1]!.close(1012);
      await server.until(() => finals(call.events).length === 1);
      await server.until(() => server.connections === 3);
      await call.close();
      expect(finals(call.events)).toEqual(["Meine Nummer ist 0171."]);
      expect(call.errors).toEqual([]);
    });

    it("waits at the end of the call for a turn that is still being delivered", async () => {
      let first = true;
      server.onEndOfSpeech = (socket) => {
        if (!first) return socket.close(1000);
        first = false;
        setTimeout(() => deliver("auf Wiederhören", "Auf Wiederhören.")(socket), 150);
      };
      const call = open({ sessionEndsTurn: true });
      await server.until(() => server.received.some((f) => f.type === "audio_chunk"));
      call.stream.flush();
      await server.until(() => server.connections === 2);
      await call.close();
      expect(finals(call.events)).toEqual(["Auf Wiederhören."]);
      expect(call.errors).toEqual([]);
    });
  });

  describe("with speakerLabels", () => {
    const labelled = (text: string, turn: number) => ({ ...final(text), turn_index: turn, speaker: null });
    const labels = (turn: number, speaker: string | null, ...parts: [string | null, string][]) => ({
      type: "speaker_labels",
      turn_index: turn,
      speaker,
      speaker_segments: [],
      speaker_parts: parts.map(([who, text]) => ({ speaker: who, text, start_s: 0, end_s: 1 })),
    });
    /** Every answer the labels of the nth final gave, in order. */
    const answers = (events: stt.SpeechEvent[], nth: number): TurnSpeakers[] => {
      const heard: TurnSpeakers[] = [];
      const finals = events.filter((event) => event.type === stt.SpeechEventType.FINAL_TRANSCRIPT);
      turnLabels.get(finals[nth]!)!.listen((speakers) => heard.push(speakers));
      return heard;
    };
    const finals = (events: stt.SpeechEvent[]) =>
      events.filter((event) => event.type === stt.SpeechEventType.FINAL_TRANSCRIPT).length;

    it("asks for labels only when set, and refuses them when the session ends the turn", () => {
      expect(kugelSttConfigFrame({ ...config, speakerLabels: true })).toMatchObject({ speaker_labels: true });
      expect(kugelSttConfigFrame({ ...config, speakerLabels: false })).not.toHaveProperty("speaker_labels");
      expect(() => new KugelSTT({ ...config, speakerLabels: "yes" as never })).toThrow("is true or false");
      expect(() => new KugelSTT({ ...config, speakerLabels: true, sessionEndsTurn: true })).toThrow("drop speakerLabels");
    });

    it("hands the turn over at once and fills in who spoke when the labels settle, the last answer counting", async () => {
      const call = open({ speakerLabels: true });
      await server.send(labelled("Guten Tag. Hallo.", 0));
      await server.send(revision("Guten Tag. Hallo auch."));
      await server.until(() => finals(call.events) === 1);
      const heard = answers(call.events, 0);
      expect(heard).toEqual([]);
      await server.send(labels(0, "S1", ["S1", "Guten Tag."], ["S2", "Hallo."]));
      await server.send(labels(0, "S1", ["S1", "Guten Tag."], ["S2", "Hallo auch."]));
      await server.until(() => heard.length === 2);
      expect(heard[1]).toEqual({
        speaker: "S1",
        parts: [{ speaker: "S1", text: "Guten Tag." }, { speaker: "S2", text: "Hallo auch." }],
      });
      await call.close();
    });

    it("keeps labels that settle before the turn does, and leaves parts out for one speaker", async () => {
      const call = open({ speakerLabels: true, revisionWaitMs: 60_000 });
      await server.send(labelled("Ja.", 0));
      await server.send(labels(0, "S2", ["S2", "Ja."]));
      await server.send(revision("Ja."));
      await server.until(() => finals(call.events) === 1);
      expect(answers(call.events, 0)).toEqual([{ speaker: "S2" }]);
      await call.close();
    });

    it("says nothing for a turn nobody was heard in, and goes on when labels stop", async () => {
      const call = open({ speakerLabels: true });
      await server.send(labelled("Eins.", 0));
      await server.send(revision("Eins."));
      await server.send(labels(0, null, [null, "Eins."]));
      await server.send({ type: "speaker_labels_stopped" });
      await server.send(final("Zwei."));
      await server.send(revision("Zwei."));
      await server.until(() => finals(call.events) === 2);
      expect(answers(call.events, 0)).toEqual([]);
      await call.close();
      expect(call.errors).toEqual([]);
    });

    it("never gives two people the same label across a reconnect", async () => {
      const call = open({ speakerLabels: true }, 1);
      await server.send(labelled("Eins.", 0));
      await server.send(revision("Eins."));
      await server.send(labels(0, "S2", ["S2", "Eins."]));
      await server.until(() => finals(call.events) === 1);
      server.close(1012);
      await server.until(() => server.connections === 2 && server.receivedBy[1]!.length > 0);
      await server.send(labelled("Zwei.", 0));
      await server.send(revision("Zwei."));
      await server.send(labels(0, "S1", ["S1", "Zwei."]));
      await server.until(() => finals(call.events) === 2);
      const second = answers(call.events, 1);
      await server.until(() => second.length === 1);
      expect(answers(call.events, 0)).toEqual([{ speaker: "S2" }]);
      expect(second).toEqual([{ speaker: "S3" }]);
      await call.close();
    });
  });

  it("does not end a turn on a flush when the service detects turns", async () => {
    const call = open();
    await server.until(() => server.received.some((f) => f.type === "audio_chunk"));
    const before = server.received.length;
    call.stream.flush();
    await server.until(() => server.received.length >= before + 3);
    expect(server.received.some((f) => f.type === "end_of_speech")).toBe(false);
    expect(server.connections).toBe(1);
    await call.close();
  });
});
