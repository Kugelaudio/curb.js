#!/usr/bin/env node
// Proves the reference examples run as their guides say, with no provider key at all:
//
//   node scripts/reference-examples-smoke.mjs
//
// examples/self-host-sip
//   1. `sip:check` with nothing set exits 78 and names every missing setting, and with malformed
//      values names each of them;
//   2. `sip:setup` against a fake LiveKit SIP API creates the inbound trunk and a dispatch rule
//      that sends calls to the worker, and a second run finds both and creates nothing;
//   3. with an outbound address, `sip:setup` also creates, matches and updates the outbound trunk;
//   4. `handover` with nothing set exits 78 and names what is missing, and its unit tests pass;
//   5. `curb start` without LiveKit stops with a non-zero exit and names the missing variables;
//   6. a scripted phone call (`curb test` on a mock model) books a callback on the caller's
//      number and hangs up.
// examples/mastra-brain
//   7. starts the Mastra bridge on a mock model and plays a scripted call through it: Mastra
//      runs its own tool, Curb runs end_call, and the model saw Curb's prompt and tools.
//
// The two projects share no file, port or mock model, so they run side by side. Neither runs `curb check`
// here: `npm run check:examples` type-checks and checks every project under examples/, and every
// workflow that runs this script runs that too. That command also builds both, which nothing here does.
//
// Every child gets PATH, HOME (a fresh temporary one), TMPDIR and LANG, plus what the step sets.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contextOf, lastMessage, lastUser, startMockLlm, systemOf, toolNames } from "./lib/mock-llm.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const curbBin = join(root, "packages/framework/bin/curb.js");
const sipProject = join(root, "examples/self-host-sip");
const mastraProject = join(root, "examples/mastra-brain");
const STEP_TIMEOUT_MS = 180_000;

const home = mkdtempSync(join(tmpdir(), "curb-reference-smoke-"));
const children = new Set();
const startedAt = performance.now();

function fail(message) {
  throw new Error(message);
}

/** Runs one step of a project and prints it under the project's name. */
async function phase(project, name, run) {
  const began = performance.now();
  await run();
  console.log(`  ok  ${project}: ${name} (${((performance.now() - began) / 1000).toFixed(1)}s)`);
}

function cleanEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: tmpdir(),
    LANG: "C.UTF-8",
    NO_COLOR: "1",
    CURB_REPLY_STORE_DIR: join(home, "replies"),
    ...extra,
  };
}

