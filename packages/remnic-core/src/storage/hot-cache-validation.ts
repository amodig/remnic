import { lstat } from "node:fs/promises";
import { formatStorageFileStamp } from "../storage-paths.js";
import {
  getCachedMemories,
  getHotCacheEntry,
  hotCacheReadStats,
  promoteHotCacheVersion,
  setCachedMemories,
  type HotCacheStatEntry,
  type HotCacheStatsSnapshot,
} from "../memory-cache.js";
import type { MemoryFile } from "../types.js";

/**
 * The slice of StorageManager the hot-cache read path needs. Structural, so
 * test doubles and Object.create prototypes keep working (#1526 playbook).
 */
export interface HotCacheHost {
  /** Public alias of the storage root. */
  dir: string;
  isHotCacheEnabled(): boolean;
  hotCacheKeyId(): string;
  hotCacheTtlMs(): number;
  getMemoryCorpusVersion(): number;
  collectActiveMemoryPaths(options?: { abortSignal?: AbortSignal }): Promise<string[]>;
}

// Only the latest scan can publish. Track paths, never a second corpus or a durable change log.
const scanning = new Map<string, { keyId: string; version: number; paths: Set<string> }>();

export function recordFrontmatterWrite(dir: string, keyId: string, version: number, file: string): void {
  const scan = scanning.get(dir);
  // A missing version (peer, bulk change, create/delete) permanently disqualifies this scan.
  if (!scan || scan.keyId !== keyId || version !== scan.version + 1 || scan.paths.size >= 256) return;
  scan.paths.add(file);
  scan.version = version;
}

export async function scanHotCorpus(
  host: HotCacheHost,
  keyId: string,
  signal: AbortSignal,
  read: (snapshot?: HotCacheStatsSnapshot, reuse?: HotCacheReuseSource) => Promise<MemoryFile[]>,
  reread: (paths: string[], snapshot: HotCacheStatsSnapshot) => Promise<MemoryFile[]>,
): Promise<MemoryFile[]> {
  const snapshot: HotCacheStatsSnapshot | undefined = host.isHotCacheEnabled() ? new Map() : undefined;
  const previous = snapshot ? getHotCacheEntry(host.dir, keyId) : null;
  const ttl = host.hotCacheTtlMs();
  // Reusing an expired entry could hide an external edit preserving size and mtime.
  const reuse = previous && (ttl <= 0 || Date.now() - previous.loadedAt <= ttl)
    ? { ...previous, reused: 0 } : undefined;
  const scan = { keyId, version: host.getMemoryCorpusVersion(), paths: new Set<string>() };
  if (snapshot) scanning.set(host.dir, scan);
  try {
    const memories = await read(snapshot, reuse);
    signal.throwIfAborted();
    hotCacheReadStats.fullScans++;
    const version = scan.version;
    // Freeze the replay boundary: even another local edit during reread invalidates publication.
    const current = () => scanning.get(host.dir) === scan && host.isHotCacheEnabled() &&
      host.hotCacheKeyId() === keyId && host.getMemoryCorpusVersion() === version;
    if (!snapshot || !current()) return memories;
    if (scan.paths.size) {
      // Only replace existing rows. Never certify a missing, unreadable or concurrently rewritten path.
      const positions = new Map<string, number>();
      memories.forEach((m, i) => { if (scan.paths.has(m.path)) positions.set(m.path, i); });
      if (positions.size !== scan.paths.size) return memories;
      const paths = [...positions.keys()];
      for (const file of paths) snapshot.delete(file);
      const fresh = await reread(paths, snapshot);
      signal.throwIfAborted();
      if (!current()) return memories;
      if (fresh.length !== paths.length || paths.some(file => !snapshot.has(file))) return memories;
      for (const row of fresh) memories[positions.get(row.path)!] = row;
      hotCacheReadStats.replayedScans++;
    }
    setCachedMemories(host.dir, memories, version, keyId, host.hotCacheTtlMs(), snapshot, reuse?.reused ? reuse.loadedAt : undefined);
    return memories;
  } finally {
    if (scanning.get(host.dir) === scan) scanning.delete(host.dir);
  }
}

async function fileStat(file: string): Promise<HotCacheStatEntry> {
  const st = await lstat(file, { bigint: true });
  return { mtimeMs: Number(st.mtimeNs) / 1e6, size: Number(st.size), token: formatStorageFileStamp(st) };
}

function sameFile(a: HotCacheStatEntry, b: HotCacheStatEntry): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/**
 * COS-825: read one memory file for a snapshot-bearing scan. Stats before and
 * after the read: only a read that no write straddled yields a stat entry for
 * the caller to record — a straddled write or a vanished file yields null, so
 * a snapshot can only vouch bytes actually read. The entry is recorded by the
 * CALLER after parsing succeeds, so malformed files never enter a snapshot.
 */
