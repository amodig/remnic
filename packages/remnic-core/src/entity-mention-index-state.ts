import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { raceAbort } from "./abort-error.js";
import { writeMentionInputs, type MentionInputs } from "./entity-mention-delta.js";
import { checkEntityRecallAbort } from "./entity-recall-cancellation.js";
import {
  entityMentionCacheGeneration,
  entityMentionIdentity,
  entityMentionPersistedIndexReadable,
  persistedMentionIndexMetaFile,
  readPersistedEntityMentionIndex,
  sameEntityMentionIdentity,
  writePersistedEntityMentionIndex,
  type EntityMentionIdentity,
  type PersistedMentionIndexSummary,
} from "./entity-mention-index-cache.js";
import type { EntityOriginStructuredSection } from "./entity-origin-fields.js";
import type { NativeKnowledgeChunk } from "./native-knowledge.js";
import type { StorageManager } from "./storage.js";

export const ENTITY_INDEX_VERSION = 4;

export type EntityMentionIndexEntry = {
  canonicalId: string;
  name: string;
  type: string;
  summary?: string;
  aliases: string[];
  facts: string[];
  timelineFacts: string[];
  timelineFactOrigins?: Array<string | undefined>;
  structuredSections: EntityOriginStructuredSection[];
  timeline: Array<{
    timestamp: string;
    text: string;
    source?: string;
    sessionKey?: string;
    principal?: string;
    origin?: string;
  }>;
  relationships: Array<{ target: string; label: string }>;
  activity: Array<{ date: string; note: string }>;
  factCount: number;
  memorySnippets: string[]; memorySnippetOrigins?: Array<string | undefined>;
  /** Calibrated confidence of each memory snippet, by index. */
  memorySnippetConfidences?: number[];
  nativeChunks: Array<{
    chunkId: string;
    title: string;
    sourceKind: NativeKnowledgeChunk["sourceKind"];
    sourcePath: string;
    snippet: string;
    derivedDate?: string;
  }>;
};

export type EntityMentionIndex = {
  version: number;
  updatedAt: string;
  entityStatusVersion?: number;
  entities: EntityMentionIndexEntry[];
  /** In-memory only. A new canonical id had no snippets to carry. */
  pendingSnippetReconcile?: boolean;
};

function parseEntityIndex(raw: string): EntityMentionIndex | null {
  try {
    // SAFETY: the version and entities-array checks above establish the
    // index envelope; the writer owns every remaining field.
    const parsed = JSON.parse(raw) as Partial<EntityMentionIndex>;
    if (parsed.version !== ENTITY_INDEX_VERSION || !Array.isArray(parsed.entities)) return null;
    // SAFETY: same envelope check — `parsed` was just validated to carry the
    // required top-level shape this index writes.
    return parsed as EntityMentionIndex;
  } catch {
    return null;
  }
}

/**
 * sha256 of `JSON.stringify(entries)`, fed one entry at a time so the
 * whole-array string (45.4 MiB two-byte on the #3752 host) is never built.
 */
export function entitiesDigest(entries: readonly EntityMentionIndexEntry[]): string {
  const hash = createHash("sha256").update("[");
  entries.forEach((entry, i) => {
    if (i > 0) hash.update(",");
    hash.update(JSON.stringify(entry));
  });
  return hash.update("]").digest("hex");
}

/** Everything `writeEntityIndexState` renders, so equal keys mean equal file content. */
function persistedIndexKey(index: EntityMentionIndex, digest: string): string {
  return JSON.stringify([index.version, index.updatedAt, index.entityStatusVersion ?? null, digest]);
}

export function summarizeEntityIndex(index: EntityMentionIndex): PersistedMentionIndexSummary {
  const digest = entitiesDigest(index.entities);
  return { digest, key: persistedIndexKey(index, digest) };
}

