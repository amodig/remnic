/** Shared scoring for the token index and the live artifacts it nominates. */
import { throwIfAborted } from "./abort-error.js";
import { yieldToEventLoop } from "./recall-qos.js";
import type { MemoryFile } from "./types.js";

const ARTIFACT_SEARCH_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "for",
  "from",
  "has",
  "have",
  "i",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "were",
  "with",
]);

/**
 * Artifacts scored between two yields. Small enough that a deadline observes a
 * sub-millisecond delay on a normal tier, large enough that the yields cost
 * nothing measurable relative to tokenizing that many documents.
 */
const ARTIFACT_SCAN_YIELD_INTERVAL = 256;

export function tokenizeArtifactSearchText(input: string): string[] {
  return input
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .filter((t) => !ARTIFACT_SEARCH_STOPWORDS.has(t));
}

export function artifactTokens(memory: MemoryFile): string[] {
  return [...new Set(tokenizeArtifactSearchText(`${memory.content} ${(memory.frontmatter.tags ?? []).join(" ")}`))];
}

export interface ArtifactSearchOptions {
  abortSignal?: AbortSignal;
}

/**
 * Rank the artifact tier by how many query tokens each document contains, best
 * first.
 *
 * `loadArtifacts` is a thunk rather than a value so the two cheap early exits —
 * an already-cancelled caller, and a query with no searchable tokens — happen
 * BEFORE the tier is read. Reading it can mean a full recursive filesystem scan
 * on a cold cache, which a stopword-only query must never pay for.
 *
 * Yields to the event loop every `ARTIFACT_SCAN_YIELD_INTERVAL` documents and
 * checks the caller's signal there, so a pending recall section deadline can fire
 * mid-scan and an abandoned recall stops scanning instead of running to the end.
 */
export async function selectArtifactMatches<T extends MemoryFile | { tokens: string[] }>(
  loadArtifacts: () => Promise<T[]>,
  query: string,
  maxResults: number,
  options: ArtifactSearchOptions = {},
): Promise<T[]> {
  throwIfAborted(options.abortSignal, "artifact search aborted");
  const tokens = tokenizeArtifactSearchText(query);
  if (tokens.length === 0) return [];

  const weights = new Map<string, number>();
  for (const token of tokens) weights.set(token, (weights.get(token) ?? 0) + 1);
  const artifacts = await loadArtifacts();
  // The scan below never awaits real I/O, so this is the last chance to observe a
  // signal that fired while the tier was being read.
  throwIfAborted(options.abortSignal, "artifact search aborted");
  const hits: Array<{ score: number; memory: T }> = [];
  let scanned = 0;
  for (const memory of artifacts) {
    scanned += 1;
    if (scanned % ARTIFACT_SCAN_YIELD_INTERVAL === 0) {
      await yieldToEventLoop();
      throwIfAborted(options.abortSignal, "artifact search aborted");
    }
    const indexedTokens = "tokens" in memory ? memory.tokens : artifactTokens(memory);
    let score = 0;
    for (const token of indexedTokens) score += weights.get(token) ?? 0;
    if (score > 0) {
      hits.push({ score, memory });
    }
  }
  // Ties keep corpus order: the comparator returns 0 for equal scores rather
  // than an arbitrary sign, so repeated scans produce the same top-N.
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, maxResults).map((h) => h.memory);
}
