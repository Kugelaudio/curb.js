import { createElement } from "react";
import { EventEmitter } from "node:events";
import { ParticipantKind as NodeParticipantKind, type RpcInvocationData } from "@livekit/rtc-node";
import { ConnectionState, ParticipantKind, RoomEvent, RpcError, type Room } from "livekit-client";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, AgentSiteRuntime, useAgentInfo, useShowUi, useUiAction } from "../index.js";
import { AgentSession } from "../agent-session.js";
import { signUiToken } from "../server/voice/livekit-host/ui-token.js";
import { AppMessages } from "../messages.js";
import { kugelaudio } from "../providers.js";
import { attachClientMessages, type MessagingRoom } from "../server/voice/livekit-host/messages.js";
import { OrderAgent } from "../test-fixtures/interactive-ui/agent.js";
import { SessionSettings } from "../session-settings.js";
import { CLIENT_MESSAGE_RPC_ERRORS, CURB_UI_TOPIC, MAX_CLIENT_MESSAGE_BYTES, type UiSnapshot, type UiScope } from "../wire.js";
import { AgentRefusedError, AgentUnavailableError, connectAgent, connectAgentUi } from "./index.js";

/**
 * `curb/client` against the REAL agent-side bridge, joined by an in-memory LiveKit: the
 * client's RPCs reach the bridge's registered methods, and the agent's text streams reach the
 * client's topic handler. Only the transport is fake.
 */

const AGENT = "agent-1";
const UI_SECRET = "test-secret-for-interactive-ui-signature";

