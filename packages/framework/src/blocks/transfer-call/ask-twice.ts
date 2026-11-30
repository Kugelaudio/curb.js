/**
 * One question to the model, asked a second time when the first takes long.
 *
 * A model provider now and then holds one request for many seconds while it answers the requests
 * around it at once. In a warm transfer's consultation the person at the transfer number waits
 * in silence for that answer, so the same request is sent again after `afterMs` and whichever
 * answers first is taken; the other is cancelled. A request that fails, or whose answer is not
 * `usable`, leaves the other to answer; when neither gave a usable answer, the first answer
 * that came is the question's, else the first failure. A first request that ends before
 * `afterMs` ends the question, whatever it gave: a second one is for a slow answer, never a
 * retry.
 */
export function askTwice<T>(
  ask: (signal: AbortSignal) => Promise<T>,
  options: {
    /** How long the first request may take before the second is sent. */
    afterMs: number;
    /** Aborts the question: nothing more is sent and what is running is cancelled. */
    signal: AbortSignal;
    /** Called when the second request is sent. */
    onSecond?: () => void;
    /** Whether an answer can be used. One that cannot waits for the other request's. Default:
     * every answer. */
    usable?: (value: T) => boolean;
  },
): Promise<{ value: T; /** The second request gave the answer. */ second: boolean }> {
  const { afterMs, signal, onSecond, usable = () => true } = options;
  return new Promise((resolve, reject) => {
    // Cancels the request nobody waits for any more, once the other answered.
    const answered = new AbortController();
    const each = AbortSignal.any([signal, answered.signal]);
    let running = 0;
    let done = false;
    let failure: { error: unknown } | null = null;
    let unusable: { value: T; second: boolean } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const end = (settle: () => void) => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      settle();
      answered.abort();
    };
    const onAbort = () => end(() => reject(signal.reason));
    const send = (second: boolean) => {
      running += 1;
      // The other request may still answer; without one, what came first is the answer.
      const ended = () => {
        running -= 1;
        if (running > 0) return;
        const answer = unusable;
        end(() => (answer ? resolve(answer) : reject(failure!.error)));
      };
      ask(each).then(
        (value) => {
          if (usable(value)) return end(() => resolve({ value, second }));
          unusable ??= { value, second };
          ended();
        },
        (error: unknown) => {
          failure ??= { error };
          ended();
        },
      );
    };

    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    send(false);
    timer = setTimeout(() => {
      timer = null;
      if (done) return;
      onSecond?.();
      send(true);
    }, afterMs);
  });
}
