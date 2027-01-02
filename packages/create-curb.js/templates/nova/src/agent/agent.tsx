import { Agent, GlobalTools, SystemPrompt, Text, Tool, ToolInputError, createAgentStore, defineAgent, z } from "curb";
import { kugelaudio } from "curb/providers";
import {
  type Booking, CAKE_FLAVOURS, START_TIMES, TIME_ZONE, bookArena, bookedLine, bookedReply, bookingQuestion,
  freeList, freeTimes, menuFlavour, offerTimes, pastDate,
} from "./arena.js";

/**
 * Nova, who answers the phone for a made-up laser tag arena: free times, bookings and a birthday
 * cake. Replace the arena with your own business and the two arenas in arena.ts with your own
 * booking system; the shape (system prompt, tools, store) stays.
 */

export const useArena = createAgentStore<{
  bookings: Booking[];
  /** What booking `request` would give now, or why it cannot be booked; books nothing. */
  quote: (request: Parameters<typeof bookArena>[1]) => ReturnType<typeof bookArena>;
  book: (request: Parameters<typeof bookArena>[1]) => ReturnType<typeof bookArena>;
  orderCake: (id: string, cake: string) => void;
}>("nova", (set, get) => ({
  bookings: [],
  quote: (request) => bookArena(get().bookings, request, new Date()),
  // Checks again against the bookings and the clock of this very moment: a time listed earlier may be gone.
  book: (request) => {
    const result = bookArena(get().bookings, request, new Date());
    if (result.ok) set((state) => ({ bookings: [...state.bookings, result.booking] }));
    return result;
  },
  orderCake: (id, cake) => set((state) => ({ bookings: state.bookings.map((b) => (b.id === id ? { ...b, cake } : b)) })),
}));

const day = z.iso.date().describe("YYYY-MM-DD from today's date in context.");
const players = z.number().int().min(0).max(12).describe("Player count stated by caller; 0 if unknown (never guess).");

const freeSchema = z.object({ date: day, players });
const start = z.string().regex(/^\d{2}:00$/, "HH:00");
const offerSchema = z.object({
  date: day,
  players,
  times: z.array(start).describe("Free HH:00 times to offer; empty only if full."),
  asked: start.optional().describe("Specific HH:00 time caller asked for, if any."),
  name: z.string().optional().describe("Caller's name, only if stated."),
});
const bookSchema = z.object({
  date: day,
  time: z.string().describe("Free start time, HH:00."),
  players,
  name: z.string().min(1).describe("Booking name stated by caller; ask if missing."),
  birthday: z.boolean().describe("True if someone has a birthday."),
  // Free text, checked against the menu in code: offered a list to choose from, a model can send a
  // flavour of the list that the caller did not say.
  cake: z.string().optional().describe("Caller's stated cake choice: named flavour, \"wanted\" (no flavour yet), or \"none\". Omit if unmentioned; never pick a flavour."),
});
const cakeSchema = z.object({
  booking: z.string().describe("Booking ID from context, e.g. N-1."),
  cake: z.string().describe("Flavour stated by caller; never pick one."),
});

