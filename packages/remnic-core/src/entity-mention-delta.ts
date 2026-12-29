import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { changedMentionPaths, mentionField } from "./entity-mention-epoch.js";
import { scanMentionStamps } from "./corpus-scan-worker-host.js";
import { isAbortError } from "./abort-error.js";
import { SecureStoreLockedError, SecureStoreDecryptError } from "./secure-store/secure-fs.js";
import { checkEntityRecallAbort, yieldEntityRecallScanEvery } from "./entity-recall-cancellation.js";
import { mapInBatches } from "./map-in-batches.js";
import { calibratedConfidence } from "./memory-worth.js";
import { resolveSafeStoragePath } from "./storage-paths.js";
import { entitySourceIds, scanEntitiesDir } from "./storage/entity-listing.js";
import { isErrnoCode } from "./utils/errno.js";
import type { EntityMentionIndex, EntityMentionIndexEntry } from "./entity-mention-index-state.js";
import type { StorageManager } from "./storage.js";
import type { EntityFile, MemoryFile } from "./types.js";

// No additional plaintext snippets, unlinked entity names or memory paths on disk.
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const pairs = z.array(z.tuple([z.string(), z.string()]));
const inputsSchema = z.object({
  files: pairs, links: pairs, stamps: pairs,
  slots: z.array(z.number().int().nonnegative().nullable()).optional(),
});
type MentionSources = { files: Map<string, string>; active: Map<string, string>; stamps: Map<string, string> };
export type MentionInputs = Omit<MentionSources, "active"> & {
  links: Map<string, string>;
  slots: Map<string, number>;
};

type CachedContributor = {
  path: string;
  frontmatter: { entityRef: string; origin?: string };
  snippet: string;
  confidence: number;
};

const inputsFile = (dir: string) => resolveSafeStoragePath(dir, "state", "entity-mention-index.json.inputs");

// Keep the large reverse map off the fast path. A partially published pair
// can only cost a rebuild: the small scope sidecar binds the exact input bytes.
export async function writeMentionInputs(storage: StorageManager, inputs: MentionInputs): Promise<string | undefined> {
  try {
    // Positions parallel the hashed links; never duplicate text or origins in the sidecar.
    const links = [...inputs.links];
    const slots = links.map(([key]) => inputs.slots.get(key) ?? null);
    const json = JSON.stringify({ files: [...inputs.files], links, slots, stamps: [...inputs.stamps] });
    await storage.writeStorageSecureFile(await inputsFile(storage.dir), json, true);
    return hash(json);
  } catch {
    return undefined;
  }
}

async function readInputs(storage: StorageManager, digest: string): Promise<MentionInputs | null> {
  try {
    const json = await storage.readStorageSecureFile(await inputsFile(storage.dir));
    if (hash(json) !== digest) return null;
    const { files, links, stamps, slots } = inputsSchema.parse(JSON.parse(json));
    const positions = new Map<string, number>();
    if (slots) {
      if (slots.length !== links.length) return null;
      slots.forEach((slot, i) => { if (slot !== null) positions.set(links[i][0], slot); });
    }
    return { files: new Map(files), links: new Map(links), stamps: new Map(stamps), slots: positions };
  } catch {
    return null;
  }
}

// A journal record is a hint, not proof that other files are unchanged.
// Compare the entire live path set, including files with no previous link.
export async function mentionSources(storage: StorageManager, abortSignal?: AbortSignal) {
  const files = await mentionFiles(storage, abortSignal);
  if (!files) return null;
  try {
    const paths = await storage.collectActiveMemoryPaths({ propagateReadErrors: true, abortSignal });
    const active = new Map<string, string>();
    const stamps = new Map<string, string>();
    const tokens = await scanMentionStamps(storage.dir, paths, abortSignal);
    checkEntityRecallAbort(abortSignal);
    if (tokens.length !== paths.length) return null;
    for (const [i, { key, token }] of tokens.entries()) {
      if (!token) return null;
      active.set(key, paths[i]);
      stamps.set(key, token);
    }
    return { files, active, stamps };
  } catch (error) {
    if (isAbortError(error) || error instanceof SecureStoreLockedError || error instanceof SecureStoreDecryptError) throw error;
    checkEntityRecallAbort(abortSignal);
    return null; // Strict enumeration failed; use normal best-effort recall.
  }
}

