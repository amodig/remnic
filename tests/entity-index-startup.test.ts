import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Orchestrator, parseConfig, StorageManager } from "@remnic/core";
import { buildEntityRecallSection, warmDefaultEntityIndex } from "@remnic/core/entity-retrieval";
import {
  entityMentionFullRebuildsStarted,
  entityMentionIndexScopeKeys,
  entityMentionScopeKey,
  resolveEntityMentionIndex,
  resetEntityMentionIndexMemoryForTest,
  setPersistedMentionIndexReadObserverForTest,
} from "../packages/remnic-core/src/entity-mention-index-cache.js";
import { OrchestratorInitCoordinator } from "../packages/remnic-core/src/orchestration/orchestrator-init.js";
import { startServer } from "../packages/remnic-server/src/index.js";

async function fixture(t: TestContext) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-entity-startup-"));
  t.after(async () => {
    setPersistedMentionIndexReadObserverForTest();
    await rm(memoryDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const remnic = {
    memoryDir, workspaceDir: memoryDir, namespacesEnabled: true, defaultNamespace: "harbor", qmdEnabled: false,
    embeddingFallbackEnabled: false, localLlmEnabled: false, transcriptEnabled: false,
    hourlySummariesEnabled: false, knowledgeIndexEnabled: false, entityRetrievalEnabled: true,
  };
  const config = parseConfig(remnic);
  const storage = new StorageManager(memoryDir, config.entitySchemas);
  await storage.ensureDirectories();
  const recall = (recallNamespaces: string[], query = "Who is Cedar Lattice?") => buildEntityRecallSection({
    config, storage, recallNamespaces, namespaceStorage: async () => storage, query, transcriptEntries: [],
    recentTurns: 0, maxHints: 2, maxSupportingFacts: 4, maxRelatedEntities: 1, maxChars: 2000,
  });
  return { remnic, storage, config, recall };
}

test("daemon opens health first, waits for deferred init, then warms the actual default recall scope once", { timeout: 30_000 }, async (t) => {
  const { remnic, config, storage, recall } = await fixture(t);
  await storage.writeEntity("Cedar Lattice", "project", ["Cedar Lattice tracks harbor lights."]);
  assert.match(await recall([config.defaultNamespace]) ?? "", /Cedar Lattice/);
  resetEntityMentionIndexMemoryForTest();
  await storage.writeEntity("Amber Dock", "project", ["Amber Dock is newer."]);
  const configPath = path.join(storage.dir, "server.json");
  await writeFile(configPath, JSON.stringify({ remnic, server: { readinessOverride: true } }));
  const gate = Promise.withResolvers<void>();
  const initialize = Orchestrator.prototype.initialize;
  let deferred: Promise<void> | undefined;
  t.mock.method(Orchestrator.prototype, "initialize", async function (this: Orchestrator) {
    await initialize.call(this);
    this.deferredReady = this.deferredReady.then(() => gate.promise);
    deferred = this.deferredReady;
  });
  const scheduled = t.mock.method(OrchestratorInitCoordinator.prototype, "scheduleEntityIndexWarmup");
  const queries = t.mock.method(Orchestrator.prototype, "recall");
  let reads = 0;
  setPersistedMentionIndexReadObserverForTest(() => { reads++; });
  const server = await startServer({ configPath, authToken: "startup-test", allowEphemeralPort: true });
  try {
    const health = await fetch(`http://127.0.0.1:${server.port}/engram/v1/health`, {
      headers: { authorization: "Bearer startup-test" },
    });
    await health.text();
    assert.equal(health.status, 200);
    assert.equal(reads, 0);
    assert.equal(scheduled.mock.callCount(), 1);
    const coordinator = scheduled.mock.calls[0]?.this;
    assert.ok(coordinator instanceof OrchestratorInitCoordinator);
    gate.resolve();
    await deferred;
    await coordinator.drainStartupWarmups();
    const scope = entityMentionIndexScopeKeys().find((key) => key.startsWith("harbor\u001e") && key.includes(storage.dir));
    assert.ok(scope, "daemon built the default recall scope without a query");
    assert.equal(queries.mock.callCount(), 0);
    assert.equal(reads, 1);
    assert.match(await recall([config.defaultNamespace], "Who is Amber Dock?") ?? "", /Amber Dock/);
    assert.equal(entityMentionFullRebuildsStarted(scope), 1);
  } finally {
    gate.resolve();
    await server.stop();
  }
});

test("startup skips missing, invalid and isolated persisted indexes without scanning a corpus", async (t) => {
  const { config, storage } = await fixture(t);
  const entities = t.mock.method(storage, "readAllEntityFiles");
  const memories = t.mock.method(storage, "readAllMemories");
  const signal = new AbortController().signal;
  await warmDefaultEntityIndex(config, storage, signal);
  await writeFile(path.join(storage.dir, "state", "entity-mention-index.json"), "not JSON");
  await warmDefaultEntityIndex(config, storage, signal);
  let reads = 0;
  setPersistedMentionIndexReadObserverForTest(() => { reads++; });
  t.mock.method(storage, "hotCacheKeyId", () => "unlocked");
  await warmDefaultEntityIndex(config, storage, signal);
  assert.equal(reads, 0);
  assert.equal(entities.mock.callCount(), 0);
  assert.equal(memories.mock.callCount(), 0);
});

test("startup skips foreign scopes and seeds a matching current index without a scan", async (t) => {
  const { config, storage, recall } = await fixture(t);
  await storage.writeEntity("Cedar Lattice", "project", ["Cedar Lattice tracks harbor lights."]);
  await recall(["harbor"]);
  resetEntityMentionIndexMemoryForTest();
  const signal = new AbortController().signal;
  const scan = t.mock.method(storage, "collectActiveMemoryPaths");
  await warmDefaultEntityIndex({ ...config, defaultNamespace: "foreign" }, storage, signal);
  assert.deepEqual(entityMentionIndexScopeKeys(), []);
  await warmDefaultEntityIndex(config, storage, signal);
  assert.equal(entityMentionIndexScopeKeys().length, 1);
  assert.equal(scan.mock.callCount(), 0);
});

test("a request joining startup after an entity write reconciles that write", async (t) => {
  const { storage } = await fixture(t);
  const scopeKey = entityMentionScopeKey(["harbor"], [storage], "rev");
  let version = "1";
  const finish = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const options = {
    scopeKey, currentIdentity: () => ({ mentionEpoch: "1", entityMutation: version }),
    buildFull: async () => {
      if (version === "2") return "updated";
      started.resolve();
      return finish.promise;
    },
    rebuildEntities: async () => "updated",
  };
  const startup = resolveEntityMentionIndex({ ...options, startup: true });
  await started.promise;
  version = "2";
  const request = resolveEntityMentionIndex(options);
  finish.resolve("old");
  await startup;
  assert.equal(await request, "updated");
});

for (const startupFirst of [true, false]) {
  test(`cold startup and request share a scan despite request cancellation (startup first: ${startupFirst})`, async (t) => {
    const { storage } = await fixture(t);
    const scopeKey = entityMentionScopeKey(["harbor"], [storage], "rev");
    const started = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<string>();
    const request = new AbortController();
    const startup = new AbortController();
    const resolve = (warm: boolean) => resolveEntityMentionIndex({
      scopeKey, startup: warm, abortSignal: (warm ? startup : request).signal,
      currentIdentity: () => ({ mentionEpoch: "1", entityMutation: "1" }),
      buildFull: async (signal) => { assert.ok(signal); started.resolve(signal); return finish.promise; },
      rebuildEntities: async (index) => index,
    });
    const first = resolve(startupFirst);
    const scanSignal = await started.promise;
    const second = resolve(!startupFirst);
    request.abort();
    await assert.rejects(startupFirst ? second : first, { name: "AbortError" });
    assert.equal(scanSignal.aborted, false);
    finish.resolve("reconciled");
    assert.equal(await (startupFirst ? first : second), "reconciled");
    assert.equal(entityMentionFullRebuildsStarted(scopeKey), 1);
  });
}

test("shutdown aborts a sole startup scan; a late completion cannot replace a live request", async (t) => {
  const { storage } = await fixture(t);
  const scopeKey = entityMentionScopeKey(["harbor"], [storage], "rev");
  const controller = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<string>();
  const options = {
    scopeKey, currentIdentity: () => ({ mentionEpoch: "1", entityMutation: "1" }),
    rebuildEntities: async (previous: string) => previous,
    buildFull: async () => "fresh",
  };
  const warmup = resolveEntityMentionIndex({
    ...options, startup: true, abortSignal: controller.signal,
    buildFull: async (signal) => { assert.ok(signal); started.resolve(signal); return finish.promise; },
  });
  const scanSignal = await started.promise;
  controller.abort();
  await assert.rejects(warmup, { name: "AbortError" });
  assert.equal(scanSignal.aborted, true);
  assert.equal(await resolveEntityMentionIndex(options), "fresh");
  finish.resolve("late");
  await setImmediate();
  assert.equal(await resolveEntityMentionIndex(options), "fresh");
});
