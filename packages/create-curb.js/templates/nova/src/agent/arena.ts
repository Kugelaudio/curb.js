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
