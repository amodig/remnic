import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { EngramAccessHttpServer } from "./access-http.js";
import { EngramAccessService, type EngramAccessRecallResponse } from "./access-service.js";
import { parseConfig } from "./config.js";
import { rebuildMemoryProjection, verifyMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { createProjectionRebuildScheduleState, maybeRebuildMemoryProjectionScheduled, terminateScheduledProjectionRebuilds } from "./orchestration/projection-rebuild-schedule.js";
import { beginRecallReplay } from "./maintenance/recall-fts-replay.js";
import { getMemoryProjectionPath } from "./memory-projection-store.js";
import { Orchestrator } from "./orchestrator.js";
import { indexMemoriesBatchAsync } from "./temporal-index.js";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";
import { StorageManager } from "./storage.js";

async function fixture(t: test.TestContext) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-interactive-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir, workspaceDir: path.join(memoryDir, "workspace"), qmdEnabled: true,
    qmdSearchStrategy: "lex", embeddingFallbackEnabled: false, namespacesEnabled: false,
  }));
  const server = new EngramAccessHttpServer({
    service: new EngramAccessService(orchestrator), authToken: "test-token", port: 0, adminConsoleEnabled: false,
  });
  t.after(async () => {
    await server.stop();
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  orchestrator.qmd.probe = async () => false;
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  const { id } = await orchestrator.storage.writeMemory("fact", "Citrine launch port is 8312.", {
    source: "conversation", tags: ["launch"],
  });
  const { id: otherId } = await orchestrator.storage.writeMemory("fact", "Unrelated information about badgers.", { source: "import" });
  const { port } = await server.start();
  const url = `http://127.0.0.1:${port}/engram/v1/recall`;
  async function recall(query: string, tags?: string[], deadlineMs?: number, topK = 1, clientTimeoutMs = 1000, asOfTs?: string) {
    const start = performance.now();
    const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
    const req = request(url, {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      signal: AbortSignal.timeout(clientTimeoutMs),
    }, resolve);
    req.on("error", reject);
    req.end(JSON.stringify({ query, mode: "full", sessionKey: "interactive", deadlineMs, topK, tags, asOfTs }));
    const response = await promise;
    assert.equal(response.statusCode, 200);
    // SAFETY: this is the typed HTTP recall route; assertions below verify its wire result.
    const result = await json(response) as EngramAccessRecallResponse;
    const elapsed = performance.now() - start;
    t.diagnostic(`${query}: ${elapsed.toFixed(1)} ms, ${result.count} results, ${result.sourcesUsed.join(",")}`);
    return { result, elapsed, cache: response.headers["x-engram-recall-fast-path"] };
  }
  orchestrator.qmd.isAvailable = () => true;
  return { memoryDir, id, otherId, orchestrator, recall };
}

test("HTTP cold recall cancels a stalled QMD, serves scoped lexical results and respects tag filters", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  const signals: AbortSignal[] = [];
  orchestrator.qmd.search = async (_query, _collection, _limit, _options, execution) => {
    if (execution?.signal) signals.push(execution.signal);
    return new Promise<never>(() => {});
  };
  const { result, cache, elapsed } = await recall("Citrine launch port", undefined, 4000);
  assert.equal(cache, "miss");
  assert.ok(signals.length > 0 && signals.every(signal => signal.aborted));
  assert.deepEqual(result.memoryIds, [id]);
  assert.match(result.context, /8312/);
  assert.equal(result.results[0]?.source, "conversation");
  assert.equal(result.results[0]?.scope, orchestrator.config.defaultNamespace);
  assert.equal(result.fallbackUsed, true);
  assert.ok(result.sourcesUsed.includes("local_lexical"));
  assert.ok(elapsed < 150, `cold recall took ${elapsed} ms`);
  const repeat = await recall("Citrine launch port");
  assert.equal(repeat.cache, "hit");
  assert.deepEqual(repeat.result.memoryIds, [id]);
  const filtered = await recall("Citrine launch port", ["unrelated"]);
  assert.equal(filtered.result.count, 0);
  assert.doesNotMatch(filtered.result.context, /8312/);
});

