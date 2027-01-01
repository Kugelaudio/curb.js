/**
 * The arena's booking rules as plain functions, so they run without the framework. Two made-up
 * arenas; a group gets the smallest free one it fits into. Nothing here reaches a real calendar.
 */

export type ArenaName = "small" | "big";
export type Booking = { id: string; date: string; time: string; arena: ArenaName; players: number; name: string; cake?: string };

const pad = (n: number) => String(n).padStart(2, "0");
/** One start time per hour, from two in the afternoon to nine at night. */
export const START_TIMES = Array.from({ length: 8 }, (_, i) => `${pad(14 + i)}:00`);
/** Where the arena is. "Today", and which start times have passed, are this zone's. */
export const TIME_ZONE = "Europe/Berlin";
export const ARENAS: ReadonlyArray<{ name: ArenaName; players: number }> = [
  { name: "small", players: 6 },
  { name: "big", players: 12 },
];

function freeArena(bookings: Booking[], date: string, time: string, players: number) {
  return ARENAS.find(
    (arena) => arena.players >= players && !bookings.some((b) => b.date === date && b.time === time && b.arena === arena.name),
  );
}

/** `now` on the arena's clock, as YYYY-MM-DDTHH:mm. */
function arenaTime(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

/** Whether a game at `time` on `date` (YYYY-MM-DD and HH:00) starts after `now`. */
function isAhead(date: string, time: string, now: Date): boolean {
  return `${date}T${time}` > arenaTime(now);
}

/** Why `date` cannot be asked for because the day is over, in words that lead to the right one. */
export function pastDate(date: string, now: Date): string | undefined {
  const today = arenaTime(now).slice(0, 10);
  if (date >= today) return undefined;
  return `${date} is in the past: today is ${today}. Call again with the day the caller means, from today on, checking the year.`;
}

/** The start times on `date` that are still ahead at `now` and have an arena for `players`. */
export function freeTimes(bookings: Booking[], date: string, players: number, now: Date): string[] {
  return START_TIMES.filter((time) => isAhead(date, time, now) && freeArena(bookings, date, time, players));
}

/** The cakes the arena has. */
export const CAKE_FLAVOURS = ["chocolate", "vanilla", "strawberry"] as const;

/** The menu's flavour that `said` names, or undefined. */
export function menuFlavour(said: unknown) {
  const word = typeof said === "string" ? said.toLowerCase().replace(/\bcake\b/, "").trim() : "";
  return CAKE_FLAVOURS.find((known) => known === word);
}

/** The booking for a request made at `now`, or why there is none. */
export function bookArena(
  bookings: Booking[],
  request: { date: string; time: string; players: number; name: string },
  now: Date,
): { ok: true; booking: Booking } | { ok: false; message: string } {
  if (request.players < 1) return { ok: false, message: "No number of players was given. Ask the caller how many will play, and book only once they have said it." };
  const past = pastDate(request.date, now);
  if (past) return { ok: false, message: past };
  if (!START_TIMES.includes(request.time)) return { ok: false, message: "Games do not start then. Offer a time from check_free_times." };
  if (!isAhead(request.date, request.time, now)) return { ok: false, message: "That time has passed. Offer a time from check_free_times." };
  const arena = freeArena(bookings, request.date, request.time, request.players);
  if (!arena) return { ok: false, message: "No arena is free for that group then. Offer a time from check_free_times." };
  return { ok: true, booking: { ...request, arena: arena.name, id: `N-${bookings.length + 1}` } };
}

/** Compact consecutive hour slots into start-end ranges to keep context short. */
function compactHours(times: string[]): string {
  if (times.length === 0) return "none";
  const ranges: string[] = [];
  let start = times[0]!;
  let prev = Number(start.slice(0, 2));
  for (let i = 1; i <= times.length; i += 1) {
    const cur = times[i];
    const hour = cur ? Number(cur.slice(0, 2)) : Number.NaN;
    if (hour === prev + 1) {
      prev = hour;
      continue;
    }
    const end = times[i - 1]!;
    ranges.push(start === end ? start : `${start}-${end}`);
    if (cur) {
      start = cur;
      prev = hour;
    }
  }
  return ranges.join(", ");
}

/** The free start times of today and the next days, for Nova's context, so it can offer a time without a tool call. */
export function freeList(bookings: Booking[], now: Date, days = 8): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const lines = Array.from({ length: days }, (_, i) => {
    const day = new Date(Date.parse(`${today}T12:00:00Z`) + i * 86_400_000);
    const iso = day.toISOString().slice(0, 10);
    const spoken = day.toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
    const small = compactHours(freeTimes(bookings, iso, ARENAS[0]!.players, now));
    const big = compactHours(freeTimes(bookings, iso, ARENAS[1]!.players, now));
    const times = small === big ? `1-12p: ${small}` : `1-6p: ${small}; 7-12p: ${big}`;
    return `${iso} (${spoken}${i === 0 ? ", today" : i === 1 ? ", tomorrow" : ""}): ${times}`;
  });
  return `Free start times right now (hourly):\n${lines.join("\n")}`;
}

/** An hour on the 24-hour clock as it is said: in the morning or afternoon. */
function spokenTime(time: string): string {
  const hour = Number(time.slice(0, 2));
  return `${hour % 12 || 12} ${hour < 12 ? "am" : "pm"}`;
}

