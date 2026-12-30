import { MessageChannel, Worker } from "node:worker_threads";
export { deindexMemoriesBatchAsync, indexMemoriesBatchAsync } from "./temporal-index.js";
import type { IndexStageRequest, StagedPrefilter } from "./temporal-index-worker.js";

let writer: Worker | undefined;

/** Each request's reply port keeps the process alive until its staged files are ready. */
export async function stageIndexMutation(job: IndexStageRequest): Promise<StagedPrefilter> {
  if (!writer) {
    const entry = import.meta.url.endsWith(".ts") ? "./temporal-index-source.mjs" : "./temporal-index-worker.js";
    const worker = new Worker(new URL(entry, import.meta.url), { execArgv: [] });
    const reset = () => { if (writer === worker) writer = undefined; };
    worker.on("error", reset);
    worker.on("exit", reset);
    worker.unref();
    writer = worker;
  }
  const { port1, port2 } = new MessageChannel();
  try {
    const result = Promise.withResolvers<StagedPrefilter>();
    writer.postMessage({ job, reply: port2 }, [port2]);
    port1.once("message", result.resolve);
    port1.once("close", () => result.reject(new Error("Index worker stopped before staging both files")));
    return await result.promise;
  } finally {
    port1.close();
    port2.close();
  }
}
