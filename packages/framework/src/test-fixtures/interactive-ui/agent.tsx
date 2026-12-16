import { Agent, Tool, useShowUi, useUiAction, z } from "../../index.js";

export function OrderAgent() {
  const show = useShowUi();
  useUiAction("review-order", z.null(), () => {
    show({ view: "orders", selection: "Order 1042", status: "Ready for your delivery note" });
  });
  useUiAction("delivery-note", z.object({ text: z.string().min(1).max(240) }), ({ text }) => {
    show({
      view: "orders", selection: "Order 1042", status: "Delivery note saved", data: { note: text },
    });
  });

  return (
    <Agent>
      <Tool name="open_orders" description="Show the orders page." onCall={() => {
        show({ view: "orders", status: "Choose an order to review" });
        return { ok: true };
      }} />
    </Agent>
  );
}
