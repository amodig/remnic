import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { QmdClient, qmdIndexMutationForTest } from "./qmd.js";
import { pauseQmdWriters, qmdWriterStatus, resumeQmdWriters } from "./qmd-writer-control.js";

// The fixture is a POSIX executable so the tests exercise the real spawn/close boundary.
const posix = { skip: process.platform === "win32", timeout: 10_000 };
const drained = { state: "drained", active: 0 };
const draining = { state: "draining", active: 1 };

async function fixture(t: TestContext, updateTimeoutMs = 5_000) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qmd-writers-"));
  const qmdPath = path.join(dir, "qmd");
  await writeFile(qmdPath, `#!/bin/sh
if [ "$1" = --index ]; then shift 2; fi
printf '%s\\n' "$*" >> "$0.calls"
case "$*" in
  --version) echo 'qmd 2.8.3' ;;
  'embed -c broken') echo 'QMD_EMBED_SLICE {"completed":0,"chunks":0,"more":true}' ;;
  'embed -c malformed') echo 'QMD_EMBED_SLICE {"completed":1,"chunks":33,"more":true}' ;;
  'embed -c legacy') echo 'full pass' ;;
  'embed -c '* )
    echo "mode=$REMNIC_QMD_EMBED_SLICE" >> "$0.calls"
    if [ "$REMNIC_QMD_EMBED_SLICE" = fresh ] && [ -e "$0.burst" ]; then
      rm "$0.burst"
      echo 'QMD_EMBED_SLICE {"completed":1,"chunks":32,"more":true}'
    elif [ "$REMNIC_QMD_EMBED_SLICE" = background ] && [ ! -e "$0.first" ]; then
      touch "$0.first"
      echo 'QMD_EMBED_SLICE {"completed":0,"chunks":32,"more":true}'
    elif [ "$3" != lost ]; then
      echo 'QMD_EMBED_SLICE {"completed":1,"chunks":1,"more":false}'
    fi ;;
  'update -c hold') exec sleep 15 ;;
  'collection list') echo 'main (qmd://main/)' ;;
  'collection show main') echo 'Path: /main' ;;
esac
`, { mode: 0o755 });
  const shutdown = new AbortController();
  const client = new QmdClient("main", 3, {
    qmdPath, qmdStrictPath: true, qmdIndexName: "collection", shutdownSignal: shutdown.signal, updateTimeoutMs,
  });
  t.after(async () => {
    shutdown.abort();
    resumeQmdWriters();
    client.resetUpdateThrottles();
    await client.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(await client.probe(), true);
  return { client, shutdown, qmdPath, calls: () => readFile(`${qmdPath}.calls`, "utf8") };
}

test("pause fences queued and new QMD writes, not collection reads, and resume runs each writer once", posix, async (t) => {
  const { client, calls } = await fixture(t);
  const controller = new AbortController();
  const active = client.updateCollectionStrict("hold", { signal: controller.signal });
  const queued = client.deleteCollection("before-pause");
  assert.deepEqual(pauseQmdWriters(), draining);
  assert.deepEqual(pauseQmdWriters(), draining);
  const later = client.excludeCollectionFromGlobalSearch("after-pause");
  controller.abort();
  await assert.rejects(active, { name: "AbortError" });
  assert.deepEqual(qmdWriterStatus(), draining, "kill requested, child not yet closed");

  assert.equal(qmdIndexMutationForTest.inFlight(), true);
  assert.equal(await client.checkCollection("main"), "present");
  assert.equal(await client.collectionRoot("main"), "/main");
  assert.deepEqual(qmdWriterStatus(), drained);
  assert.equal(qmdIndexMutationForTest.inFlight(), false);
  assert.doesNotMatch(await calls(), /before-pause|after-pause/);

  assert.deepEqual(resumeQmdWriters(), { state: "running", active: 1 });
  assert.deepEqual(pauseQmdWriters(), draining);
  assert.equal(await queued, true);
  assert.deepEqual(qmdWriterStatus(), drained);
  assert.doesNotMatch(await calls(), /after-pause/);
  resumeQmdWriters();
  resumeQmdWriters();
  await later;
  assert.deepEqual((await calls()).split("\n").filter((line) => line.endsWith("-pause")), [
    "collection remove before-pause", "collection exclude after-pause",
  ]);
  assert.deepEqual(qmdWriterStatus(), { state: "running", active: 0 });
});

test("a timed-out writer stays active until close", posix, async (t) => {
  const { client } = await fixture(t, 30);
  const active = client.updateCollectionStrict("hold");
  assert.deepEqual(pauseQmdWriters(), draining);
  await assert.rejects(active, { timedOut: true });
  assert.deepEqual(qmdWriterStatus(), draining);
  assert.equal(await client.collectionRoot("main"), "/main");
  assert.deepEqual(qmdWriterStatus(), drained);
});

test("caller cancellation and daemon shutdown remove parked writes without resuming", posix, async (t) => {
  const { client, shutdown, calls } = await fixture(t);
  assert.deepEqual(pauseQmdWriters(), drained);
  const controller = new AbortController();
  const canceled = client.deleteCollection("aborted", { signal: controller.signal });
  const embedding = client.embedStrict(); // Maintenance didn't supply a caller signal.
  controller.abort();
  await assert.rejects(canceled, { name: "AbortError" });
  shutdown.abort();
  await assert.rejects(embedding, { name: "AbortError" });
  assert.deepEqual(resumeQmdWriters(), { state: "running", active: 0 });
  assert.equal(await client.collectionRoot("main"), "/main");
  assert.doesNotMatch(await calls(), /aborted|embed/);
});

test("priority updates and reads pass a parked background slice, strict callers share completion", posix, async t => {
  const { client, calls } = await fixture(t);
  assert.deepEqual(pauseQmdWriters(), drained);
  const first = client.embedCollectionStrict("backlog");
  const second = client.embedCollectionStrict("backlog");
  const fresh = client.embedFiles(["new.md"]);
  assert.equal(await client.collectionRoot("main"), "/main");
  resumeQmdWriters();
  assert.equal(await fresh, true);
  await Promise.all([first, second]);
  const log = await calls();
  assert.deepEqual(log.trim().split("\n").slice(-7), [
    "update -c main", "embed -c main", "mode=fresh",
    "embed -c backlog", "mode=background", "embed -c backlog", "mode=background",
  ]);
});

test("a fresh burst protects the update handoff but lets a waiting background slice run before continuing", posix, async t => {
  const { client, calls, qmdPath } = await fixture(t);
  assert.deepEqual(pauseQmdWriters(), drained);
  await writeFile(`${qmdPath}.burst`, "");
  await writeFile(`${qmdPath}.first`, ""); // Only the fresh call needs a continuation.
  const background = client.embedCollection("main");
  const fresh = client.embedFiles(["new.md"]);
  resumeQmdWriters();
  await background;
  assert.equal(await fresh, true);
  assert.deepEqual((await calls()).match(/mode=\w+/g), ["mode=fresh", "mode=background", "mode=fresh"]);
});

test("scheduled embedding returns between slices, respects pause and continues only after resume", posix, async t => {
  const { client, calls } = await fixture(t);
  await client.embedCollection("debt");
  assert.deepEqual(pauseQmdWriters(), drained);
  await delay(1150);
  assert.equal((await calls()).match(/embed -c debt/g)?.length, 1);
  resumeQmdWriters();
  await client.collectionRoot("main");
  assert.equal((await calls()).match(/embed -c debt/g)?.length, 2);
});

test("shutdown prevents a scheduled continuation and unpatched QMD runs only once", posix, async t => {
  const { client, calls, shutdown } = await fixture(t);
  await client.embedCollectionStrict("legacy");
  await client.embedCollection("pending");
  shutdown.abort();
  await delay(1150);
  assert.equal((await calls()).match(/embed -c /g)?.length, 2);
});

for (const name of ["broken", "malformed", "lost"]) {
  test(`strict embedding rejects ${name} progress instead of spinning`, posix, async t => {
    const { client } = await fixture(t);
    await assert.rejects(client.embedCollectionStrict(name), /slice|32/i);
  });
}
