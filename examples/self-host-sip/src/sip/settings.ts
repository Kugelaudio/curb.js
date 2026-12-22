import { readFileSync } from "node:fs";
import { isIP } from "node:net";

/**
 * The settings a phone call on self-hosted LiveKit needs, read from the environment and checked
 * all at once, so one run names every missing or malformed value.
 */

export interface SipSettings {
  /** The LiveKit server's WebSocket URL, as the worker connects to it. */
  livekitUrl: string;
  /** The same server over HTTP(S), for the SIP API. */
  livekitApiUrl: string;
  livekitApiKey: string;
  livekitApiSecret: string;
  /** The numbers the trunk receives calls for, in E.164 format. */
  phoneNumbers: string[];
  /** The addresses or CIDR ranges your SIP provider calls from. Empty: any address. */
  allowedAddresses: string[];
  /** Digest credentials your SIP provider sends, when it authenticates. */
  auth?: { username: string; password: string };
  /** The worker name the dispatch rule sends calls to: CURB_AGENT_NAME, else the package name. */
  agentName: string;
}

export type SettingsResult = { ok: true; settings: SipSettings } | { ok: false; problems: string[] };

/** Exit code for a configuration error (sysexits EX_CONFIG): a supervisor should not restart it. */
export const EXIT_CONFIG = 78;

const E164 = /^\+[1-9]\d{6,14}$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

/** A DNS host name: labels of 1 to 63 letters, digits and inner hyphens, at most 253 characters, one optional root dot, and a last label that is not all digits. */
function isHostName(value: string): boolean {
  const name = value.endsWith(".") ? value.slice(0, -1) : value;
  if (name.length === 0 || name.length > 253) return false;
  const labels = name.split(".");
  return labels.every((label) => LABEL.test(label)) && !/^\d+$/.test(labels[labels.length - 1]);
}

/** An IPv4 or IPv6 address, the same with a CIDR prefix (at most /32 or /128), or a host name. */
function isAddress(value: string): boolean {
  const [ip, prefix, extra] = value.split("/");
  const version = isIP(ip);
  if (extra !== undefined) return false;
  if (prefix === undefined) return version !== 0 || isHostName(value);
  return version !== 0 && /^\d{1,3}$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128);
}

function list(value: string | undefined): string[] {
  return (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
}

/** The name `curb start` registers the worker under when CURB_AGENT_NAME is not set. */
function packageName(): string {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { name?: string };
  return manifest.name ?? "curb-agent";
}

export function readSipSettings(env: NodeJS.ProcessEnv, defaultAgentName = packageName()): SettingsResult {
  const problems: string[] = [];
  // The messages name a variable and the position of a bad entry, never a value read from the
  // environment, so nothing configured, secret or not, reaches the log. A blank value is unset.

  const livekitUrl = env.LIVEKIT_URL?.trim() || undefined;
  let livekitApiUrl = "";
  if (!livekitUrl) {
    problems.push("LIVEKIT_URL is not set. Set it to your LiveKit server, like ws://127.0.0.1:7880 or wss://livekit.example.com.");
  } else if (!/^wss?:\/\/[^/\s]+/.test(livekitUrl)) {
    problems.push("LIVEKIT_URL is not a ws:// or wss:// URL. Use the address the LiveKit server listens on, like ws://127.0.0.1:7880.");
  } else {
    livekitApiUrl = livekitUrl.replace(/^ws/, "http");
  }

  const livekitApiKey = env.LIVEKIT_API_KEY?.trim() || undefined;
  if (!livekitApiKey) problems.push("LIVEKIT_API_KEY is not set. Use a key from the `keys` section of your LiveKit server's config.");
  const livekitApiSecret = env.LIVEKIT_API_SECRET?.trim() || undefined;
  if (!livekitApiSecret) {
    problems.push("LIVEKIT_API_SECRET is not set. Use the secret paired with LIVEKIT_API_KEY in your LiveKit server's config.");
  } else if (livekitApiSecret.length < 32) {
    problems.push("LIVEKIT_API_SECRET is shorter than 32 characters. LiveKit refuses short secrets: generate a longer one and set it on the server too.");
  }

  const phoneNumbers = list(env.SIP_PHONE_NUMBERS);
  if (phoneNumbers.length === 0) {
    problems.push("SIP_PHONE_NUMBERS is not set. Set it to the numbers your SIP provider routes to this trunk, comma separated, like +15550100.");
  }
  for (let index = 0; index < phoneNumbers.length; index++) {
    if (!E164.test(phoneNumbers[index])) problems.push(`SIP_PHONE_NUMBERS entry ${index + 1} is not in E.164 format. Write it with + and the country code, no spaces, like +15550100.`);
  }

  const allowedAddresses = list(env.SIP_ALLOWED_ADDRESSES);
  for (let index = 0; index < allowedAddresses.length; index++) {
    if (!isAddress(allowedAddresses[index])) problems.push(`SIP_ALLOWED_ADDRESSES entry ${index + 1} is not an IP address, CIDR range or host name.`);
  }

  const username = env.SIP_AUTH_USERNAME?.trim() || undefined;
  const password = env.SIP_AUTH_PASSWORD?.trim() || undefined;
  if (Boolean(username) !== Boolean(password)) {
    problems.push(`${username ? "SIP_AUTH_PASSWORD" : "SIP_AUTH_USERNAME"} is not set, but ${username ? "SIP_AUTH_USERNAME" : "SIP_AUTH_PASSWORD"} is. Set both for a provider that authenticates, or neither.`);
  }
  if (!username && allowedAddresses.length === 0 && phoneNumbers.length > 0) {
    problems.push("Neither SIP_ALLOWED_ADDRESSES nor SIP_AUTH_USERNAME is set, so anyone who finds the SIP port could call the agent. Set your provider's addresses, its credentials, or both.");
  }

  const agentName = (env.CURB_AGENT_NAME?.trim() || undefined) ?? defaultAgentName;

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    settings: {
      livekitUrl: livekitUrl!,
      livekitApiUrl,
      livekitApiKey: livekitApiKey!,
      livekitApiSecret: livekitApiSecret!,
      phoneNumbers,
      allowedAddresses,
      auth: username && password ? { username, password } : undefined,
      agentName,
    },
  };
}

/** The settings, or every problem printed to stderr and the process exited with EXIT_CONFIG. */
export function sipSettingsOrExit(env: NodeJS.ProcessEnv = process.env): SipSettings {
  const result = readSipSettings(env);
  if (result.ok) return result.settings;
  console.error(`The phone line is not configured (${result.problems.length} problem${result.problems.length === 1 ? "" : "s"}):`);
  for (const problem of result.problems) console.error(`  - ${problem}`);
  console.error("Set them in this project's .env (see .env.example) or in your hosting secret store.");
  process.exit(EXIT_CONFIG);
}
