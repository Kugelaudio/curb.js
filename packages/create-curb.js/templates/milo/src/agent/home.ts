/**
 * The pretend home as plain data and functions, so it runs without the framework. No light, blind
 * or screen is connected: replace these with calls to your own smart home.
 */

export const ROOMS = ["living room", "kitchen", "bedroom"] as const;
export type Room = (typeof ROOMS)[number];
export type Home = { lights: Record<Room, number>; blinds: Record<Room, "open" | "closed">; film: boolean; wakeUp: string | null };

export const START_HOME: Home = {
  lights: { "living room": 100, kitchen: 0, bedroom: 0 },
  blinds: { "living room": "open", kitchen: "open", bedroom: "open" },
  film: false,
  wakeUp: null,
};

/** A time of day `minutes` earlier, both as HH:MM. */
export function minutesBefore(time: string, minutes: number): string {
  const [hour, minute] = time.split(":").map(Number);
  const total = (hour! * 60 + minute! - minutes + 24 * 60) % (24 * 60);
  return [Math.floor(total / 60), total % 60].map((n) => String(n).padStart(2, "0")).join(":");
}

/** The home in one paragraph, for the agent's context. */
export function describeHome(home: Home): string {
  const rooms = ROOMS.map((room) => `${room}: lights ${home.lights[room]} percent, blinds ${home.blinds[room]}`).join("; ");
  return `The pretend home now. ${rooms}. Film ${home.film ? "playing" : "off"}. Wake-up ${home.wakeUp ?? "not set"}.`;
}