function fakeLivekit(options: { agentPresent?: boolean; roomName?: string; runtime?: AgentSiteRuntime } = {}) {
  let state = ConnectionState.Connected;
  const pushes: string[][] = [];
  const roomName = options.roomName ?? "room";
  const methods = new Map<string, (data: RpcInvocationData) => Promise<string>>();
  const textHandlers = new Map<string, (reader: { readAll(): Promise<string> }, from: { identity: string }) => void>();
  const events = new EventEmitter();
  const remote = new Map<string, { identity: string; kind: ParticipantKind }>();
  const performRpc = vi.fn(async (params: { destinationIdentity: string; method: string; payload: string }) => {
    if (!remote.has(params.destinationIdentity)) throw new Error(`no participant ${params.destinationIdentity}`);
    const handler = methods.get(params.method);
    if (handler === undefined) throw new Error(`unsupported method ${params.method}`);
    return handler({ requestId: "r", callerIdentity: "user", method: params.method, payload: params.payload, responseTimeout: 10_000 });
  });
  const client = {
    get state() { return state; },
    remoteParticipants: remote,
    localParticipant: { performRpc },
    on: (event: string, listener: (...args: unknown[]) => void) => events.on(event, listener),
    off: (event: string, listener: (...args: unknown[]) => void) => events.off(event, listener),
    registerTextStreamHandler: (topic: string, handler: never) => {
      if (textHandlers.has(topic)) throw new Error(`a handler for ${topic} is already registered`);
      textHandlers.set(topic, handler);
    },
    unregisterTextStreamHandler: (topic: string) => void textHandlers.delete(topic),
  } as unknown as Room;

  const sendText = (text: string, from = AGENT, topic = "curb.message") =>
    textHandlers.get(topic)?.({ readAll: async () => text }, { identity: from });
  const agentRoom: MessagingRoom = {
    localParticipant: {
      registerRpcMethod: (method, handler) => void methods.set(method, handler),
      unregisterRpcMethod: (method) => void methods.delete(method),
      sendText: async (text, sendOptions) => {
        if (sendOptions?.destinationIdentities !== undefined) {
          pushes.push(sendOptions.destinationIdentities);
          if (!sendOptions.destinationIdentities.includes("user")) return;
        }
        if (state === ConnectionState.Connected) sendText(text, AGENT, sendOptions?.topic);
      },
    },
    remoteParticipants: new Map([["user", { kind: NodeParticipantKind.STANDARD }],
      ["observer", { kind: NodeParticipantKind.STANDARD }]]),
  };

  const join = (identity = AGENT, kind = ParticipantKind.AGENT) => {
    remote.set(identity, { identity, kind });
    events.emit(RoomEvent.ParticipantConnected, remote.get(identity));
  };
  if (options.agentPresent ?? true) join();

  // The agent side: one runtime's hub and settings behind the real bridge.
  const messages = new AppMessages({ warn: () => {}, error: () => {} });
  const settings = new SessionSettings();
  settings.setProps({ tts: kugelaudio.tts({ voice: 42 }) });
  attachClientMessages(agentRoom, { log: () => {}, roomName, uiSecret: UI_SECRET })
    .bind(options.runtime ?? { messages, settings });

  const token = (scopes: UiScope[] = ["read", "act"], identity = "user", ttl = 60) =>
    signUiToken(UI_SECRET, { room: roomName, identity, scopes, expiresAt: Math.floor(Date.now() / 1000) + ttl });
  const setState = (next: ConnectionState) => {
    state = next;
    events.emit(RoomEvent.ConnectionStateChanged, next);
  };

  return { client, messages, settings, performRpc, textHandlers, sendText, join, token, setState, pushes };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("curb/client", () => {
  it("send resolves once the agent's handler took the message", async () => {
    const lk = fakeLivekit();
    const seen: unknown[] = [];
    lk.messages.subscribe("client", "claim-submitted", {
      schema: z.object({ claimId: z.string() }),
      onMessage: (payload) => void seen.push(payload),
    });
    await connectAgent(lk.client).send("claim-submitted", { claimId: "C-17" });
    expect(seen).toEqual([{ claimId: "C-17" }]);
    expect(lk.performRpc.mock.calls[0]?.[0]).toMatchObject({ destinationIdentity: AGENT, method: "curb.message" });
  });

  it("ask resolves with the handler's return value", async () => {
    const lk = fakeLivekit();
    lk.messages.subscribe("client", "quote", { onMessage: (payload) => ({ price: 12, plan: (payload as { plan: string }).plan }) });
    await expect(connectAgent(lk.client).ask<{ price: number }>("quote", { plan: "basic" })).resolves.toEqual({ price: 12, plan: "basic" });
  });

  it("rejects with AgentRefusedError carrying the code and issues", async () => {
    const lk = fakeLivekit();
    lk.messages.subscribe("client", "claim", { schema: z.object({ claimId: z.string() }), onMessage: () => {} });
    const agent = connectAgent(lk.client);

    const missing = await agent.send("nobody").catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(AgentRefusedError);
    expect((missing as AgentRefusedError).code).toBe("no_handler");

    const invalid = (await agent.send("claim", { claimId: 1 }).catch((error: unknown) => error)) as AgentRefusedError;
    expect(invalid.code).toBe("invalid_payload");
    expect(invalid.issues?.[0]?.path).toEqual(["claimId"]);
  });

  it("refuses an oversized payload before sending it", async () => {
    const lk = fakeLivekit();
    const error = (await connectAgent(lk.client)
      .send("big", { blob: "x".repeat(MAX_CLIENT_MESSAGE_BYTES) })
      .catch((reason: unknown) => reason)) as AgentRefusedError;
    expect(error).toBeInstanceOf(AgentRefusedError);
    expect(error.code).toBe("payload_too_large");
    expect(lk.performRpc).not.toHaveBeenCalled();
  });

  it("on() receives the agent's toClient messages, and only the agent's", async () => {
    const lk = fakeLivekit();
    const agent = connectAgent(lk.client);
    const forms: Array<[unknown, { id: string }]> = [];
    const off = agent.on("show-form", (payload, meta) => void forms.push([payload, meta]));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    lk.messages.send.toClient("show-form", { form: "claim" });
    await flush();
    expect(forms).toHaveLength(1);
    expect(forms[0]?.[0]).toEqual({ form: "claim" });
    expect(typeof forms[0]?.[1].id).toBe("string");

    // A participant that is not the agent cannot inject agent messages.
    lk.join("intruder", ParticipantKind.STANDARD);
    lk.sendText(JSON.stringify({ key: "show-form", id: "x", payload: { form: "phish" } }), "intruder");
    await flush();
    expect(forms).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("not the agent"));

    off();
    lk.messages.send.toClient("show-form", { form: "again" });
    await flush();
    expect(forms).toHaveLength(1);
    warn.mockRestore();
  });

  it("update() changes adjustable settings and is refused for the rest", async () => {
    const lk = fakeLivekit();
    lk.settings.setAdjustable({ client: ["tts.voice"] });
    const agent = connectAgent(lk.client);

    await expect(agent.update({ tts: { voice: "17" } })).resolves.toMatchObject({ tts: { provider: "kugelaudio", voice: 17 } });
    expect(lk.settings.current().tts).toStrictEqual(kugelaudio.tts({ voice: 17 }));

    const refused = (await agent.update({ stt: { language: "de" } }).catch((error: unknown) => error)) as AgentRefusedError;
    expect(refused.code).toBe("not_adjustable");
    expect(refused.path).toBe("stt.language");
    const invalid = (await agent.update({ tts: { voice: "Rachel" } }).catch((error: unknown) => error)) as AgentRefusedError;
    expect(invalid.code).toBe("invalid_settings");
    expect(invalid.issues?.[0]?.path).toEqual(["tts", "voice"]);
  });

  it("waits for the agent to join, and gives up after the timeout", async () => {
    const lk = fakeLivekit({ agentPresent: false });
    lk.messages.subscribe("client", "ping", { onMessage: () => "pong" });
    const agent = connectAgent(lk.client);

    const answer = agent.ask("ping");
    await flush();
    expect(lk.performRpc).not.toHaveBeenCalled();
    lk.join("someone", ParticipantKind.STANDARD); // not an agent: keep waiting
    await flush();
    expect(lk.performRpc).not.toHaveBeenCalled();
    lk.join();
    await expect(answer).resolves.toBe("pong");

    const lonely = fakeLivekit({ agentPresent: false });
    await expect(connectAgent(lonely.client).ask("ping", {}, { timeoutMs: 20 })).rejects.toBeInstanceOf(AgentUnavailableError);
  });

  it("addresses a named agent identity when given one", async () => {
    const lk = fakeLivekit({ agentPresent: false });
    lk.messages.subscribe("client", "ping", { onMessage: () => "pong" });
    // Its kind does not matter when it is named.
    lk.join("my-agent", ParticipantKind.STANDARD);
    await expect(connectAgent(lk.client, { agentIdentity: "my-agent" }).ask("ping")).resolves.toBe("pong");
    expect(lk.performRpc.mock.calls[0]?.[0]).toMatchObject({ destinationIdentity: "my-agent" });
  });

  it("close() unregisters the text stream handler and refuses later calls", async () => {
    const lk = fakeLivekit();
    const agent = connectAgent(lk.client);
    expect(lk.textHandlers.has("curb.message")).toBe(true);
    agent.close();
    expect(lk.textHandlers.has("curb.message")).toBe(false);
    await expect(agent.send("x")).rejects.toBeInstanceOf(AgentUnavailableError);
    // A new client can take the topic over.
    expect(() => connectAgent(lk.client)).not.toThrow();
  });
});

