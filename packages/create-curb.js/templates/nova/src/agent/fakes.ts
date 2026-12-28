import { type Offer, bookArena, freeTimes, offerTimes } from "./arena.js";

/** Before every game, so no time of a scenario's day has passed, whenever it runs. */
const LONG_AGO = new Date(0);

/**
 * The fakes this agent's scenarios share: `curb test --hermetic` runs no tool without one. Each
 * answers the way the real tool does in an empty arena; replace them with what your tests need.
 */
export const arenaFakes = {
  check_free_times: (input: Record<string, unknown>) => ({
    ok: true,
    message: `Free on ${String(input.date)}: ${freeTimes([], String(input.date), Number(input.players), LONG_AGO).join(", ")}.`,
  }),
  offer_times: (input: Record<string, unknown>) => {
    // A fake answers with a tool result alone, so the real tool's list of times stays behind.
    const { ok, message, say } = offerTimes([], input as Offer, LONG_AGO);
    return { ok, message, say };
  },
  book_arena: (input: Record<string, unknown>) => {
    const result = bookArena([], { date: String(input.date), time: String(input.time), players: Number(input.players), name: String(input.name) }, LONG_AGO);
    return result.ok ? { ok: true, message: `Booked as ${result.booking.id} in the ${result.booking.arena} arena.` } : result;
  },
  order_cake: (input: Record<string, unknown>) => ({ ok: true, message: `One ${String(input.cake)} cake for ${String(input.booking)}.` }),
};
