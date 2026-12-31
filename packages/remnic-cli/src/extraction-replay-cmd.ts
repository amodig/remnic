/**
 * `remnic extraction replay-skipped` — recover full originals for oversized
 * or Pi tool-filtered turns.
 *
 * Reads the durable JSONL skip log for one UTC day, recovers each turn's
 * content from its transcript file (extraction-skip-replay.ts), and re-ingests
 * through the immediate replay path — which bypasses admission filters — so
 * the turns finally reach extraction. Same out-of-daemon boot as `remnic
 * buffer drain` / `remnic import`: the caller passes the resolved config and
 * memory dirs; this process owns extraction.
 */

import fs from "node:fs";
import path from "node:path";

import { Orchestrator, parseConfig, resolveRemnicConfigRecord } from "@remnic/core";
import {
  type ExtractionSkipRecord,
  type RecoveredSkipTurn,
  type ReplayCompletionEntry,
  appendReplayCompletions,
  parseSkipLogLine,
  recoverSkippedTurns,
  replayRecordKey,
  skipLogDirFor,
} from "@remnic/core/extraction-skip-replay.js";

export const EXTRACTION_REPLAY_USAGE =
  "usage: remnic extraction replay-skipped --date YYYY-MM-DD [--limit N] [--dry-run]";

export interface ExtractionReplayDeps {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  configPath: string;
  memoryDir: string;
}

interface ReplayArgs {
  date: string;
  limit?: number;
  dryRun: boolean;
}

function parseArgs(argv: readonly string[]): ReplayArgs | null {
  const args: ReplayArgs = { date: "", dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--date" && value) {
      args.date = value;
      index += 1;
    } else if (arg === "--limit" && value) {
      // Review P1: parseInt silently truncates 3.7/1e3/5junk; require a
      // plain decimal integer so the replayed batch is exactly what the
      // operator typed or the command fails with the usage line.
      if (!/^\d+$/.test(value.trim())) return null;
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed <= 0) return null;
      args.limit = parsed;
      index += 1;
    } else if (arg === "--dry-run") {
      args.dryRun = true;
    } else {
      return null;
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date)) return null;
  return args;
}

/** What one day's skip log yielded on disk. */
interface LoadedSkipLog {
  records: ExtractionSkipRecord[];
  malformed: number;
  /** Set when the log exists but could not be read (permissions, I/O). */
  readError?: string;
}

function loadRecords(logPath: string): LoadedSkipLog {
  let raw: string;
  try {
    raw = fs.readFileSync(logPath, "utf8");
  } catch (err) {
    // SAFETY: fs errors carry the POSIX code on the ErrnoException shape; the
    // guard only reads `code` and tolerates any non-conforming error.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { records: [], malformed: 0 };
    return { records: [], malformed: 0, readError: err instanceof Error ? err.message : String(err) };
  }
  const records: ExtractionSkipRecord[] = [];
  let malformed = 0;
  for (const line of raw.split("\n")) {
    const record = parseSkipLogLine(line);
    if (record === null) {
      if (line.trim().length > 0) malformed += 1;
      continue;
    }
    records.push(record);
  }
  return { records, malformed };
}

function replayScope(record: ExtractionSkipRecord): string {
  return JSON.stringify([record.writeNamespace, record.principalOverride, record.scopeProfileIdentity,
    record.sourceConnector, record.codingContext]);
}

// Keep the same two preceding context turns as sourceValidAtContextTurns, without expanding --limit.
function withCompletedContext(
  records: ExtractionSkipRecord[], selected: ExtractionSkipRecord[], replayed: Set<string>,
): ExtractionSkipRecord[] {
  if (!replayed.size) return selected;
  const wanted = new Set(selected);
  const recent = new Map<string, ExtractionSkipRecord[]>();
  const ordered = [...records].sort((a, b) => Date.parse(a.timestamp!) - Date.parse(b.timestamp!));
  for (const record of ordered) {
    const key = JSON.stringify([replayScope(record), record.sessionKey]);
    const prior = recent.get(key) ?? [];
    if (wanted.has(record)) {
      for (const previous of prior) wanted.add(previous);
    } else if (replayed.has(replayRecordKey(record))) {
      prior.push(record);
      if (prior.length > 2) prior.shift();
      recent.set(key, prior);
    }
  }
  return ordered.filter(record => wanted.has(record));
}

