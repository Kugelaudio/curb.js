/**
 * The worker's side of the host protocol: follow its event stream, and answer its calls.
 * https://curbjs.com/docs/host-protocol/
 */

export interface JournalRecord {
  envelope: number;
  producer: string;
  class: string;
  at: number;
  body: Record<string, unknown>;
}

export interface HostMessage {
  id: string;
  name: string;
  payload: Record<string, unknown>;
  inReplyTo?: string;
}

export interface WorkerClientOptions {
  url: string;
  token: string;
  log: (message: string) => void;
  /** How long the stream may stay silent; the worker writes a ping every 15 s. */
  silenceMs?: number;
  retryMs?: number;
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

export function createWorkerClient(options: WorkerClientOptions) {
  const { url, log } = options;
  const silenceMs = options.silenceMs ?? 45_000;
  const retryMs = options.retryMs ?? 1_000;
  const headers = { authorization: `Bearer ${options.token}` };
  let connected = false;
  let reported = false;

  /** One connection to the stream, read to its end. */
  async function readStream(onRecord: (record: JournalRecord) => void, stop: AbortSignal): Promise<void> {
    const silence = new AbortController();
    let timer = setTimeout(() => silence.abort(), silenceMs);
    const signal = AbortSignal.any([stop, silence.signal]);
    const open = (from: number) => fetch(`${url}/v1/runner/events?from=${from}`, { headers, signal });
    try {
      let response = await open(0);
      if (response.status === 410) {
        // The worker no longer holds its first records: start at the oldest it does.
        const { oldestRetained } = (await response.json()) as { oldestRetained: number };
        response = await open(oldestRetained - 1);
      }
      if (!response.ok || !response.body) throw new Error(`the worker answered ${response.status}`);
      if (!connected) log("following the worker's events");
      connected = true;
      const decoder = new TextDecoder();
      let rest = "";
      const reader = response.body.getReader();
      // Node 22 does not always end a pending read when the fetch is aborted: cancel it too.
      const cancel = () => void reader.cancel().catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        clearTimeout(timer);
        timer = setTimeout(() => silence.abort(), silenceMs);
        const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const record = JSON.parse(line) as JournalRecord | { ping: number };
          if (!("ping" in record)) onRecord(record);
        }
      }
      throw new Error("the worker closed it");
    } catch (error) {
      if (stop.aborted) return;
      const why = silence.signal.aborted ? `silent for ${silenceMs / 1000} s` : error instanceof Error ? error.message : String(error);
      // Once per outage, not once per attempt.
      if (connected || !reported) log(`no event stream from the worker (${why}): trying again until it answers`);
      reported = true;
    } finally {
      if (connected) reported = false;
      connected = false;
      clearTimeout(timer);
    }
  }

  return {
    /** True while the event stream is open. */
    connected: () => connected,

    /**
     * Hand every record to `onRecord` until `stop`, across lost connections. Each connection reads
     * all the records the worker still holds, because a worker that restarted counts from 1 again
     * and an old cursor would skip its first calls. So a record can come twice.
     */
    async follow(onRecord: (record: JournalRecord) => void, stop: AbortSignal): Promise<void> {
      while (!stop.aborted) {
        await readStream(onRecord, stop);
        await wait(retryMs, stop);
      }
    },

    /** Deliver a message to a call. False when the call is gone or did not take it. */
    async send(sessionId: string, message: HostMessage): Promise<boolean> {
      for (let attempt = 1; ; attempt++) {
        try {
          const response = await fetch(`${url}/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(message),
            signal: AbortSignal.timeout(5_000),
          });
          if (response.ok) return true;
          const { error } = (await response.json().catch(() => ({}))) as { error?: unknown };
          log(`${sessionId}: the agent did not take ${message.name} (${response.status}${typeof error === "string" ? ` ${error}` : ""})`);
          if (response.status < 500) return false;
        } catch (error) {
          log(`${sessionId}: could not deliver ${message.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
        // The id makes a second delivery of a message that did arrive harmless.
        if (attempt === 3) return false;
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      }
    },
  };
}

export type WorkerClient = ReturnType<typeof createWorkerClient>;
