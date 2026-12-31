/**
 * Prioritized embedding: debounce and batch-trigger collection-level QMD embeds
 * so fresh memory writes become searchable within minutes. The QMD CLI does not
 * support per-file embed targeting; each trigger runs `qmd embed -c <collection>`
 * which selects fresh hashes on the paired daemon. Batching avoids hammering the CLI on every write.
 *
 * Writes are keyed by namespace so a write persisted into a non-default namespace
 * is embedded against that namespace's own QMD collection/backend, not the default
 * collection (review thread: namespace-aware prioritized embedding).
 *
 * Extracted from orchestrator.ts to keep that file under the structural ratchet.
 */

import type { SearchBackend } from "./search/port.js";

const EMBED_FLUSH_MS = 30_000;
const EMBED_BATCH_MAX = 50;

export interface PrioritizedEmbeddingHandle {
  enqueue: (filePath: string, namespace?: string) => void;
  dispose: () => void;
}

type EmbedBackend = Pick<SearchBackend, "embedFiles" | "embedsWholeCollection"> | null;

export function installPrioritizedEmbedding(
  getBackendForNamespace: (namespace: string) => EmbedBackend | Promise<EmbedBackend>,
  logDebug: (msg: string) => void,
): PrioritizedEmbeddingHandle {
  const pendingByNamespace = new Map<string, string[]>();
  let embedFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const scheduleFlush = (): void => {
    if (disposed || embedFlushTimer !== null) return;
    embedFlushTimer = setTimeout(flushEmbedBatch, EMBED_FLUSH_MS);
    // Do not keep the process alive for the flush delay — short-lived CLI
    // and import commands must exit promptly (review thread: timer unref).
    embedFlushTimer.unref?.();
  };

  // One update + embed per namespace. A second flush queued behind a slow
  // update would otherwise run another update before the first embed.
  const inFlight = new Set<string>();
  const flushNamespace = async (namespace: string, paths: string[]): Promise<void> => {
    if (inFlight.has(namespace)) return;
    inFlight.add(namespace);
    try {
      const backend = await getBackendForNamespace(namespace);
      if (disposed || !backend?.embedFiles) return;
      const batch = paths.slice(0, EMBED_BATCH_MAX);
      // Snapshot before the await: even a second write to the same path needs another pass.
      const covered = backend.embedsWholeCollection ? paths.length : batch.length;
      if (await backend.embedFiles(batch)) paths.splice(0, covered);
    } catch {
      // Failed lookup or command: leave this batch ahead of newer writes.
    } finally {
      inFlight.delete(namespace);
      if (!paths.length) pendingByNamespace.delete(namespace);
      else scheduleFlush();
    }
  };

  const flushEmbedBatch = (): void => {
    embedFlushTimer = null;
    for (const [namespace, paths] of [...pendingByNamespace]) {
      void flushNamespace(namespace, paths);
    }
  };

  const dispose = (): void => {
    disposed = true;
    if (embedFlushTimer) {
      clearTimeout(embedFlushTimer);
      embedFlushTimer = null;
    }
    pendingByNamespace.clear();
  };

  const enqueue = (filePath: string, namespace?: string): void => {
    if (disposed) return;
    const key = namespace ?? "default";
    let paths = pendingByNamespace.get(key);
    if (!paths) {
      paths = [];
      pendingByNamespace.set(key, paths);
    }
    paths.push(filePath);
    scheduleFlush();
    logDebug(`prioritized embed: queued ${filePath} in namespace ${key} (${paths.length} pending)`);
  };

  return { enqueue, dispose };
}