test("HTTP ingestion rewind scopes QMD admission, its cache and local fallback", async (t) => {
  const { id, otherId, orchestrator, recall } = await fixture(t);
  const prior = await orchestrator.storage.getMemoryById(id);
  const later = await orchestrator.storage.getMemoryById(otherId);
  assert.ok(prior && later);
  const anchor = "1970-01-01T00:00:00.000Z";
  await orchestrator.storage.writeMemoryFrontmatter(prior, { created: anchor });
  orchestrator.qmd.search = async () => [
    { path: later.path, docid: otherId, score: 1, snippet: later.content },
    { path: prior.path, docid: id, score: 0.9, snippet: prior.content },
  ];
  const query = "deployment socket";
  const pinned = await recall(query, undefined, undefined, 1, undefined, anchor);
  assert.deepEqual(pinned.result.memoryIds, [id]);
  assert.doesNotMatch(pinned.result.context, /badgers/);
  assert.deepEqual((await recall(query)).result.memoryIds, [otherId]);

  orchestrator.qmd.search = async () => [];
  const local = await recall("badgers", undefined, undefined, 1, undefined, anchor);
  assert.deepEqual(local.result.memoryIds, []);
  assert.doesNotMatch(local.result.context, /badgers/);
});

test("weak local matches cannot hide qualifying partial or stale QMD hits", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.recallConfidenceGateEnabled = true;
  orchestrator.config.recallConfidenceGateThreshold = 0.75;
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  const hit = { path: memory.path, docid: id, score: 1, snippet: memory.content };
  const query = "Citrine deployment socket"; // local score: 1/3
  orchestrator.qmd.search = async () => [hit];
  const partial = await recall(query, undefined, undefined, 2);
  assert.deepEqual(partial.result.memoryIds, [id]);
  assert.ok(partial.result.sourcesUsed.includes("hot_qmd"));

  assert.deepEqual((await recall(query)).result.memoryIds, [id]);
  orchestrator.qmd.search = async () => new Promise<never>(() => {});
  const stale = await recall(query, ["launch"]);
  assert.deepEqual(stale.result.memoryIds, [id]);
  assert.ok(stale.result.sourcesUsed.includes("qmd_cache"));
});

test("a below-threshold partial QMD result cannot suppress a qualifying stale snapshot", async (t) => {
  const { id, otherId, orchestrator, recall } = await fixture(t);
  orchestrator.config.recallConfidenceGateEnabled = true;
  orchestrator.config.recallConfidenceGateThreshold = 0.75;
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const first = await orchestrator.storage.getMemoryById(id);
  const second = await orchestrator.storage.getMemoryById(otherId);
  assert.ok(first && second);
  const hit = { path: first.path, docid: id, score: 1, snippet: first.content };
  orchestrator.qmd.search = async () => [
    hit, { path: second.path, docid: otherId, score: 0.9, snippet: second.content },
  ];
  const query = "deployment socket";
  assert.equal((await recall(query, undefined, undefined, 2)).result.count, 2);
  orchestrator.qmd.search = async () => [{ ...hit, score: 0.2 }];
  const stale = await recall(query, ["launch"], undefined, 2);
  assert.deepEqual(stale.result.memoryIds, [id]);
  assert.ok(stale.result.sourcesUsed.includes("qmd_cache"));
});

test("HTTP recall can serve a cached hybrid hit with no lexical overlap when QMD stalls", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdSearchStrategy = "lex-vec";
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  orchestrator.qmd.search = async () => [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  const query = "deployment socket";
  const primary = await recall(query);
  assert.deepEqual(primary.result.memoryIds, [id]);
  orchestrator.qmd.search = async () => new Promise<never>(() => {});
  const stale = await recall(query, ["launch"]);
  assert.equal(stale.cache, "miss");
  assert.deepEqual(stale.result.memoryIds, [id]);
  assert.ok(stale.result.sourcesUsed.includes("qmd_cache"));
  assert.ok(stale.elapsed < 500, `cached hybrid fallback took ${stale.elapsed} ms`);
});

test("a stale hybrid entry cannot hide a current local match when QMD stalls", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const old = await orchestrator.storage.getMemoryById(id);
  assert.ok(old);
  const { id: current } = await orchestrator.storage.writeMemory("fact", "Amber listener is 8421.", {
    source: "runbook", tags: ["listener"],
  });
  orchestrator.qmd.search = async () => [{ path: old.path, docid: id, score: 1, snippet: old.content }];
  const query = "Amber listener";
  assert.deepEqual((await recall(query)).result.memoryIds, [id]);
  orchestrator.qmd.search = async () => new Promise<never>(() => {});
  const updated = await recall(query, ["listener"]);
  assert.deepEqual(updated.result.memoryIds, [current]);
  assert.match(updated.result.context, /8421/);
});