export async function readWithStableStat(
  fullPath: string,
  snapshot: HotCacheStatsSnapshot | undefined,
  read: () => Promise<string>,
): Promise<{ raw: string; stat: HotCacheStatEntry } | null> {
  if (!snapshot) return { raw: await read(), stat: { mtimeMs: 0, size: 0 } };
  // One retry when a write straddled the read: the retried read pairs fresh
  // content with a fresh stat, so the file stays in the corpus instead of
  // being dropped from recall until the next full scan. A second straddle
  // skips the file entirely — fail closed (COS-825 review round 4).
  for (let attempt = 0; attempt < 2; attempt++) {
    let before: HotCacheStatEntry;
    try {
      before = await fileStat(fullPath);
    } catch {
      return null;
    }
    const raw = await read();
    try {
      const after = await fileStat(fullPath);
      if (sameFile(after, before) && after.token === before.token) {
        return { raw, stat: before };
      }
    } catch {
      // The file vanished after a successful read: skip it entirely so
      // validation misses instead of promoting.
      return null;
    }
  }
  return null;
}

/**
 * COS-825 follow-up: the previous stamped entry a full scan may reuse from.
 * `loadedAt` is republished when records are reused so the entry's age still
 * measures its oldest real read (one real re-read still happens per TTL), and
 * `reused` counts reused records so the caller knows the scan was not a full
 * re-parse.
 */
export interface HotCacheReuseSource {
  memories: ReadonlyMap<string, MemoryFile>;
  stats: HotCacheStatsSnapshot;
  loadedAt: number;
  reused: number;
}

/**
 * COS-825 follow-up: during a full scan, a record whose file still matches the
 * stat stamp under which its bytes were originally read (straddle-free, same
 * proof validation uses) is reused instead of re-read and re-parsed — the
 * unchanged corpus keeps ONE resident copy across re-scans instead of a second.
 * Two stats bracket the decision, mirroring readWithStableStat's straddle
 * discipline. Returns null whenever freshness cannot be proven; the caller
 * then reads the file normally.
 */
export async function reuseUnchangedMemory(
  fullPath: string,
  reuse: HotCacheReuseSource,
  snapshot: HotCacheStatsSnapshot,
): Promise<MemoryFile | null> {
  const stamp = reuse.stats.get(fullPath);
  if (!stamp) return null;
  const cached = reuse.memories.get(fullPath);
  if (!cached) return null;
  try {
    if (!sameFile(await fileStat(fullPath), stamp)) return null;
    if (!sameFile(await fileStat(fullPath), stamp)) return null;
    // Reuse is TTL-bound. Never certify old bytes with a newer strong token.
    snapshot.set(fullPath, stamp);
    reuse.reused += 1;
    return cached;
  } catch {
    return null;
  }
}

/**
 * COS-825: serve readAllMemories from the hot cache; null means the caller
 * must scan disk. The fast path is the version-keyed hit (#1902). On a
 * version mismatch this process's own writes have usually patched the entry
 * in place, and peer sentinel bumps (other daemons, CLI runs, converge sync)
 * leave the disk unchanged — so the entry is validated against its per-file
 * stat snapshot and promoted instead of re-reading the corpus. Any provable
 * disk change (out-of-band edit, delete, add), or an inability to prove
 * freshness (missing snapshot, unreadable file), returns null.
 */
export async function serveHotMemoriesValidated(host: HotCacheHost, abortSignal?: AbortSignal): Promise<MemoryFile[] | null> {
  if (!host.isHotCacheEnabled()) return null;
  const keyId = host.hotCacheKeyId();
  const cached = getCachedMemories(host.dir, host.getMemoryCorpusVersion(), keyId, host.hotCacheTtlMs());
  if (cached !== null) return cached;
  const entry = getHotCacheEntry(host.dir, keyId);
  if (!entry) return null;
  // The TTL is the recovery bound for edits that preserve size and mtime: an
  // expired entry is never validated, it forces the full scan that re-arms a
  // fresh snapshot (COS-825 review round 4).
  const ttlMs = host.hotCacheTtlMs();
  if (ttlMs > 0 && Date.now() - entry.loadedAt > ttlMs) return null;
  // A peer write during this walk must not be promoted over: capture the
  // version now and refuse promotion if it moved (the caller's scan path
  // handles the changed corpus instead).
  const versionAtStart = host.getMemoryCorpusVersion();
  let paths: string[];
  try {
    paths = await host.collectActiveMemoryPaths({ abortSignal });
  } catch {
    return null;
  }
  if (paths.length !== entry.memories.size) return null;
  const pathSet = new Set(paths);
  for (const cachedPath of pathSet) {
    const snap = entry.stats.get(cachedPath);
    if (!snap) return null;
    try {
      if (!sameFile(await fileStat(cachedPath), snap)) return null;
    } catch {
      return null;
    }
  }
  if (host.getMemoryCorpusVersion() !== versionAtStart) return null;
  return promoteHotCacheVersion(host.dir, versionAtStart, keyId);
}

