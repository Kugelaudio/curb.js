import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { askTwice } from "./ask-twice.js";

/** A request whose answer the test gives, and whether it was cancelled. */
function request() {
  let resolve!: (value: string) => void;
  let reject!: (error: unknown) => void;
  const answer = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { answer, resolve, reject, cancelled: false };
}

/** A model that hands out one request per call, in order. */
function model() {
  const sent: ReturnType<typeof request>[] = [];
  const ask = (signal: AbortSignal) => {
    const one = request();
    sent.push(one);
    signal.addEventListener("abort", () => {
      one.cancelled = true;
      one.reject(signal.reason);
    });
    return one.answer;
  };
  return { sent, ask };
}

describe("a reading that is asked a second time when the first takes long", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("asks once when the answer comes in time", async () => {
    const { sent, ask } = model();
    const reading = askTwice(ask, { afterMs: 3000, signal: new AbortController().signal });

    await vi.advanceTimersByTimeAsync(2999);
    sent[0]!.resolve("yes");

    await expect(reading).resolves.toEqual({ value: "yes", second: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);
  });

  it("asks a second time once the first took too long, and takes the second's answer", async () => {
    const { sent, ask } = model();
    const onSecond = vi.fn();
    const reading = askTwice(ask, { afterMs: 3000, signal: new AbortController().signal, onSecond });

    await vi.advanceTimersByTimeAsync(3000);
    expect(sent).toHaveLength(2);
    expect(onSecond).toHaveBeenCalledOnce();
    sent[1]!.resolve("no");

    await expect(reading).resolves.toEqual({ value: "no", second: true });
    // The request nobody waits for any more is cancelled, not left running.
    expect(sent[0]!.cancelled).toBe(true);
  });

  it("takes the first's answer when it comes before the second's, and cancels the second", async () => {
    const { sent, ask } = model();
    const reading = askTwice(ask, { afterMs: 3000, signal: new AbortController().signal });

    await vi.advanceTimersByTimeAsync(3000);
    sent[0]!.resolve("yes");

    await expect(reading).resolves.toEqual({ value: "yes", second: false });
    expect(sent[1]!.cancelled).toBe(true);
  });

  it("waits for the other request when one of the two fails", async () => {
    const { sent, ask } = model();
    const reading = askTwice(ask, { afterMs: 3000, signal: new AbortController().signal });

    await vi.advanceTimersByTimeAsync(3000);
    sent[1]!.reject(new Error("HTTP 500"));
    await vi.advanceTimersByTimeAsync(500);
    sent[0]!.resolve("yes");

    await expect(reading).resolves.toEqual({ value: "yes", second: false });
  });

  it("fails with the first failure when both requests failed", async () => {
    const { sent, ask } = model();
    const reading = askTwice(ask, { afterMs: 3000, signal: new AbortController().signal });
    const failure = expect(reading).rejects.toThrow("HTTP 500");

    await vi.advanceTimersByTimeAsync(3000);
    sent[0]!.reject(new Error("HTTP 500"));
    sent[1]!.reject(new Error("HTTP 503"));

    await failure;
  });

  it("waits for the other request when one answers with nothing usable, and takes what came first when neither does", async () => {
    const usable = (value: string) => value !== "";
    const first = model();
    const reading = askTwice(first.ask, { afterMs: 3000, signal: new AbortController().signal, usable });
    await vi.advanceTimersByTimeAsync(3000);
    first.sent[1]!.resolve("");
    await vi.advanceTimersByTimeAsync(500);
    first.sent[0]!.resolve("no");
    await expect(reading).resolves.toEqual({ value: "no", second: false });

    const neither = model();
    const empty = askTwice(neither.ask, { afterMs: 3000, signal: new AbortController().signal, usable });
    await vi.advanceTimersByTimeAsync(3000);
    neither.sent[1]!.resolve("");
    neither.sent[0]!.reject(new Error("HTTP 500"));
    await expect(empty).resolves.toEqual({ value: "", second: true });
  });

  it("ends with the first request's answer before its time is up, usable or not", async () => {
    const { sent, ask } = model();
    const reading = askTwice(ask, { afterMs: 3000, signal: new AbortController().signal, usable: (value) => value !== "" });

    sent[0]!.resolve("");

    await expect(reading).resolves.toEqual({ value: "", second: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);
  });

  it("fails at once, without a second request, when the first fails before its time is up", async () => {
    const { sent, ask } = model();
    const reading = askTwice(ask, { afterMs: 3000, signal: new AbortController().signal });
    const failure = expect(reading).rejects.toThrow("HTTP 401");

    sent[0]!.reject(new Error("HTTP 401"));

    await failure;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);
  });

  it("sends nothing more, and cancels what is running, once the reading is no longer wanted", async () => {
    const { sent, ask } = model();
    const wanted = new AbortController();
    const reading = askTwice(ask, { afterMs: 3000, signal: wanted.signal });
    const failure = expect(reading).rejects.toThrow("no longer wanted");

    wanted.abort(new Error("no longer wanted"));

    await failure;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.cancelled).toBe(true);
  });
});
