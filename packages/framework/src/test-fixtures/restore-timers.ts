/**
 * vitest setup file: after every test, no fake timer and no pending timer is left behind, so the
 * next test (in this file, or in another file sharing the worker's modules) starts on real time.
 * restoreMocks, unstubEnvs and unstubGlobals in vitest.config.ts do the same for spies, the
 * environment and globals.
 */
import { afterEach, vi } from "vitest";

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
