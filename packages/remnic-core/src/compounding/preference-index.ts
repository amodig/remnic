import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { scanMentionStamps } from "../corpus-scan-worker-host.js";
import { mentionPathHash } from "../entity-mention-epoch.js";
import { HARMONIC_READ_BATCH_SIZE, mapInBatches } from "../map-in-batches.js";
import { getHotCacheEntry } from "../memory-cache.js";
import { writeMaybeEncryptedFile } from "../secure-store/secure-fs.js";
import { resolveSafeStoragePath, storageFileStamp } from "../storage-paths.js";
import { isSupportPassportPrivateMemory } from "../support-passport/card-projection.js";
import type { TimeSlice } from "../time-slice.js";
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
  category, confidence: z.number(), created: z.string(), dedup: z.string(), mark: z.string(),
  preference: preferenceSchema.nullable().optional(),
});
const snapshotSchema = z.object({
  scope: z.string(),
  stamps: z.record(z.string(), z.string()),
  candidates: z.record(z.string(), candidateSchema),
});
type Snapshot = z.infer<typeof snapshotSchema>;
interface IndexedSource {
  storage: StorageManager;
  path: string;
  mark: string;
}
type RankedCandidate = z.infer<typeof candidateSchema> & { source: IndexedSource; resolve(): Promise<ConsolidatedPreference | null> };
interface IndexRead {
  slice: TimeSlice;
  warmupSignal?: AbortSignal;
  onSource(preference: ConsolidatedPreference, source: IndexedSource): void;
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
// Old snapshots used only the first 80 characters for deduplication.
const scopeOf = (store: StorageManager) => hash(JSON.stringify([2, path.resolve(store.dir), store.secureStoreKeyFingerprint()]));
const indexFile = (store: StorageManager) => resolveSafeStoragePath(store.dir, ".remnic", "preferences-v1.json");

async function load(store: StorageManager, scope: string) {
  const file = await indexFile(store);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) return;
  const raw = await store.readStorageSecureFile(file);
  const { snapshot, checksum } = z.object({ snapshot: snapshotSchema, checksum: z.string() }).parse(JSON.parse(raw));
  if (snapshot.scope === scope && checksum === hash(JSON.stringify(snapshot))) return snapshot;
}

/** Hash only the fields that decide whether a source still supports a preference. */
export function preferenceMark({ content, frontmatter }: MemoryFile): string {
  return hash(JSON.stringify([frontmatter.id, frontmatter.category, frontmatter.status ?? "active",
    frontmatter.confidence, frontmatter.created, isSupportPassportPrivateMemory({ frontmatter }), content]));
}

function classify(memory: MemoryFile) {
  const candidate = preferenceCandidate(memory);
  return candidate && { ...candidate, dedup: hash(candidate.dedup), mark: preferenceMark(memory) };
}

async function collect(store: StorageManager, read?: IndexRead) {
  const scope = scopeOf(store);
  const version = store.getMemoryCorpusVersion();
  const previous = read?.warmupSignal ? undefined : await load(store, scope).catch(() => undefined);
  const next: Snapshot = { scope, stamps: {}, candidates: {} };
  const candidates: RankedCandidate[] = [];
  let dirty = !previous;
  // The startup scan already bracketed each read with stats. Never take a new
  // stamp after reading and accidentally certify different bytes.
  // The hot array can be edited in place while the scan gives way to a recall.
  const memories = previous ? undefined : [...await store.readAllMemories({ abortSignal: read?.warmupSignal })];
  const hot = memories && getHotCacheEntry(store.dir, store.hotCacheKeyId());
  const paths = memories?.map(m => m.path) ?? await store.collectActiveMemoryPaths({ propagateReadErrors: true });
  const stamps = memories ? undefined : await scanMentionStamps(store.dir, paths);
  if (previous && paths.length !== Object.keys(previous.stamps).length) dirty = true;
  for (const [i, file] of paths.entries()) {
    if (read?.slice.due()) await read.slice.pause();
    read?.warmupSignal?.throwIfAborted();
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
    candidates.push({ ...candidate, source: { storage: store, path: file, mark: candidate.mark }, async resolve() {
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
    if (!dirty || read?.warmupSignal?.aborted || (!paths.length && !previous)) return;
    const file = await indexFile(store);
    if (!store.isHotCacheEnabled() || scopeOf(store) !== scope || version !== store.getMemoryCorpusVersion()) return;
    const body = JSON.stringify({ snapshot: next, checksum: hash(JSON.stringify(next)) });
    // Derived cache writes must not mark a namespace active or enqueue a catalog touch.
    await writeMaybeEncryptedFile(file, body, store.resolveWriteKey(true), {}, store.dir);
  } };
}

export async function indexedPreferences(
  stores: StorageManager[], options: PreferenceConsolidationOptions, read?: IndexRead,
): Promise<ConsolidatedPreference[]> {
  const limit = Math.trunc(options.maxPreferences ?? 20);
  if (!(limit > 0)) return [];
  const roots = await Promise.all(stores.map(store => collect(store, read)));
  const selected = selectPreferenceCandidates(roots.flatMap(root => root.candidates), options);
  const preferences: ConsolidatedPreference[] = [];
  // Unusable evidence must not consume the cap or force hydration of every loser.
  for (let start = 0; start < selected.length && preferences.length < limit;) {
    if (read?.slice.due()) await read.slice.pause();
    const batch = selected.slice(start, start + Math.min(HARMONIC_READ_BATCH_SIZE, limit - preferences.length));
    const resolved = await mapInBatches(batch, item => item.resolve());
    for (const [i, preference] of resolved.entries()) {
      if (!preference) continue;
      read?.onSource(preference, batch[i].source);
      preferences.push(preference);
    }
    start += batch.length;
  }
  // Derived state is optional on read-only stores.
  await Promise.all(roots.map(root => root.save().catch(() => {})));
  return preferences;
}
