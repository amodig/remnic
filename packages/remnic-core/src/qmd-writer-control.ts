import { abortError, throwIfAborted } from "./abort-error.js";
import { qmdIndexMutationEnded, qmdIndexMutationStarted } from "./qmd-index-mutation.js";
import type { CommandChildProcess } from "./runtime/child-process.js";

type WriterStatus = { state: "running" | "draining" | "drained"; active: number };
let paused = false;
let current: "reader" | "writer" | undefined;
const queue = new Set<{ writer: boolean; start(): void }>();

export function qmdWriterStatus(): WriterStatus {
  const active = current === "writer" ? 1 : 0;
  return { state: !paused ? "running" : active ? "draining" : "drained", active };
}

export function pauseQmdWriters(): WriterStatus {
  paused = true;
  return qmdWriterStatus();
}

export function resumeQmdWriters(): WriterStatus {
  paused = false;
  dispatch();
  return qmdWriterStatus();
}

function dispatch(): void {
  if (current) return;
  for (const job of queue) {
    if (paused && job.writer) continue;
    queue.delete(job);
    job.start();
    return;
  }
}

function release(): void {
  current = undefined;
  dispatch();
}

/** Serialize subprocesses; while paused, parked writers yield the slot to readers. */
export function scheduleQmdCommand<T>(
  writer: boolean,
  signal: AbortSignal | undefined,
  spawn: () => { child: CommandChildProcess; result: Promise<T> },
): Promise<T> {
  const start = () => {
    current = writer ? "writer" : "reader";
    try {
      throwIfAborted(signal);
      const { child, result } = spawn();
      // Timeout, cancellation and process errors can reject before the child closes.
      if (writer) {
        child.once("close", qmdIndexMutationEnded);
        qmdIndexMutationStarted();
      }
      child.once("close", release);
      return result;
    } catch (error) {
      release(); // No child to reap.
      return Promise.reject(error);
    }
  };
  if (!current && (!writer || !paused)) return start();

  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const job = { writer, start: () => {
    signal?.removeEventListener("abort", cancel);
    resolve(start());
  } };
  const cancel = () => {
    queue.delete(job);
    reject(abortError("operation aborted while waiting for qmd mutex"));
  };
  if (signal?.aborted) cancel();
  else {
    queue.add(job);
    signal?.addEventListener("abort", cancel, { once: true });
  }
  return promise;
}
