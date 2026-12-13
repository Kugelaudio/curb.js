import { RpcError } from "@livekit/rtc-node";
import type { InteractiveUi } from "../../../interactive-ui.js";
import { isMessageKey, MessageRefusedError } from "../../../messages.js";
import {
  CLIENT_MESSAGE_RPC_ERRORS, CURB_UI_RPC_METHOD, CURB_UI_TOPIC, MAX_CLIENT_MESSAGE_BYTES,
  type ClientRefusalCode, type UiRequest,
} from "../../../wire.js";
import type { MessagingRoom } from "./messages.js";
import { verifyUiToken } from "./ui-token.js";

export function attachInteractiveUi(
  room: MessagingRoom,
  roomName: string,
  secret: string,
  target: () => Promise<InteractiveUi | undefined>,
  log: (message: string) => void,
) {
  const participant = room.localParticipant;
  const readers = new Map<string, number>();
  let ui: InteractiveUi | undefined;
  let revision = 0;

  const snapshot = () => JSON.stringify({ revision, view: ui?.view ?? null });
  const publish = () => {
    revision++;
    const recipients: string[] = [];
    const now = Math.floor(Date.now() / 1000);
    for (const [identity, expiresAt] of readers) {
      if (expiresAt > now) recipients.push(identity);
      else readers.delete(identity);
    }
    if (recipients.length === 0) return;
    void participant?.sendText("changed", { topic: CURB_UI_TOPIC, destinationIdentities: recipients }).catch(() => {
      log("could not send interactive UI state; the client can request a new snapshot");
    });
  };

  participant?.registerRpcMethod(CURB_UI_RPC_METHOD, async (data) => {
    if (new TextEncoder().encode(data.payload).length > MAX_CLIENT_MESSAGE_BYTES) {
      throw refusal("payload_too_large");
    }
    const request = parseRequest(data.payload);
    const grant = verifyUiToken(secret, request.token, roomName, data.callerIdentity);
    const scope = request.operation === "sync" ? "read" : "act";
    // LiveKit authenticates callerIdentity even for data-only participants that are not
    // yet visible in the Node SDK's remote participant map.
    if (!grant?.scopes.includes(scope)) throw refusal("ui_forbidden");
    const serving = await target();
    if (serving === undefined || serving !== ui) throw refusal("no_handler");
    if (grant.expiresAt <= Math.floor(Date.now() / 1000)) throw refusal("ui_forbidden");

    if (request.operation === "sync") {
      const expiresAt = Math.max(readers.get(data.callerIdentity) ?? 0, grant.expiresAt);
      readers.set(data.callerIdentity, expiresAt);
      return snapshot();
    }
    try {
      await serving.deliver(request.name, request.payload, data.requestId);
    } catch (error) {
      if (error instanceof MessageRefusedError) throw refusal(error.code);
      throw error;
    }
    return "{}";
  });

  return {
    bind(next: InteractiveUi | undefined) {
      if (ui === next) return;
      ui?.connect(undefined);
      ui = next;
      ui?.connect(publish);
      publish();
    },
    detach() {
      ui?.connect(undefined);
      ui = undefined;
      readers.clear();
      participant?.unregisterRpcMethod(CURB_UI_RPC_METHOD);
    },
  };
}

function parseRequest(payload: string): UiRequest {
  let request: Partial<UiRequest> | null;
  try {
    request = JSON.parse(payload);
  } catch {
    throw refusal("invalid_payload");
  }
  if (typeof request?.token !== "string") throw refusal("invalid_payload");
  if (request.operation === "sync") return { operation: "sync", token: request.token };
  if (request.operation === "action" && isMessageKey(request.name) && request.payload !== undefined) {
    return { operation: "action", token: request.token, name: request.name, payload: request.payload };
  }
  throw refusal("invalid_payload");
}

function refusal(code: ClientRefusalCode): RpcError {
  return new RpcError(CLIENT_MESSAGE_RPC_ERRORS[code], code);
}
