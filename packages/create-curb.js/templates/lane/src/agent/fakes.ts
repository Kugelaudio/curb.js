import { START_TRIP, placesWithSeats, withStop } from "./car.js";

/**
 * The fakes this agent's scenarios share: `curb test --hermetic` runs no tool without one.
 * Replace them with what your tests need once the tools reach real services.
 */
export const carFakes = {
  find_food_on_route: () => ({
    ok: true,
    message: placesWithSeats().map((p) => `${p.name}, ${p.food}, ${p.minutesOff} minutes off the route`).join("; "),
  }),
  change_route: (input: Record<string, unknown>) => {
    const next = withStop(START_TRIP, String(input.place));
    return next ? { ok: true, message: `Pretend route changed: ${next.stop} first.` } : { ok: false, message: "No such place." };
  },
  send_message: (input: Record<string, unknown>) => ({ ok: true, message: `Pretend message to ${String(input.to)}.` }),
};