async function mentionFiles(storage: StorageManager, abortSignal?: AbortSignal): Promise<Map<string, string> | null> {
  const listing = await scanEntitiesDir({ baseDir: storage.dir, entitiesDir: path.join(storage.dir, "entities") }, false, { abortSignal });
  if (!listing) return null;
  const files = new Map<string, string>();
  for (const name of listing.names) {
    if (!name.endsWith(".md")) continue;
    const stamp = listing.listing.get(name);
    if (!stamp || stamp === "missing") return null;
    files.set(name.slice(0, -3), stamp);
  }
  return files;
}

export function linkMemory(links: Map<string, string>, key: string, memory: MemoryFile | CachedContributor): void {
  const ref = mentionField(memory.frontmatter.entityRef);
  if (ref !== undefined) links.set(key, hash(ref));
}

export async function linkMemorySnippets(
  entities: ReadonlyMap<string, EntityMentionIndexEntry>,
  memories: readonly (MemoryFile | CachedContributor)[],
  compactLine: (text: string, limit: number) => string,
  abortSignal?: AbortSignal,
  replay?: {
    key(memory: MemoryFile | CachedContributor): string;
    slots: Map<string, number>;
  },
): Promise<void> {
  type Source = { slot: number; key?: string };
  const firstSource = new Map<EntityMentionIndexEntry, Map<string, Source>>();
  let scanned = 0;
  for (const memory of memories) {
    scanned += 1;
    await yieldEntityRecallScanEvery(scanned, abortSignal);
    const key = replay?.key(memory);
    const ref = memory.frontmatter.entityRef;
    const entry = ref === undefined ? undefined : entities.get(ref);
    if (!entry) continue;
    const cached = "snippet" in memory;
    const snippet = cached ? memory.snippet : compactLine(memory.content, 180);
    const confidence = cached ? memory.confidence : calibratedConfidence(memory.frontmatter);
    const confidences = (entry.memorySnippetConfidences ??= []);
    const origins = (entry.memorySnippetOrigins ??= []);
    let seen = firstSource.get(entry);
    if (!seen) {
      seen = new Map<string, Source>();
      firstSource.set(entry, seen);
    }
    const duplicate = seen.get(snippet);
    if (duplicate) {
      // A merged snippet can vouch for neither individual contributor after a deletion.
      if (duplicate.key) replay?.slots.delete(duplicate.key);
      if (origins[duplicate.slot] !== memory.frontmatter.origin) origins[duplicate.slot] = undefined;
      confidences[duplicate.slot] = Math.max(confidences[duplicate.slot]!, confidence);
      continue;
    }
    const slot = entry.memorySnippets.length;
    seen.set(snippet, { slot, key });
    if (key) replay?.slots.set(key, slot);
    entry.memorySnippets.push(snippet);
    origins.push(memory.frontmatter.origin);
    confidences.push(confidence);
  }
}