/** Runs a command to its end and returns its exit code and output. */
function run(args, { cwd, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    child.stderr.on("data", (data) => (output += data));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${args.join(" ")} did not finish in ${STEP_TIMEOUT_MS / 1000}s. Output:\n${output}`));
    }, STEP_TIMEOUT_MS);
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      children.delete(child);
      resolve({ code: code ?? (signal ? 128 : 1), output });
    });
  });
}

function expectOutput(result, patterns, what) {
  for (const pattern of patterns) {
    if (!pattern.test(result.output)) fail(`${what}: the output does not match ${pattern}. Output:\n${result.output}`);
  }
}

function expectExit(result, code, what) {
  if (result.code !== code) fail(`${what}: exit ${result.code}, expected ${code}. Output:\n${result.output}`);
}

/** Plays a project's scenarios with `curb test`; every scenario must pass. */
async function curbTest(cwd, env) {
  const result = await run([curbBin, "test"], { cwd, env });
  expectExit(result, 0, `curb test in ${cwd}`);
  expectOutput(result, [/(\d+) of \1 scenario\(s\) passed/], `curb test in ${cwd}`);
}

function expectScripted(llm, what) {
  if (llm.unmatched.length > 0) {
    const last = lastMessage(llm.unmatched[0]);
    fail(`${what}: the mock model got a request no rule answers; its last message: ${JSON.stringify(last).slice(0, 400)}`);
  }
}

// --- a fake LiveKit SIP API -------------------------------------------------------------------

/** The Twirp methods `sip:setup` calls, kept in memory, refusing a request with no token. */
async function startFakeSipApi() {
  const trunks = [];
  const outboundTrunks = [];
  const rules = [];
  const calls = [];
  const created = { trunks: 0, outboundTrunks: 0, rules: 0 };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const method = req.url?.replace("/twirp/livekit.SIP/", "") ?? "";
    calls.push(method);
    const reply = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(req.headers.authorization ?? "")) {
      return reply(401, { code: "unauthenticated", msg: "no token" });
    }
    const request = body ? JSON.parse(body) : {};
    switch (method) {
      case "ListSIPInboundTrunk":
        return reply(200, { items: trunks });
      case "CreateSIPInboundTrunk": {
        const trunk = { ...request.trunk, sipTrunkId: `ST_${++created.trunks}` };
        trunks.push(trunk);
        return reply(200, trunk);
      }
      case "ListSIPOutboundTrunk":
        return reply(200, { items: outboundTrunks });
      case "CreateSIPOutboundTrunk": {
        const trunk = { ...request.trunk, sipTrunkId: `ST_O${++created.outboundTrunks}` };
        outboundTrunks.push(trunk);
        return reply(200, trunk);
      }
      case "ListSIPDispatchRule":
        return reply(200, { items: rules });
      case "CreateSIPDispatchRule": {
        const rule = { ...(request.dispatchRule ?? request), sipDispatchRuleId: `SDR_${++created.rules}` };
        rules.push(rule);
        return reply(200, rule);
      }
      case "UpdateSIPInboundTrunk":
      case "UpdateSIPOutboundTrunk":
      case "UpdateSIPDispatchRule": {
        const key = method === "UpdateSIPDispatchRule" ? "sipDispatchRuleId" : "sipTrunkId";
        const list = { UpdateSIPInboundTrunk: trunks, UpdateSIPOutboundTrunk: outboundTrunks, UpdateSIPDispatchRule: rules }[method];
        const index = list.findIndex((item) => item[key] === request[key]);
        if (index < 0 || !request.replace) return reply(404, { code: "not_found", msg: `no ${request[key]}` });
        list[index] = { ...request.replace, [key]: request[key] };
        return reply(200, list[index]);
      }
      default:
        return reply(404, { code: "bad_route", msg: `no method ${method}` });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    trunks,
    outboundTrunks,
    rules,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// --- examples/self-host-sip -------------------------------------------------------------------

/** A run of `sip:setup` on settings the server already matches: it reports so and changes nothing. */
async function expectUnchangedRun(api, env, trunkId, what) {
  const before = api.calls.length;
  const result = await run(SIP_SETUP, { cwd: sipProject, env });
  expectExit(result, 0, what);
  expectOutput(result, [new RegExp(`Inbound trunk "curb-inbound" exists and matches the settings: ${trunkId}`), /Dispatch rule "curb-inbound-calls" exists and matches the settings/], what);
  const writes = api.calls.slice(before).filter((method) => !method.startsWith("List"));
  if (writes.length > 0) fail(`${what} changed the server: ${writes.join(", ")}`);
  if (api.trunks.length !== 1 || api.rules.length !== 1) fail(`${what} left ${api.trunks.length} trunks and ${api.rules.length} rules`);
}

const SIP_CHECK = ["--import", "tsx", "src/sip/check.ts"];
const SIP_SETUP = ["--import", "tsx", "src/sip/setup.ts"];
const HANDOVER = ["--import", "tsx", "src/handover/main.ts"];
const HANDOVER_TESTS = ["--import", "tsx", "--test", "src/handover/transfers.test.ts"];
const SECRET = "0123456789abcdef0123456789abcdef";

async function selfHostSip() {
  await phase("self-host-sip", "sip:check names every missing setting", async () => {
    const result = await run(SIP_CHECK, { cwd: sipProject });
    expectExit(result, 78, "sip:check with nothing set");
    expectOutput(
      result,
      [/4 problems/, /LIVEKIT_URL is not set/, /LIVEKIT_API_KEY is not set/, /LIVEKIT_API_SECRET is not set/, /SIP_PHONE_NUMBERS is not set/],
      "sip:check with nothing set",
    );
  });

  await phase("self-host-sip", "sip:check names every malformed setting", async () => {
    const result = await run(SIP_CHECK, {
      cwd: sipProject,
      env: {
        LIVEKIT_URL: "http://livekit-q7.example.com",
        LIVEKIT_API_KEY: "APIq7key",
        LIVEKIT_API_SECRET: "q7-tiny-secret",
        SIP_PHONE_NUMBERS: "+15550100, +1 555 0177",
        SIP_ALLOWED_ADDRESSES: "203.0.113.0/24, 2001:db8::/32, sip.example.net, 999.1.1.1, 10.0.0.0/33, fe80::/129, sip.example.net., -q7a.example.net, q7b-.example.net, q7c.example.net/24, q7d..example.net",
        SIP_AUTH_USERNAME: "q7-user",
      },
    });
    expectExit(result, 78, "sip:check with malformed values");
    expectOutput(
      result,
      [
        /11 problems/,
        /LIVEKIT_URL is not a ws:\/\/ or wss:\/\/ URL/,
        /LIVEKIT_API_SECRET is shorter than 32/,
        /SIP_PHONE_NUMBERS entry 2 is not in E\.164/,
        /SIP_ALLOWED_ADDRESSES entry 4 is not/,
        /SIP_ALLOWED_ADDRESSES entry 5 is not/,
        /SIP_ALLOWED_ADDRESSES entry 6 is not/,
        /SIP_ALLOWED_ADDRESSES entry 8 is not/,
        /SIP_ALLOWED_ADDRESSES entry 9 is not/,
        /SIP_ALLOWED_ADDRESSES entry 10 is not/,
        /SIP_ALLOWED_ADDRESSES entry 11 is not/,
        /SIP_AUTH_PASSWORD is not set, but SIP_AUTH_USERNAME is/,
      ],
      "sip:check with malformed values",
    );
    const wrong = [1, 2, 3, 7].filter((entry) => result.output.includes(`SIP_ALLOWED_ADDRESSES entry ${entry} is not`));
    if (wrong.length > 0) fail(`sip:check refused valid SIP_ALLOWED_ADDRESSES entries ${wrong.join(", ")}. Output:\n${result.output}`);
    // The messages name variables and entries; no configured value, secret or not, is printed.
    const leaked = ["livekit-q7", "APIq7key", "q7-tiny-secret", "0177", "999.1.1.1", "10.0.0.0", "fe80", "q7a", "q7b", "q7c", "q7d", "q7-user"].filter((value) => result.output.includes(value));
    if (leaked.length > 0) fail(`sip:check printed configured values: ${leaked.join(", ")}. Output:\n${result.output}`);
  });

  await phase("self-host-sip", "sip:setup creates the trunk and the dispatch rule once", async () => {
    const api = await startFakeSipApi();
    try {
      const env = {
        LIVEKIT_URL: api.url,
        LIVEKIT_API_KEY: "devkey",
        LIVEKIT_API_SECRET: SECRET,
        SIP_PHONE_NUMBERS: "+15550100,+15550101",
        SIP_ALLOWED_ADDRESSES: "203.0.113.0/24",
      };
      const first = await run(SIP_SETUP, { cwd: sipProject, env });
      expectExit(first, 0, "sip:setup");
      expectOutput(first, [/Created inbound trunk "curb-inbound": ST_1/, /Created dispatch rule "curb-inbound-calls": SDR_1/], "sip:setup");
      const [trunk] = api.trunks;
      if (JSON.stringify(trunk.numbers) !== JSON.stringify(["+15550100", "+15550101"])) fail(`the trunk got numbers ${JSON.stringify(trunk.numbers)}`);
      if (JSON.stringify(trunk.allowedAddresses) !== JSON.stringify(["203.0.113.0/24"])) fail(`the trunk got addresses ${JSON.stringify(trunk.allowedAddresses)}`);
      const rule = JSON.stringify(api.rules[0]);
      if (!rule.includes('"agentName":"self-host-sip"')) fail(`the dispatch rule does not send calls to the worker self-host-sip: ${rule}`);
      if (!rule.includes('"roomPrefix":"call-"') || !rule.includes('"ST_1"')) fail(`the dispatch rule is not one room per caller on the trunk: ${rule}`);

      await expectUnchangedRun(api, env, "ST_1", "sip:setup run again");
    } finally {
      await api.close();
    }
  });

  await phase("self-host-sip", "sip:setup repairs the rule of a trunk that was deleted and created again", async () => {
    const api = await startFakeSipApi();
    try {
      const env = { LIVEKIT_URL: api.url, LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET, SIP_PHONE_NUMBERS: "+15550100", SIP_ALLOWED_ADDRESSES: "203.0.113.0/24" };
      expectExit(await run(SIP_SETUP, { cwd: sipProject, env }), 0, "sip:setup");
      api.trunks.splice(0); // as `lk sip inbound delete` does
      const result = await run(SIP_SETUP, { cwd: sipProject, env });
      expectExit(result, 0, "sip:setup after the trunk was deleted");
      expectOutput(
        result,
        [/Created inbound trunk "curb-inbound": ST_2/, /Dispatch rule "curb-inbound-calls" \(SDR_1\) differs from the settings: it applies to trunk ST_1 \(ST_1 no longer exists\), not ST_2/, /Updated dispatch rule "curb-inbound-calls": SDR_1/],
        "sip:setup after the trunk was deleted",
      );
      if (api.rules.length !== 1 || JSON.stringify(api.rules[0].trunkIds) !== '["ST_2"]') fail(`the rule was not moved to the new trunk: ${JSON.stringify(api.rules)}`);
      await expectUnchangedRun(api, env, "ST_2", "sip:setup run again after the repair");
    } finally {
      await api.close();
    }
  });

  await phase("self-host-sip", "sip:setup applies changed settings to the trunk and the rule", async () => {
    const api = await startFakeSipApi();
    try {
      const before = { LIVEKIT_URL: api.url, LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: SECRET, SIP_PHONE_NUMBERS: "+15550100", SIP_ALLOWED_ADDRESSES: "203.0.113.0/24" };
      expectExit(await run(SIP_SETUP, { cwd: sipProject, env: before }), 0, "sip:setup");
      const after = {
        ...before,
        SIP_PHONE_NUMBERS: "+15550100,+15550102",
        SIP_ALLOWED_ADDRESSES: "198.51.100.7",
        SIP_AUTH_USERNAME: "provider",
        SIP_AUTH_PASSWORD: "provider-secret",
        CURB_AGENT_NAME: "front-desk",
      };
      const result = await run(SIP_SETUP, { cwd: sipProject, env: after });
      expectExit(result, 0, "sip:setup with changed settings");
      expectOutput(
        result,
        [
          /Inbound trunk "curb-inbound" \(ST_1\) differs from the settings: its numbers are \+15550100, SIP_PHONE_NUMBERS says \+15550100, \+15550102; its allowed addresses are 203\.0\.113\.0\/24, SIP_ALLOWED_ADDRESSES says 198\.51\.100\.7; its auth username is not set/,
          /Updated inbound trunk "curb-inbound": ST_1/,
          /Dispatch rule "curb-inbound-calls" \(SDR_1\) differs from the settings: it sends calls to the worker self-host-sip, not "front-desk"/,
          /Updated dispatch rule "curb-inbound-calls": SDR_1/,
          /now go to the worker "front-desk"/,
        ],
        "sip:setup with changed settings",
      );
      const [trunk] = api.trunks;
      if (JSON.stringify(trunk.numbers) !== '["+15550100","+15550102"]' || JSON.stringify(trunk.allowedAddresses) !== '["198.51.100.7"]' || trunk.authUsername !== "provider" || trunk.authPassword !== "provider-secret") {
        fail(`the trunk does not carry the new settings: ${JSON.stringify(trunk)}`);
      }
      if (!JSON.stringify(api.rules[0]).includes('"agentName":"front-desk"')) fail(`the rule does not send calls to front-desk: ${JSON.stringify(api.rules[0])}`);
      await expectUnchangedRun(api, after, "ST_1", "sip:setup run again with the changed settings");
    } finally {
      await api.close();
    }
  });

  await phase("self-host-sip", "sip:check names every malformed outbound setting", async () => {
    const result = await run(SIP_CHECK, {
      cwd: sipProject,
      env: {
        LIVEKIT_URL: "ws://127.0.0.1:7880",
        LIVEKIT_API_KEY: "devkey",
        LIVEKIT_API_SECRET: SECRET,
        SIP_PHONE_NUMBERS: "+15550100",
        SIP_ALLOWED_ADDRESSES: "203.0.113.0/24",
        SIP_OUTBOUND_ADDRESS: "sip:q8-sbc.example.net",
        SIP_OUTBOUND_NUMBER: "q8-number",
        SIP_OUTBOUND_TRANSPORT: "q8-transport",
        SIP_MEDIA_ENCRYPTION: "q8-encryption",
        SIP_OUTBOUND_AUTH_PASSWORD: "q8-password",
      },
    });
    expectExit(result, 78, "sip:check with malformed outbound values");
    expectOutput(
      result,
      [
        /5 problems/,
        /SIP_OUTBOUND_ADDRESS is not a host name or IP address/,
        /SIP_OUTBOUND_NUMBER is not a phone number/,
        /SIP_OUTBOUND_AUTH_USERNAME is not set, but SIP_OUTBOUND_AUTH_PASSWORD is/,
        /SIP_OUTBOUND_TRANSPORT is not one of auto, udp, tcp, tls/,
        /SIP_MEDIA_ENCRYPTION is not one of disable, allow, require/,
      ],
      "sip:check with malformed outbound values",
    );
    if (result.output.includes("q8-")) fail(`sip:check printed configured values. Output:\n${result.output}`);
  });

  await phase("self-host-sip", "sip:setup creates, matches and updates the outbound trunk", async () => {
    const api = await startFakeSipApi();
    try {
      const env = {
        LIVEKIT_URL: api.url,
        LIVEKIT_API_KEY: "devkey",
        LIVEKIT_API_SECRET: SECRET,
        SIP_PHONE_NUMBERS: "+15550100",
        SIP_ALLOWED_ADDRESSES: "203.0.113.0/24",
        SIP_OUTBOUND_ADDRESS: "sbc.example.net:5061",
        SIP_OUTBOUND_NUMBER: "+15550100",
        SIP_OUTBOUND_TRANSPORT: "tls",
        SIP_MEDIA_ENCRYPTION: "require",
      };
      const first = await run(SIP_SETUP, { cwd: sipProject, env });
      expectExit(first, 0, "sip:setup with an outbound address");
      expectOutput(first, [/Created outbound trunk "curb-outbound": ST_O1/], "sip:setup with an outbound address");
      const created = JSON.stringify(api.outboundTrunks[0]);
      for (const part of ['"address":"sbc.example.net:5061"', '"numbers":["+15550100"]', '"SIP_TRANSPORT_TLS"', '"SIP_MEDIA_ENCRYPT_REQUIRE"']) {
        if (!created.includes(part)) fail(`the outbound trunk lacks ${part}: ${created}`);
      }
      await expectUnchangedRun(api, env, "ST_1", "sip:setup run again with an outbound address");

      const changed = { ...env, SIP_OUTBOUND_ADDRESS: "10.0.0.5", SIP_OUTBOUND_AUTH_USERNAME: "pbx", SIP_OUTBOUND_AUTH_PASSWORD: "pbx-secret" };
      const second = await run(SIP_SETUP, { cwd: sipProject, env: changed });
      expectExit(second, 0, "sip:setup with a changed outbound address");
      expectOutput(
        second,
        [/Outbound trunk "curb-outbound" \(ST_O1\) differs from the settings: its address is sbc\.example\.net:5061, SIP_OUTBOUND_ADDRESS says 10\.0\.0\.5; its auth username is not set/, /Updated outbound trunk "curb-outbound": ST_O1/],
        "sip:setup with a changed outbound address",
      );
      if (second.output.includes("pbx-secret")) fail(`sip:setup printed the outbound password. Output:\n${second.output}`);
      const [trunk] = api.outboundTrunks;
      if (api.outboundTrunks.length !== 1 || trunk.address !== "10.0.0.5" || trunk.authUsername !== "pbx" || trunk.authPassword !== "pbx-secret") {
        fail(`the outbound trunk does not carry the new settings: ${JSON.stringify(api.outboundTrunks)}`);
      }
      await expectUnchangedRun(api, changed, "ST_1", "sip:setup run again with the changed outbound address");
    } finally {
      await api.close();
    }
  });

  await phase("self-host-sip", "handover names every missing setting", async () => {
    const result = await run(HANDOVER, { cwd: sipProject });
    expectExit(result, 78, "handover with nothing set");
    expectOutput(
      result,
      [/7 problems/, /LIVEKIT_URL is not set/, /SIP_PHONE_NUMBERS is not set/, /CURB_MANAGEMENT_ADDR is not set/, /CURB_MANAGEMENT_TOKEN is not set/, /HANDOVER_ALLOWED_TARGETS is not set/],
      "handover with nothing set",
    );
  });

  await phase("self-host-sip", "the handover's tests pass", async () => {
    expectExit(await run(HANDOVER_TESTS, { cwd: sipProject }), 0, "the handover's tests");
  });

  await phase("self-host-sip", "curb start without LiveKit names what is missing", async () => {
    const result = await run([curbBin, "start"], { cwd: sipProject });
    if (result.code === 0) fail(`curb start without LiveKit exited 0. Output:\n${result.output}`);
    expectOutput(result, [/missing LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET/], "curb start without LiveKit");
  });

  await phase("self-host-sip", "a scripted phone call books a callback on the caller's number", async () => {
    const llm = await startMockLlm([
      {
        when: (request) => lastMessage(request)?.role === "tool" && /Callback booked/.test(JSON.stringify(lastMessage(request).content)),
        reply: { text: "Done, the front desk calls you back within one working day." },
      },
      {
        when: (request) => lastMessage(request)?.role === "user" && /appointment/i.test(lastUser(request)),
        reply: { text: "I can't book appointments myself, but the front desk can call you back. Shall they call +15550123?" },
      },
      {
        when: (request) => lastMessage(request)?.role === "user" && /this number/i.test(lastUser(request)),
        reply: { tool: { name: "book_callback", args: { name: "Sam Example", phone: "+15550123", reason: "an appointment next week" } } },
      },
      {
        when: (request) => lastMessage(request)?.role === "user" && /bye/i.test(lastUser(request)),
        reply: { tool: { name: "end_call", args: { goodbye: "Thanks for calling, goodbye!" } } },
      },
    ]);
    try {
      await curbTest(sipProject, { LLM_BASE_URL: llm.url, LLM_MODEL: "scripted" });
      expectScripted(llm, "self-host-sip");
      const first = llm.requests[0];
      if (!toolNames(first).includes("book_callback")) fail(`the model was not offered book_callback: ${toolNames(first).join(", ")}`);
      if (!/calling from \+15550123:/.test(contextOf(first))) fail("the agent's context does not carry the caller's number from the phone line");
    } finally {
      await llm.close();
    }
  });
}

// --- examples/mastra-brain --------------------------------------------------------------------

/** Starts `npm run brain` on a free port and resolves its URL from the line it prints. */
function startBrain(modelUrl, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/brain/server.ts"], {
      cwd: mastraProject,
      env: cleanEnv({ BRAIN_PORT: "0", MASTRA_MODEL_BASE_URL: modelUrl, MASTRA_MODEL: "scripted", MASTRA_MODEL_API_KEY: "not-a-key", ...env }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let output = "";
    const timer = setTimeout(() => reject(new Error(`the Mastra brain did not start in 150s. Output:\n${output}`)), 150_000);
    const onData = (data) => {
      output += data;
      const match = /listening on (http:\/\/\S+\/v1)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve({ url: match[1], output: () => output, stop: () => child.kill("SIGTERM") });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (data) => (output += data));
    child.on("exit", (code) => {
      children.delete(child);
      clearTimeout(timer);
      reject(new Error(`the Mastra brain exited with ${code}. Output:\n${output}`));
    });
  });
}

async function mastraBrain() {
  await phase("mastra-brain", "a scripted call runs Mastra's tool and Curb's end_call", async () => {
    const llm = await startMockLlm([
      {
        when: (request) => lastMessage(request)?.role === "tool" && /shipped/.test(JSON.stringify(lastMessage(request).content)),
        reply: { text: "Your order A-1001 has shipped and arrives Thursday." },
      },
      {
        when: (request) => lastMessage(request)?.role === "user" && /A-1001/.test(lastUser(request)),
        reply: { tool: { name: "lookup_order", args: { orderNumber: "A-1001" } } },
      },
      {
        when: (request) => lastMessage(request)?.role === "user" && /bye/i.test(lastUser(request)),
        reply: { tool: { name: "end_call", args: { goodbye: "Thanks for calling Example Shop, goodbye!" } } },
      },
    ]);
    // As a copied .env.example leaves it: MASTRA_MODEL_API_KEY empty, so OPENAI_API_KEY is the key.
    const brain = await startBrain(llm.url, { MASTRA_MODEL_API_KEY: " ", OPENAI_API_KEY: "sk-fallback-key" });
    try {
      await curbTest(mastraProject, { BRAIN_URL: brain.url });
      expectScripted(llm, "mastra-brain");
      const auth = llm.headers.map((headers) => headers.authorization);
      if (!auth.every((value) => value === "Bearer sk-fallback-key")) fail(`with MASTRA_MODEL_API_KEY blank the model did not get OPENAI_API_KEY: ${JSON.stringify(auth)}`);
      const first = llm.requests[0];
      const tools = toolNames(first);
      if (!tools.includes("lookup_order") || !tools.includes("end_call")) fail(`the model was not offered both Mastra's and Curb's tools: ${tools.join(", ")}`);
      const system = systemOf(first);
      if (!/look an order up/i.test(system)) fail("the model did not get the Mastra agent's instructions");
      if (!/Example Shop/.test(system)) fail("the model did not get the Curb agent's system prompt");
      const afterTool = llm.requests.find((request) => lastMessage(request)?.role === "tool");
      if (!afterTool) fail("Mastra never sent lookup_order's result back to the model");
    } finally {
      brain.stop();
      await llm.close();
    }
  });
}

/** Sends one chat request to the brain as Curb does. */
function askBrain(brain, text, { stream, signal } = {}) {
  return fetch(`${brain.url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "support-brain", stream, messages: [{ role: "user", content: text }] }),
    signal,
  });
}

