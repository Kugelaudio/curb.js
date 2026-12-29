import { WebSocketServer, type WebSocket } from "ws";

/**
 * A scripted server on the OpenAI Live client-delegation protocol: no model, no key. The model owns the call, so a test plays it: `callerSays` is what it heard (and
 * whether it delegated), `say` what it speaks. It says every commentary, as a report.
 */
export async function startFakeLiveModel(options: { greeting?: string; drops?: boolean; refuses?: number } = {}) {
  const received: Array<Record<string, any>> = [];
  const authorization: Array<string | undefined> = [];
  let socket: WebSocket | null = null;
  let appendedBytes = 0;
  let counter = 0;
  let clockMs = 0;
  const id = (prefix: string) => `${prefix}_${(counter += 1)}`;
  const send = (event: Record<string, unknown>) => {
    if (socket?.readyState === socket?.OPEN) socket?.send(JSON.stringify({ event_id: id("evt"), ...event }));
  };
  const resource = (session: Record<string, any>) => ({
    id: "sess_1",
    expires_at: 4102444800,
    model: "gpt-live-1",
    status: "active",
    audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: session.audio?.output?.voice ?? "marin" } },
    delegation: { type: "client" },
    instructions: session.instructions,
    store: false,
    input: [],
  });

  const transcript = (type: string, delta: string, ms: number) => {
    send({ type, delta, start_ms: clockMs, end_ms: clockMs + ms });
    clockMs += ms;
  };
  const SILENCE_800MS = Buffer.alloc(24 * 2 * 800).toString("base64");
  const say = async (text: string, wordMs = 5) => {
    // A pause longer than LiveKit's 800 ms: this is a new line, not the last one going on.
    clockMs += 1000;
    for (const word of text.split(" ")) {
      transcript("session.output_transcript.delta", `${word} `, wordMs);
      const samples = new Int16Array(24 * wordMs);
      samples.fill(4000);
      send({ type: "session.output_audio.delta", delta: Buffer.from(samples.buffer).toString("base64") });
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    // 800 ms of silent PCM closes LiveKit's FixedGate immediately instead of waiting on AUDIO_TIMEOUT.
    send({ type: "session.output_audio.delta", delta: SILENCE_800MS });
  };

  /** Connections the model refused at the handshake (`refuses`: the HTTP status it answers with). */
  const refused: Array<string | undefined> = [];
  const server = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    ...(options.refuses
      ? {
          verifyClient: (info: { req: { headers: Record<string, string | string[] | undefined> } }, done: (ok: boolean, code?: number) => void) => {
            refused.push(info.req.headers.authorization as string | undefined);
            done(false, options.refuses);
          },
        }
      : {}),
  });
  server.on("connection", (client, request) => {
    socket = client;
    authorization.push(request.headers.authorization);
    client.on("message", (data) => {
      const event = JSON.parse(data.toString()) as Record<string, any>;
      if (event.type === "session.input_audio.append") {
        appendedBytes += Buffer.from(event.audio as string, "base64").length;
        return;
      }
      received.push(event);
      if (event.type === "session.start") {
        send({ type: "session.started", session: resource(event.session), client_event_id: event.event_id });
        if (options.greeting) void say(options.greeting);
        if (options.drops) {
          send({ type: "error", error: { code: "connection_lost", message: "lost", type: "server_error" } });
          send({ type: "session.closed", reason: "connection_lost", session: resource({}), usage: { seconds: 0 } });
        }
      }
      if (event.type === "session.commentary.append") {
        send({ type: "session.commentary.appended", start_ms: clockMs, end_ms: clockMs, client_event_id: event.event_id });
        void say(event.content as string);
      }
      if (event.type === "session.close") {
        send({ type: "session.closed", reason: "close_requested", session: resource({}), usage: { seconds: 1 } });
      }
    });
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as { port: number };
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    received,
    authorization,
    refused,
    appendedBytes: () => appendedBytes,
    say,
    /** The caller's words reached the model; `delegate` hands the turn to the client.
     * `gapMs` is the pause since the prior model event, 1000 ms for a new line by default. */
    callerSays(text: string, { delegate = false, gapMs = 1000 } = {}) {
      clockMs += gapMs;
      transcript("session.input_transcript.delta", text, 500);
      if (delegate) send({ type: "session.delegation.created", offset_ms: clockMs, delegation: { id: id("del"), target: "client", type: "delegation" } });
    },
    start: () => received.find((event) => event.type === "session.start")?.session as Record<string, any>,
    commentary: () => received.filter((event) => event.type === "session.commentary.append") as Array<{ content: string; delegation_id: string | null }>,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