test("partial QMD rows are kept when local search finds no token overlap", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  // One semantic hit under a limit of two, and the query tokens match nothing locally.
  orchestrator.qmd.search = async () => [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  const { result } = await recall("xylophone nebula", undefined, undefined, 2);
  assert.deepEqual(result.memoryIds, [id]);
  assert.ok(result.sourcesUsed.includes("hot_qmd"));
});

test("a superseded projection hit cannot hide a new fact or a match beyond the indexed preview", async (t) => {
  const { id, memoryDir, orchestrator, recall } = await fixture(t);
  const { storage } = orchestrator;
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const old = await storage.getMemoryById(id);
  assert.ok(old);
  const content = "Background. ".repeat(20) + "Citrine launch port is 9123.";
  const replacement = await storage.writeMemory("fact", content, { source: "conversation" });
  await storage.writeMemoryFrontmatter(old, { status: "superseded", supersededBy: replacement.id });
  orchestrator.qmd.isAvailable = () => false;
  const { result } = await recall("Citrine launch port");
  assert.deepEqual(result.memoryIds, [replacement.id]);
  assert.ok(result.sourcesUsed.includes("local_lexical"));

  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const fresh = await recall("Citrine launch");
  assert.deepEqual(fresh.result.memoryIds, [replacement.id]);
  assert.ok(fresh.result.sourcesUsed.includes("local_lexical"));
});

test("HTTP recall uses the FTS5 projection and skips an exclusive converge lock without waiting", async (t) => {
  const { id, memoryDir, orchestrator, recall } = await fixture(t);
  await orchestrator.storage.writeMemory("preference", "Magnolia headset preference.", {
    source: "conversation", tags: ["support-passport-card"],
  });
  await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });
  orchestrator.qmd.search = async () => [];
  const indexed = await recall("Citrine");
  assert.deepEqual(indexed.result.memoryIds, [id]);
  assert.ok(indexed.result.sourcesUsed.includes("local_fts5"));
  const writer = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
  try {
    writer.exec("BEGIN EXCLUSIVE");
    orchestrator.qmd.isAvailable = () => false;
    orchestrator.qmd.probe = async () => new Promise<never>(() => {});
    const locked = await recall("Citrine port");
    assert.deepEqual(locked.result.memoryIds, [id]);
    assert.ok(locked.result.sourcesUsed.includes("local_lexical"));
    assert.ok(locked.elapsed < 150, `busy recall took ${locked.elapsed} ms`);
    const privateMatch = await recall("Magnolia headset");
    assert.equal(privateMatch.result.count, 0);
    assert.doesNotMatch(privateMatch.result.context, /Magnolia/);
  } finally {
    writer.close();
  }
});

// The whole point is a search slower than the old 30 ms abort: a real clock is
// the system under test here, so a genuine 120 ms delay is deliberate (rule
// exception: integration test exercising the real deadline path).
test("a 120 ms QMD hybrid search succeeds under the live QMD budget", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  const memory = await orchestrator.storage.getMemoryById(id);
  assert.ok(memory);
  // Overlap-free query: local finds nothing, so the 120 ms QMD result is the
  // deliverable once it lands inside the raised budget.
  orchestrator.qmd.search = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    return [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  };
  const { result } = await recall("xylophone nebula", undefined, undefined, 2);
  assert.deepEqual(result.memoryIds, [id]);
  assert.ok(result.sourcesUsed.includes("hot_qmd"));
  assert.ok(!result.fallbackUsed, "a 120 ms QMD search must not degrade to fallback");
});

