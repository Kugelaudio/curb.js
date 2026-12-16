# Interactive UI

Let an agent open a view, select an item or update a status in your website while a call
continues. The page can send clicks, typed text or application context directly to the running
agent. An action invokes its handler without creating a transcript message, interrupting voice
or requesting a model turn.

Use this companion with a direct LiveKit connection you manage, such as a Curb worker started
with `curb start` and a browser using the same room for audio. The hosted talk-button widget has
its own call flow. Local PCM preview and media relays do not carry this protocol.

## Agent

```tsx
import { Agent, Tool, useShowUi, useUiAction, z } from "curb";

export default function Orders() {
  const show = useShowUi();
  useUiAction("delivery-note", z.object({ text: z.string().min(1).max(240) }), ({ text }) => {
    show({
      view: "orders", selection: "Order 1042",
      status: "Delivery note received", data: { note: text },
    });
  });

  return (
    <Agent>
      <Tool name="open_orders" description="Show the orders page." onCall={() => {
        show({ view: "orders", selection: "Order 1042", status: "Ready for your note" });
        return { ok: true };
      }} />
    </Agent>
  );
}
```

`show(view)` replaces the whole view. Call it from a tool, an effect or an action handler.
`show(null)` clears the view. Use stable application-defined IDs in `view` and `selection`.
`status` is visible text. `data` carries JSON for components your page already knows how to
render. Each view is limited to 12 KiB, measured as UTF-8 JSON.

## Authorize the browser

Set `CURB_UI_SECRET` to at least 32 random bytes on the Curb worker. Share that secret with your
application's token issuer. Keep it on the server.

Create a unique LiveKit room per conversation. Authenticate the visitor, then look up their
authorized room and participant identity on your server. Issue a normal LiveKit room token for
that identity with data publishing enabled for RPC. With the same room and identity, issue the
UI capability:

```ts
import { signUiToken } from "curb/orchestration";

const uiToken = signUiToken(process.env.CURB_UI_SECRET!, {
  room: authorizedSession.room,
  identity: authorizedSession.participantIdentity,
  scopes: ["read", "act"],
  expiresAt: Math.floor(Date.now() / 1000) + 300,
});
```

| Scope | Grants |
|---|---|
| `read` | Fetch the current view and receive subsequent view updates |
| `act` | Send an action to a declared `useUiAction` handler |

The worker checks the signature, expiry, room, LiveKit participant identity and scope on
each request. Readers who have requested a snapshot receive change signals while their
capability is valid. The signal contains no view data. Each fetch of the view requires a
valid read capability. Use a different participant
identity for each visitor and issue refreshed capabilities only after rechecking access. Treat
action payloads as untrusted, and independently authorize any side effects. Use TLS in
production and keep tokens out of URLs and logs.

## Embed in the page

After joining the room using the LiveKit token, attach the companion. Render a known view in
the widget's content container. The widget displays `status` and can add an optional text field.

```ts
import { connectAgentUi, mountAgentUi } from "curb/client";

const ui = connectAgentUi(room, {
  token: async () => {
    const response = await fetch("/api/conversation/ui-token", { method: "POST" });
    if (!response.ok) throw new Error("Could not authorize the agent interface");
    return (await response.json()).uiToken;
  },
  onError: () => showConnectionError(),
});

const unmount = mountAgentUi(document.querySelector("#agent-ui")!, ui, {
  textInput: { action: "delivery-note", label: "Delivery note" },
  render(container, view) {
    container.textContent = view?.view === "orders" ? view.selection ?? "Orders" : "";
  },
});

// For a custom control or page context, send a declared action directly:
await ui.send("delivery-note", { text: "Leave by the door" });

// When leaving the conversation:
unmount();
ui.close();
```

You can render the whole interface yourself with `ui.subscribe(listener)`. It returns an
unsubscribe function. Use an allowlist to map the agent's IDs to your own views and components,
and treat visible strings as text.

## Reconnect and delivery

The SDK subscribes when the agent is available and resubscribes on reconnect. It briefly retries
if the agent has joined and is still registering the UI protocol. The worker sends
a full snapshot tagged with a revision, so an old snapshot cannot overwrite a newer update.
During disconnection the subscriber receives `null` and the widget disables input. After a
failed sync, call `ui.sync()` to try again. Use it before a read capability expires to keep
receiving updates during a long call. A full snapshot exists for the life of the running agent
session. Create a new SDK client for each call.

Actions are acknowledged after the matching handlers finish. Schemas may use asynchronous
refinements or transforms. Every matching schema must accept the action before any handler runs. The SDK never replays actions
automatically. After a timeout or connection failure, the handler may already have run. Check
the snapshot before retrying an action with side effects. Requests, including their capability,
are limited to 15 KiB.

For a native LiveKit integration, use the RPC method `curb.ui.v1` on the Curb participant.
Send `{ operation: "sync", token }` for a `{ revision, view }` response and subscribe to the
`curb.ui.state.v1` text stream from that participant. Its `changed` signal tells the client
to fetch a new snapshot. Send
`{ operation: "action", token, name, payload }` for an acknowledgement. Refusals include
`ui_forbidden`, `invalid_payload`, `payload_too_large`, `no_handler` and `handler_failed`.

## Run the order-review example

From a Curb source checkout, run `npm ci` and start a [local LiveKit
server](https://docs.livekit.io/transport/self-hosting/local/) with `livekit-server --dev`. Then run:

```sh
npx tsx --tsconfig packages/framework/tsconfig.json packages/framework/src/test-fixtures/interactive-ui/serve.ts
```

Open `http://127.0.0.1:4177` and click **Start demo**. The agent opens Orders. Click
**Review order 1042**, enter a delivery note and press Enter. The selected order and status
update through the same SDK used by an embedded page. The demo uses a scripted tool so that it
runs without model or speech provider keys.