export async function replayMentionChanges(
  storage: StorageManager,
  previous: EntityMentionIndex,
  digest: string,
  fromEpoch: number,
  toEpoch: number,
  sources: MentionSources,
  signal?: AbortSignal,
) {
  const changed = await changedMentionPaths(storage.dir, fromEpoch, toEpoch);
  if (!changed) return null;
  const inputs = await readInputs(storage, digest);
  if (!inputs) return null;
  checkEntityRecallAbort(signal);
  const { links, slots } = inputs;
  const { files, active, stamps } = sources;
  for (const [key, token] of stamps) if (inputs.stamps.get(key) !== token) changed.add(key);
  for (const key of inputs.stamps.keys()) if (!active.has(key)) changed.add(key);
  const old = new Map(previous.entities.map(entry => [entry.canonicalId, entry]));
  const entities = new Map<string, EntityMentionIndexEntry>();
  const dirty = new Set<string>();
  const pending = new Set<string>();
  for (const [id, stamp] of files) {
    const entry = old.get(id);
    if (entry && inputs.files.get(id) === stamp) entities.set(id, entry);
    else pending.add(id);
  }

  // A sparse stamp table omits every member of an ambiguous group. Resolve
  // them together so rename, duplicate-content and winner order match a scan.
  let edited: EntityFile[] = [];
  let grouped = previous.entities.some(entry => !inputs.files.has(entry.canonicalId));
  for (const id of pending) {
    if (grouped) break;
    checkEntityRecallAbort(signal);
    let entity: EntityFile;
    try {
      entity = await storage.readMentionEntity(path.join(storage.dir, "entities", `${id}.md`));
    } catch (error) {
      checkEntityRecallAbort(signal);
      if (isAbortError(error) || error instanceof SecureStoreLockedError || error instanceof SecureStoreDecryptError ||
          isErrnoCode(error, "EMFILE") || isErrnoCode(error, "ENFILE")) throw error;
      return null; // Let the bulk reader resolve racing renames and isolate bad entries.
    }
    if (!entity.name.trim() || !entity.type.trim() || storage.normalizeEntityName(entity.name, entity.type) !== id) {
      grouped = true;
      break;
    }
    entitySourceIds.set(entity, id);
    edited.push(entity);
  }
  if (grouped && pending.size) {
    edited = await storage.readMentionContributors(pending, signal);
    const count = pending.size;
    // A new alias can collide with an otherwise unchanged direct file.
    for (const entity of edited) {
      const id = storage.normalizeEntityName(entity.name, entity.type);
      if (entities.delete(id)) pending.add(id);
    }
    if (pending.size !== count) edited = await storage.readMentionContributors(pending, signal);
  }
  for (const entity of edited) dirty.add(hash(storage.normalizeEntityName(entity.name, entity.type)));

  const memories: (MemoryFile | CachedContributor)[] = [];
  const result = { entities, edited, memories, links, slots };
  if (!changed.size && ![...links.values()].some(ref => dirty.has(ref))) return result;
  const loaded = new Map<string, MemoryFile>();
  const updates = await mapInBatches([...changed], async key => {
    checkEntityRecallAbort(signal);
    const file = active.get(key);
    return { key, memory: file ? await storage.readMemoryByPath(file) : undefined };
  });
  for (const { key, memory } of updates) {
    checkEntityRecallAbort(signal);
    const before = links.get(key);
    if (before) dirty.add(before);
    links.delete(key);
    slots.delete(key);
    if (memory === undefined) continue;
    if (!memory) return null;
    loaded.set(key, memory);
    linkMemory(links, key, memory);
    const after = links.get(key);
    if (after) dirty.add(after);
  }
  // Replay *all* contributors for a changed entity, in scan order: duplicate
  // snippets can have different origins, and a moved link affects both ends.
  for (const [id, entry] of entities) {
    if (dirty.has(hash(id))) {
      entities.set(id, { ...entry, memorySnippets: [], memorySnippetOrigins: undefined, memorySnippetConfidences: undefined });
    }
  }
  const priorByRef = new Map(previous.entities.map(entry => [hash(entry.canonicalId), entry]));
  const contributors = [...active].filter(([key]) => dirty.has(links.get(key) ?? ""));
  const selected = await mapInBatches(contributors, async ([key, file]) => {
    checkEntityRecallAbort(signal);
    const updated = loaded.get(key);
    if (updated) return updated;
    const slot = slots.get(key);
    slots.delete(key); // Reassign in current scan order, including after a deletion.
    const prior = priorByRef.get(links.get(key) ?? "");
    const confidence = slot === undefined ? undefined : prior?.memorySnippetConfidences?.[slot];
    if (prior && slot !== undefined && confidence !== undefined && prior.memorySnippets[slot] !== undefined) {
      return {
        path: file, snippet: prior.memorySnippets[slot], confidence,
        frontmatter: { entityRef: prior.canonicalId, origin: prior.memorySnippetOrigins?.[slot] ?? undefined },
      };
    }
    return storage.readMemoryByPath(file);
  });
  for (const memory of selected) {
    if (!memory) return null;
    memories.push(memory);
  }
  return result;
}
