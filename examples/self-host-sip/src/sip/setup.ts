/**
 * `npm run sip:setup`: makes the inbound trunk and the dispatch rule on your LiveKit server match
 * this project's settings, so a call to one of SIP_PHONE_NUMBERS starts a room of its own with
 * this agent in it. With SIP_OUTBOUND_ADDRESS set it does the same for the outbound trunk that
 * transfers to a person are dialled through (`npm run handover`).
 *
 * Safe to run again. The trunks and the rule are found by their names: a missing one is created,
 * one that differs from the settings (other numbers, addresses, credentials or agent name, or a
 * rule still naming a trunk you deleted) is updated, and one that matches is left as it is.
 * `--dry-run` prints what it would do and changes nothing. LiveKit may not return a trunk's
 * password, so a changed SIP_AUTH_PASSWORD or SIP_OUTBOUND_AUTH_PASSWORD alone is written only with `--update-password`.
 */
import { SIPMediaConfig, SIPMediaEncryption, SIPTransport } from "@livekit/protocol";
import {
  RoomAgentDispatch,
  RoomConfiguration,
  SIPDispatchRule,
  SIPDispatchRuleIndividual,
  type SIPDispatchRuleInfo,
  type SIPInboundTrunkInfo,
  type SIPOutboundTrunkInfo,
  SipClient,
} from "livekit-server-sdk";
import { OUTBOUND_TRUNK_NAME } from "./outbound-trunk";
import { type OutboundSettings, sipSettingsOrExit } from "./settings";

const TRUNK_NAME = "curb-inbound";
const RULE_NAME = "curb-inbound-calls";
const ROOM_PREFIX = "call-";
const dryRun = process.argv.includes("--dry-run");
const updatePassword = process.argv.includes("--update-password");

const settings = sipSettingsOrExit();
const sip = new SipClient(settings.livekitApiUrl, settings.livekitApiKey, settings.livekitApiSecret);

const shown = (values: readonly string[]) => (values.length ? values.join(", ") : "none");
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** What about an existing trunk differs from the settings, in words. */
function trunkDifferences(trunk: SIPInboundTrunkInfo): string[] {
  const differences: string[] = [];
  if (!sameSet(trunk.numbers, settings.phoneNumbers)) {
    differences.push(`its numbers are ${shown(trunk.numbers)}, SIP_PHONE_NUMBERS says ${shown(settings.phoneNumbers)}`);
  }
  if (!sameSet(trunk.allowedAddresses, settings.allowedAddresses)) {
    differences.push(`its allowed addresses are ${shown(trunk.allowedAddresses)}, SIP_ALLOWED_ADDRESSES says ${shown(settings.allowedAddresses)}`);
  }
  const username = settings.auth?.username ?? "";
  if (trunk.authUsername !== username) {
    differences.push(`its auth username is ${trunk.authUsername ? `"${trunk.authUsername}"` : "not set"}, SIP_AUTH_USERNAME says ${username ? `"${username}"` : "none"}`);
  } else if (trunk.authPassword && trunk.authPassword !== (settings.auth?.password ?? "")) {
    differences.push("its auth password differs from SIP_AUTH_PASSWORD");
  } else if (!trunk.authPassword && settings.auth && updatePassword) {
    differences.push("--update-password asks to write SIP_AUTH_PASSWORD");
  }
  return differences;
}

const TRANSPORTS: Record<OutboundSettings["transport"], SIPTransport> = {
  auto: SIPTransport.SIP_TRANSPORT_AUTO,
  udp: SIPTransport.SIP_TRANSPORT_UDP,
  tcp: SIPTransport.SIP_TRANSPORT_TCP,
  tls: SIPTransport.SIP_TRANSPORT_TLS,
};
const ENCRYPTIONS: Record<OutboundSettings["mediaEncryption"], SIPMediaEncryption> = {
  disable: SIPMediaEncryption.SIP_MEDIA_ENCRYPT_DISABLE,
  allow: SIPMediaEncryption.SIP_MEDIA_ENCRYPT_ALLOW,
  require: SIPMediaEncryption.SIP_MEDIA_ENCRYPT_REQUIRE,
};
const nameOf = (names: Record<string, number>, value: number | undefined) => Object.keys(names).find((name) => names[name] === (value ?? 0)) ?? String(value);

