import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { createPkce, type LoginResult, normalizeWebUrl, storeTokenResponse, type TokenResponse } from "./auth.js";
import { type Credentials, credentialsPath, pendingLoginPath, projectKeysPath, readCredentials } from "./credentials.js";

export { pendingLoginPath };
import { CloudError, readErrorBody, requestJson } from "./http.js";
import { finishLogin } from "./project-key.js";

/**
 * `curb login` with a code (RFC 8628 device authorization), for a CLI whose browser runs on
 * another machine: an SSH session, a container, a cloud VM such as a coding agent's on the web.
 * There the loopback flow cannot work, because the browser cannot reach 127.0.0.1 on the
 * machine running the CLI.
 *
 * `POST <web>/api/cli/device` with a PKCE challenge answers a `device_code` and a short
 * `user_code`; the person opens `<web>/cli/device?code=<user_code>` anywhere, confirms the code
 * and approves, and the CLI polls `POST <web>/api/cli/device/token` with the device code and
 * the PKCE verifier until it answers the same TokenResponse `/api/cli/token` does.
 *
 * The device code and the verifier are written to `pending-login.json` (beside
 * credentials.json, mode 0600) BEFORE the first poll: a coding agent's sandbox may kill the
 * waiting process when its turn ends, so the next `curb login`, or any command that needs the
 * login (`ensureCredentials`, `completePendingLogin`), finishes that same sign-in instead of
 * starting another one the person never saw.
 */

/** Why the browser probably runs on another machine; null when it runs on this one. */
export function remoteLoginReason(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  host: string = hostname(),
  exists: (path: string) => boolean = existsSync,
): string | null {
  const set = (name: string) => (env[name] ?? "").trim() !== "";
  if (set("SSH_CONNECTION") || set("SSH_TTY")) return "this is an SSH session";
  if (set("CODESPACES")) return "this is a GitHub Codespace";
  if (set("CLOUD_SHELL")) return "this is a cloud shell";
  if (set("CLAUDE_CODE_REMOTE")) return "this is a remote Claude Code session";
  if (exists("/.dockerenv")) return "this is a container";
  if (host.toLowerCase() === "vm") return "this is a remote VM";
  if (platform === "linux" && !set("DISPLAY") && !set("WAYLAND_DISPLAY")) return "this machine has no display";
  return null;
}

/** A device sign-in the person may still be approving, as `pending-login.json` holds it. */
export interface PendingLogin {
  webUrl: string;
  deviceCode: string;
  codeVerifier: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  /** Unix seconds after which the server no longer accepts the device code. */
  expiresAt: number;
  /** Seconds between polls. */
  interval: number;
  requestProjectKey: boolean;
  /** The Curb project the sign-in was started in, which gets the key and the link; null outside one. */
  projectRoot: string | null;
}

const PENDING_FIELDS = [
  "webUrl", "deviceCode", "codeVerifier", "userCode", "verificationUri", "verificationUriComplete", "expiresAt", "interval",
] as const;

/** The pending device sign-in, or null when there is none or the file cannot be one (it is then removed). */
export function readPendingLogin(path: string = pendingLoginPath()): PendingLogin | null {
  if (!existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (PENDING_FIELDS.every((field) => record[field] !== undefined && record[field] !== "")) {
      return { requestProjectKey: false, projectRoot: null, ...record } as unknown as PendingLogin;
    }
  } catch {
    // KEEP-JUSTIFIED: a torn or foreign file holds no sign-in anyone can finish; it is removed below.
  }
  rmSync(path, { force: true });
  return null;
}

