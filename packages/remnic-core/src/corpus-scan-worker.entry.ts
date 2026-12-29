/**
 * Corpus-scan worker entry (TypeScript source of the generated worker).
 *
 * The worker runs the daemon's pure, read-only corpus scans off the main event
 * loop: the recall-corpus path walk, entity-entry fingerprint, mention stamps
 * and watermark freshness stat. Every job carries its own inputs and results.
 *
 * This file is BUNDLED into `src/corpus-scan-worker.entry.mjs` (plain
 * JavaScript) by scripts/sync-corpus-scan-worker.mjs: a worker thread does not
 * inherit the TypeScript loader the source tree runs under, so the worker
 * entry must be JavaScript on every runtime the package supports. The bundled
 * file is committed and checked for drift by
 * scripts/check-corpus-scan-worker-sync.mjs.
 *
 * Protocol: the host posts `{ id, payload }`; the worker answers
 * `{ id, ok: true, result }` or `{ id, ok: false, error }`. A posted
 * `{ id, cancel: true }` abandons that job at its next checkpoint.
 */

import { lstatSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { abortError } from "./abort-error.js";
import { formatStorageFileStamp } from "./storage-paths.js";
import {
  collectContainedMarkdownPaths,
  collectMentionStamps,
  fingerprintEntityEntries,
  statMtimes,
} from "./corpus-scan.js";
import type {
  CorpusScanErrorPayload,
  CorpusScanPayload,
  CorpusScanResult,
} from "./corpus-scan-worker-host.js";

if (!parentPort) throw new Error("corpus scan worker must run as a worker thread");

const port = parentPort;
const active = new Set<number>();

/** A thrown value from the scan code: an Error, optionally errno-coded. */
type ScanFailure = Error & { code?: string };

/** A message the host posts to the worker. */
interface CorpusScanRequestMessage {
  id: number;
  payload?: CorpusScanPayload;
  cancel?: boolean;
}

function serializeError(error: ScanFailure): CorpusScanErrorPayload {
  const payload: CorpusScanErrorPayload = {
    name: error.name,
    message: error instanceof Error ? error.message : String(error),
  };
  if (error.code !== undefined) payload.code = error.code;
  return payload;
}

function storageFileStampSync(file: string): string | undefined {
  let st;
  try {
    st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined; // Match storageFileStamp on a failed lstat.
  }
  return formatStorageFileStamp(st);
}

async function runJob(id: number, payload: CorpusScanPayload): Promise<CorpusScanResult> {
  const checkCancelled = (): void => {
    if (!active.has(id)) throw abortError("corpus read aborted");
  };
  switch (payload.kind) {
    case "walk":
      return await collectContainedMarkdownPaths({
        baseDir: payload.baseDir,
        startDirs: payload.startDirs,
        propagateReadErrors: payload.propagateReadErrors,
        window: payload.window,
        checkCancelled,
      });
    case "entity-entries-fingerprint":
      return await fingerprintEntityEntries(payload.entitiesDir);
    case "mention-stamps":
      return await collectMentionStamps(payload.dir, payload.paths, checkCancelled, storageFileStampSync);
    case "stat-mtimes":
      return await statMtimes(payload.paths);
  }
}

port.on("message", (message: CorpusScanRequestMessage) => {
  if (message.cancel) {
    active.delete(message.id);
    return;
  }
  const { id } = message;
  const payload = message.payload;
  if (!payload) return;
  active.add(id);
  void runJob(id, payload)
    .then((result) => {
      port.postMessage({ id, ok: true, result });
    })
    .catch((error: ScanFailure) => {
      port.postMessage({ id, ok: false, error: serializeError(error) });
    })
    .finally(() => {
      active.delete(id);
    });
});
