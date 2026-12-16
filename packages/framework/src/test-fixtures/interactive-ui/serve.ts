import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Room, RoomEvent } from "@livekit/rtc-node";
import { build } from "esbuild";
import { AccessToken } from "livekit-server-sdk";
import { AgentSiteRuntime } from "../../index.js";
import { attachClientMessages } from "../../server/voice/livekit-host/messages.js";
import { signUiToken } from "../../server/voice/livekit-host/ui-token.js";
import { OrderAgent } from "./agent.js";
import { createElement } from "react";

// Run against a local development LiveKit server. Each start gets a fresh room and tokens.
const url = process.env.DEMO_LIVEKIT_URL ?? "ws://127.0.0.1:7880";
const key = process.env.DEMO_LIVEKIT_KEY ?? "devkey";
const secret = process.env.DEMO_LIVEKIT_SECRET ?? "secret";
const uiSecret = randomBytes(32).toString("base64url");
const directory = new URL("./", import.meta.url);
const [html, browser] = await Promise.all([
  readFile(new URL("index.html", directory)),
  build({
    entryPoints: [fileURLToPath(new URL("browser.ts", directory))],
    bundle: true, platform: "browser", format: "esm", write: false,
  }).then((result) => result.outputFiles[0]!.contents),
]);

async function startSession() {
  const roomName = randomUUID();
  const agentIdentity = "demo-agent";
  const identity = "demo-visitor";
  const createToken = (participant: string) => {
    const token = new AccessToken(key, secret, { identity: participant, ttl: "10m" });
    token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canPublishData: true, canSubscribe: true, ...(participant === agentIdentity ? { agent: true } : {}) });
    return token.toJwt();
  };
  const room = new Room();
  await room.connect(url, await createToken(agentIdentity));
  const runtime = new AgentSiteRuntime(() => createElement(OrderAgent));
  const bridge = attachClientMessages(room, { roomName, uiSecret });
  bridge.bind(runtime);
  const expiry = setTimeout(() => { void room.disconnect(); }, 10 * 60 * 1000);
  room.once(RoomEvent.Disconnected, () => {
    clearTimeout(expiry);
    bridge.detach();
  });
  await runtime.callTool("open_orders");
  return {
    url,
    agentIdentity,
    roomToken: await createToken(identity),
    uiToken: signUiToken(uiSecret, {
      room: roomName, identity, scopes: ["read", "act"], expiresAt: Math.floor(Date.now() / 1000) + 600,
    }),
  };
}

const port = Number(process.env.DEMO_PORT ?? 4177);
createServer(async (request, response) => {
  if (request.url === "/" && request.method === "GET") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  } else if (request.url === "/browser.js" && request.method === "GET") {
    response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(browser);
  } else if (request.url === "/session" && request.method === "POST"
    && request.headers.host === `127.0.0.1:${port}`
    && request.headers.origin === `http://127.0.0.1:${port}`) {
    try {
      const session = await startSession();
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        .end(JSON.stringify(session));
    } catch (error) {
      console.error(error);
      response.writeHead(503).end();
    }
  } else {
    response.writeHead(404).end();
  }
}).listen(port, "127.0.0.1", () => console.log(`Open http://127.0.0.1:${port}`));