export function writePendingLogin(pending: PendingLogin, path: string = pendingLoginPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Removes the pending sign-in, but only the one with `deviceCode` when given: another process may have started a newer one. */
export function deletePendingLogin(path: string = pendingLoginPath(), deviceCode?: string): void {
  if (deviceCode !== undefined && readPendingLogin(path)?.deviceCode !== deviceCode) return;
  rmSync(path, { force: true });
}

export interface DeviceLoginOptions {
  webUrl: string;
  log?: (line: string) => void;
  /** Opens the pre-filled sign-in link; absent when the browser runs elsewhere or `--no-open`. */
  open?: (url: string) => void;
  /** credentials.json; pending-login.json and project-keys.json live beside it. */
  path?: string;
  requestProjectKey?: boolean;
  projectRoot?: string | null;
  deviceName?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** How a device sign-in ended. */
export interface DeviceLoginOutcome {
  credentials: Credentials;
  /** What to print: who is signed in, and what the project runs on. */
  lines: string[];
}

/** The web has no device sign-in (an older or self-hosted web): the caller may sign in through loopback instead. */
export class DeviceLoginUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceLoginUnavailable";
  }
}

interface DeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

const DEFAULT_INTERVAL_SECONDS = 5;
const nowSeconds = () => Date.now() / 1000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * What to do when `<web>/api/cli/device` cannot be used from here: a network that blocks the
 * web (a sandbox's egress proxy answers 403 without the web's error envelope, or the host is
 * unreachable), or a web that has no device sign-in (404).
 */
function unreachableMessage(webUrl: string, error: CloudError): string | null {
  const host = new URL(webUrl).host;
  // The web refuses with its envelope, which carries an error_code; a proxy's 403 has none.
  if (error.status === 0 || (error.status === 403 && error.code === undefined)) {
    return (
      `This machine cannot reach ${webUrl} (${error.status === 0 ? error.message : "HTTP 403 from the network, not from KugelAudio"}): ` +
      `the network here may block it. Allow ${host} in this environment's network settings (a coding agent's cloud ` +
      "environment: its allowed domains), or connect the KugelAudio MCP connector " +
      `(${webUrl}/mcp) in your chat app and deploy with its tools. Then run \`npx curb login\` again.`
    );
  }
  return null;
}

/** Asks the web for a device code and saves it to pending-login.json before anything else. */
async function startDeviceAuthorization(options: DeviceLoginOptions, webUrl: string, path: string): Promise<PendingLogin> {
  const pkce = createPkce();
  const now = options.now ?? nowSeconds;
  let body: DeviceAuthorization;
  try {
    ({ body } = await requestJson<DeviceAuthorization>({
      method: "POST",
      url: new URL("/api/cli/device", webUrl).href,
      body: {
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        ...(options.deviceName ? { device_name: options.deviceName } : {}),
        project_key: Boolean(options.requestProjectKey),
      },
      webUrl,
      signal: AbortSignal.timeout(30_000),
    }));
  } catch (error) {
    if (!(error instanceof CloudError)) throw error;
    if (error.status === 404 || error.status === 405) {
      throw new DeviceLoginUnavailable(
        `${webUrl} does not offer sign-in with a code yet (HTTP ${error.status}). On a computer with a browser, run ` +
          "`npx curb login` without --device. On this machine, set KUGELAUDIO_API_KEY in .env to an API key from " +
          "the API keys page of the KugelAudio dashboard instead.",
      );
    }
    const blocked = unreachableMessage(webUrl, error);
    if (blocked) throw new Error(blocked);
    throw error;
  }
  if (!body?.device_code || !body.user_code || !body.verification_uri || typeof body.expires_in !== "number") {
    throw new Error(`${webUrl}/api/cli/device answered without device_code, user_code, verification_uri or expires_in; the server and this CLI disagree on the login contract.`);
  }
  const complete = body.verification_uri_complete ?? `${body.verification_uri}?code=${encodeURIComponent(body.user_code)}`;
  const pending: PendingLogin = {
    webUrl,
    deviceCode: body.device_code,
    codeVerifier: pkce.verifier,
    userCode: body.user_code,
    verificationUri: body.verification_uri,
    verificationUriComplete: complete,
    expiresAt: Math.floor(now()) + body.expires_in,
    interval: typeof body.interval === "number" && body.interval >= 0 ? body.interval : DEFAULT_INTERVAL_SECONDS,
    requestProjectKey: Boolean(options.requestProjectKey),
    projectRoot: options.projectRoot ?? null,
  };
  writePendingLogin(pending, pendingLoginPath(path));
  return pending;
}