function uiRuntime() {
  const received = vi.fn();
  function Site() {
    const show = useShowUi();
    useUiAction("search", z.object({ text: z.string().min(1) }), ({ text }) => {
      received(text);
      show({ view: "orders", selection: text, status: "Selected" });
    });
    return createElement(Agent);
  }
  return { received, runtime: new AgentSiteRuntime(() => createElement(Site)) };
}

describe("interactive UI over the call room", () => {
  it("exchanges scoped snapshots and keyboard actions while a spoken turn is in progress", async () => {
    const runtime = new AgentSiteRuntime(() => createElement(OrderAgent));
    const lk = fakeLivekit({ runtime });
    const client = connectAgentUi(lk.client, { token: () => lk.token() });
    const snapshots = vi.fn<(snapshot: UiSnapshot | null) => void>();
    client.subscribe(snapshots);
    await client.sync();

    let markStarted!: () => void;
    let answer!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const voiceReply = new Promise<void>((resolve) => { answer = resolve; });
    const llm = vi.fn(async () => {
      markStarted();
      await voiceReply;
      return { text: "Your orders are open.", toolCalls: [] };
    });
    const session = new AgentSession(runtime, llm);
    const turn = (async () => {
      for await (const _event of session.runTurnStream("Show my orders", { spoken: true })) void _event;
    })();
    await started;
    try {
      expect((await runtime.callTool("open_orders")).result).toMatchObject({ ok: true });
      await flush();
      await client.send("review-order");
      await flush();
      await client.send("delivery-note", { text: "Leave by the door" });
      await flush();
      expect(snapshots.mock.calls.map(([state]) => state?.view?.status)).toEqual([
        undefined, undefined, "Choose an order to review", "Ready for your delivery note", "Delivery note saved",
      ]);
      expect(snapshots).toHaveBeenLastCalledWith({
        revision: expect.any(Number), view: { view: "orders", selection: "Order 1042", status: "Delivery note saved", data: { note: "Leave by the door" } },
      });
      expect(lk.pushes).toEqual([["user"], ["user"], ["user"]]);
      expect(llm).toHaveBeenCalledTimes(1);
      expect(session.messages.filter((message) => message.role === "user").map((message) => message.content))
        .toEqual(["Show my orders"]);
    } finally {
      answer();
      client.close();
      await turn;
    }
  });

  it("resyncs the current view after a dropped connection and discards stale and foreign snapshots", async () => {
    const { runtime } = uiRuntime();
    const lk = fakeLivekit({ runtime });
    const token = vi.fn(() => lk.token());
    const client = connectAgentUi(lk.client, { token });
    const last = vi.fn<(snapshot: UiSnapshot | null) => void>();
    client.subscribe(last);
    runtime.ui.show({ view: "orders", status: "Loading" });
    await client.sync();
    expect(last).toHaveBeenLastCalledWith({ revision: 2, view: { view: "orders", status: "Loading" } });

    lk.setState(ConnectionState.Reconnecting);
    expect(last).toHaveBeenLastCalledWith(null);
    await expect(client.send("search", { text: "Offline input" })).rejects.toBeInstanceOf(AgentUnavailableError);
    runtime.ui.show({ view: "orders", selection: "Order 42", status: "Found" });
    const beforeReconnect = token.mock.calls.length;
    lk.setState(ConnectionState.Connected);
    await flush();
    expect(token).toHaveBeenCalledTimes(beforeReconnect + 1);
    expect(last).toHaveBeenLastCalledWith({
      revision: 3, view: { view: "orders", selection: "Order 42", status: "Found" },
    });

    lk.performRpc.mockResolvedValueOnce(JSON.stringify({ revision: 2, view: { view: "stale" } }));
    await client.sync();
    const requests = lk.performRpc.mock.calls.length;
    lk.sendText("changed", "observer", CURB_UI_TOPIC);
    await flush();
    expect(lk.performRpc).toHaveBeenCalledTimes(requests);
    expect(last.mock.lastCall?.[0]?.view?.selection).toBe("Order 42");
    client.close();
    expect(lk.textHandlers.has(CURB_UI_TOPIC)).toBe(false);
  });

  it("isolates rooms and participant identities and enforces read and action scopes independently", async () => {
    const first = uiRuntime();
    const second = uiRuntime();
    const roomA = fakeLivekit({ runtime: first.runtime, roomName: "a" });
    const roomB = fakeLivekit({ runtime: second.runtime, roomName: "b" });
    first.runtime.ui.show({ view: "orders", selection: "Only in A" });
    const clientA = connectAgentUi(roomA.client, { token: () => roomA.token() });
    let token = roomA.token();
    const clientB = connectAgentUi(roomB.client, { token: () => token });
    const stateB = vi.fn();
    clientB.subscribe(stateB);
    await clientA.sync();
    await expect(clientB.sync()).rejects.toMatchObject({ code: "ui_forbidden" });
    await expect(clientB.send("search", { text: "Cross-room" })).rejects.toMatchObject({ code: "ui_forbidden" });

    token = roomB.token(["read", "act"], "observer");
    await expect(clientB.sync()).rejects.toMatchObject({ code: "ui_forbidden" });
    token = roomB.token(["act"]);
    await expect(clientB.sync()).rejects.toMatchObject({ code: "ui_forbidden" });
    await expect(clientB.send("search", { text: false })).rejects.toMatchObject({ code: "invalid_payload" });
    await clientB.send("search", { text: "Only in B" });
    expect(stateB).toHaveBeenLastCalledWith(null);
    expect(roomB.pushes).toEqual([]);

    token = roomB.token(["read"]);
    await clientB.sync();
    expect(stateB.mock.lastCall?.[0]?.view?.selection).toBe("Only in B");
    await expect(clientB.send("search", { text: "Read only" })).rejects.toMatchObject({ code: "ui_forbidden" });
    expect(first.received).not.toHaveBeenCalled();
    expect(first.runtime.ui.view?.selection).toBe("Only in A");
    expect(second.received).toHaveBeenCalledExactlyOnceWith("Only in B");
    clientA.close();
    clientB.close();
  });
});


