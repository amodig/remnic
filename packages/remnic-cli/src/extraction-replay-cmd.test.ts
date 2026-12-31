import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendReplayCompletions, skipLogDirFor } from "@remnic/core/extraction-skip-replay.js";
import { runExtractionReplay } from "./extraction-replay-cmd.js";

test("replay-skipped selects Pi tool originals alongside oversize records and respects scoped completions", async t => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "replay-pi-"));
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  const date = "2026-01-03";
  const transcriptPath = path.join(memoryDir, `${date}.jsonl`);
  const logPath = path.join(skipLogDirFor(memoryDir), `${date}.jsonl`);
  await mkdir(path.dirname(logPath), { recursive: true });
  const line = { sessionKey: "pi:test", role: "assistant", timestamp: `${date}T00:00:00Z`, content: "synthetic output" };
  const fingerprint = createHash("sha256").update([line.sessionKey, line.role, line.content].join("\0")).digest("hex");
  await writeFile(transcriptPath, JSON.stringify(line) + "\n");
  const record = { sessionKey: line.sessionKey, role: line.role, timestamp: line.timestamp, charLength: line.content.length,
    transcriptPath, contentFingerprint: fingerprint, writeNamespace: "work" };
  await writeFile(logPath, [
    JSON.stringify({ ...record, reason: "pi_tool", principalOverride: "first" }),
    JSON.stringify({ ...record, reason: "oversize", principalOverride: "second" }),
  ].join("\n") + "\n");
  const output: string[] = [];
  const check = async () => {
    const code = await runExtractionReplay(["--date", date, "--dry-run"], {
      memoryDir, configPath: path.join(memoryDir, "unused"), stdout: s => output.push(s), stderr: assert.fail,
    });
    assert.equal(code, 0);
    return output.join("\n");
  };
  assert.match(await check(), /2 recovered from transcripts/);
  await appendReplayCompletions(logPath, [{ fingerprint, principalOverride: "first", writeNamespace: "work" }]);
  assert.match(await check(), /1 recovered from transcripts/);
  await appendReplayCompletions(logPath, [{ fingerprint, principalOverride: "second", writeNamespace: "work" }]);
  assert.match(await check(), /no skipped-turn records/);
});
