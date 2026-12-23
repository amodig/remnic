import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { scanMentionStamps } from "../corpus-scan-worker-host.js";
import { mentionPathHash } from "../entity-mention-epoch.js";
import { mapInBatches } from "../map-in-batches.js";
import { getHotCacheEntry } from "../memory-cache.js";
import { writeMaybeEncryptedFile } from "../secure-store/secure-fs.js";
import { resolveSafeStoragePath, storageFileStamp } from "../storage-paths.js";
import type { StorageManager } from "../storage.js";
import type { MemoryFile } from "../types.js";
import {
  preferenceCandidate, selectPreferenceCandidates, synthesizePreference,
  type ConsolidatedPreference, type PreferenceConsolidationOptions,
} from "./preference-consolidator.js";

// Include negative matches: an ordinary fact can become a preference and vice versa.
const category = z.enum(["fact", "correction", "preference"]);
const preferenceSchema = z.object({
  statement: z.string(), sourceIds: z.array(z.string()), category,
  confidence: z.number(), keywords: z.array(z.string()),
});
const candidateSchema = z.object({
  category, confidence: z.number(), created: z.string(), dedup: z.string(),
  preference: preferenceSchema.nullable().optional(),
});
const snapshotSchema = z.object({
  scope: z.string(),
  stamps: z.record(z.string(), z.string()),
  candidates: z.record(z.string(), candidateSchema),
});
type Snapshot = z.infer<typeof snapshotSchema>;
type RankedCandidate = z.infer<typeof candidateSchema> & { resolve(): Promise<ConsolidatedPreference | null> };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const scopeOf = (store: StorageManager) => hash(JSON.stringify([path.resolve(store.dir), store.secureStoreKeyFingerprint()]));
const indexFile = (store: StorageManager) => resolveSafeStoragePath(store.dir, ".remnic", "preferences-v1.json");

async function load(store: StorageManager, scope: string) {
  const file = await indexFile(store);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) return;
  const raw = await store.readStorageSecureFile(file);
  const { snapshot, checksum } = z.object({ snapshot: snapshotSchema, checksum: z.string() }).parse(JSON.parse(raw));
  if (snapshot.scope === scope && checksum === hash(JSON.stringify(snapshot))) return snapshot;
}

function classify(memory: MemoryFile) {
  const candidate = preferenceCandidate(memory);
  return candidate && { ...candidate, dedup: hash(candidate.dedup) };
}

async function collect(store: StorageManager, warm?: MemoryFile[]) {
  const scope = scopeOf(store);
  const version = store.getMemoryCorpusVersion();
  const previous = warm ? undefined : await load(store, scope).catch(() => undefined);
  const next: Snapshot = { scope, stamps: {}, candidates: {} };
  const candidates: RankedCandidate[] = [];
  let dirty = !previous;
  // The startup scan already bracketed each read with stats. Never take a new
  // stamp after reading and accidentally certify different bytes.
  const memories = warm ?? (previous ? undefined : await store.readAllMemories());
  const hot = memories && getHotCacheEntry(store.dir, store.hotCacheKeyId());
  const paths = memories?.map(m => m.path) ?? await store.collectActiveMemoryPaths({ propagateReadErrors: true });
  const stamps = memories ? undefined : await scanMentionStamps(store.dir, paths);
  if (previous && paths.length !== Object.keys(previous.stamps).length) dirty = true;
  for (const [i, file] of paths.entries()) {
    const key = stamps?.[i]?.key ?? mentionPathHash(store.dir, file);
    let memory = memories?.[i];
    const token = stamps?.[i]?.token ?? (hot?.memories.get(file) === memory ? hot?.stats.get(file)?.token : undefined);
    let candidate = previous?.candidates[key];
    if (!token || previous?.stamps[key] !== token) {
      dirty = true;
      if (!memory) {
        if (!token) throw new Error("Unverifiable preference source");
        memory = await store.readMemoryByPath(file) ?? undefined;
        if (!memory || await storageFileStamp(file) !== token) throw new Error("Preference source changed");
      }
      candidate = classify(memory) ?? undefined;
    }
    if (token && !memory?.frontmatter.createdSynthesized) next.stamps[key] = token;
    if (!candidate) continue;
    next.candidates[key] = candidate;
    candidates.push({ ...candidate, async resolve() {
      if (candidate.preference !== undefined) return candidate.preference;
      // A deletion or an option change can promote a previously unselected source.
      const source = memory ?? await store.readMemoryByPath(file);
      if (!source || (!memory && await storageFileStamp(file) !== token)) throw new Error("Preference winner changed");
      dirty = true;
      const result = synthesizePreference(source);
      candidate.preference = result && preferenceSchema.parse(result);
      return candidate.preference;
    } });
  }
  return { candidates, async save() {
    if (!dirty || (!paths.length && !previous)) return;
    const file = await indexFile(store);
    if (!store.isHotCacheEnabled() || scopeOf(store) !== scope || version !== store.getMemoryCorpusVersion()) return;
    const body = JSON.stringify({ snapshot: next, checksum: hash(JSON.stringify(next)) });
    // Derived cache writes must not mark a namespace active or enqueue a catalog touch.
    await writeMaybeEncryptedFile(file, body, store.resolveWriteKey(true), {}, store.dir);
  } };
}

export async function indexedPreferences(
  stores: StorageManager[], options: PreferenceConsolidationOptions, warm?: { store: StorageManager; memories: MemoryFile[] },
): Promise<ConsolidatedPreference[]> {
  const roots = await Promise.all(stores.map(store => collect(store, warm?.store === store ? warm.memories : undefined)));
  const selected = selectPreferenceCandidates(roots.flatMap(root => root.candidates), options);
  const preferences = await mapInBatches(selected, item => item.resolve());
  // Derived state is optional on read-only stores.
  await Promise.all(roots.map(root => root.save().catch(() => {})));
  return preferences.filter(p => p !== null).slice(0, options.maxPreferences ?? 20);
}