describe("interactive UI lifecycle races", () => {
  it("automatically resyncs when the agent appears before the RPC method is registered", async () => {
    vi.useFakeTimers();
    const { runtime } = uiRuntime();
    const lk = fakeLivekit({ runtime });
    lk.performRpc.mockRejectedValueOnce(RpcError.builtIn("UNSUPPORTED_METHOD"));
    const onError = vi.fn();
    const client = connectAgentUi(lk.client, { token: () => lk.token(), onError });
    const state = vi.fn();
    client.subscribe(state);
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(lk.performRpc).toHaveBeenCalledTimes(2);
      expect(state).toHaveBeenLastCalledWith({ revision: 1, view: null });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("keeps a newer authorized snapshot when a superseded automatic sync is refused", async () => {
    const { runtime } = uiRuntime();
    const lk = fakeLivekit({ runtime });
    let rejectOld!: (error: Error) => void;
    lk.performRpc.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    const onError = vi.fn();
    const client = connectAgentUi(lk.client, { token: () => lk.token(), onError });
    const state = vi.fn();
    client.subscribe(state);
    runtime.ui.show({ view: "orders" });
    await client.sync();
    rejectOld(new RpcError(CLIENT_MESSAGE_RPC_ERRORS.ui_forbidden, "ui_forbidden"));
    await flush();
    expect(state).toHaveBeenLastCalledWith({ revision: 2, view: { view: "orders" } });
    expect(onError).not.toHaveBeenCalled();
    client.close();
  });

  it("uses the highest snapshot revision even when it comes from an earlier read", async () => {
    const { runtime } = uiRuntime();
    const lk = fakeLivekit({ runtime });
    let respondToFirst!: (snapshot: string) => void;
    lk.performRpc.mockImplementationOnce(() => new Promise((resolve) => { respondToFirst = resolve; }));
    const client = connectAgentUi(lk.client, { token: () => lk.token() });
    const state = vi.fn();
    client.subscribe(state);
    await client.sync();
    respondToFirst(JSON.stringify({ revision: 2, view: { view: "orders" } }));
    await flush();
    expect(state).toHaveBeenLastCalledWith({ revision: 2, view: { view: "orders" } });
    client.close();
  });

  it("stops startup retries after a successful manual sync", async () => {
    vi.useFakeTimers();
    const { runtime } = uiRuntime();
    const lk = fakeLivekit({ runtime });
    lk.performRpc.mockRejectedValueOnce(RpcError.builtIn("UNSUPPORTED_METHOD"));
    const client = connectAgentUi(lk.client, { token: () => lk.token() });
    try {
      await vi.advanceTimersByTimeAsync(0);
      await client.sync();
      await vi.advanceTimersByTimeAsync(50);
      expect(lk.performRpc).toHaveBeenCalledTimes(2);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("keeps the longest valid subscription when an older token arrives after renewal", async () => {
    vi.useFakeTimers();
    const { runtime } = uiRuntime();
    const lk = fakeLivekit({ runtime });
    const old = lk.token(["read"], "user", 1);
    let token = lk.token(["read"]);
    const client = connectAgentUi(lk.client, { token: () => token });
    try {
      await client.sync();
      token = old;
      await client.sync();
      vi.setSystemTime(Date.now() + 2_000);
      runtime.ui.show({ view: "orders" });
      expect(lk.pushes).toEqual([["user"]]);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("awaits all schemas and keeps a dispatched callback paired with its original schema across renders", async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const oldHandler = vi.fn();
    const newHandler = vi.fn();
    const firstSchema = z.string().refine(async (text) => text !== "invalid");
    const oldSchema = z.string().transform((text) => ({ text }));
    const newSchema = z.string().transform((text) => ({ length: text.length }));

    function First() {
      useUiAction("search", firstSchema, async () => {
        enter();
        await held;
      });
      return null;
    }
    function Second() {
      const next = useAgentInfo((info) => info["ui.next"] === true);
      useUiAction("search", next ? newSchema : oldSchema, next ? newHandler : oldHandler);
      return null;
    }

    const runtime = new AgentSiteRuntime(() => createElement(Agent, null, createElement(First), createElement(Second)));
    const lk = fakeLivekit({ runtime });
    const client = connectAgentUi(lk.client, { token: () => lk.token() });
    await expect(client.send("search", "invalid")).rejects.toMatchObject({ code: "invalid_payload" });
    expect(oldHandler).not.toHaveBeenCalled();
    const pending = client.send("search", "order");
    await entered;
    runtime.updateInfo({ "ui.next": true });
    release();
    await pending;
    expect(oldHandler).toHaveBeenCalledExactlyOnceWith({ text: "order" });
    expect(newHandler).not.toHaveBeenCalled();
    await client.send("search", "order");
    expect(newHandler).toHaveBeenCalledExactlyOnceWith({ length: 5 });
    client.close();
  });

  it("keeps conversation reset from racing a pending UI action", async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    function Site() {
      const show = useShowUi();
      useUiAction("update", z.null(), async () => {
        enter();
        await held;
        show({ view: "orders", status: "Updated" });
      });
      return createElement(Agent);
    }
    const runtime = new AgentSiteRuntime(() => createElement(Site));
    const session = new AgentSession(runtime, async () => ({ text: "I can help.", toolCalls: [] }));
    await session.runTurn("Hello");
    runtime.ui.show({ view: "orders" });
    const lk = fakeLivekit({ runtime });
    const client = connectAgentUi(lk.client, { token: () => lk.token() });
    const pending = client.send("update");
    await entered;
    session.reset();
    expect(runtime.ui.view).toEqual({ view: "orders" });
    expect(session.messages).toHaveLength(2);
    release();
    await pending;
    session.reset();
    expect(runtime.ui.view).toBeNull();
    expect(session.messages).toEqual([]);
    client.close();
  });
});
