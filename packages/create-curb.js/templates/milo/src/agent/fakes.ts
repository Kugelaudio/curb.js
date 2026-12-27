/**
 * The fakes this agent's scenarios share: `curb test --hermetic` runs no tool without one.
 * Replace them with what your tests need once the tools reach real devices.
 */
export const homeFakes = {
  set_lights: () => ({ ok: true, message: "The pretend lights are set." }),
  set_blinds: () => ({ ok: true, message: "The pretend blinds are set." }),
  play_film: () => ({ ok: true, message: "The pretend film is set." }),
  set_wake_up: (input: Record<string, unknown>) => ({ ok: true, message: `Pretend wake-up set for ${String(input.time)}.` }),
};
