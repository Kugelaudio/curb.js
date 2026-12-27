import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { SipCallError } from "livekit-server-sdk";
import { createLineCleanup, dialOutcome } from "./livekit";
import { readHandoverSettings, resolveTarget } from "./settings";
import { createTransfers, type DialOutcome, type Line } from "./transfers";
import { createWorkerClient, type HostMessage, type JournalRecord } from "./worker-events";

const CALL = "call-1";
const TARGET = "+4930123456";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/** A phone line and an agent, and the order in which things happened to them. */
function setup(options: { callerPresent?: boolean; delivers?: boolean; secondMs?: number; openFails?: boolean } = {}) {
  const steps: string[] = [];
  const sent: HostMessage[] = [];
  const dialled = deferred<DialOutcome>();
  const personLeft = deferred<void>();
  const callerLeft = deferred<void>();
  let closed = false;
  const line: Line = {
    dial: (number, ring) => {
      steps.push(`dial ${number} ${ring}`);
      return dialled.promise;
    },
    joinConsult: async () => void steps.push("consult"),
    joinCall: async () => {
      steps.push("call");
      return options.callerPresent ?? true;
    },
    personLeft: personLeft.promise,
    callerLeft: callerLeft.promise,
    close: async () => {
      if (!closed) steps.push("close");
      closed = true;
    },
  };
  let clock = Date.now();
  const transfers = createTransfers({
    now: () => clock,
    telephony: {
      openLine: async ({ consult }) => {
        if (options.openFails) throw new Error("no server");
        steps.push("open");
        return { line, consult: consult ? { url: "ws://livekit", token: "ticket" } : undefined };
      },
      endCallWithoutAgent: async () => void steps.push("end call without agent"),
    },
    send: async (sessionId, message) => {
      assert.equal(sessionId, CALL);
      sent.push(message);
      steps.push(`send ${message.name.replace("call.transfer.", "")}${message.payload.outcome ? ` ${message.payload.outcome}` : ""}${message.payload.code ? ` ${message.payload.code}` : ""}`);
      return options.delivers ?? true;
    },
    allowedTargets: ["+4930123*", "200"],
    log: () => undefined,
    secondMs: options.secondMs,
  });
  let envelope = 0;
  const record = (recordClass: string, body: Record<string, unknown>, at = clock): JournalRecord => ({ envelope: ++envelope, producer: CALL, class: recordClass, at, body });
  const host = (name: string, payload: Record<string, unknown>, id = `m${envelope}`, at?: number) => transfers.onRecord(record("host", { type: "host", id, name, payload }, at));
  const transferId = () => String(sent.find((message) => message.name === "call.transfer.accepted")?.payload.transferId);
  return { advance: (ms: number) => void (clock += ms), now: () => clock, steps, sent, dialled, personLeft, callerLeft, transfers, host, transferId, endSession: () => transfers.onRecord(record("conversation", { type: "event", kind: "curb.ended", payload: {} })) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a transfer connects the person only once they have answered", async () => {
  const s = setup();
  s.host("call.transfer", { to: "+49 30 123456", ringTimeoutSeconds: 25 }, "ask-1");
  await settle();
  assert.deepEqual(s.steps, ["open", "send accepted", `dial ${TARGET} 25`]);
  assert.equal(s.sent[0].inReplyTo, "ask-1");
  s.dialled.resolve("answered");
  await settle();
  assert.deepEqual(s.steps.slice(3), ["call", "send answered".replace("send", "send result")]);
  assert.equal(s.sent[1].inReplyTo, undefined);
  assert.equal(s.sent[1].payload.dialStatus, "ANSWER");
  assert.equal(s.transfers.active(), 1);
  s.personLeft.resolve();
  await s.transfers.idle();
  assert.deepEqual(s.steps.slice(5), ["close", "end call without agent"]);
  assert.equal(s.transfers.active(), 0);
});

for (const outcome of ["busy", "no_answer", "failed"] as const) {
  test(`a dial that ends ${outcome} never reaches the caller's room`, async () => {
    const s = setup();
    s.host("call.transfer", { to: TARGET });
    s.dialled.resolve(outcome);
    await s.transfers.idle();
    assert.deepEqual(s.steps, ["open", "send accepted", `dial ${TARGET} 30`, `send result ${outcome}`, "close"]);
  });
}

test("a warm transfer asks first and connects the caller on `connect`", async () => {
  const s = setup();
  s.host("call.transfer.warm", { to: TARGET });
  s.dialled.resolve("answered");
  await settle();
  assert.deepEqual(s.sent[0].payload.consult, { url: "ws://livekit", token: "ticket" });
  assert.deepEqual(s.steps, ["open", "send accepted", `dial ${TARGET} 30`, "consult"]);
  s.host("call.transfer.decide", { transferId: s.transferId(), decision: "connect" });
  await settle();
  assert.deepEqual(s.steps.slice(4), ["call", "send result answered"]);
  // The worker's record ends with its agent: the two people are still talking.
  s.endSession();
  await settle();
  assert.equal(s.transfers.active(), 1);
  s.callerLeft.resolve();
  await s.transfers.idle();
  assert.deepEqual(s.steps.slice(6), ["close", "end call without agent"]);
});

