import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mentionPathHash } from "../entity-mention-epoch.js";
import { resolveSafeStoragePath } from "../storage-paths.js";
import type { StorageManager } from "../storage.js";
import type { MemoryFile } from "../types.js";

// A scheduled rebuild runs in a different process. Each scan owns its own
// short-lived, offline-sync-excluded log; never spool paths or memory text.
const prefix = "memory-projection.sqlite-replay-";
const maxBytes = 1024 * 1024;

export function recordRecallChange(dir: string, version: number, file?: string): void {
  const state = path.join(dir, "state");
  try {
    for (const name of fs.readdirSync(state)) {
      if (!name.startsWith(prefix)) continue;
      const log = path.join(state, name);
      if (fs.realpathSync(log) !== path.resolve(log)) continue;
      const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size >= maxBytes) continue;
        fs.writeSync(fd, `${version}:${file ? mentionPathHash(dir, file) : "-"}\n`);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // Missing records make the projection stale, never fail a durable memory write.
  }
}

export async function beginRecallReplay(dir: string) {
  const state = await resolveSafeStoragePath(dir, "state");
  fs.mkdirSync(state, { recursive: true });
  const log = path.join(state, prefix + randomUUID());
  const fd = fs.openSync(log, "wx+", 0o600);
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
      if (changed.size) {
        const paths = await storage.collectActiveMemoryPaths({ propagateReadErrors: true, abortSignal: signal });
        for (const file of paths) {
          signal?.throwIfAborted();
          if (!changed.delete(mentionPathHash(storage.dir, file))) continue;
          const memory = await storage.readMemoryByPath(file);
          if (!memory?.frontmatter.id.trim()) return;
          memories.push(memory);
          if (!changed.size) break;
        }
      }
      if (changed.size || storage.hotCacheKeyId() || version !== storage.getMemoryCorpusVersion()) return;
      return { version, memories };
    },
  };
}
