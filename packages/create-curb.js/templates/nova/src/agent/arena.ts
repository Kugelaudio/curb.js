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

/** Words about the occasion, the cake itself or politeness, none of which is a flavour. */
const NOT_A_FLAVOUR = new Set(["a", "an", "the", "some", "any", "one", "birthday", "birthdays", "s", "cake", "cakes", "yes", "please", "thank", "thanks", "you"]);

/** Whether `cake` names a flavour, not just the occasion or the thing ordered. */
export function isFlavour(cake: string): boolean {
  return (cake.toLowerCase().match(/\p{L}+/gu) ?? []).some((word) => !NOT_A_FLAVOUR.has(word));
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

/** The free start times of today and the next days, for Nova's context, so it can offer a time without a tool call. */
export function freeList(bookings: Booking[], now: Date, days = 8): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const lines = Array.from({ length: days }, (_, i) => {
    const day = new Date(Date.parse(`${today}T12:00:00Z`) + i * 86_400_000);
    const iso = day.toISOString().slice(0, 10);
    const spoken = day.toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const small = freeTimes(bookings, iso, ARENAS[0]!.players, now).join(", ") || "none";
    const big = freeTimes(bookings, iso, ARENAS[1]!.players, now).join(", ") || "none";
    const times = small === big ? `1 to 12 players: ${small}` : `1 to 6 players: ${small}; 7 to 12 players: ${big}`;
    return `${spoken}${i === 0 ? " (today)" : i === 1 ? " (tomorrow)" : ""} = ${iso}: ${times}`;
  });
  return `Free start times right now:\n${lines.join("\n")}`;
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

/** The ordered cake as it is said: "chocolate" and "a chocolate cake" are both "chocolate cake". */
function spokenCake(cake: string): string {
  const named = cake.replace(/^\s*(a|an|the|one|some)\s+/i, "").replace(/[\s.,!?]+$/, "");
  return /cakes?$/i.test(named) ? named : `${named} cake`;
}

/** What Nova says once a game is booked or its cake ordered: the booking as it now stands. */
export function bookedLine(booking: Booking, now: Date, offerCake = false): string {
  const { date, time, players, name, cake } = booking;
  const game = `${spokenDay(date, now)} at ${spokenTime(time)}, ${group(players)}, under ${name}`;
  const done = cake ? `you're booked, and the ${spokenCake(cake)} is ordered` : "you're booked";
  const question = offerCake && !cake ? "Would you like a birthday cake, and which flavour?" : "Anything else?";
  return `${game}: ${done}. ${question}`;
}

/**
 * The answer of a booking that went through. With a cake flavour already named it says nothing
 * itself: a said line ends the turn, and order_cake still has to run and tells the caller both.
 */
export function bookedReply(booking: Booking, extras: { birthday: boolean; flavourNamed: boolean }, now: Date) {
  const message = `Booked as ${booking.id} in the ${booking.arena} arena.`;
  if (extras.flavourNamed) return { ok: true as const, message: `${message} Now order the cake for ${booking.id} with order_cake.` };
  return { ok: true as const, message, say: bookedLine(booking, now, extras.birthday) };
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
  if (times.length === 0) {
    return { ok: true as const, times, message: `Nothing is free on ${date}.`, say: `${day}, nothing is free for ${group(players)}. Which other day would suit you?` };
  }
  const spoken = spokenTimes(times);
  const question =
    times.length > 1 ? "Which time would you like?" : name ? `Shall I book it under ${name}?` : "Shall I book it, and under which name?";
  return {
    ok: true as const,
    times,
    message: `Offered on ${date}: ${times.join(", ")}.`,
    say: `${gone}${day}, ${spoken} ${times.length === 1 || spoken.startsWith("every ") ? "is" : "are"} free for ${group(players)}. ${question}`,
  };
}