/** `date` as it is said, seen from `now`: today, tomorrow, or the weekday with the day of the month. */
function spokenDay(date: string, now: Date): string {
  const today = arenaTime(now).slice(0, 10);
  const ahead = (Date.parse(date) - Date.parse(today)) / 86_400_000;
  if (ahead === 0) return "Today";
  if (ahead === 1) return "Tomorrow";
  return `On ${new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" })}`;
}

/** Times as they are said; a long stretch of hours as its two ends. */
function spokenTimes(times: string[]): string {
  const hours = times.map((time) => Number(time.slice(0, 2)));
  const unbroken = hours.every((hour, i) => i === 0 || hour === hours[i - 1]! + 1);
  if (unbroken && times.length > 3) return `every hour from ${spokenTime(times[0]!)} to ${spokenTime(times[times.length - 1]!)}`;
  const spoken = times.map(spokenTime);
  return spoken.length === 1 ? spoken[0]! : `${spoken.slice(0, -1).join(", ")} and ${spoken[spoken.length - 1]}`;
}

/** "1 player", "8 players". */
function group(players: number): string {
  return `${players} ${players === 1 ? "player" : "players"}`;
}

/** A booking's day, time, group and name, as they are said. */
function spokenGame({ date, time, players, name }: Booking, now: Date): string {
  return `${spokenDay(date, now)} at ${spokenTime(time)}, ${group(players)}, under ${name}`;
}

/** What Nova asks before she books: the caller's yes approves exactly what it names. */
export function bookingQuestion(booking: Booking, now: Date): string {
  const cake = booking.cake ? `, with a ${booking.cake} cake` : "";
  return `${spokenGame(booking, now)}${cake}. Shall I book it?`;
}

/** What Nova says once a game is booked or its cake ordered: the booking as it now stands. */
export function bookedLine(booking: Booking, now: Date): string {
  const game = spokenGame(booking, now);
  const { cake } = booking;
  return cake ? `${game}: you're booked, and your cake is ordered. Flavour: ${cake}.` : `${game}: you're booked.`;
}

/**
 * The answer of a booking that went through, naming the cake ordered with it. Its line only reports,
 * so another booking or a cake order the model asked for in the same step still runs. A booking that
 * still has a cake to ask about gets no line: the model asks, once it has seen every call of its step.
 */
export function bookedReply(booking: Booking, { birthday, cake }: { birthday: boolean; cake?: unknown }, now: Date) {
  const flavour = menuFlavour(cake);
  const said = typeof cake === "string" ? cake.trim() : "";
  const declined = /^(none|no\b.*)$/i.test(said);
  // "wanted", or a cake the arena does not sell; not a word the model filled in for nothing.
  const unnamed = !/^(null|unknown|n\/a)?$/i.test(said);
  const booked = `Booked as ${booking.id} in the ${booking.arena} arena.`;
  if (!flavour && !declined && (birthday || unnamed)) {
    return {
      ok: true as const,
      message: `${booked} Confirm it to the caller, and unless a cake is already ordered for it, ask which flavour they would like: ${CAKE_FLAVOURS.join(", ")}.`,
    };
  }
  return {
    ok: true as const,
    message: flavour ? `${booked} Ordered with it: one ${flavour} cake.` : booked,
    say: bookedLine(flavour ? { ...booking, cake: flavour } : booking, now),
    continueStep: true,
  };
}

export type Offer = { date: string; players: number; times: string[]; asked?: string; name?: string };

/**
 * What Nova says to offer `times`, after checking each one against the bookings and the clock of
 * this moment. What is said is built here, so it names exactly the times in the result.
 */
export function offerTimes(bookings: Booking[], offer: Offer, now: Date) {
  const { date, players, asked, name } = offer;
  if (players < 1) return { ok: false as const, message: "No number of players was given. Ask the caller how many will play, and offer only once they have said it." };
  const past = pastDate(date, now);
  if (past) return { ok: false as const, message: past };
  const free = freeTimes(bookings, date, players, now);
  const times = [...new Set(offer.times)].sort();
  const taken = times.filter((time) => !free.includes(time));
  if (taken.length > 0 || (times.length === 0 && free.length > 0)) {
    const left = free.length > 0 ? `Free then: ${free.join(", ")}.` : "Nothing is free that day.";
    return { ok: false as const, message: `Not offered: ${taken.join(", ") || "no time"} on ${date} cannot be booked for ${players}. ${left}` };
  }
  const gone = asked && !free.includes(asked) && !times.includes(asked) ? `${spokenTime(asked)} is not free. ` : "";
  const day = spokenDay(date, now);
  // Nothing left to ask before the booking's own question; an offer here would ask for a yes twice.
  if (name && !gone && times.length === 1 && times[0] === asked) {
    return { ok: false as const, message: `Not offered: ${asked} on ${date} is free and you have the name. Call book_arena: it asks the caller.` };
  }
  if (times.length === 0) {
    return { ok: true as const, times, message: `Nothing is free on ${date}.`, say: `${day}, nothing is free for ${group(players)}. Which other day would suit you?` };
  }
  const spoken = spokenTimes(times);
  const question = times.length > 1 ? "Which time would you like?" : name ? "Would that work?" : "Under which name shall I book it?";
  return {
    ok: true as const,
    times,
    message: `Offered on ${date}: ${times.join(", ")}.`,
    say: `${gone}${day}, ${spoken} ${times.length === 1 || spoken.startsWith("every ") ? "is" : "are"} free for ${group(players)}. ${question}`,
  };
}