/** What about the existing outbound trunk differs from the settings, in words. */
function outboundDifferences(trunk: SIPOutboundTrunkInfo, outbound: OutboundSettings): string[] {
  const differences: string[] = [];
  if (trunk.address !== outbound.address) differences.push(`its address is ${trunk.address || "not set"}, SIP_OUTBOUND_ADDRESS says ${outbound.address}`);
  if (!sameSet(trunk.numbers, [outbound.number])) differences.push(`its number is ${shown(trunk.numbers)}, SIP_OUTBOUND_NUMBER says ${outbound.number}`);
  if (trunk.transport !== TRANSPORTS[outbound.transport]) differences.push(`its transport is ${nameOf(TRANSPORTS, trunk.transport)}, SIP_OUTBOUND_TRANSPORT says ${outbound.transport}`);
  // A server may report it in the trunk's media settings, in the older field, or in both.
  const encryption = trunk.media?.encryption ?? trunk.mediaEncryption;
  if (encryption !== ENCRYPTIONS[outbound.mediaEncryption]) differences.push(`its media encryption is ${nameOf(ENCRYPTIONS, encryption)}, SIP_MEDIA_ENCRYPTION says ${outbound.mediaEncryption}`);
  const username = outbound.auth?.username ?? "";
  if (trunk.authUsername !== username) {
    differences.push(`its auth username is ${trunk.authUsername ? `"${trunk.authUsername}"` : "not set"}, SIP_OUTBOUND_AUTH_USERNAME says ${username ? `"${username}"` : "none"}`);
  } else if (trunk.authPassword && trunk.authPassword !== (outbound.auth?.password ?? "")) {
    differences.push("its auth password differs from SIP_OUTBOUND_AUTH_PASSWORD");
  } else if (!trunk.authPassword && outbound.auth && updatePassword) {
    differences.push("--update-password asks to write SIP_OUTBOUND_AUTH_PASSWORD");
  }
  return differences;
}

async function setUpOutboundTrunk(outbound: OutboundSettings) {
  const trunk = (await sip.listSipOutboundTrunk()).find((candidate) => candidate.name === OUTBOUND_TRUNK_NAME);
  const media = new SIPMediaConfig({ encryption: ENCRYPTIONS[outbound.mediaEncryption] });
  if (!trunk) {
    if (dryRun) {
      console.log(`Would create outbound trunk "${OUTBOUND_TRUNK_NAME}" to ${outbound.address}.`);
      return;
    }
    const created = await sip.createSipOutboundTrunk(OUTBOUND_TRUNK_NAME, outbound.address, [outbound.number], {
      transport: TRANSPORTS[outbound.transport],
      authUsername: outbound.auth?.username,
      authPassword: outbound.auth?.password,
      media,
    });
    console.log(`Created outbound trunk "${OUTBOUND_TRUNK_NAME}": ${created.sipTrunkId}`);
    return;
  }
  const differences = outboundDifferences(trunk, outbound);
  if (differences.length === 0) {
    console.log(`Outbound trunk "${OUTBOUND_TRUNK_NAME}" exists and matches the settings: ${trunk.sipTrunkId}`);
    if (outbound.auth && !trunk.authPassword) {
      console.log("  LiveKit does not return the trunk's password, so a changed SIP_OUTBOUND_AUTH_PASSWORD cannot be compared. Run npm run sip:setup -- --update-password to write it.");
    }
    return;
  }
  report("Outbound trunk", OUTBOUND_TRUNK_NAME, trunk.sipTrunkId, differences);
  if (dryRun) return;
  trunk.address = outbound.address;
  trunk.numbers = [outbound.number];
  trunk.transport = TRANSPORTS[outbound.transport];
  trunk.media = media;
  trunk.mediaEncryption = ENCRYPTIONS[outbound.mediaEncryption];
  trunk.authUsername = outbound.auth?.username ?? "";
  trunk.authPassword = outbound.auth?.password ?? "";
  const updated = await sip.updateSipOutboundTrunk(trunk.sipTrunkId, trunk);
  console.log(`Updated outbound trunk "${OUTBOUND_TRUNK_NAME}": ${updated.sipTrunkId}`);
}

/** What about an existing rule differs from the settings, in words. */
function ruleDifferences(rule: SIPDispatchRuleInfo, trunkId: string, trunkIds: ReadonlySet<string>): string[] {
  const differences: string[] = [];
  if (rule.trunkIds.length !== 1 || rule.trunkIds[0] !== trunkId) {
    const gone = rule.trunkIds.filter((id) => !trunkIds.has(id));
    differences.push(`it applies to trunk ${shown(rule.trunkIds)}${gone.length ? ` (${gone.join(", ")} no longer exists)` : ""}, not ${trunkId}`);
  }
  const agents = rule.roomConfig?.agents.map((agent) => agent.agentName) ?? [];
  if (agents.length !== 1 || agents[0] !== settings.agentName) {
    differences.push(`it sends calls to ${agents.length ? `the worker ${agents.join(", ")}` : "no worker"}, not "${settings.agentName}"`);
  }
  const dispatch = rule.rule?.rule;
  if (dispatch?.case !== "dispatchRuleIndividual" || dispatch.value.roomPrefix !== ROOM_PREFIX) {
    differences.push(`it does not start one room per caller with the prefix "${ROOM_PREFIX}"`);
  }
  return differences;
}

