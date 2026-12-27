import { Agent, GlobalTools, SystemPrompt, Text, Tool, createAgentStore, defineAgent, z } from "curb";
import { kugelaudio } from "curb/providers";
import { type Booking, START_TIMES, TIME_ZONE, bookArena, freeList, freeTimes, isFlavour, pastDate } from "./arena.js";

/**
 * Nova, who answers the phone for a made-up laser tag arena: free times, bookings and a birthday
 * cake. Replace the arena with your own business and the two arenas in arena.ts with your own
 * booking system; the shape (system prompt, tools, store) stays.
 */

export const useArena = createAgentStore<{
  bookings: Booking[];
  book: (request: Parameters<typeof bookArena>[1]) => ReturnType<typeof bookArena>;
  orderCake: (id: string, cake: string) => void;
}>("nova", (set, get) => ({
  bookings: [],
  // Checks again against the bookings and the clock of this very moment: a time listed earlier may be gone.
  book: (request) => {
    const result = bookArena(get().bookings, request, new Date());
    if (result.ok) set((state) => ({ bookings: [...state.bookings, result.booking] }));
    return result;
  },
  orderCake: (id, cake) => set((state) => ({ bookings: state.bookings.map((b) => (b.id === id ? { ...b, cake } : b)) })),
}));

const day = z.iso.date().describe("The day, as YYYY-MM-DD. Work it out from today's date in your context.");
const players = z.number().int().min(1).max(12).describe("How many people will play.");

const freeSchema = z.object({ date: day, players });
const bookSchema = z.object({
  date: day,
  time: z.string().describe("The start time, 24-hour HH:00, one of the free times."),
  players,
  name: z.string().min(1).describe("The name the booking is under, as the caller said it. Ask for it if they have not said one."),
});
const cakeSchema = z.object({
  booking: z.string().describe("The booking number from your context, for example N-1."),
  cake: z.string().describe("The flavour the caller said, in their words. An empty string when they said none: never pick one."),
});

/** The bookings of this call, in Nova's context. */
function Bookings() {
  const bookings = useArena((s) => s.bookings);
  const book = useArena((s) => s.book);
  const orderCake = useArena((s) => s.orderCake);

  return (
    <>
      <Text>{`Games start on the hour, from ${START_TIMES[0]} to ${START_TIMES[START_TIMES.length - 1]}, every day; a time that has passed cannot be booked. The big arena takes twelve players, the small one six.`}</Text>
      <Text>
        {bookings.length === 0
          ? "Nothing is booked on this call."
          : `Booked on this call: ${bookings
              .map((b) => `${b.id} ${b.name}, ${b.players} players, ${b.date} ${b.time}, ${b.arena} arena${b.cake ? `, ${b.cake} cake` : ""}`)
              .join("; ")}.`}
      </Text>
      <Text>{freeList(bookings, new Date())}</Text>
      <GlobalTools>
        <Tool
          schema={freeSchema}
          name="check_free_times"
          description="List the free start times on a day for a group of a given size. Only for a day that is not in the list of free start times in your context."
          onSubmit={(input) => {
            const now = new Date();
            const past = pastDate(input.date, now);
            if (past) return { ok: false, message: past };
            const free = freeTimes(bookings, input.date, input.players, now);
            return { ok: true, message: free.length > 0 ? `Free on ${input.date}: ${free.join(", ")}.` : `Nothing is free on ${input.date}.` };
          }}
        />
        <Tool
          schema={bookSchema}
          name="book_arena"
          description="Book a game at a free time, after the caller said yes to the day and time."
          onSubmit={(input) => {
            const result = book(input);
            if (!result.ok) return result;
            return { ok: true, message: `Booked as ${result.booking.id} in the ${result.booking.arena} arena.` };
          }}
        />
        {/* Always there, so Nova knows it can take the order; it refuses a booking that does not exist. */}
        <Tool
          schema={cakeSchema}
          name="order_cake"
          description="Order a birthday cake for a game booked on this call, only after the caller has named a flavour. If they want a cake but named none, ask which first."
          onSubmit={(input) => {
            if (!bookings.some((x) => x.id === input.booking)) return { ok: false, message: `No booking ${input.booking}. Book the game first.` };
            if (!isFlavour(input.cake)) return { ok: false, message: "No flavour was named. Ask the caller which flavour they want." };
            orderCake(input.booking, input.cake);
            return { ok: true, message: `One ${input.cake} cake for ${input.booking}.` };
          }}
        />
      </GlobalTools>
    </>
  );
}

export function App() {
  // The providers Nova talks through. Another language sets `language` on both stt and tts.
  return (
    <Agent llm={kugelaudio.llm({ model: "auto" })} stt={kugelaudio.stt({ language: "en" })} tts={kugelaudio.tts()}>
      <SystemPrompt>{`
        You are Nova, the AI assistant who answers the phone at a laser tag arena.

        You can:
        - find a free time for a group,
        - book a game,
        - order a birthday cake for a booked game.

        A time is free only when the list of free start times in your context or check_free_times says so. For a day in that list, answer from the list at once and do not call check_free_times. Offer the time and ask whether to book it: call book_arena only after the caller said yes to that offer, also when their first words already say day, time and name. A game is booked only after book_arena answered. The arena is a demo: if the caller asks, say that nothing is really booked.
        Offer a birthday cake when someone has a birthday, and ask which flavour before you order it. Be warm and brief: one or two sentences per reply, because the caller listens.
      `}</SystemPrompt>
      <Bookings />
    </Agent>
  );
}

export const agent = defineAgent({
  app: App,
  // The exact opening line; no model call. "agent" would let the model word it.
  firstTurn: { say: () => "Nova here, the AI assistant at the arena. Who is playing tonight?" },
  // The zone of your business, so "today" matches the caller (TIME_ZONE in arena.ts).
  timeZone: TIME_ZONE,
  preview: {
    suggestedPrompts: ["Eight of us, around seven. It's Ben's birthday.", "What is free tomorrow?", "Yes, and make the cake chocolate."],
    chatPlaceholder: "When would you like to play?",
  },
});
