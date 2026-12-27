import { DIALABLE, list, readSipSettings, type SipSettings } from "../sip/settings";

/** What `npm run handover` needs on top of the phone line's settings. */
export interface HandoverSettings {
  sip: SipSettings;
  /** The worker's management port, where the agent's requests arrive. */
  managementUrl: string;
  managementToken: string;
  /** The numbers the agent may transfer to: whole numbers, or prefixes ending in `*`. */
  allowedTargets: string[];
  /** Where `GET /health` answers. */
  health: { host: string; port: number };
}

export type HandoverSettingsResult = { ok: true; settings: HandoverSettings } | { ok: false; problems: string[] };

const HOST_PORT = /^(\[[0-9a-f:]+\]|[^:\s]+):(\d{1,5})$/i;

function hostPort(value: string): { host: string; port: number } | null {
  const match = HOST_PORT.exec(value);
  const port = Number(match?.[2]);
  return match && port >= 1 && port <= 65535 ? { host: match[1], port } : null;
}

/** Every setting, or every problem at once. Like `sip:check`, a problem never holds a value. */
export function readHandoverSettings(env: NodeJS.ProcessEnv, defaultAgentName?: string): HandoverSettingsResult {
  const line = readSipSettings(env, defaultAgentName);
  const problems = line.ok ? [] : [...line.problems];

  if (line.ok && !line.settings.outbound) {
    problems.push("SIP_OUTBOUND_ADDRESS is not set. Set it, and SIP_OUTBOUND_NUMBER, to the SBC, phone system or provider that reaches your colleagues.");
  }

  const management = env.CURB_MANAGEMENT_ADDR?.trim();
  const address = management ? hostPort(management) : null;
  if (!management) problems.push("CURB_MANAGEMENT_ADDR is not set. Set the same host:port as for the worker, like 127.0.0.1:7071.");
  else if (!address) problems.push("CURB_MANAGEMENT_ADDR is not host:port.");
  const managementToken = env.CURB_MANAGEMENT_TOKEN?.trim() ?? "";
  if (!managementToken) problems.push("CURB_MANAGEMENT_TOKEN is not set. Set the same token as for the worker.");

  const allowedTargets = list(env.HANDOVER_ALLOWED_TARGETS);
  if (allowedTargets.length === 0) {
    problems.push("HANDOVER_ALLOWED_TARGETS is not set. List the numbers the agent may transfer to, comma separated: whole numbers, or prefixes ending in *, like +4930123456*.");
  }
  for (let index = 0; index < allowedTargets.length; index++) {
    // `*` alone, or after a + only, would let a caller talk the agent into dialling anywhere.
    if (!DIALABLE.test(allowedTargets[index].replace(/\*$/, ""))) {
      problems.push(`HANDOVER_ALLOWED_TARGETS entry ${index + 1} is not a number, or a prefix of at least two digits ending in *.`);
    }
  }

  const target = env.HANDOVER_TARGET?.trim();
  if (target && allowedTargets.length > 0 && "code" in resolveTarget(target, allowedTargets)) {
    problems.push("HANDOVER_TARGET is not in HANDOVER_ALLOWED_TARGETS, so every transfer would be refused.");
  }

  const health = hostPort(env.HANDOVER_HEALTH_ADDR?.trim() || "127.0.0.1:7072");
  if (!health) problems.push("HANDOVER_HEALTH_ADDR is not host:port.");

  if (!line.ok || problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    settings: {
      sip: line.settings,
      managementUrl: `http://${management}`,
      managementToken,
      allowedTargets,
      health: health!,
    },
  };
}

/** The number to dial for what the agent asked for, or why it is not dialled. */
export function resolveTarget(to: unknown, allowed: readonly string[]): { number: string } | { code: string; message: string } {
  const number = typeof to === "string" ? to.replace(/[\s()/.-]/g, "") : "";
  if (!DIALABLE.test(number)) return { code: "invalid_target", message: "the transfer target is not a phone number." };
  const isAllowed = allowed.some((entry) => (entry.endsWith("*") ? number.startsWith(entry.slice(0, -1)) : number === entry));
  return isAllowed ? { number } : { code: "target_not_allowed", message: "the transfer target is not in HANDOVER_ALLOWED_TARGETS." };
}
