import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { TurnIngestionCoordinator, type TurnIngestionDeps } from "../packages/remnic-core/src/orchestration/turn-ingestion.js";

// #1526 seam 20: ingestReplayBatch/queueBufferedExtraction moved to
// orchestration/turn-ingestion.ts; member reads go through `this.deps`.
const TURN_INGESTION_PATH = resolve(
  import.meta.dirname,
  "..",
  "packages",
  "remnic-core",
  "src",
  "orchestration",
  "turn-ingestion.ts"
);

test("immediate replay settles globally ordered slices without clearing the live buffer", async () => {
  const turns = [5, 1, 3, 4, 2].map(n => ({
    source: "openclaw" as const, role: "assistant" as const, sessionKey: n === 2 ? "b" : "a",
    content: String(n), timestamp: `2026-01-01T00:00:0${n}Z`, sourceValidAt: `2026-01-01T00:00:0${n}Z`,
  }));
  const seen: string[] = [];
  let busy = false;
  const queueBufferedExtraction: TurnIngestionDeps["queueBufferedExtraction"] = async (slice, reason, options) => {
    assert.equal(busy, false, "wait for the previous slice to settle");
    busy = true;
    assert.equal(reason, "trigger_mode");
    assert.equal(options?.clearBufferAfterExtraction, false);
    assert.equal(options?.forceExtractionAttempt, true);
    assert.equal(options?.skipDedupeCheck, true);
    assert.equal(options?.skipCharThreshold, true);
    assert.equal(options?.skipUserTurnThreshold, true);
    seen.push(`${options?.bufferKey}:${slice.map(t => t.extractionContextOnly ? `ctx${t.content}` : t.content).join(",")}`);
    await setImmediate();
    busy = false;
    options?.onTaskSettled?.();
  };
  // SAFETY: immediate replay with archival disabled only needs the capture mode and extraction queue.
  const deps = { config: { captureMode: "explicit" }, queueBufferedExtraction } as TurnIngestionDeps;
  const coordinator = new TurnIngestionCoordinator(deps);
  await coordinator.ingestReplayBatch(turns, { archiveLcm: false });
  assert.deepEqual(seen, [], "explicit capture mode suppresses replay");
  deps.config.captureMode = "implicit";
  await coordinator.ingestReplayBatch(turns, { archiveLcm: false });
  assert.deepEqual(seen, ["a:1", "b:2", "a:ctx1,3", "a:ctx1,ctx3,4", "a:ctx3,ctx4,5"]);
});

test("queueBufferedExtraction preserves explicit false clearBufferAfterExtraction", () => {
  const source = readFileSync(TURN_INGESTION_PATH, "utf-8");

  assert.match(
    source,
    /clearBufferAfterExtraction:\s*options\.clearBufferAfterExtraction\s*\?\?\s*true,/m,
    "queue options should preserve explicit false clearBufferAfterExtraction values"
  );
});

test("runExtraction threshold bypasses are explicit and independent", () => {
  const source = readFileSync(
    resolve(import.meta.dirname, "..", "packages", "remnic-core", "src", "orchestration", "extraction-run.ts"),
    "utf-8"
  );

  assert.match(
    source,
    /const skipCharThreshold = options\.skipCharThreshold \?\? false;/m,
    "runExtraction should support explicit char-threshold bypass"
  );
  assert.match(
    source,
    /const skipUserTurnThreshold = options\.skipUserTurnThreshold \?\? false;/m,
    "runExtraction should support explicit user-turn threshold bypass"
  );
  assert.match(
    source,
    /const userTurns = targetTurns\.filter\(\(t\) => t\.role === "user"\);\s*const totalChars = targetTurns\.reduce\(/m,
    "runExtraction should compute threshold inputs from non-context target turns"
  );
  assert.match(
    source,
    /const belowCharThreshold = totalChars < this\.config\.extractionMinChars;\s*const belowUserTurnThreshold =\s*!skipUserTurnThreshold &&\s*userTurns\.length < this\.config\.extractionMinUserTurns;/m,
    "runExtraction should keep char and user-turn threshold bypasses separate"
  );
  assert.match(
    source,
    /if \(\(!skipCharThreshold && belowCharThreshold\) \|\| belowUserTurnThreshold\)/m,
    "threshold checks should honor only their explicit bypass flag"
  );
});

test("queueBufferedExtraction settles task callbacks on dedupe skip", () => {
  const source = readFileSync(TURN_INGESTION_PATH, "utf-8");

  assert.match(
    source,
    /if \(\s{0,8}!options\.skipDedupeCheck\s{0,8}&&\s{0,8}!this\.deps\.shouldQueueExtraction\(turnsToExtract,\s{0,8}\{\s{0,8}bufferKey(?:\s{0,8},\s{0,8}commit:\s{0,8}(?:true|false))?\s{0,8}\}\)\s{0,8}\) \{[\s\S]{0,4096}options\.onTaskSettled\?\.\(undefined,\s{0,8}\{[\s\S]{0,4096}reason:\s{0,8}"dedupe"[\s\S]{0,4096}\}\);[\s\S]{0,4096}return;/m,
    "dedupe skip path should settle any task callback to avoid hanging replay promises"
  );
});