async function waitFor(condition, what, ms = 15_000) {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) fail(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function mastraBrainFailures() {
  const llm = await startMockLlm([
    { when: (request) => /fail please/.test(lastUser(request)), reply: { error: { status: 401, message: "Incorrect API key provided" } } },
    { when: (request) => /wait please/.test(lastUser(request)), reply: { hang: true } },
  ]);
  const brain = await startBrain(llm.url);
  try {
    await phase("mastra-brain", "a request that is not a chat completion gets 400 without calling the model", async () => {
      const model = "support-brain";
      const user = { role: "user", content: "hello" };
      const bad = [
        "not json",
        { messages: [user] },
        { model },
        { model, messages: "hello" },
        { model, messages: [] },
        { model, messages: [{ role: "user", content: 5 }] },
        { model, messages: [{ role: "caller", content: "hello" }] },
        { model, messages: [user, { role: "assistant", tool_calls: [{ id: "call_1" }] }] },
        { model, messages: [user, { role: "assistant", tool_calls: [{ id: "call_1", function: { name: "end_call", arguments: {} } }] }] },
        { model, messages: [user, { role: "tool", content: "done" }] },
        { model, messages: [user], tools: [{ type: "function", function: {} }] },
        { model, messages: [user], tools: [{ type: "function", function: { name: "end_call", parameters: "none" } }] },
        { model, messages: [user], tools: [{ type: "function", function: { name: "end_call", parameters: { type: "object", properties: 5 } } }] },
        { model, messages: [user], stream: "yes" },
        { model, messages: [{ role: "user" }] },
        { model, messages: [{ role: "user", content: null }] },
        { model, messages: [{ role: "system" }, user] },
        { model, messages: [{ role: "user", content: [] }] },
        { model, messages: [{ role: "user", content: [{ type: "text" }] }] },
        { model, messages: [{ role: "user", content: [{ text: "hello" }] }] },
        { model, messages: [user, { role: "assistant" }] },
        { model, messages: [user, { role: "assistant", content: null, tool_calls: [] }] },
        { model, messages: [user, { role: "assistant", content: null, tool_calls: [{ id: "call_1", function: { name: "end_call", arguments: "{}" } }] }, { role: "tool", tool_call_id: "call_1" }] },
      ];
      const sent = llm.requests.length;
      for (const body of bad) {
        for (const stream of [true, false]) {
          const payload = typeof body === "string" ? body : JSON.stringify(typeof body.stream === "string" ? body : { ...body, stream });
          const response = await fetch(`${brain.url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
          const text = await response.text();
          if (response.status !== 400) fail(`${payload} answered ${response.status}, expected 400: ${text.slice(0, 300)}`);
          if (JSON.parse(text).error?.type !== "invalid_request_error") fail(`the 400 answer to ${payload} is not an invalid_request_error: ${text.slice(0, 300)}`);
        }
      }
      if (llm.requests.length !== sent) fail(`malformed requests reached the model ${llm.requests.length - sent} time(s)`);
      // A turn that called a tool may leave its words out; that history still runs.
      const history = [
        user,
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", function: { name: "lookup", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "found" },
        { role: "assistant", tool_calls: [{ id: "call_2", function: { name: "lookup", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_2", content: [{ type: "text", text: "found again" }] },
        user,
      ];
      for (const stream of [true, false]) {
        const response = await fetch(`${brain.url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: history, stream }) });
        const text = await response.text();
        if (!response.ok) fail(`a history with tool calls and no assistant words answered ${response.status} (stream ${stream}): ${text.slice(0, 300)}`);
      }
      const unknown = await fetch(`${brain.url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "no-such-brain", messages: [user] }) });
      if (unknown.status !== 404) fail(`an unknown model answered ${unknown.status}, expected 404`);
    });

    await phase("mastra-brain", "a failed model call reaches a streaming client as an error", async () => {
      const response = await askBrain(brain, "fail please", { stream: true });
      const body = await response.text();
      if (response.ok) fail(`a failed turn answered ${response.status}: ${body.slice(0, 300)}`);
      const message = JSON.parse(body).error?.message;
      if (!message) fail(`the error answer carries no message: ${body.slice(0, 300)}`);
    });

    for (const stream of [true, false]) {
      await phase("mastra-brain", `a dropped ${stream ? "streaming" : "non-streaming"} request aborts the Mastra run`, async () => {
        const sent = llm.requests.length;
        const abandoned = llm.abandoned.length;
        const logged = brain.output().length;
        const controller = new AbortController();
        const response = askBrain(brain, "wait please", { stream, signal: controller.signal }).catch(() => undefined);
        await waitFor(() => llm.requests.length > sent, "the brain called the model");
        controller.abort();
        await response;
        await waitFor(() => llm.abandoned.length > abandoned, "the brain cancelled its model request");
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (llm.requests.length !== sent + 1) fail(`the brain went on to call the model ${llm.requests.length - sent - 1} more time(s)`);
        const log = brain.output().slice(logged);
        if (/\[brain\]/.test(log)) fail(`the brain logged a dropped request as a failure: ${log}`);
      });
    }
  } finally {
    brain.stop();
    await llm.close();
  }
}

/** Stops every child and removes the temporary home, whose files a child may still be writing. */
function cleanUp() {
  for (const child of children) child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

try {
  await Promise.all([selfHostSip(), mastraBrain().then(mastraBrainFailures)]);
  console.log(`Reference examples smoke passed in ${((performance.now() - startedAt) / 1000).toFixed(1)}s.`);
  cleanUp();
} catch (error) {
  console.error(`Reference examples smoke FAILED: ${error instanceof Error ? error.message : String(error)}`);
  // The other project may be anywhere in its run, with a server listening or a child about to start.
  // Nothing of it runs between the cleanup and the exit, and the exit closes its servers.
  try {
    cleanUp();
  } finally {
    process.exit(1);
  }
}
