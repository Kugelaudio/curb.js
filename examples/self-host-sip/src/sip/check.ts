/**
 * `npm run sip:check`: names every missing or malformed phone setting and exits 78, or prints
 * what `npm run sip:setup` would create. `npm start` runs it before the worker starts.
 */
import { sipSettingsOrExit } from "./settings";

const settings = sipSettingsOrExit();
console.log(`LiveKit: ${settings.livekitUrl}`);
console.log(`Numbers: ${settings.phoneNumbers.join(", ")}`);
console.log(`Accepts calls from: ${settings.allowedAddresses.length > 0 ? settings.allowedAddresses.join(", ") : "any address"}${settings.auth ? `, with digest user ${settings.auth.username}` : ""}`);
console.log(`Dispatches calls to the worker: ${settings.agentName}`);
if (settings.outbound) {
  const { address, number, transport, mediaEncryption, auth } = settings.outbound;
  console.log(`Transfers go out through: ${address} (transport ${transport}, media encryption ${mediaEncryption}${auth ? `, digest user ${auth.username}` : ""}), showing ${number}`);
}