test("a legacy projection without recall_fts still returns real memories", async (t) => {
  const { id, memoryDir, orchestrator, recall } = await fixture(t);
  await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });
  const projectionPath = getMemoryProjectionPath(memoryDir);
  const writer = openBetterSqlite3(projectionPath);
  try {
    // Simulate a pre-migration production DB: no recall_fts at all (the
    // external-content shadow tables go with it; no triggers exist on it).
    writer.exec("DROP TABLE recall_fts");
    writer.prepare("DELETE FROM meta WHERE key = 'recallFts'").run();
  } finally {
    writer.close();
  }
  orchestrator.qmd.isAvailable = () => false;
  orchestrator.qmd.probe = async () => new Promise<never>(() => {});
  const { result } = await recall("Citrine");
  // The legacy DB must still answer with the real memory through the lexical
  // window (never backend_unavailable); the projected-FTS label may or may not
  // appear because the projection source stays lexical here.
  assert.deepEqual(result.memoryIds, [id]);
  assert.match(result.context, /8312/);
  assert.ok(result.sourcesUsed.includes("local_lexical"));
  assert.ok(!result.sourcesUsed.includes("local_fts5"), "no recall_fts table: no FTS source label");
});

// Real clock on purpose: the bug is a QMD error that lands after the local
// read deadline has already passed.
/** Lift the HTTP ceiling (read per request) so a loaded runner cannot abort the whole recall. */
function liftRecallCeiling(t: test.TestContext) {
  const before = process.env.REMNIC_RECALL_QMD_MS;
  process.env.REMNIC_RECALL_QMD_MS = "60000";
  t.after(() => {
    if (before === undefined) delete process.env.REMNIC_RECALL_QMD_MS;
    else process.env.REMNIC_RECALL_QMD_MS = before;
  });
}

test("a late QMD backend error still serves local memories in the same request", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  liftRecallCeiling(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  orchestrator.config.recallEnrichmentDeadlineMs = 400;
  const storage = await orchestrator.getStorage(orchestrator.config.defaultNamespace);
  const readWindow = storage.readMemoriesWindow.bind(storage);
  let reads = 0;
  t.mock.method(storage, "readMemoriesWindow", (options: Parameters<typeof readWindow>[0]) => {
    reads += 1;
    // Only the first, parallel local read hangs until its own budget aborts it.
    return reads === 1 ? new Promise<never>(() => {}) : readWindow(options);
  });
  orchestrator.qmd.search = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 320));
    throw new Error("qmd backend error");
  };
  // Two local reads plus a late QMD failure: allow for a loaded runner.
  const { result } = await recall("Citrine launch port", undefined, undefined, 1, 60_000);
  assert.equal(reads, 2);
  assert.deepEqual(result.memoryIds, [id]);
  assert.match(result.context, /8312/);
  assert.equal(result.fallbackUsed, true);
});

test("a slow QMD search is dropped once local memory already has an answer", async (t) => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.config.qmdRecallCacheTtlMs = 0;
  liftRecallCeiling(t);
  process.env.REMNIC_RECALL_QMD_HEDGE_MS = "20";
  t.after(() => delete process.env.REMNIC_RECALL_QMD_HEDGE_MS);
  let heldMs = Number.POSITIVE_INFINITY;
  orchestrator.qmd.search = async (_query, _collection, _limit, _options, execution) => {
    const started = performance.now();
    const aborted = Promise.withResolvers<never>();
    execution?.signal?.addEventListener("abort", () => {
      heldMs = performance.now() - started;
      aborted.reject(new Error("aborted"));
    });
    return aborted.promise;
  };
  // topK 2 with one lexical match: local alone cannot fill the limit.
  const { result } = await recall("Citrine launch port", undefined, undefined, 2, 60_000);
  assert.deepEqual(result.memoryIds, [id]);
  assert.ok(heldMs < 350, `QMD was held ${heldMs} ms, close to its full budget`);
});

test("interactive FTS ranks a selective OR hit ahead of a full page of weak matches", async t => {
  const { memoryDir, orchestrator, recall } = await fixture(t);
  const { storage } = orchestrator;
  orchestrator.qmd.search = async () => [];
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  for (let i = 0; i < 50; i++) await storage.writeMemory("fact", `Barcode for unrelated item ${i}`);
  const { id } = await storage.writeMemory("fact", "Barcode for Malachite trilogy: 12345");
  const { result } = await recall("Barcode Malachite trilogy missingterm");
  assert.ok(result.sourcesUsed.includes("local_fts5"));
  assert.deepEqual(result.memoryIds, [id]);
});