export async function readEntityIndexState(
  storage: StorageManager,
  abortSignal?: AbortSignal,
): Promise<{ index: EntityMentionIndex; digest: string } | null> {
  checkEntityRecallAbort(abortSignal);
  const persisted = await readPersistedEntityMentionIndex(storage.dir, parseEntityIndex, summarizeEntityIndex, abortSignal);
  checkEntityRecallAbort(abortSignal);
  return persisted;
}

const persistedMentionIndexMetaSchema = z.object({
  key: z.string(),
  scopeKey: z.string(),
  inputsDigest: z.string().optional(),
  mentionIdentity: z.object({
    mentionEpoch: z.string(),
    entityMutation: z.string(),
  }),
});

/**
 * The mention identity a persisted index was built at, or null when the
 * sidecar is absent, unreadable, or does not describe the current index
 * bytes. Only a matching identity lets a cold process serve the file without
 * rescanning the corpus.
 */
export async function readPersistedMentionMeta(
  dir: string,
  state: { index: EntityMentionIndex; digest: string },
  expectedScopeKey: string,
) {
  try {
    const parsed = persistedMentionIndexMetaSchema.safeParse(
      JSON.parse(await readFile(persistedMentionIndexMetaFile(dir), "utf-8")),
    );
    if (
      !parsed.success ||
      parsed.data.key !== persistedIndexKey(state.index, state.digest) ||
      parsed.data.scopeKey !== expectedScopeKey
    ) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

export async function readCurrentPersistedEntityIndex(
  storage: StorageManager,
  scopeKey: string,
  abortSignal?: AbortSignal,
): Promise<{ index: EntityMentionIndex; identity: EntityMentionIdentity } | null> {
  // Cheap generation gate first: an unreadable index is never worth loading.
  if (!entityMentionPersistedIndexReadable(storage.dir)) return null;
  const generation = entityMentionCacheGeneration(storage.dir);
  const state = await readEntityIndexState(storage, abortSignal);
  if (!state || state.index.entityStatusVersion !== storage.getMemoryStatusVersion()) return null;
  const meta = await raceAbort(
    readPersistedMentionMeta(storage.dir, state, scopeKey),
    abortSignal,
    "entity recall aborted",
  );
  const identity = meta?.mentionIdentity;
  // Both positive and negative answers need the same proof after the last await.
  if (
    !identity ||
    entityMentionCacheGeneration(storage.dir) !== generation ||
    state.index.entityStatusVersion !== storage.getMemoryStatusVersion() ||
    !sameEntityMentionIdentity(identity, entityMentionIdentity([storage]))
  ) return null;
  return { index: state.index, identity };
}

export async function writeEntityIndexState(
  storage: StorageManager,
  index: EntityMentionIndex,
  digest: string,
  persistGeneration: number,
  mentionIdentity: EntityMentionIdentity | undefined,
  scopeKey: string | undefined,
  inputs?: MentionInputs,
): Promise<void> {
  const key = persistedIndexKey(index, digest);
  await writePersistedEntityMentionIndex(
    storage.dir,
    persistGeneration,
    key,
    () => [JSON.stringify(index, null, 2), "\n"],
  );
  // The identity sidecar is a cold process's only freshness proof for the
  // index. Written after the index and bound to its content key AND scope
  // (alias map, secure-store key, native revision), so a partially published
  // or scope-drifted pair can only under-claim — a mismatch at read falls
  // back to a rebuild, never a stale serve.
  if (mentionIdentity && scopeKey && entityMentionCacheGeneration(storage.dir) === persistGeneration) {
    // The sidecar is only a cold-serve hint — its read side under-claims to a
    // rebuild — so an unwritable meta file must not fail the build that just
    // produced a correct index.
    try {
      const inputsDigest = inputs ? await writeMentionInputs(storage, inputs) : undefined;
      if (entityMentionCacheGeneration(storage.dir) !== persistGeneration) return;
      await writeFile(
        persistedMentionIndexMetaFile(storage.dir),
        JSON.stringify({ key, mentionIdentity, scopeKey, inputsDigest }),
        "utf-8",
      );
    } catch {
      // Best-effort only; the next successful build rewrites it.
    }
  }
}