/** One answer of the token endpoint. */
type Poll =
  | { kind: "approved"; body: TokenResponse }
  | { kind: "pending" }
  | { kind: "slow_down" }
  | { kind: "ended"; reason: "denied" | "expired" };

const RFC_CODES = new Set(["authorization_pending", "slow_down", "access_denied", "expired_token", "invalid_grant"]);

/** Asks `/api/cli/device/token` once whether the person approved. */
async function pollOnce(pending: PendingLogin): Promise<Poll> {
  const url = new URL("/api/cli/device/token", pending.webUrl).href;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: pending.deviceCode, code_verifier: pending.codeVerifier }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? (cause.cause instanceof Error ? cause.cause.message : cause.message) : String(cause);
    throw new CloudError(`Could not reach ${pending.webUrl}: ${reason}`, 0, undefined);
  }
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    throw new CloudError(`POST /api/cli/device/token answered HTTP ${response.status} with a body that is not JSON.`, response.status, undefined);
  }
  if (response.ok) return { kind: "approved", body: payload as TokenResponse };
  const record = (payload ?? {}) as Record<string, unknown>;
  // RFC 8628 puts the code in `error`; the web's envelope puts it in `error_code`. Either works.
  const code = [record.error_code, record.error].find((value): value is string => typeof value === "string" && RFC_CODES.has(value));
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    if (code === "authorization_pending") return { kind: "pending" };
    if (code === "slow_down") return { kind: "slow_down" };
    if (code === "access_denied") return { kind: "ended", reason: "denied" };
    if (code === "expired_token" || code === "invalid_grant") return { kind: "ended", reason: "expired" };
  }
  const fields = readErrorBody(payload);
  throw new CloudError(
    `${fields.message ?? "POST /api/cli/device/token failed"} (HTTP ${response.status}${fields.code ? `, ${fields.code}` : ""})`,
    response.status,
    fields.code,
  );
}

const ENDED: Record<"denied" | "expired", string> = {
  denied: "Sign-in was cancelled in the browser. Run `npx curb login` to start again.",
  expired: "The sign-in code expired before it was approved. Run `npx curb login` for a new one.",
};

/** Stores what the approved exchange answered, as the loopback flow does, and ends the pending sign-in. */
function finishApproved(pending: PendingLogin, body: TokenResponse, path: string): DeviceLoginOutcome {
  const result: LoginResult = storeTokenResponse(body, pending.webUrl, path, "/api/cli/device/token");
  deletePendingLogin(pendingLoginPath(path), pending.deviceCode);
  const lines = finishLogin(pending.projectRoot, pending.requestProjectKey, result, projectKeysPath(path));
  return { credentials: result.credentials, lines };
}