test("replay reclaims a terminated worker's log without disturbing an active rebuild", async t => {
  const { memoryDir, orchestrator } = await fixture(t);
  const logs = async () => (await readdir(path.join(memoryDir, "state")))
    .filter(name => name.startsWith("memory-projection.sqlite-replay-"));
  const live = await beginRecallReplay(memoryDir);
  t.after(() => live.close());
  const active = await logs();
  assert.equal(active.length, 1);
  // Exit without close(), as when the scheduler terminates a stuck worker.
  execFileSync(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e",
    "const { beginRecallReplay } = await import(process.argv[1]); await beginRecallReplay(process.argv[2]);",
    new URL("./maintenance/recall-fts-replay.js", import.meta.url).href, memoryDir,
  ]);
  assert.equal((await logs()).length, 2);
  await orchestrator.storage.writeMemory("fact", "Keep the active rebuild current");
  assert.deepEqual(await logs(), active);
});

test("verification and dry runs do not invalidate a current recall projection", async t => {
  const { memoryDir, orchestrator, recall } = await fixture(t);
  const { storage } = orchestrator;
  orchestrator.qmd.search = async () => [];
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const version = storage.getMemoryCorpusVersion();
  await verifyMemoryProjection({ memoryDir });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: true });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: true, retainRaw: true });
  assert.equal(storage.getMemoryCorpusVersion(), version);
  assert.ok((await recall("Citrine")).result.sourcesUsed.includes("local_fts5"));
});

test("a write rebuild invalidates a warm peer after a direct Markdown edit", async t => {
  const { memoryDir, id } = await fixture(t);
  const peer = new StorageManager(memoryDir);
  const file = (await peer.readAllMemories()).find(m => m.frontmatter.id === id)!.path;
  await writeFile(file, (await readFile(file, "utf8")).replace("Citrine", "Beryl"));
  await rebuildMemoryProjection({ memoryDir, dryRun: false });
  assert.ok((await peer.readAllMemories()).some(m => m.content.includes("Beryl")));
});

test("a replay ID collision rolls back just the delta and leaves FTS version-rejected", async t => {
  const { memoryDir, orchestrator, id, otherId, recall } = await fixture(t);
  const { storage } = orchestrator;
  orchestrator.qmd.search = async () => [];
  const cold = storage.readAllColdMemories.bind(storage);
  const read = storage.readMemoryByPath.bind(storage);
  t.mock.method(storage, "readAllColdMemories", async () => {
    assert.ok(await new StorageManager(memoryDir).updateMemory(id, "Aquamarine launch port"));
    t.mock.method(storage, "readMemoryByPath", async (file: string) => {
      const row = await read(file);
      if (row?.frontmatter.id === id) row.frontmatter.id = otherId;
      return row;
    });
    return cold();
  });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  t.mock.restoreAll();
  assert.ok((await recall("Aquamarine")).result.sourcesUsed.includes("local_lexical"));
});

test("rebuild catches the tail of peer writes arriving during replay", async t => {
  const { memoryDir, orchestrator, id, otherId, recall } = await fixture(t);
  const { storage } = orchestrator;
  const peer = new StorageManager(memoryDir);
  orchestrator.qmd.search = async () => [];
  const cold = storage.readAllColdMemories.bind(storage);
  const read = storage.readMemoryByPath.bind(storage);
  let raced = false;
  t.mock.method(storage, "readAllColdMemories", async () => {
    assert.ok(await peer.updateMemory(id, "Aquamarine launch port"));
    t.mock.method(storage, "readMemoryByPath", async (file: string) => {
      const row = await read(file);
      if (!raced && row?.frontmatter.id === id) {
        raced = true;
        assert.ok(await peer.updateMemory(id, "Rhodolite launch port"));
        row.frontmatter.id = otherId; // Never apply a row read across a version change.
      }
      return row;
    });
    return cold();
  });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  assert.ok(raced);
  const { result } = await recall("Rhodolite");
  assert.ok(result.sourcesUsed.includes("local_fts5"));
  assert.deepEqual(result.memoryIds, [id]);
});

