/**
 * `npm run sip:setup`: creates the inbound trunk and the dispatch rule on your LiveKit server, so
 * a call to one of SIP_PHONE_NUMBERS starts a room of its own with this agent in it.
 *
 * Safe to run again: a trunk or rule this script made before is found by its name and left as it
 * is. `--dry-run` prints what it would create and calls nothing.
 */
import { RoomAgentDispatch, RoomConfiguration, SipClient } from "livekit-server-sdk";
import { sipSettingsOrExit } from "./settings";

const TRUNK_NAME = "curb-inbound";
const RULE_NAME = "curb-inbound-calls";
const dryRun = process.argv.includes("--dry-run");

const settings = sipSettingsOrExit();

if (dryRun) {
  console.log(`Would create inbound trunk "${TRUNK_NAME}" for ${settings.phoneNumbers.join(", ")} on ${settings.livekitApiUrl}.`);
  console.log(`Would create dispatch rule "${RULE_NAME}": one room per caller, prefix "call-", agent "${settings.agentName}".`);
  process.exit(0);
}

const sip = new SipClient(settings.livekitApiUrl, settings.livekitApiKey, settings.livekitApiSecret);

try {
  const trunks = await sip.listSipInboundTrunk();
  let trunk = trunks.find((candidate) => candidate.name === TRUNK_NAME);
  if (trunk) {
    console.log(`Inbound trunk "${TRUNK_NAME}" exists: ${trunk.sipTrunkId}`);
  } else {
    trunk = await sip.createSipInboundTrunk(TRUNK_NAME, settings.phoneNumbers, {
      allowedAddresses: settings.allowedAddresses,
      authUsername: settings.auth?.username,
      authPassword: settings.auth?.password,
    });
    console.log(`Created inbound trunk "${TRUNK_NAME}": ${trunk.sipTrunkId}`);
  }

  const rules = await sip.listSipDispatchRule();
  const rule = rules.find((candidate) => candidate.name === RULE_NAME);
  if (rule) {
    console.log(`Dispatch rule "${RULE_NAME}" exists: ${rule.sipDispatchRuleId}`);
  } else {
    const created = await sip.createSipDispatchRule(
      { type: "individual", roomPrefix: "call-" },
      {
        name: RULE_NAME,
        trunkIds: [trunk.sipTrunkId],
        roomConfig: new RoomConfiguration({ agents: [new RoomAgentDispatch({ agentName: settings.agentName })] }),
      },
    );
    console.log(`Created dispatch rule "${RULE_NAME}": ${created.sipDispatchRuleId}`);
  }
  console.log(`Calls to ${settings.phoneNumbers.join(", ")} now go to the worker "${settings.agentName}". Start it with npm start.`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`The LiveKit SIP API at ${settings.livekitApiUrl} refused the setup: ${message}`);
  console.error("Check that the server is running, that LIVEKIT_API_KEY and LIVEKIT_API_SECRET match its config, and that its SIP service is enabled.");
  process.exit(1);
}
