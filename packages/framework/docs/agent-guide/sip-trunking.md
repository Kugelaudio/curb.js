# Phone calls over SIP

Take calls to your own phone numbers on a LiveKit server you run: your SIP provider sends each
call to LiveKit's SIP service, a dispatch rule puts it in a room of its own, and your Curb worker
answers it. Everything on this page runs in
[`examples/self-host-sip`](https://github.com/Kugelaudio/curb.js/tree/main/examples/self-host-sip),
which CI type-checks, sets up against a stand-in LiveKit API and calls with a scripted model on
every change to it.

```text
SIP provider  ->  LiveKit SIP (5060)  ->  dispatch rule  ->  room "call-..."  <-  curb start (your worker)
```

## What you need

- A Linux host with a public IP address, for LiveKit and its SIP service.
- A SIP trunk from any provider, with at least one number routed to that address.
- The keys of the agent's providers. The example runs its model on any OpenAI-compatible
  endpoint (`LLM_BASE_URL`, `LLM_MODEL`) and its speech on `openai.stt()` and `openai.tts()`, so
  `OPENAI_API_KEY` is the only key it needs. Swap them for any other [provider](./providers.md).

## 1. Run LiveKit with SIP

The example's `livekit/compose.yaml` starts Redis, the LiveKit server and the SIP service on one
host, reading the key pair from the project's `.env`:

```bash
cd examples/self-host-sip
cp .env.example .env    # then fill it in
docker compose --env-file .env -f livekit/compose.yaml up -d
```

Open these on the host's firewall: `7880-7881/tcp` (LiveKit), `50000-60000/udp` (WebRTC media),
`5060/udp` and `5060/tcp` (SIP signalling) and `10000-20000/udp` (call audio). Point your
provider's trunk at `sip:<host address>:5060`.

Already running LiveKit? Enable its SIP service and skip this step.

## 2. Check the settings

```bash
npm run sip:check
```

It reads `.env` and the environment, checks every setting at once and exits with code 78 when
one is missing or malformed, naming each:

```text
The phone line is not configured (4 problems):
  - LIVEKIT_URL is not set. Set it to your LiveKit server, like ws://127.0.0.1:7880 or wss://livekit.example.com.
  - LIVEKIT_API_KEY is not set. Use a key from the `keys` section of your LiveKit server's config.
  - LIVEKIT_API_SECRET is not set. Use the secret paired with LIVEKIT_API_KEY in your LiveKit server's config.
  - SIP_PHONE_NUMBERS is not set. Set it to the numbers your SIP provider routes to this trunk, comma separated, like +15550100.
```

| Variable | What it is | Checked for |
|---|---|---|
| `LIVEKIT_URL` | The LiveKit server, as the worker connects to it | set, `ws://` or `wss://` |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | A key pair from the server's config | set; the secret at least 32 characters, as LiveKit requires |
| `SIP_PHONE_NUMBERS` | The numbers your provider routes to the trunk, comma separated | set, each in E.164 format (`+15550100`) |
| `SIP_ALLOWED_ADDRESSES` | The addresses or CIDR ranges your provider calls from | each an address, a range or a host name |
| `SIP_AUTH_USERNAME`, `SIP_AUTH_PASSWORD` | The digest credentials your provider sends | both or neither |
| `CURB_AGENT_NAME` | The worker name calls are dispatched to. Default: the package name | |

Set `SIP_ALLOWED_ADDRESSES`, the credentials, or both: with neither, anyone who finds the SIP port
could call the agent, and the check refuses it. `npm start` runs the check first, so a worker
with a broken phone line never starts. `curb start` itself refuses to start without the three
`LIVEKIT_*` variables and names the missing ones.

## 3. Create the trunk and the dispatch rule

```bash
npm run sip:setup -- --dry-run   # what it would create or update, changing nothing
npm run sip:setup
```

It makes these match the settings, through LiveKit's SIP API:

- an inbound trunk `curb-inbound` for `SIP_PHONE_NUMBERS`, accepting calls only from
  `SIP_ALLOWED_ADDRESSES` and with the credentials, when set;
- a dispatch rule `curb-inbound-calls` that puts each caller in a room of their own (`call-...`)
  and dispatches the worker named `CURB_AGENT_NAME`, or the package name.

Run it again whenever a setting changes. It finds both by name, creates what is missing and
updates what differs from the settings: other numbers, addresses, credentials or worker name, or a
rule that still names a trunk you deleted. With nothing changed it changes nothing, and it reports
success only once the trunk and the rule match. LiveKit may not return a trunk's password, so a new
`SIP_AUTH_PASSWORD` on its own is written with `npm run sip:setup -- --update-password`.

## 4. Start the worker

```bash
npm start
```

The worker registers under the same name the dispatch rule targets
([Self-hosting](./hosting.md#livekit-worker-npm-start)). Call one of your numbers: LiveKit opens a
room, dispatches the worker, and the agent answers with its first line.

## What the agent knows about a SIP call

On the worker, the SIP participant's attributes become the call's info: the caller's number
(`sip.phoneNumber`) and the number they dialled (`sip.trunkPhoneNumber`). The example reads them
with [`useCaller`](./hooks/use-caller.md) and [`useCall`](./hooks/use-call.md) to offer a callback
on the number the caller rang from:

```tsx
function PhoneLine() {
  const { onPhone, agentNumber } = useCall();
  const { phoneNumber, phoneNumberWithheld } = useCaller();
  if (!onPhone) return <Text>This is not a phone call: ask for a number to call back on.</Text>;
  return (
    <>
      <Text>The caller is on the phone: keep every answer to one or two short sentences.</Text>
      {agentNumber ? <Text>{`They dialled ${agentNumber}.`}</Text> : null}
      {phoneNumber ? <Text>{`They are calling from ${phoneNumber}: offer that number for a callback.`}</Text> : null}
      {phoneNumberWithheld ? <Text>They withheld their number: ask for one before you book a callback.</Text> : null}
    </>
  );
}
```

A number is what the phone line says, not proof of who is calling
([Knowing the caller](./knowing-the-caller.md)).

## Test a phone call without a phone

A scenario sets the same info the phone line does, so `curb test` plays a SIP call in text:

```ts
export default scenario({
  name: "books a callback on the number the caller rang from",
  start: { info: { "call.channel": "phone", "call.agentNumber": "+15550199", "caller.phoneNumber": "+15550123" } },
  turns: ["Hi, I'd like an appointment next week. My name is Sam Example.", "Yes, call me back on this number please.", "That's all, thank you. Bye!"],
  expect: ({ called, endedCall }) => [called("book_callback", { phone: "+15550123" }), endedCall()],
});
```

## Put a caller through to a person

A transfer needs a host that dials: with only the worker, a transfer ends as `failed`. The example
brings that host as a second process, `npm run handover`. It takes the agent's request from the
worker's management port, dials your colleague through an outbound trunk and connects the audio once
they have answered. The agent asks them first and the caller waits meanwhile
([warm transfer](./human-handoff.md#warm-transfer)); a transfer without `warm` works too.

Fill in the last part of `.env`:

| Variable | What it is |
|---|---|
| `SIP_OUTBOUND_ADDRESS` | The SBC, phone system or provider that reaches your colleagues: `host` or `host:port` |
| `SIP_OUTBOUND_NUMBER` | The number a transferred call shows |
| `SIP_OUTBOUND_TRANSPORT` | `auto` (default), `udp`, `tcp` or `tls` |
| `SIP_MEDIA_ENCRYPTION` | SRTP on the call to your colleague: `disable` (default), `allow` or `require` |
| `SIP_OUTBOUND_AUTH_USERNAME`, `SIP_OUTBOUND_AUTH_PASSWORD` | The credentials that side asks for, when it does |
| `HANDOVER_TARGET` | The number the example's agent transfers to |
| `HANDOVER_ALLOWED_TARGETS` | Every number that may be dialled, comma separated: whole numbers, or prefixes ending in `*` |
| `CURB_MANAGEMENT_ADDR`, `CURB_MANAGEMENT_TOKEN` | The worker's management port and its token, the same for both processes |
| `HANDOVER_HEALTH_ADDR` | Where `GET /health` answers. Default: `127.0.0.1:7072` |

```bash
npm run sip:setup    # also creates the outbound trunk "curb-outbound"
npm start            # the worker
npm run handover     # beside it, in a second terminal or container
```

- **One handover per worker.** It follows one worker's management port, so run the two as a pair, on
  one machine or in one pod. Keep that port off the network.
- **The audio stays on your LiveKit server.** The handover process connects the caller's room with
  the colleague's line for as long as they talk, so stopping it hard ends those calls. On `SIGTERM` it
  waits for them. A second signal hangs up.
- **A handover that died is cleaned up.** Every handover looks for lines whose process is gone, and
  hangs them up together with the callers left alone, within a minute of starting. It does not matter
  which host or container it ran on, and the lines of other live handovers stay.
- **Nobody else can be dialled.** A number outside `HANDOVER_ALLOWED_TARGETS` is refused with
  `target_not_allowed`, whatever the caller talks the agent into.
- **Health is readiness.** `/health` answers 503 while the worker is not reachable. Do not restart the
  process for it: that would cut running calls.

The example's `Dockerfile` builds one image for the worker, the handover and the setup. In a
container, start the handover with `node --import tsx src/handover/main.ts`: `npm run` does not pass
`SIGTERM` on, so stopping the container would cut running calls.

Calls the agent starts itself are not part of this example ([Outbound calls](./outbound-calls.md)).

## Next steps

- [Self-hosting](./hosting.md): every way to run an agent on your own servers.
- [Example projects](./examples.md): the other complete projects.
