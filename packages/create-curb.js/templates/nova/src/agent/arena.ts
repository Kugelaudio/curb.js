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

/** Whether a game at `time` on `date` (YYYY-MM-DD and HH:00, the arena's clock) starts after `now`. */
function isAhead(date: string, time: string, now: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  return `${date}T${time}` > `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

/** The start times on `date` that are still ahead at `now` and have an arena for `players`. */
export function freeTimes(bookings: Booking[], date: string, players: number, now: Date): string[] {
  return START_TIMES.filter((time) => isAhead(date, time, now) && freeArena(bookings, date, time, players));
}

/** The booking for a request made at `now`, or why there is none. */
export function bookArena(
  bookings: Booking[],
  request: { date: string; time: string; players: number; name: string },
  now: Date,
): { ok: true; booking: Booking } | { ok: false; message: string } {
  if (!START_TIMES.includes(request.time)) return { ok: false, message: "Games do not start then. Offer a time from check_free_times." };
  if (!isAhead(request.date, request.time, now)) return { ok: false, message: "That time has passed. Offer a time from check_free_times." };
  const arena = freeArena(bookings, request.date, request.time, request.players);
  if (!arena) return { ok: false, message: "No arena is free for that group then. Offer a time from check_free_times." };
  return { ok: true, booking: { ...request, arena: arena.name, id: `N-${bookings.length + 1}` } };
}
