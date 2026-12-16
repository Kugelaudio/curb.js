import { createHmac, timingSafeEqual } from "node:crypto";
import type { UiScope } from "../../../wire.js";

const MAX_TTL = 60 * 60;

export interface UiGrant {
  room: string;
  identity: string;
  scopes: readonly UiScope[];
  /** Expiry as Unix seconds. The maximum lifetime is one hour. */
  expiresAt: number;
}

/** Sign the UI capability after authorizing the caller for this LiveKit room on your server. */
export function signUiToken(secret: string, grant: UiGrant): string {
  if (Buffer.byteLength(secret) < 32) throw new Error("Use a CURB_UI_SECRET of at least 32 random bytes.");
  if (!validGrant(grant, Math.floor(Date.now() / 1000))) throw new Error("Invalid interactive UI token grant.");
  const body = Buffer.from(JSON.stringify(grant)).toString("base64url");
  return body + "." + signature(secret, body).toString("base64url");
}

export function verifyUiToken(secret: string, token: string, room: string, identity: string): UiGrant | null {
  if (Buffer.byteLength(secret) < 32) return null;
  const [body, mac, extra] = token.split(".");
  if (!body || !mac || extra !== undefined) return null;
  const actual = Buffer.from(mac, "base64url");
  const expected = signature(secret, body);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const grant = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as UiGrant | null;
    if (grant?.room !== room || grant.identity !== identity || !validGrant(grant, Math.floor(Date.now() / 1000))) return null;
    return grant;
  } catch {
    return null;
  }
}

function signature(secret: string, body: string): Buffer {
  return createHmac("sha256", secret).update("curb.ui.v1.").update(body).digest();
}

function validGrant(grant: UiGrant, now: number): boolean {
  return typeof grant.room === "string" && grant.room.length > 0
    && typeof grant.identity === "string" && grant.identity.length > 0
    && Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > now && grant.expiresAt <= now + MAX_TTL
    && Array.isArray(grant.scopes) && grant.scopes.length > 0
    && grant.scopes.every((scope) => scope === "read" || scope === "act");
}