test("full projection replays peer writes after the hot scan but never certifies a gap", async t => {
  const { memoryDir, orchestrator, id, recall } = await fixture(t);
  const { storage } = orchestrator;
  const peer = new StorageManager(memoryDir);
  orchestrator.qmd.search = async () => [];
  const cold = storage.readAllColdMemories.bind(storage);
  const scan = t.mock.method(storage, "readAllColdMemories");
  scan.mock.mockImplementationOnce(async () => {
    assert.ok(await peer.updateMemory(id, "Aquamarine launch port"));
    await peer.writeMemory("fact", "Heliotrope deployment");
    await peer.writeMemory("preference", "Privatemarker", { tags: ["support-passport-card"] });
    await peer.writeEntity("Heliotrope", "project", ["A deployment"]);
    return cold();
  });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir), { readonly: true });
  try {
    const hits = db.prepare("SELECT rowid FROM recall_fts WHERE recall_fts MATCH ?");
    assert.equal(hits.all("Aquamarine OR Heliotrope").length, 2);
    assert.equal(hits.all("Citrine OR Privatemarker").length, 0);
  } finally {
    db.close();
  }
  assert.ok((await recall("Heliotrope")).result.sourcesUsed.includes("local_fts5"));
  scan.mock.mockImplementationOnce(async () => {
    peer.invalidateAllMemoriesCacheForDir();
    await peer.writeMemory("fact", "Unrelated marker");
    return cold();
  });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  assert.ok((await recall("Aquamarine")).result.sourcesUsed.includes("local_lexical"));
});

test("interactive FTS tracks creations and replacements but never bridges a missed corpus version", async t => {
  const { memoryDir, orchestrator, recall } = await fixture(t);
  const { storage } = orchestrator;
  orchestrator.qmd.search = async () => [];
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const { id } = await storage.writeMemory("fact", "Heliotrope deployment", { tags: ["violet"] });
  const created = await recall("Heliotrope");
  assert.deepEqual(created.result.memoryIds, [id]);
  assert.ok(created.result.sourcesUsed.includes("local_fts5"));
  assert.equal(await storage.updateMemory(id, "Aquamarine deployment"), true);
  const edited = await storage.getMemoryById(id);
  assert.ok(edited);
  await storage.writeMemoryFrontmatter(edited, { tags: ["indigo"] });
  await storage.writeEntity("Heliotrope", "project", ["A deployment"]);
  assert.equal(await storage.flushAccessTracking([{ memoryId: id, newCount: 1, lastAccessed: new Date().toISOString() }]), 1);
  await Promise.all([1, 2, 3, 4].map(n => storage.writeMemory("fact", `Burstalloy ${n}`)));
  const changed = await recall("Aquamarine indigo");
  assert.deepEqual(changed.result.memoryIds, [id]);
  assert.ok(changed.result.sourcesUsed.includes("local_fts5"));
  await storage.writeMemory("preference", "Privatemarker", { tags: ["support-passport-card"] });
  const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
  try {
    assert.deepEqual(db.prepare("SELECT rowid FROM recall_fts WHERE recall_fts MATCH ?").all("Heliotrope OR violet OR Privatemarker"), []);
    assert.equal(db.prepare("SELECT rowid FROM recall_fts WHERE recall_fts MATCH ?").all("Burstalloy").length, 4);
    db.exec("BEGIN EXCLUSIVE");
    await storage.writeMemory("fact", "A concurrent writer holds the database");
  } finally {
    db.close();
  }
  await storage.writeMemory("fact", "Untracked edits invalidate the snapshot");
  assert.ok((await recall("Aquamarine")).result.sourcesUsed.includes("local_lexical"));
});

test("a last request during cooldown schedules one repair and disposal cancels it", async t => {
  const { memoryDir, orchestrator } = await fixture(t);
  const { storage, config } = orchestrator;
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const state = createProjectionRebuildScheduleState();
  let forks = 0;
  const tick = () => maybeRebuildMemoryProjectionScheduled({
    config, state, getStorage: () => storage,
    heapStatistics: () => ({ used_heap_size: 1, heap_size_limit: 100 }),
    forkRebuild: async () => {
      forks++;
      return { currentRows: 2, timelineRows: 0, entityMentionRows: 0 };
    },
  });
  await tick();
  storage.invalidateAllMemoriesCacheForDir();
  await tick();
  await tick();
  assert.equal(forks, 0);
  t.mock.timers.tick(6 * 60_000);
  assert.equal(forks, 1);
  await Promise.resolve();
  await tick();
  terminateScheduledProjectionRebuilds(state);
  t.mock.timers.tick(15 * 60_000);
  assert.equal(forks, 1);
  t.mock.timers.reset();
});

