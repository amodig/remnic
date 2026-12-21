import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { artifactTokens, selectArtifactMatches } from "../artifact-search.js";
import { checkCorpusReadAbort, type CorpusReadOptions } from "../corpus-read-cancellation.js";
import { mapInBatches } from "../map-in-batches.js";
import { SecureStoreLockedError } from "../secure-store/secure-fs.js";
import { resolveSafeStoragePath } from "../storage-paths.js";
import type { MemoryFile } from "../types.js";
import type { MemoryReadStoreDeps } from "./memory-read-store.js";

const rowsSchema = z.array(z.object({ path: z.string(), stamp: z.string(), tokens: z.array(z.string()) }));
type Entry = z.infer<typeof rowsSchema>[number];
const indexFile = (root: string) => resolveSafeStoragePath(root, ".remnic", "artifact-tokens-v1.json");

async function stamp(file: string): Promise<string | undefined> {
  const st = await lstat(file, { bigint: true }).catch(() => undefined);
  if (st?.isFile()) return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

async function readIndex(store: MemoryReadStoreDeps): Promise<Entry[]> {
  try {
    const file = await indexFile(store.baseDir);
    if (!(await lstat(file)).isFile()) return [];
    return rowsSchema.parse(JSON.parse(await store.readStorageSecureFile(file)));
  } catch {
    // Absent, unreadable or corrupt accelerator: rebuild from the contained walk.
  }
  return [];
}

export class ArtifactIndex {
  private cache?: { entries: Entry[]; key: string; version: number; loadedAtMs: number };

  async search(store: MemoryReadStoreDeps, query: string, limit: number, options: CorpusReadOptions,
    walk: () => Promise<string[]>): Promise<MemoryFile[]> {
    const key = store.hotCacheKeyId();
    const check = () => {
      checkCorpusReadAbort(options);
      if (key !== store.hotCacheKeyId()) throw new SecureStoreLockedError("artifact store key changed");
    };
    const candidates = await selectArtifactMatches(async () => {
      const cache = this.cache?.key === key ? this.cache : undefined;
      if (cache && cache.version === store.getArtifactWriteVersion() &&
        Date.now() - cache.loadedAtMs <= store.storageManagerClass.ARTIFACT_INDEX_CACHE_TTL_MS) return cache.entries;

      let entries = cache?.entries ?? await readIndex(store);
      let dirty = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        check();
        const version = store.getArtifactWriteVersion();
        const prior = new Map(entries.map(entry => [entry.path, entry]));
        const paths = await walk();
        const rows = await mapInBatches(paths, async file => {
          check();
          const before = await stamp(file);
          if (!before) return null;
          const old = prior.get(file);
          if (old?.stamp === before) return old;
          check();
          const memory = await store.readMemoryByPath(file);
          if (!memory || before !== await stamp(file)) return null;
          dirty = true;
          return { path: file, stamp: before, tokens: artifactTokens(memory) };
        });
        entries = rows.filter(row => row !== null);
        dirty ||= entries.length !== prior.size;
        check();
        // Retry with this attempt's stable rows, not another full text scan.
        if (version !== store.getArtifactWriteVersion()) continue;
        if (dirty) {
          const file = await indexFile(store.baseDir).catch(() => undefined);
          check();
          if (file) {
            try {
              await store.writeStorageSecureFile(file, JSON.stringify(entries), true);
            } catch {
              // A read-only store still supports recall.
            }
          }
        }
        check();
        if (version !== store.getArtifactWriteVersion()) continue;
        this.cache = { entries, version, key, loadedAtMs: Date.now() };
        break;
      }
      return entries;
    }, query, Infinity, options);

    // Persisted tokens only nominate files. Never trust cached text or source IDs.
    const matches: MemoryFile[] = [];
    const cap = Math.trunc(limit);
    let offset = 0;
    while (offset < candidates.length && matches.length < cap) {
      const batch = candidates.slice(offset, offset + cap - matches.length);
      offset += batch.length;
      const hits = await mapInBatches(batch, async entry => {
        check();
        const file = await resolveSafeStoragePath(store.baseDir, path.resolve(entry.path)).catch(() => undefined);
        if (!file || await stamp(file) !== entry.stamp) return null;
        check();
        return store.readMemoryByPath(file);
      });
      check();
      const live = hits.filter(hit => hit !== null);
      const verified = await selectArtifactMatches(async () => live, query, live.length, options);
      for (const hit of verified) matches.push(hit);
    }
    check();
    return matches;
  }
}