for (const decision of ["decline", "no_answer", "failed"]) {
  test(`a warm transfer the agent decides \`${decision}\` hangs up without connecting`, async () => {
    const s = setup();
    s.host("call.transfer.warm", { to: TARGET });
    s.dialled.resolve("answered");
    await settle();
    s.host("call.transfer.decide", { transferId: s.transferId(), decision });
    await s.transfers.idle();
    assert.deepEqual(s.steps.slice(3), ["consult", "close"]);
  });
}

test("a consultation without a decision ends", async () => {
  const s = setup({ secondMs: 0.1 });
  s.host("call.transfer.warm", { to: TARGET });
  s.dialled.resolve("answered");
  await s.transfers.idle();
  assert.deepEqual(s.steps.slice(3), ["consult", "close"]);
});

test("a caller who hangs up while it rings stops the dial", async () => {
  const s = setup();
  s.host("call.transfer", { to: TARGET });
  await settle();
  s.endSession();
  await s.transfers.idle();
  assert.deepEqual(s.steps, ["open", "send accepted", `dial ${TARGET} 30`, "close"]);
});

test("a caller who is gone when the person answers ends the transfer failed", async () => {
  const s = setup({ callerPresent: false });
  s.host("call.transfer", { to: TARGET });
  s.dialled.resolve("answered");
  await s.transfers.idle();
  assert.deepEqual(s.steps.slice(3), ["call", "close", "send result failed"]);
});

test("nobody rings when the agent did not take the answer", async () => {
  const s = setup({ delivers: false });
  s.host("call.transfer", { to: TARGET });
  await s.transfers.idle();
  assert.deepEqual(s.steps, ["open", "send accepted", "close"]);
});

test("a request is dialled once, and never late or after a restart", async () => {
  const s = setup();
  const started = s.now();
  s.host("call.transfer", { to: TARGET }, "before this process", started - 1);
  s.advance(21_000);
  s.host("call.transfer", { to: TARGET }, "late", started);
  s.host("call.transfer", { to: TARGET }, "same");
  s.host("call.transfer", { to: TARGET }, "same");
  s.dialled.resolve("busy");
  await s.transfers.idle();
  assert.equal(s.steps.filter((step) => step.startsWith("dial")).length, 1);
});

test("refusals name why", async () => {
  for (const [to, name, options, code] of [
    ["reception", "call.transfer", {}, "invalid_target"],
    ["+4989123456", "call.transfer", {}, "target_not_allowed"],
    [TARGET, "call.transfer", { openFails: true }, "handover_unavailable"],
    [TARGET, "call.transfer.warm", { openFails: true }, "consult_unavailable"],
  ] as const) {
    const s = setup(options);
    s.host(name, { to });
    await s.transfers.idle();
    assert.deepEqual(s.steps, [`send refused ${code}`]);
  }
});

test("allowed targets are whole numbers or prefixes", () => {
  assert.deepEqual(resolveTarget("(+49) 30/123-456", ["+4930123*"]), { number: TARGET });
  assert.deepEqual(resolveTarget("200", ["200"]), { number: "200" });
  assert.ok("code" in resolveTarget("2001", ["200"]));
  assert.ok("code" in resolveTarget("sip:200@example.com", ["200"]));
});

test("the settings name every problem and no value", () => {
  const line = {
    LIVEKIT_URL: "ws://127.0.0.1:7880",
    LIVEKIT_API_KEY: "key",
    LIVEKIT_API_SECRET: "s".repeat(32),
    SIP_PHONE_NUMBERS: "+15550100",
    SIP_ALLOWED_ADDRESSES: "192.0.2.1",
    CURB_AGENT_NAME: "agent",
  };
  const missing = readHandoverSettings(line);
  assert.ok(!missing.ok);
  assert.deepEqual(missing.problems.map((problem) => problem.split(" ")[0]), ["SIP_OUTBOUND_ADDRESS", "CURB_MANAGEMENT_ADDR", "CURB_MANAGEMENT_TOKEN", "HANDOVER_ALLOWED_TARGETS"]);
  const wrong = readHandoverSettings({
    ...line,
    SIP_OUTBOUND_ADDRESS: "sip:wrong-value",
    SIP_OUTBOUND_NUMBER: "wrong-value",
    SIP_OUTBOUND_TRANSPORT: "wrong-value",
    SIP_MEDIA_ENCRYPTION: "wrong-value",
    SIP_OUTBOUND_AUTH_PASSWORD: "wrong-value",
    CURB_MANAGEMENT_ADDR: "wrong-value",
    CURB_MANAGEMENT_TOKEN: "wrong-value",
    HANDOVER_ALLOWED_TARGETS: "*, +*, wrong-value",
    HANDOVER_HEALTH_ADDR: "wrong-value",
  });
  assert.ok(!wrong.ok);
  assert.equal(wrong.problems.length, 10);
  assert.ok(!wrong.problems.join().includes("wrong-value"));
  const right = readHandoverSettings({
    ...line,
    SIP_OUTBOUND_ADDRESS: "10.0.0.5:5060",
    SIP_OUTBOUND_NUMBER: "+15550100",
    CURB_MANAGEMENT_ADDR: "127.0.0.1:7071",
    CURB_MANAGEMENT_TOKEN: "token",
    HANDOVER_ALLOWED_TARGETS: "200, +4930123*",
  });
  assert.ok(right.ok, JSON.stringify(right));
});

