import { Room } from "livekit-client";
import { connectAgentUi, mountAgentUi } from "../../client/index.js";

const start = document.querySelector<HTMLButtonElement>("#start")!;
const root = document.querySelector<HTMLElement>("#agent-ui")!;
const error = document.querySelector<HTMLElement>("#error")!;

start.addEventListener("click", async () => {
  start.disabled = true;
  const room = new Room();
  try {
    const response = await fetch("/session", { method: "POST" });
    if (!response.ok) throw new Error("Could not start the demo.");
    const session = await response.json();
    await room.connect(session.url, session.roomToken);
    const agentUi = connectAgentUi(room, {
      agentIdentity: session.agentIdentity,
      token: () => session.uiToken,
      onError: (cause) => { console.error("Could not sync the agent interface", cause); error.textContent = "Could not sync the agent interface."; },
    });
    const unmount = mountAgentUi(root, agentUi, {
      textInput: { action: "delivery-note", label: "Delivery note" },
      render(viewRoot, view) {
        viewRoot.replaceChildren();
        if (view?.view !== "orders") return;
        const heading = document.createElement("h2");
        heading.textContent = "Orders";
        const order = document.createElement("button");
        order.textContent = "Review order 1042";
        order.setAttribute("aria-pressed", String(view.selection === "Order 1042"));
        order.addEventListener("click", () => {
          void agentUi.send("review-order").catch(() => {
            error.textContent = "Could not confirm the order selection.";
          });
        });
        viewRoot.append(heading, order);
        if (view.selection) {
          const selection = document.createElement("p");
          selection.textContent = view.selection;
          viewRoot.append(selection);
        }
        if (typeof view.data?.note === "string") {
          const note = document.createElement("p");
          note.textContent = view.data.note;
          viewRoot.append(note);
        }
      },
    });
    start.hidden = true;
    window.addEventListener("pagehide", () => {
      unmount();
      agentUi.close();
      void room.disconnect();
    }, { once: true });
  } catch {
    await room.disconnect();
    error.textContent = "Could not connect. Start the local LiveKit server and try again.";
    start.disabled = false;
  }
});