export async function runExtractionReplay(argv: readonly string[], deps: ExtractionReplayDeps): Promise<number> {
  const args = parseArgs(argv);
  if (args === null) {
    deps.stderr(EXTRACTION_REPLAY_USAGE);
    return 2;
  }

  const logPath = path.join(skipLogDirFor(deps.memoryDir), `${args.date}.jsonl`);
  const allRecords = loadRecords(logPath);
  const readError = allRecords.readError;
  const malformed = allRecords.malformed;
  // Keys carry the pins AND the recorded scope-profile id: one
  // principal's (or one profile's) marker must not drop another's
  // identical pending record from the pending set.
  const replayed = new Set(
    allRecords.records.filter((r) => r.reason === "replayed" && r.contentFingerprint !== undefined).map(replayRecordKey)
  );
  const originals = allRecords.records.filter(r => r.reason === "oversize" || r.reason === "pi_tool");
  const records = originals.filter(r => r.contentFingerprint === undefined || !replayed.has(replayRecordKey(r)));
  if (readError !== undefined) {
    // A log that exists but cannot be read is NOT an empty log: proceeding
    // would report a bogus all-clear.
    deps.stderr(`cannot read ${logPath}: ${readError}`);
    return 1;
  }
  if (records.length === 0) {
    deps.stdout(
      `no skipped-turn records for ${args.date} at ${logPath}${malformed > 0 ? ` (${malformed} malformed lines ignored)` : ""}`
    );
    return 0;
  }
  const selected = args.limit === undefined ? records : records.slice(0, args.limit);

  const inputs = args.dryRun ? selected : withCompletedContext(originals, selected, replayed);
  const { recovered, unresolved, alreadyReplayed } = await recoverSkippedTurns(inputs);
  const targetCount = recovered.filter(({ record }) => !replayed.has(replayRecordKey(record))).length;
  deps.stdout(
    `replay ${args.date}: ${records.length} skipped-turn records, ${targetCount} recovered from transcripts, ${unresolved.length} unresolved, ${malformed} malformed log lines`
  );
  for (const miss of unresolved) {
    deps.stderr(
      `unresolved: session=${miss.sessionKey} timestamp=${miss.timestamp} charLength=${miss.charLength} transcript=${miss.transcriptPath}`
    );
  }
  if (args.dryRun || targetCount === 0) {
    if (alreadyReplayed.length > 0) {
      deps.stdout(
        `${alreadyReplayed.length} record(s) already replayed — nothing to do${unresolved.length > 0 ? `, ${unresolved.length} unresolved` : ""}`
      );
    }
    return unresolved.length > 0 ? 1 : 0;
  }

  const raw = fs.existsSync(deps.configPath) ? JSON.parse(fs.readFileSync(deps.configPath, "utf8")) : {};
  const config = parseConfig(resolveRemnicConfigRecord(raw));
  config.memoryDir = deps.memoryDir;
  const orchestrator = new Orchestrator(config);
  await orchestrator.initialize();
  await orchestrator.deferredReady;

  try {
    // codex round 4: with namespaces off, an explicit writeNamespaceOverride
    // would silently fall back to the default store and move private content
    // across namespace boundaries. A pin to the DEFAULT namespace routes to
    // the same store and is safe; foreign pins are rejected instead.
    const namespacesEnabled = config.namespacesEnabled === true;
    const groups = new Map<
      string,
      { namespace?: string; principal?: string; markers: Map<string, ReplayCompletionEntry>; turns: RecoveredSkipTurn["turn"][] }
    >();
    // Let the coordinator order all sessions in a scope by source time.
    const targetKey = (turn: { sessionKey?: string; role: string; content: string }) =>
      JSON.stringify([turn.sessionKey, turn.role, turn.content]);
    for (const { record, turn } of recovered) {
      const key = replayScope(record);
      const group = groups.get(key) ?? { markers: new Map<string, ReplayCompletionEntry>(), turns: [] };
      if (record.writeNamespace !== undefined) group.namespace = record.writeNamespace;
      if (record.principalOverride !== undefined) group.principal = record.principalOverride;
      if (!record.contentFingerprint) throw new Error("Missing fingerprint for recovered turn");
      if (!replayed.has(replayRecordKey(record))) group.markers.set(targetKey(turn), {
        fingerprint: record.contentFingerprint,
        principalOverride: record.principalOverride,
        writeNamespace: record.writeNamespace,
        scopeProfileIdentity: record.scopeProfileIdentity,
      });
      group.turns.push(turn);
      groups.set(key, group);
    }
    // codex round 4b: captureMode=explicit makes ingestReplayBatch silently
    // drop implicit extraction — replaying here would report success while
    // extracting nothing. Refuse instead.
    if (config.captureMode === "explicit") {
      deps.stderr(
        "refusing replay: captureMode=explicit suppresses implicit extraction for re-ingested turns; switch the capture mode before replaying skipped turns"
      );
      return 1;
    }
    let failures = 0;
    let completed = 0;
    for (const group of groups.values()) {
      if (!group.markers.size) continue;
      const label = group.namespace ?? "(default)";
      const foreignPin = group.namespace !== undefined && group.namespace !== config.defaultNamespace;
      if (foreignPin && !namespacesEnabled) {
        failures += 1;
        deps.stderr(
          `refusing ${group.turns.length} turns pinned to namespace=${group.namespace}: namespaces are disabled in this config; enable them before replay so content keeps its storage routing`
        );
        continue;
      }
      try {
        const ingestOptions: Parameters<Orchestrator["ingestReplayBatch"]>[1] = {
          extractionMode: "immediate",
          archiveLcm: false,
          // Review major: a failed extraction used to resolve quietly, the
          // group's records were marked replayed, and the turns were never
          // extracted. Propagate the failure so the markers only cover
          // groups whose extraction actually ran.
          failOnExtractionFailure: true,
          isReplayTarget: turn => group.markers.has(targetKey(turn)),
          onReplaySliceCompleted: async targets => {
            const markers = targets.map(turn => {
              const marker = group.markers.get(targetKey(turn));
              if (!marker) throw new Error("Unknown replay target");
              return marker;
            });
            await appendReplayCompletions(logPath, markers);
            completed += markers.length;
          },
        };
        if (group.namespace !== undefined) ingestOptions.writeNamespaceOverride = group.namespace;
        if (group.principal !== undefined) ingestOptions.principalOverride = group.principal;
        await orchestrator.ingestReplayBatch(group.turns, ingestOptions);
        deps.stdout(`reingested ${group.markers.size} turns into namespace=${label}`);
      } catch (err) {
        failures += 1;
        deps.stderr(`reingest failed for namespace=${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (completed > 0) deps.stdout(`marked ${completed} records replayed in the ledger`);
    // Unresolved records count as failure in a real replay too: scripts use
    // the exit status to decide whether recovery COMPLETED (codex round 2).
    return failures > 0 || unresolved.length > 0 ? 1 : 0;
  } finally {
    await orchestrator.destroy().catch(() => {});
  }
}
