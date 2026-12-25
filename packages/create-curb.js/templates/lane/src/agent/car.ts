/**
 * The pretend car as plain data and functions, so it runs without the framework. No map, car or
 * phone is connected: replace these with calls to your own services.
 */

export type Place = { name: string; food: string; minutesOff: number; freeSeats: boolean };
export type Trip = { stop: string | null; minutesHome: number; sent: { to: string; text: string }[] };

export const PLACES: readonly Place[] = [
  { name: "Kiko Ramen", food: "ramen", minutesOff: 4, freeSeats: true },
  { name: "Corner Bakery", food: "sandwiches", minutesOff: 2, freeSeats: false },
  { name: "Green Fork", food: "salads", minutesOff: 9, freeSeats: true },
];

export const START_TRIP: Trip = { stop: null, minutesHome: 20, sent: [] };

/** Places along the route that have a seat, the quickest first. */
export function placesWithSeats(): Place[] {
  return PLACES.filter((place) => place.freeSeats).sort((a, b) => a.minutesOff - b.minutesOff);
}

/** The trip with a stop at `name`, or null when the route has no such place. */
export function withStop(trip: Trip, name: string): Trip | null {
  const place = PLACES.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
  return place ? { ...trip, stop: place.name, minutesHome: START_TRIP.minutesHome + place.minutesOff } : null;
}