test("SIP answers become the agent's outcomes", () => {
  const sipError = (status: string) => new SipCallError("Error", "call", 400, "unavailable", { sip_status_code: status });
  assert.deepEqual(["486", "600", "603", "408", "480", "487", "404", "503"].map((status) => dialOutcome(sipError(status))), ["busy", "busy", "busy", "no_answer", "no_answer", "no_answer", "failed", "failed"]);
  assert.equal(dialOutcome(Object.assign(new Error("late"), { name: "TimeoutError" })), "no_answer");
  // What LiveKit's SIP service answers when it stops the ringing: no SIP status, only these words.
  assert.equal(dialOutcome(new Error("twirp error canceled: sip request timed out")), "no_answer");
  assert.equal(dialOutcome(new Error("other")), "failed");
});

test("the event stream is read again after a cut, also from a worker that dropped its first records", async () => {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(request.url!.split("?")[1]);
    assert.equal(request.headers.authorization, "Bearer token");
    if (request.url!.endsWith("from=0")) return void response.writeHead(410).end(JSON.stringify({ error: "cursor_too_old", oldestRetained: 7 }));
    response.writeHead(200);
    // A record in two pieces, a ping between records, then the connection ends.
    response.write('{"envelope":7,"producer":"a","cla');
    setTimeout(() => response.end('ss":"host","at":1,"body":{}}\n{"ping":1}\n{"envelope":8,"producer":"b","class":"host","at":1,"body":{}}\n'), 5);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = createWorkerClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "token", log: () => undefined, retryMs: 1 });
  const stop = new AbortController();
  const seen: number[] = [];
  await client.follow((record) => {
    seen.push(record.envelope);
    if (seen.length === 4) stop.abort();
  }, stop.signal);
  assert.deepEqual(seen, [7, 8, 7, 8]);
  assert.deepEqual(asked, ["from=0", "from=6", "from=0", "from=6"]);
  assert.equal(client.connected(), false);
  server.close();
  server.closeAllConnections();
});

test("a stream that goes silent is dropped and opened again", async () => {
  let requests = 0;
  const stop = new AbortController();
  const server = createServer((_request, response) => {
    if (++requests === 2) stop.abort();
    response.writeHead(200).write('{"ping":1}\n');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = createWorkerClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "token", log: () => undefined, silenceMs: 50, retryMs: 1 });
  await client.follow(() => undefined, stop.signal);
  assert.equal(requests, 2);
  server.close();
  server.closeAllConnections();
});

test("only a line whose handover is gone is hung up, and not at the first look", async () => {
  const line = (transferId: string) => ({ name: `handover-${transferId}`, metadata: JSON.stringify({ transferId, callRoom: `call-${transferId}` }) });
  const listed = [line("dead"), line("live"), { name: "handover-other-app", metadata: "" }];
  const present: Record<string, { identity: string; kind: number }[]> = {
    "handover-dead": [{ identity: "line-dead", kind: 3 }],
    "handover-live": [{ identity: "handover-live", kind: 4 }],
    "call-dead": [{ identity: "caller", kind: 3 }],
  };
  const done: string[] = [];
  const cleanup = createLineCleanup(
    {
      listRooms: async () => listed as never,
      listParticipants: async (room) => (present[room] ?? []) as never,
      removeParticipant: async (room, identity) => void done.push(`remove ${identity} from ${room}`),
      deleteRoom: async (room) => void done.push(`delete ${room}`),
    },
    () => undefined,
  );
  await cleanup.sweep();
  assert.deepEqual(done, []);
  await cleanup.sweep();
  assert.deepEqual(done, ["delete consult-dead", "remove sip_transfer-dead from call-dead", "delete call-dead", "delete handover-dead"]);
});
