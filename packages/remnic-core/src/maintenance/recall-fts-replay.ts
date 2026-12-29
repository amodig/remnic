import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { mentionPathHash } from "../entity-mention-epoch.js";
import { resolveSafeStoragePath, storagePathHash } from "../storage-paths.js";
import { isErrnoCode } from "../utils/errno.js";
import type { StorageManager } from "../storage.js";
import type { MemoryFile } from "../types.js";

// A scheduled rebuild runs in a different process. Each scan owns its own
// short-lived, offline-sync-excluded log; never spool paths or memory text.
const prefix = `memory-projection.sqlite-replay-${storagePathHash(hostname())}-`;
const maxBytes = 1024 * 1024;

// A scheduler timeout can SIGKILL the worker before its finally block runs.
// Only ESRCH proves the local owner is gone. Never age out a slow live scan.
function visitReplayLogs(state: string, append?: (log: string) => void): void {
  try {
    for (const name of fs.readdirSync(state)) {
      if (!name.startsWith(prefix)) continue;
      const owner = /^([1-9]\d{0,9})-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.exec(name.slice(prefix.length));
      if (!owner) continue;
      const log = path.join(state, name);
      if (!fs.lstatSync(log, { throwIfNoEntry: false })?.isFile() || fs.realpathSync(log) !== path.resolve(log)) continue;
      try {
        process.kill(Number(owner[1]), 0);
      } catch (error) {
        if (isErrnoCode(error, "ESRCH")) {
          fs.rmSync(log, { force: true });
          continue;
        }
      }
      append?.(log);
    }
  } catch {
    // Missing records make the projection stale, never fail a durable memory write.
  }
}

export function recordRecallChange(dir: string, version: number, file?: string): void {
  visitReplayLogs(path.join(dir, "state"), log => {
    const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size >= maxBytes) return;
      fs.writeSync(fd, `${version}:${file ? mentionPathHash(dir, file) : "-"}\n`);
    } finally {
      fs.closeSync(fd);
    }
  });
}

export async function beginRecallReplay(dir: string) {
  const state = await resolveSafeStoragePath(dir, "state");
  fs.mkdirSync(state, { recursive: true });
  visitReplayLogs(state);
  const log = path.join(state, `${prefix}${process.pid}-${randomUUID()}`);
  const fd = fs.openSync(log, "wx+", 0o600);
  const paths = new Map<string, string>();
  return {
    close() {
      fs.closeSync(fd);
      fs.rmSync(log, { force: true });
    },
    async changes(storage: StorageManager, from: number, signal?: AbortSignal) {
      const version = storage.getMemoryCorpusVersion();
      if (version <= from || storage.hotCacheKeyId()) return;
      const size = fs.fstatSync(fd).size;
      if (!size || size > maxBytes) return;
      const data = Buffer.alloc(size);
      if (fs.readSync(fd, data, 0, size, 0) !== size || data[size - 1] !== 10) return;
      const changed = new Set<string>();
      let cursor = from;
      for (const line of data.toString("latin1", 0, size - 1).split("\n")) {
        const match = /^(\d+):(-|[a-f0-9]{64})$/.exec(line);
        if (!match) return;
        const next = Number(match[1]);
        if (next <= from) continue;
        if (next !== ++cursor) return;
        if (match[2] !== "-") changed.add(match[2]);
      }
      if (cursor !== version) return;
      const memories: MemoryFile[] = [];
      // Reuse the walk for tail edits. A new path still needs a fresh contained walk.
      if ([...changed].some(hash => !paths.has(hash))) {
        paths.clear();
        for (const file of await storage.collectActiveMemoryPaths({ propagateReadErrors: true, abortSignal: signal })) {
          paths.set(mentionPathHash(storage.dir, file), file);
        }
      }
      for (const hash of changed) {
        signal?.throwIfAborted();
        const file = paths.get(hash);
        if (!file) return;
        const memory = await storage.readMemoryByPath(file);
        if (!memory?.frontmatter.id.trim()) return;
        memories.push(memory);
      }
      // Only advance the staging DB to this verified prefix, never to a later observed version.
      if (storage.hotCacheKeyId()) return;
      return { version, memories };
    },
  };
}
