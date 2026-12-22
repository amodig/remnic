import fs from "node:fs";
import path from "node:path";
import { getMemoryProjectionPath, isProjectedMemoryPathValid } from "./memory-projection-store.js";
import { MEMORY_CORPUS_VERSION_SENTINEL } from "./memory-corpus-version.js";
import { serializeMutations } from "./utils/serialize-mutations.js";
import type { MemoryProjectionCurrentState } from "./types.js";
import type { BetterSqlite3Database } from "./runtime/better-sqlite.js";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";

export const RECALL_FTS_META_KEY = "recallFts";
export const RECALL_FTS_META_VALUE = "fts5-v1";

/** Interactive recall FTS index (issue #3843). Idempotent for rebuilds and hot opens. */
export function ensureRecallFtsProjection(db: BetterSqlite3Database): void {
  const exists = db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'shadow') AND name = 'recall_fts'",
  ).get() !== undefined;
  if (!exists) {
    db.exec("CREATE VIRTUAL TABLE recall_fts USING fts5(preview_text, tags_json, content='memory_current')");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_memory_current_path ON memory_current(path_rel)");
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)")
    .run(RECALL_FTS_META_KEY, RECALL_FTS_META_VALUE);
}

export function readRecallFtsProjectionMeta(memoryDir: string): boolean {
  const dbPath = getMemoryProjectionPath(memoryDir);
  if (!fs.existsSync(dbPath)) return false;
  let db: BetterSqlite3Database | undefined;
  try {
    db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(RECALL_FTS_META_KEY);
    // SAFETY: sqlite row shape matches the SELECT value projection written by ensureRecallFtsProjection.
    return (row as { value?: string } | undefined)?.value === RECALL_FTS_META_VALUE;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export function prepareCurrentInsert(db: BetterSqlite3Database, memoryDir: string) {
  const indexRecall = db.prepare("INSERT INTO recall_fts(rowid, preview_text, tags_json) VALUES (?, ?, ?)");
  const insertCurrent = db.prepare(`
    INSERT INTO memory_current (
      memory_id,
      category,
      status,
      lifecycle_state,
      path_rel,
      path_valid,
      created_at,
      updated_at,
      archived_at,
      superseded_at,
      entity_ref,
      source,
      confidence,
      confidence_tier,
      memory_kind,
      access_count,
      last_accessed,
      tags_json, preview_text, private_record
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  return (row: MemoryProjectionCurrentState) => {
    const tags = JSON.stringify(row.tags ?? []);
    const { lastInsertRowid } = insertCurrent.run(
      row.memoryId,
      row.category,
      row.status,
      row.lifecycleState ?? null,
      row.pathRel,
      isProjectedMemoryPathValid(memoryDir, row.pathRel) ? 1 : 0,
      row.created,
      row.updated,
      row.archivedAt ?? null,
      row.supersededAt ?? null,
      row.entityRef ?? null,
      row.source,
      row.confidence,
      row.confidenceTier,
      row.memoryKind ?? null,
      row.accessCount ?? null,
      row.lastAccessed ?? null, tags, row.preview ?? "",
      row.privateRecord === true ? 1 : 0,
    );
    if (!row.privateRecord) indexRecall.run(lastInsertRowid, row.preview ?? "", tags);
  };
}

/** Advance only a contiguous, complete projection. Never repair a gap by stamping it current. */
export async function patchRecallFts(
  dir: string, version: number, read?: () => Promise<MemoryProjectionCurrentState | undefined>,
): Promise<void> {
  const file = getMemoryProjectionPath(dir);
  try {
    if (!fs.existsSync(file)) return;
    const sentinel = fs.lstatSync(path.join(dir, "state", MEMORY_CORPUS_VERSION_SENTINEL));
    if (!sentinel.isFile() || sentinel.size !== version) return;
    // Queue at the synchronous bump, not after parsing: concurrent reads can finish out of order.
    await serializeMutations(file, async () => {
      const row = await read?.();
      if (read && !row) return;
      applyRecallPatch(file, dir, version, row);
    });
  } catch {
    // The file write is durable. Busy, missing or legacy projections stay version-rejected.
  }
}

function applyRecallPatch(file: string, dir: string, version: number, row?: MemoryProjectionCurrentState): void {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== path.resolve(file)) return;
  const writer = openBetterSqlite3(file, { fileMustExist: true, timeout: 0 });
  try {
    writer.transaction(() => {
      if (!writer.prepare("SELECT 1 FROM meta WHERE key = 'complete' AND value = 'true'").get()) return;
      const advanced = writer.prepare("UPDATE meta SET value = ? WHERE key = 'recallCorpusVersion' AND value = ?")
        .run(String(version), String(version - 1));
      if (!advanced.changes || !row) return;
      // External-content FTS5 needs the exact old tokens before the row is replaced.
      writer.prepare(`INSERT INTO recall_fts(recall_fts, rowid, preview_text, tags_json)
        SELECT 'delete', rowid, preview_text, tags_json FROM memory_current
        WHERE path_rel = ? AND private_record = 0`).run(row.pathRel);
      writer.prepare("DELETE FROM memory_current WHERE path_rel = ?").run(row.pathRel);
      prepareCurrentInsert(writer, dir)(row);
    })();
  } finally {
    writer.close();
  }
}