/** The bookings of this call, in Nova's context. */
function Bookings() {
  const bookings = useArena((s) => s.bookings);
  const quote = useArena((s) => s.quote);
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
          schema={offerSchema}
          name="offer_times"
          description="Offer the caller free start times, or say that a day is full. It speaks the offer to the caller itself: call it at once and write no text with it. When the time they asked for is free and you know their name, call book_arena instead."
          onSubmit={(input) => offerTimes(bookings, input, new Date())}
        />
        <Tool
          schema={freeSchema}
          name="check_free_times"
          description="List the free start times on a day for a group of a given size. Only for a day that is not in the list of free start times in your context."
          onSubmit={(input) => {
            const now = new Date();
            const past = pastDate(input.date, now);
            if (past) return { ok: false, message: past };
            const free = freeTimes(bookings, input.date, input.players, now);
            const list = free.length > 0 ? `Free on ${input.date}: ${free.join(", ")}.` : `Nothing is free on ${input.date}.`;
            return { ok: true, message: input.players > 0 ? list : `${list} How many will play is still open: ask.` };
          }}
        />
        <Tool
          schema={bookSchema}
          name="book_arena"
          description="Book a game at a free time. It reads the booking back to the caller and books only on their yes, then tells them itself: write no text with it. A cake flavour they already named goes in cake."
          // The yes is the framework's to check: it says this question, and onSubmit runs only after the
          // caller heard all of it and agreed. A question cut off by their voice books nothing.
          confirm={({ birthday, cake, ...request }) => {
            const quoted = quote(request);
            if (!quoted.ok) throw new ToolInputError(quoted.message);
            return bookingQuestion({ ...quoted.booking, cake: menuFlavour(cake) }, new Date());
          }}
          onSubmit={({ birthday, cake, ...request }) => {
            const result = book(request);
            if (!result.ok) return result;
            const flavour = menuFlavour(cake);
            if (flavour) orderCake(result.booking.id, flavour);
            return bookedReply(result.booking, { birthday, cake }, new Date());
          }}
        />
        {/* Always there, so Nova knows it can take the order; it refuses a booking that does not exist. */}
        <Tool
          schema={cakeSchema}
          name="order_cake"
          description="Order a birthday cake for a game booked on this call, only after the caller has named a flavour. If they want a cake but named none, ask which first. It tells the caller itself: write no text with it."
          onSubmit={(input) => {
            const booking = bookings.find((x) => x.id === input.booking);
            if (!booking) return { ok: false, message: `No booking ${input.booking}. Book the game first.` };
            const flavour = menuFlavour(input.cake);
            if (!flavour) return { ok: false, message: `Not ordered. The arena's cakes are ${CAKE_FLAVOURS.join(", ")}: ask the caller which one they want.` };
            orderCake(input.booking, flavour);
            const message = `One ${flavour} cake for ${input.booking}.`;
            // A booking that had a cake was already confirmed with one: the model words the change.
            if (booking.cake) return { ok: true, message };
            return { ok: true, message, say: bookedLine({ ...booking, cake: flavour }, new Date()), continueStep: true };
          }}
        />
      </GlobalTools>
    </>
  );
}

export function App() {
  // The providers Nova talks through. Another language sets `language` on both stt and tts,
  // and translates the lines `offerTimes`, `bookingQuestion` and `bookedLine` in arena.ts say: they are spoken word for word.
  return (
    <Agent llm={kugelaudio.llm({ model: "auto" })} stt={kugelaudio.stt({ language: "en" })} tts={kugelaudio.tts()}>
      <SystemPrompt>{`
        You are Nova, the AI assistant who answers the phone at a laser tag arena.

        You can:
        - find a free time for a group,
        - book a game,
        - order a birthday cake for a booked game.

        The list of free start times in your context says what is free; check_free_times is only for a day that is not in it. Never tell the caller a free time in your own words, not even to agree that a time they name is free: as soon as you know the day and the group size, call offer_times with the times that fit, at once. Once you know the day, the group size, their name and a free time they want, call book_arena: it reads the booking back and asks for their yes, so never ask for that yes yourself. An answer that names another time than the one you offered has not picked it: offer the time they named if the list shows it free for the group, otherwise say it is not free and ask whether they want another. A game is booked only after book_arena answered. The arena is a demo: if the caller asks, say that nothing is really booked.
        The one exception: when the words leave open how many will play in all, call no tool yet and ask for the total first. "A friend wants to come with eight more people" can mean eight or nine. Use the number they then say.
        Offer a birthday cake when someone has a birthday, and ask which flavour before you order it: ${CAKE_FLAVOURS.join(", ")}. Be warm and brief: one or two sentences per reply, because the caller listens.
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
