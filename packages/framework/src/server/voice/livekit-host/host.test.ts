import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForCurrentReply, type PlayingReply } from "./host.js";

/**
 * A host's stop with a grace: the agent finishes the reply it is speaking, then leaves.
 * The grace is an upper bound, never a delay: a reply that ends early ends the wait early,
 * and one that never ends is cut at the bound.
 */
describe("waitForCurrentReply", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A reply whose playout finishes when `finish` is called, and not before. */
  function fakeReply(): PlayingReply & { finish: () => void; waits: number } {
    let finish!: () => void;
    const playedOut = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let done = false;
    const reply = {
      waits: 0,
      interrupted: false,
      done: () => done,
      waitForPlayout: () => {
        reply.waits += 1;
        return playedOut;
      },
      finish: () => {
        done = true;
        finish();
      },
    };
    return reply;
  }

  it("waits for the current reply to play out when it ends inside the grace", async () => {
    vi.useFakeTimers();
    const reply = fakeReply();
    let outcome: string | undefined;
    const waiting = waitForCurrentReply(reply, 5000).then((result) => {
      outcome = result;
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(outcome).toBeUndefined();

    reply.finish();
    await waiting;
    expect(outcome).toBe("played");
    // The bound's timer is cleared, so a finished close leaves nothing scheduled.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never waits longer than the grace", async () => {
    vi.useFakeTimers();
    const reply = fakeReply();
    let outcome: string | undefined;
    const waiting = waitForCurrentReply(reply, 2000).then((result) => {
      outcome = result;
    });

    await vi.advanceTimersByTimeAsync(1999);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(outcome).toBe("timed-out");
  });

  it("does not wait without a grace, without a reply, or after the reply is done", async () => {
    const reply = fakeReply();
    expect(await waitForCurrentReply(reply, 0)).toBe("idle");
    expect(await waitForCurrentReply(reply, -5)).toBe("idle");
    expect(await waitForCurrentReply(reply, Number.NaN)).toBe("idle");
    expect(await waitForCurrentReply(null, 5000)).toBe("idle");
    expect(reply.waits).toBe(0);

    reply.finish();
    expect(await waitForCurrentReply(reply, 5000)).toBe("idle");
    expect(reply.waits).toBe(0);
  });
});
