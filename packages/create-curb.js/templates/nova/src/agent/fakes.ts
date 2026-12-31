import { type Offer, bookArena, bookedReply, freeTimes, offerTimes } from "./arena.js";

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
  // A fake's result holds only a tool result's fields: `times` is for the real tool's store.
  offer_times: (input: Record<string, unknown>) => {
    const { times, ...result }: { ok: boolean; message: string; say?: string; times?: string[] } = offerTimes([], input as Offer, LONG_AGO);
    return result;
  },
  book_arena: (input: Record<string, unknown>) => {
    const result = bookArena([], { date: String(input.date), time: String(input.time), players: Number(input.players), name: String(input.name) }, LONG_AGO);
    return result.ok ? bookedReply(result.booking, { birthday: input.birthday === true, cake: input.cake }, LONG_AGO) : result;
  },
  order_cake: (input: Record<string, unknown>) => ({
    ok: true,
    message: `One ${String(input.cake)} cake for ${String(input.booking)}.`,
    say: `Your cake is ordered. Flavour: ${String(input.cake)}.`,
    continueStep: true,
  }),
};