function report(kind: string, name: string, id: string, differences: string[]) {
  console.log(`${kind} "${name}" (${id}) differs from the settings: ${differences.join("; ")}.`);
}

try {
  // --- the trunk ---
  const trunks = await sip.listSipInboundTrunk();
  let trunk = trunks.find((candidate) => candidate.name === TRUNK_NAME);
  if (!trunk) {
    if (dryRun) {
      console.log(`Would create inbound trunk "${TRUNK_NAME}" for ${shown(settings.phoneNumbers)}.`);
    } else {
      trunk = await sip.createSipInboundTrunk(TRUNK_NAME, settings.phoneNumbers, {
        allowedAddresses: settings.allowedAddresses,
        authUsername: settings.auth?.username,
        authPassword: settings.auth?.password,
      });
      console.log(`Created inbound trunk "${TRUNK_NAME}": ${trunk.sipTrunkId}`);
    }
  } else {
    const differences = trunkDifferences(trunk);
    if (differences.length === 0) {
      console.log(`Inbound trunk "${TRUNK_NAME}" exists and matches the settings: ${trunk.sipTrunkId}`);
      if (settings.auth && !trunk.authPassword) {
        console.log("  LiveKit does not return the trunk's password, so a changed SIP_AUTH_PASSWORD cannot be compared. Run npm run sip:setup -- --update-password to write it.");
      }
    } else {
      report("Inbound trunk", TRUNK_NAME, trunk.sipTrunkId, differences);
      if (!dryRun) {
        trunk.numbers = settings.phoneNumbers;
        trunk.allowedAddresses = settings.allowedAddresses;
        trunk.authUsername = settings.auth?.username ?? "";
        trunk.authPassword = settings.auth?.password ?? "";
        trunk = await sip.updateSipInboundTrunk(trunk.sipTrunkId, trunk);
        console.log(`Updated inbound trunk "${TRUNK_NAME}": ${trunk.sipTrunkId}`);
      }
    }
  }

  // --- the dispatch rule ---
  const trunkId = trunk?.sipTrunkId ?? "<the new trunk>";
  const rules = await sip.listSipDispatchRule();
  const rule = rules.find((candidate) => candidate.name === RULE_NAME);
  const roomConfig = new RoomConfiguration({ agents: [new RoomAgentDispatch({ agentName: settings.agentName })] });
  if (!rule) {
    if (dryRun) {
      console.log(`Would create dispatch rule "${RULE_NAME}": one room per caller, prefix "${ROOM_PREFIX}", worker "${settings.agentName}".`);
    } else {
      const created = await sip.createSipDispatchRule({ type: "individual", roomPrefix: ROOM_PREFIX }, { name: RULE_NAME, trunkIds: [trunkId], roomConfig });
      console.log(`Created dispatch rule "${RULE_NAME}": ${created.sipDispatchRuleId}`);
    }
  } else {
    const differences = ruleDifferences(rule, trunkId, new Set(trunks.map((candidate) => candidate.sipTrunkId)));
    if (differences.length === 0) {
      console.log(`Dispatch rule "${RULE_NAME}" exists and matches the settings: ${rule.sipDispatchRuleId}`);
    } else {
      report("Dispatch rule", RULE_NAME, rule.sipDispatchRuleId, differences);
      if (!dryRun) {
        rule.trunkIds = [trunkId];
        rule.roomConfig = roomConfig;
        rule.rule = new SIPDispatchRule({ rule: { case: "dispatchRuleIndividual", value: new SIPDispatchRuleIndividual({ roomPrefix: ROOM_PREFIX }) } });
        const updated = await sip.updateSipDispatchRule(rule.sipDispatchRuleId, rule);
        console.log(`Updated dispatch rule "${RULE_NAME}": ${updated.sipDispatchRuleId}`);
      }
    }
  }

  if (settings.outbound) await setUpOutboundTrunk(settings.outbound);

  if (dryRun) {
    console.log("Dry run: nothing was changed.");
  } else {
    console.log(`Calls to ${shown(settings.phoneNumbers)} now go to the worker "${settings.agentName}". Start it with npm start.`);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`The LiveKit SIP API at ${settings.livekitApiUrl} refused the setup: ${message}`);
  console.error("Check that the server is running, that LIVEKIT_API_KEY and LIVEKIT_API_SECRET match its config, and that its SIP service is enabled.");
  process.exit(1);
}