/** What credentials.json holds right now, to tell afterwards whether another process wrote it. */
function credentialsSnapshot(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function signedInElsewhere(credentials: Credentials): DeviceLoginOutcome {
  const who = credentials.user?.email ?? credentials.user?.id ?? "unknown user";
  return { credentials, lines: [`Signed in as ${who} (${credentials.webUrl}); another curb command finished this sign-in.`] };
}

/**
 * Whether another curb command finished this device code: it stores the login and only then
 * removes pending-login.json, so the file no longer holds the code and credentials.json differs
 * from what it held at `before`.
 */
function finishedElsewhere(pending: PendingLogin, path: string, before: string | null): DeviceLoginOutcome | null {
  if (readPendingLogin(pendingLoginPath(path))?.deviceCode === pending.deviceCode) return null;
  const after = credentialsSnapshot(path);
  if (after === null || after === before) return null;
  try {
    const credentials = readCredentials(path);
    return credentials ? signedInElsewhere(credentials) : null;
  } catch {
    return null;
  }
}

/** How long a poll told the code expired waits for another command that may have redeemed it to store its login. */
const REDEEMED_ELSEWHERE_WAITS = 8;
const REDEEMED_ELSEWHERE_STEP_MS = 250;

/**
 * Acts on a poll that answered the sign-in ended. The web redeems a code once, so when two curb
 * commands poll it (a `curb login` in the background, then `curb deploy`), the one that loses
 * is told the code expired: if the other stored the login since `before`, that is the outcome.
 * Otherwise the pending sign-in is removed and null returned, and the caller reports the end.
 */
async function settleEnded(
  pending: PendingLogin,
  reason: "denied" | "expired",
  path: string,
  before: string | null,
  sleep: (ms: number) => Promise<void>,
): Promise<DeviceLoginOutcome | null> {
  for (let waits = 0; ; waits++) {
    const elsewhere = finishedElsewhere(pending, path, before);
    if (elsewhere) return elsewhere;
    // A refusal is never a redeemed code; and the other command may still be writing its login.
    if (reason === "denied" || waits === REDEEMED_ELSEWHERE_WAITS) break;
    await sleep(REDEEMED_ELSEWHERE_STEP_MS);
  }
  deletePendingLogin(pendingLoginPath(path), pending.deviceCode);
  return null;
}

/** Prints where to approve the sign-in: the pre-filled link, and the page and code to type in by hand. */
function announce(pending: PendingLogin, log: (line: string) => void, now: () => number): void {
  const minutes = Math.max(1, Math.round((pending.expiresAt - now()) / 60));
  log(`To sign in, open this link in any browser and approve the code ${pending.userCode}:`);
  log(`  ${pending.verificationUriComplete}`);
  log(`Or go to ${pending.verificationUri} and enter ${pending.userCode}.`);
  log(
    `Waiting up to ${minutes} minute${minutes === 1 ? "" : "s"}. If this command is stopped before then, ` +
      "the next `npx curb login` (or `curb deploy`, `curb check`) finishes the same sign-in.",
  );
}

/** Polls until the person approves, refuses or the code expires. */
async function pollUntilDone(pending: PendingLogin, path: string, options: DeviceLoginOptions): Promise<DeviceLoginOutcome> {
  const now = options.now ?? nowSeconds;
  const sleep = options.sleep ?? wait;
  const pendingPath = pendingLoginPath(path);
  let interval = pending.interval;
  for (;;) {
    if (now() >= pending.expiresAt) {
      deletePendingLogin(pendingPath, pending.deviceCode);
      throw new Error(ENDED.expired);
    }
    // Another curb command finished this sign-in while this one waited: what it stored is the login.
    if (readPendingLogin(pendingPath)?.deviceCode !== pending.deviceCode) {
      const credentials = readCredentials(path);
      if (credentials) return signedInElsewhere(credentials);
      throw new Error("This sign-in was replaced by another `curb login`. Approve the code that one printed.");
    }
    const before = credentialsSnapshot(path);
    const answer = await pollOnce(pending);
    if (answer.kind === "approved") return finishApproved(pending, answer.body, path);
    if (answer.kind === "ended") {
      const elsewhere = await settleEnded(pending, answer.reason, path, before, sleep);
      if (elsewhere) return elsewhere;
      throw new Error(ENDED[answer.reason]);
    }
    if (answer.kind === "slow_down") interval += 5;
    await sleep(interval * 1000);
  }
}

/** A sign-in an earlier `curb login` left pending for `webUrl` with time enough left to approve it; null otherwise. */
export function resumableLogin(webUrl: string, path: string = credentialsPath(), now: () => number = nowSeconds): PendingLogin | null {
  const pending = readPendingLogin(pendingLoginPath(path));
  return pending && pending.webUrl === normalizeWebUrl(webUrl) && pending.expiresAt > now() + 30 ? pending : null;
}

/**
 * Signs in with a code. A sign-in still pending for the same web (an earlier `curb login` that
 * was stopped) is picked up again with its code rather than replaced, since the person may
 * already be approving it.
 */
export async function deviceLogin(options: DeviceLoginOptions): Promise<DeviceLoginOutcome> {
  const log = options.log ?? ((line: string) => console.log(line));
  const now = options.now ?? nowSeconds;
  const webUrl = normalizeWebUrl(options.webUrl);
  const path = options.path ?? credentialsPath();
  const earlier = resumableLogin(webUrl, path, now);
  let pending: PendingLogin;
  if (earlier) {
    pending = earlier;
    log(`Picking up the sign-in started earlier (code ${pending.userCode}).`);
    // An approval may already be waiting: finish without printing the link again.
    const before = credentialsSnapshot(path);
    const answer = await pollOnce(pending);
    if (answer.kind === "approved") return finishApproved(pending, answer.body, path);
    if (answer.kind === "ended") {
      const elsewhere = await settleEnded(pending, answer.reason, path, before, options.sleep ?? wait);
      if (elsewhere) return elsewhere;
      log(answer.reason === "denied" ? "That sign-in was cancelled in the browser; starting a new one." : "That sign-in code expired; starting a new one.");
      pending = await startDeviceAuthorization(options, webUrl, path);
    }
  } else {
    pending = await startDeviceAuthorization(options, webUrl, path);
  }
  announce(pending, log, now);
  options.open?.(pending.verificationUriComplete);
  return pollUntilDone(pending, path, options);
}

/** What `completePendingLogin` found. */
export type PendingLoginState =
  | { state: "none" }
  | { state: "signed-in"; outcome: DeviceLoginOutcome }
  | { state: "waiting"; pending: PendingLogin }
  | { state: "ended"; message: string }
  | { state: "unreachable"; message: string };

/**
 * Finishes a sign-in an earlier, stopped `curb login` left in pending-login.json, with one poll:
 * when the person has approved it since, the login (and the project's key and link) is stored
 * and the file removed. Never throws; the caller decides what a sign-in still waiting means.
 */
export async function completePendingLogin(
  options: { path?: string; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<PendingLoginState> {
  const path = options.path ?? credentialsPath();
  const pendingPath = pendingLoginPath(path);
  const pending = readPendingLogin(pendingPath);
  if (!pending) return { state: "none" };
  if ((options.now ?? nowSeconds)() >= pending.expiresAt) {
    deletePendingLogin(pendingPath, pending.deviceCode);
    return { state: "ended", message: ENDED.expired };
  }
  try {
    const before = credentialsSnapshot(path);
    const answer = await pollOnce(pending);
    if (answer.kind === "approved") return { state: "signed-in", outcome: finishApproved(pending, answer.body, path) };
    if (answer.kind === "ended") {
      const elsewhere = await settleEnded(pending, answer.reason, path, before, options.sleep ?? wait);
      if (elsewhere) return { state: "signed-in", outcome: elsewhere };
      return { state: "ended", message: ENDED[answer.reason] };
    }
    return { state: "waiting", pending };
  } catch (error) {
    return { state: "unreachable", message: error instanceof Error ? error.message : String(error) };
  }
}

/** The line that says a sign-in is still waiting for the person, and where they approve it. */
export function waitingMessage(pending: PendingLogin): string {
  return (
    `The sign-in started by \`npx curb login\` is waiting for approval: open ${pending.verificationUriComplete} ` +
    `and approve the code ${pending.userCode}, then run this command again (or run \`npx curb login\`, which waits for it).`
  );
}

/**
 * Before a command that runs the project (`curb check`, `curb voices`, `curb dev`, `curb say`):
 * finish a pending sign-in the person has approved since, so the project runs on its key, and
 * otherwise say on stderr what it is still waiting for. Never fails the command.
 */
export async function finishPendingLoginBeforeRun(
  options: { path?: string; log?: (line: string) => void } = {},
): Promise<void> {
  const log = options.log ?? ((line: string) => console.error(line));
  const found = await completePendingLogin({ path: options.path });
  if (found.state === "signed-in") for (const line of found.outcome.lines) log(line);
  else if (found.state === "waiting") log(waitingMessage(found.pending));
  else if (found.state !== "none") log(`Note: ${found.message}`);
}