test("scheduled maintenance repairs a missed FTS version before the normal rebuild interval", async t => {
  const { memoryDir, orchestrator, recall } = await fixture(t);
  const { storage, config } = orchestrator;
  orchestrator.qmd.search = async () => [];
  const state = createProjectionRebuildScheduleState();
  let forks = 0;
  const tick = () => maybeRebuildMemoryProjectionScheduled({
    config, state, getStorage: () => storage,
    heapStatistics: () => ({ used_heap_size: 1, heap_size_limit: 100 }),
    forkRebuild: async () => {
      forks++;
      return rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
    },
  });
  await tick();
  assert.equal(forks, 1);
  storage.invalidateAllMemoriesCacheForDir();
  const { id } = await storage.writeMemory("fact", "Olivine deployment");
  assert.ok((await recall("Olivine")).result.sourcesUsed.includes("local_lexical"));
  await tick();
  assert.equal(forks, 1, "do not fork on every mutation");
  let now = Date.now() + 6 * 60_000;
  t.mock.method(Date, "now", () => now);
  await tick();
  assert.equal(forks, 2);
  const { result } = await recall("Olivine deployment");
  assert.ok(result.sourcesUsed.includes("local_fts5"));
  assert.deepEqual(result.memoryIds, [id]);
  storage.invalidateAllMemoriesCacheForDir();
  now += 6 * 60_000;
  await tick();
  assert.equal(forks, 2, "repeated gaps back off");
  now += 5 * 60_000;
  await tick();
  assert.equal(forks, 3);
  now += 30 * 60_000;
  await tick();
  assert.equal(forks, 3, "a current index keeps the normal interval");
});

test("an empty QMD response cannot cache a local deadline, read error or incomplete window", async t => {
  const { id, orchestrator, recall } = await fixture(t);
  orchestrator.qmd.search = async () => [];
  const storage = await orchestrator.getStorage(orchestrator.config.defaultNamespace);
  const limited = await storage.readMemoriesWindow({ maxMemories: 1 });
  assert.equal(limited.truncated, true);
  const window = t.mock.method(storage, "readMemoriesWindow");
  window.mock.mockImplementationOnce(() => new Promise<never>(() => {}));
  window.mock.mockImplementationOnce(async () => { throw new Error("local unavailable"); }, 1);
  window.mock.mockImplementationOnce(async () => ({ ...limited, memories: [] }), 2);
  for (const code of ["deadline_exceeded", "backend_error", "candidate_limit"]) {
    const { result, cache } = await recall("Citrine");
    assert.equal(cache, "miss");
    assert.equal(result.count, 0);
    assert.equal(result.retrievalFailure?.detail, `local:${code}`);
  }
  const recovered = await recall("Citrine");
  assert.equal(recovered.cache, "miss");
  assert.deepEqual(recovered.result.memoryIds, [id]);
  assert.equal(recovered.result.retrievalFailure, undefined);
  assert.equal((await recall("xylophone")).result.retrievalFailure, undefined);
  assert.equal((await recall("xylophone")).cache, "hit");
});

test("a broad FTS page cannot bury a selective tag hit while QMD stalls", async t => {
  const { memoryDir, orchestrator, recall } = await fixture(t);
  const { storage, config } = orchestrator;
  config.queryAwareIndexingEnabled = true;
  config.queryAwareIndexingMaxCandidates = 2;
  orchestrator.qmd.search = async () => new Promise<never>(() => {});
  for (let n = 0; n < 49; n++) {
    await storage.writeMemory("fact", `Barcode for unrelated item ${n}`, { tags: ["barcode"] });
  }
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const { id } = await storage.writeMemory("fact", "Moonatlas EAN 0000000000017", { tags: ["books/moonatlas", "barcode"] });
  const memories = await storage.readAllMemories();
  await indexMemoriesBatchAsync(memoryDir, memories.map(memory => ({
    path: memory.path, tags: memory.frontmatter.tags ?? [], createdAt: memory.frontmatter.created,
  })));
  const { result } = await recall("What barcode for the moonatlas?");
  assert.deepEqual(result.memoryIds, [id]);
  assert.match(result.context, /0000000000017/);
});
