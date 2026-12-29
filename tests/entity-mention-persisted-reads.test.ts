/**
 * remnic#3752: the persisted entity mention index (state/entity-mention-index.json)
 * must not be decoded whole on every recall or rebuild.
 *
 * On the incident host the file is 30.5 MB with characters above U+00FF, so each
 * whole-file decode is a 58.2 MiB two-byte V8 string, and each whole-array
 * JSON.stringify of its entities is another 45.4 MiB. A rebuild plus concurrent
 * recalls held five and three of those at once - the exact block sizes caught
 * in the daemon's mapping table during recall enrichment.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { parseConfig } from "@remnic/core/config";
import { buildEntityRecallSection, type BuildEntityRecallSectionOptions } from "@remnic/core/entity-retrieval";
import { entityMentionEpoch } from "../packages/remnic-core/src/entity-mention-epoch.js";
import { StorageManager } from "@remnic/core/storage";
import type { PluginConfig } from "@remnic/core/types";
import {
  dropEntityMentionIndexCache,
  persistedMentionIndexCachedFilesForTest,
  readPersistedEntityMentionIndex,
  resetEntityMentionIndexMemoryForTest,
  setPersistedMentionIndexReadObserverForTest,
  settleEntityMentionIndex,
} from "../packages/remnic-core/src/entity-mention-index-cache.js";

async function buildHarness(prefix: string) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), `${prefix}-memory-`));
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), `${prefix}-workspace-`));
  const config = parseConfig({
    openaiApiKey: "sk-test",
    memoryDir,
    workspaceDir,
    qmdEnabled: false,
    sharedContextEnabled: false,
    hourlySummariesEnabled: false,
    transcriptEnabled: true,
    nativeKnowledge: {
      enabled: false,
      includeFiles: [],
      maxChunkChars: 400,
      maxResults: 5,
      maxChars: 1600,
      stateDir: "state/native-knowledge",
      obsidianVaults: [],
    },
  });
  const storage = new StorageManager(memoryDir, config.entitySchemas);
  await storage.ensureDirectories();
  return { memoryDir, workspaceDir, config, storage };
}

async function recall(
  config: PluginConfig,
  storage: StorageManager,
  query: string,
  scope?: Partial<Pick<BuildEntityRecallSectionOptions,
    "recallNamespaces" | "namespaceStorage" | "abortSignal" | "maxHints" | "originAuthorityEnabled" | "untrustedOrigins">>,
) {
  return buildEntityRecallSection({
    config,
    storage,
    query,
    recentTurns: 6,
    maxHints: 2,
    maxSupportingFacts: 6,
    maxRelatedEntities: 3,
    maxChars: 2400,
    transcriptEntries: [],
    ...scope,
  });
}

async function removeHarness(memoryDir: string, workspaceDir: string) {
  setPersistedMentionIndexReadObserverForTest(undefined);
  await settleEntityMentionIndex().catch(() => undefined);
  await Promise.all([
    rm(memoryDir, { recursive: true, force: true, maxRetries: 5 }),
    rm(workspaceDir, { recursive: true, force: true, maxRetries: 5 }),
  ]);
}

function countPersistedReads(memoryDir: string) {
  const target = path.join(path.resolve(memoryDir), "state", "entity-mention-index.json");
  let reads = 0;
  setPersistedMentionIndexReadObserverForTest((file) => {
    if (path.resolve(file) === target) reads += 1;
  });
  return { reads: () => reads };
}

async function seed(storage: StorageManager): Promise<void> {
  const canonical = await storage.writeEntity("Cedar Lattice", "project", [
    "Cedar Lattice tracks harbor lights.",
  ]);
  // A character above U+00FF, like the incident file, so V8 decodes it two-byte.
  await storage.writeMemory("fact", "Cedar Lattice tracks harbor lights from the pier \u2013 nightly.", {
    entityRef: canonical,
  });
}

const QUERY = "what is the latest on cedar lattice harbor lights";

test("repeat and concurrent recalls read the persisted mention index at most once (#3752)", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-3752-reads");
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();
    const counter = countPersistedReads(memoryDir);

    await Promise.all(Array.from({ length: 5 }, () => recall(config, storage, QUERY)));
    for (let i = 0; i < 3; i += 1) await recall(config, storage, QUERY);

    assert.ok(
      counter.reads() <= 1,
      `unchanged store: expected at most one whole-file read, saw ${counter.reads()}`,
    );
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("an unchanged rebuild neither re-reads nor rewrites the persisted mention index (#3752)", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-3752-rebuild");
  const file = path.join(memoryDir, "state", "entity-mention-index.json");
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();
    await recall(config, storage, QUERY);
    const before = await stat(file);
    const counter = countPersistedReads(memoryDir);

    // A memory that names no entity moves the mention epoch, so the next
    // recall schedules a rebuild whose entities come out unchanged.
    await storage.writeMemory("fact", "The tide tables arrive every Tuesday.", {});
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();

    const after = await stat(file);
    assert.equal(counter.reads(), 0, `unchanged rebuild read the persisted index ${counter.reads()} time(s)`);
    assert.equal(after.mtimeMs, before.mtimeMs, "unchanged rebuild rewrote the persisted index");
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("the persisted mention index stays JSON.stringify(index, null, 2) plus a newline (#3752)", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-3752-format");
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();
    const raw = await readFile(path.join(memoryDir, "state", "entity-mention-index.json"), "utf-8");
    const parsed: { entities?: unknown[] } = JSON.parse(raw);
    assert.ok((parsed.entities?.length ?? 0) > 0, "fixture should persist at least one entity");
    assert.equal(raw, JSON.stringify(parsed, null, 2) + "\n");
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("an index invalidated during its load does not short-circuit the recall (#3752 review)", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-3752-recheck");
  const originalReadAllEntityFiles = storage.readAllEntityFiles.bind(storage);
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();
    let invalidated = false;
    setPersistedMentionIndexReadObserverForTest(() => {
      if (invalidated) return;
      invalidated = true;
      dropEntityMentionIndexCache();
    });
    let entityScans = 0;
    storage.readAllEntityFiles = async (...args) => {
      entityScans += 1;
      return originalReadAllEntityFiles(...args);
    };

    // Move the mention epoch so no warm slot can serve the absence check and
    // the recall takes the persisted-load path under test (#3529).
    await storage.writeMemory("fact", "The tide tables arrive every Tuesday.", {});

    // Names no entity, so a usable persisted index would answer "absent" without a scan.
    await recall(config, storage, "what should I pack for the weekend");

    assert.equal(invalidated, true, "the persisted index load should have started");
    assert.ok(entityScans > 0, "an index invalidated mid-load was used for the negative shortcut");
  } finally {
    storage.readAllEntityFiles = originalReadAllEntityFiles;
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("cached persisted indexes stay bounded across many storage roots (#3752 review)", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "remnic-3752-bound-"));
  const parse = (raw: string): { root: number } | null => JSON.parse(raw);
  const summarize = () => ({ digest: "d", key: "k" });
  try {
    const roots: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const root = path.join(base, `root-${i}`);
      await mkdir(path.join(root, "state"), { recursive: true });
      await writeFile(path.join(root, "state", "entity-mention-index.json"), JSON.stringify({ root: i }));
      roots.push(root);
    }
    for (const root of roots) await readPersistedEntityMentionIndex(root, parse, summarize);
    assert.ok(
      persistedMentionIndexCachedFilesForTest().length < roots.length,
      `every root stayed resident: ${persistedMentionIndexCachedFilesForTest().length}`,
    );

    const counter = countPersistedReads(roots[0]!);
    const again = await readPersistedEntityMentionIndex(roots[0]!, parse, summarize);
    assert.equal(again?.index.root, 0);
    assert.equal(counter.reads(), 1, "the oldest root should have been evicted and re-read");
  } finally {
    setPersistedMentionIndexReadObserverForTest(undefined);
    dropEntityMentionIndexCache();
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a daemon restart serves a fresh persisted mention index without a corpus rescan", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-restart-serve");
  try {
    await seed(storage);
    const warm = await recall(config, storage, QUERY);
    assert.ok(warm !== null, "fixture recall should surface the seeded entity");
    await settleEntityMentionIndex();

    // A process restart clears every in-memory slot and parsed-file entry but
    // leaves the persisted index and the version sentinel logs on disk. With
    // no writes since the publish, the persisted index is still current, so
    // the first recall of the new process must not pay a full corpus scan.
    resetEntityMentionIndexMemoryForTest();
    const restartedStorage = new StorageManager(memoryDir, config.entitySchemas);

    let entityScans = 0;
    let memoryScans = 0;
    const originalReadAllEntityFiles = restartedStorage.readAllEntityFiles.bind(restartedStorage);
    const originalReadAllMemories = restartedStorage.readAllMemories.bind(restartedStorage);
    restartedStorage.readAllEntityFiles = async (...args) => {
      entityScans += 1;
      return originalReadAllEntityFiles(...args);
    };
    restartedStorage.readAllMemories = async (...args) => {
      memoryScans += 1;
      return originalReadAllMemories(...args);
    };

    const cold = await recall(config, restartedStorage, QUERY);
    assert.equal(cold, warm, "the persisted index should produce the same section as the in-memory build");
    assert.equal(entityScans, 0, "first recall after a restart re-scanned every entity file");
    assert.equal(memoryScans, 0, "first recall after a restart re-scanned the memory corpus");
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("a cold single-namespace resolver serves explicit and negative queries without either bulk read", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-restart-scoped");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  config.namespacesEnabled = true;
  await seed(storage);
  const recallNamespaces = [config.defaultNamespace];
  const query = "Who is Cedar Lattice?";
  const expected = await recall(config, storage, query, { recallNamespaces, namespaceStorage: async () => storage });
  assert.match(expected ?? "", /pier/);

  const reader = new StorageManager(memoryDir, config.entitySchemas);
  const entities = t.mock.method(reader, "readAllEntityFiles");
  const memories = t.mock.method(reader, "readAllMemories");
  const scope = { recallNamespaces, namespaceStorage: async () => reader };
  for (const prompt of [query, "Cedar Lattice harbor lights", "unrelated weekend plans"]) {
    resetEntityMentionIndexMemoryForTest();
    const reads = countPersistedReads(memoryDir);
    const result = await recall(config, reader, prompt, scope);
    if (prompt.startsWith("unrelated")) assert.equal(result, null);
    else assert.match(result ?? "", /pier/);
    assert.equal(await recall(config, reader, query, scope), expected);
    await settleEntityMentionIndex();
    assert.equal(entities.mock.callCount(), 0);
    assert.equal(memories.mock.callCount(), 0);
    assert.equal(reads.reads(), 1);
  }
});

test("missing namespace resolution cannot serve the profile or replace its persisted index", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-restart-missing");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  config.namespacesEnabled = true;
  await seed(storage);
  const recallNamespaces = [config.defaultNamespace];
  const query = "Who is Cedar Lattice?";
  assert.ok(await recall(config, storage, query, { recallNamespaces, namespaceStorage: async () => storage }));
  resetEntityMentionIndexMemoryForTest();
  const entities = t.mock.method(storage, "readAllEntityFiles");
  const missing = async () => { throw new Error("unresolved"); };
  assert.equal(await recall(config, storage, query, { recallNamespaces, namespaceStorage: missing }), null);
  assert.equal(await recall(config, storage, query, { recallNamespaces }), null);
  assert.equal(entities.mock.callCount(), 0);
});

test("cancelling a cold scoped read does not start a fallback scan", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-scoped-cancel");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  config.namespacesEnabled = true;
  await seed(storage);
  const scope = { recallNamespaces: [config.defaultNamespace], namespaceStorage: async () => storage };
  await recall(config, storage, QUERY, scope);
  resetEntityMentionIndexMemoryForTest();
  const entities = t.mock.method(storage, "readAllEntityFiles");
  const memories = t.mock.method(storage, "readAllMemories");
  const controller = new AbortController();
  setPersistedMentionIndexReadObserverForTest(() => controller.abort());
  await assert.rejects(recall(config, storage, "Who is Cedar Lattice?", {
    ...scope, abortSignal: controller.signal,
  }), { name: "AbortError" });
  assert.equal(entities.mock.callCount(), 0);
  assert.equal(memories.mock.callCount(), 0);
});

test("cold scoped recall rejects changed namespace, aliases, key fingerprint and epoch, even for negatives", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-scoped-drift");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  config.namespacesEnabled = true;
  await seed(storage);
  const scope = { recallNamespaces: [config.defaultNamespace], namespaceStorage: async () => storage };
  await recall(config, storage, QUERY, scope);
  const entities = t.mock.method(storage, "readAllEntityFiles");
  const memories = t.mock.method(storage, "readAllMemories");
  const checkMiss = async (reason: string) => {
    resetEntityMentionIndexMemoryForTest();
    entities.mock.resetCalls();
    memories.mock.resetCalls();
    assert.equal(await recall(config, storage, "unrelated weekend plans", scope), null);
    assert.equal(entities.mock.callCount(), 1, reason);
    assert.equal(memories.mock.callCount(), 1, reason);
  };
  scope.recallNamespaces = ["other"];
  await checkMiss("namespace");
  await mkdir(path.join(memoryDir, "config"), { recursive: true });
  await writeFile(path.join(memoryDir, "config", "aliases.json"), JSON.stringify({ beacon: "project-lighthouse" }));
  await storage.loadAliases();
  await checkMiss("aliases");
  t.mock.method(storage, "secureStoreKeyFingerprint", () => "secure-store:sha256:rotated");
  await checkMiss("key");
  await storage.writeMemory("fact", "Tide tables arrive every Tuesday.", {});
  await appendFile(path.join(memoryDir, "state", ".entity-mention-epoch.log"), "xabc");
  await checkMiss("truncated path record");
});

test("a mixed scope cannot overwrite a single-store index, including when both names resolve to one root", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-scoped-mixed");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  config.namespacesEnabled = true;
  await seed(storage);
  const shared = new StorageManager(path.join(memoryDir, "namespaces", "shared"), config.entitySchemas);
  await shared.ensureDirectories();
  await shared.writeEntity("Cedar Lattice", "project", ["Shared marker."]);
  const home = config.defaultNamespace;
  const query = "Who is Cedar Lattice?";
  await recall(config, storage, query, { recallNamespaces: [home], namespaceStorage: async () => storage });
  const file = path.join(memoryDir, "state", "entity-mention-index.json");
  const before = await Promise.all([readFile(file), readFile(`${file}.meta`)]);
  const recallNamespaces = [home, config.sharedNamespace];
  for (const second of [shared, storage]) {
    resetEntityMentionIndexMemoryForTest();
    const result = await recall(config, storage, query, {
      recallNamespaces,
      namespaceStorage: async (name) => name === home ? storage : second,
    });
    assert.match(result ?? "", second === shared ? /Shared marker/ : /harbor lights/);
    assert.deepEqual(await Promise.all([readFile(file), readFile(`${file}.meta`)]), before);
  }
});

test("an untracked edit without verified file stamps still rebuilds from the corpus", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-restart-stale");
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();

    // A write after the publish moves the mention epoch, so the persisted
    // index no longer matches live identity at the next process start.
    entityMentionEpoch.bump(memoryDir);
    await rm(path.join(memoryDir, "state", "entity-mention-index.json.inputs"));
    resetEntityMentionIndexMemoryForTest();
    const restartedStorage = new StorageManager(memoryDir, config.entitySchemas);

    let entityScans = 0;
    const originalReadAllEntityFiles = restartedStorage.readAllEntityFiles.bind(restartedStorage);
    restartedStorage.readAllEntityFiles = async (...args) => {
      entityScans += 1;
      return originalReadAllEntityFiles(...args);
    };

    const cold = await recall(config, restartedStorage, QUERY);
    assert.ok(cold !== null, "a rebuilt index should still surface the seeded entity");
    assert.ok(entityScans > 0, "a stale persisted index must not be served as current");
  } finally {
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("a carried-snippet rebuild never stamps a cold-servable sidecar", async () => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-restart-carried");
  let releaseMemories: () => void = () => {};
  try {
    await seed(storage);
    await recall(config, storage, QUERY);
    await settleEntityMentionIndex();

    // Memory corpus drifts, then an entity write bumps the mutation version:
    // the next warm recall takes the entity-only rebuild path and carries the
    // previous index's snippets rather than rescanning the corpus, so the
    // index it publishes cannot claim the post-write mention identity.
    // Missing dependencies force the carried path instead of stamp-based replay.
    await rm(path.join(memoryDir, "state", "entity-mention-index.json.inputs"));
    entityMentionEpoch.bump(memoryDir);
    await storage.writeEntity("Fern Relay", "project", ["Fern Relay watches the fog line."]);

    // Hold the corpus reads the armed follow-up full rebuild needs, so the
    // disk state the carried rebuild published is what a restart would serve.
    const originalReadAllMemories = storage.readAllMemories.bind(storage);
    const gate = new Promise<void>((resolve) => {
      releaseMemories = resolve;
    });
    storage.readAllMemories = (...args: Parameters<typeof originalReadAllMemories>) =>
      gate.then(() => originalReadAllMemories(...args));

    await recall(config, storage, QUERY);

    resetEntityMentionIndexMemoryForTest();
    releaseMemories();
    const restartedStorage = new StorageManager(memoryDir, config.entitySchemas);

    let entityScans = 0;
    const originalReadAllEntityFiles = restartedStorage.readAllEntityFiles.bind(restartedStorage);
    restartedStorage.readAllEntityFiles = async (...args) => {
      entityScans += 1;
      return originalReadAllEntityFiles(...args);
    };

    const cold = await recall(config, restartedStorage, QUERY);
    assert.ok(cold !== null, "a rebuilt index should still surface the seeded entity");
    assert.ok(
      entityScans > 0,
      "a carried build's index must not be served to a cold process claiming the current identity",
    );
  } finally {
    releaseMemories();
    await removeHarness(memoryDir, workspaceDir);
  }
});

test("cold scoped replay tracks both ends of a moved link, peer edits and removal without a bulk read", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  config.namespacesEnabled = true;
  const peer = new StorageManager(memoryDir, config.entitySchemas);
  const scope = { recallNamespaces: [config.defaultNamespace], namespaceStorage: async () => storage };
  const cedar = await peer.writeEntity("Cedar Lattice", "project", ["Cedar Lattice watches the pier."]);
  const fern = await peer.writeEntity("Fern Relay", "project", ["Fern Relay watches the fog line."]);
  const tide = await peer.writeEntity("Tide Tables", "project", ["Tide Tables track ebb tides."]);
  const other = await peer.writeMemory("fact", "Unrelated tidal marker.", { entityRef: tide });
  const linked = await peer.writeMemory("fact", "The brass lantern is lit.", { entityRef: cedar });
  assert.match(await recall(config, storage, QUERY, scope) ?? "", /brass lantern/);
  const entityScans = t.mock.method(storage, "readAllEntityFiles");
  const memoryScans = t.mock.method(storage, "readAllMemories");
  const reads = t.mock.method(storage, "readMemoryByPath");
  const pages = t.mock.method(storage, "readMentionEntity");
  const restart = async (q: string) => {
    resetEntityMentionIndexMemoryForTest();
    return (await recall(config, storage, q, scope)) ?? "";
  };
  await peer.writeMemoryFrontmatter(linked.memory, { entityRef: fern });
  await peer.addEntityRelationship(fern, { target: "North Pier", label: "supports" });
  const moved = await restart("Who is Fern Relay?");
  assert.match(moved, /brass lantern/);
  assert.match(moved, /North Pier/);
  assert.doesNotMatch(await restart(QUERY), /brass lantern/);
  assert.equal(pages.mock.callCount(), 1);
  assert.equal(reads.mock.callCount(), 1, "unchanged restart re-read a memory");
  assert.ok(await peer.updateMemory(linked.id, "The silver lantern is lit."));
  const edited = await restart("Who is Fern Relay?");
  assert.match(edited, /silver lantern/);
  assert.doesNotMatch(edited, /brass lantern/);
  assert.ok(await peer.invalidateMemory(linked.id));
  const removed = await restart("Who is Fern Relay?");
  assert.doesNotMatch(removed, /silver lantern/);
  assert.equal(entityScans.mock.callCount(), 0);
  assert.equal(memoryScans.mock.callCount(), 0);
  assert.ok(reads.mock.calls.every(c => c.arguments[0] !== other.memory.path));
  dropEntityMentionIndexCache();
  assert.equal(await recall(config, storage, "Who is Fern Relay?", scope), removed);
});

test("cancelled replay never publishes; corrupt dependencies rebuild instead of trusting a stale negative", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-replay-fallback");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  await seed(storage);
  await recall(config, storage, QUERY);
  const file = path.join(memoryDir, "state", "entity-mention-index.json");
  const before = await readFile(`${file}.meta`, "utf8");
  const peer = new StorageManager(memoryDir, config.entitySchemas);
  const linked = await peer.writeMemory("fact", "The west light glows purple.", { entityRef: "project-fern-relay" });
  await peer.writeEntity("Fern Relay", "project", ["Fern Relay lights the west channel."]);
  resetEntityMentionIndexMemoryForTest();
  const controller = new AbortController();
  const read = storage.readMemoryByPath.bind(storage);
  const lookup = t.mock.method(storage, "readMemoryByPath", async (name: string) => {
    controller.abort();
    return read(name);
  });
  const question = "Who is Fern Relay?";
  await assert.rejects(recall(config, storage, question, { abortSignal: controller.signal }), { name: "AbortError" });
  lookup.mock.restore();
  assert.equal(await readFile(`${file}.meta`, "utf8"), before);
  await writeFile(`${file}.inputs`, '{"files":[],"links":[]}');
  const scans = t.mock.method(storage, "readAllMemories");
  assert.match((await recall(config, storage, question)) ?? "", /glows purple/);
  assert.equal(scans.mock.callCount(), 1);
  assert.ok(await peer.archiveMemory(linked.memory));
  resetEntityMentionIndexMemoryForTest();
  assert.doesNotMatch((await recall(config, storage, question)) ?? "", /glows purple/);
  assert.equal(scans.mock.callCount(), 1, "archiving a tracked source should only refresh its entity");
});

test("tracked writes do not hide direct memory edits, additions or removals across restarts", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-external");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  const entityRef = await storage.writeEntity("Cedar Lattice", "project", ["Cedar Lattice watches the pier."]);
  const { memory } = await storage.writeMemory("fact", "The west light glows purple.", { entityRef });
  await recall(config, storage, QUERY);
  const bulk = t.mock.method(storage, "readAllMemories");
  entityMentionEpoch.bump(memoryDir);
  const text = await readFile(memory.path, "utf8");
  await writeFile(memory.path, text.replace("purple", "yellow"));
  const extra = path.join(path.dirname(memory.path), "extra.md");
  await writeFile(extra, text.replace(memory.frontmatter.id, "extra").replace("purple", "silver"));
  await storage.writeMemory("fact", "Unrelated tidal marker.", {});
  entityMentionEpoch.bump(memoryDir);
  resetEntityMentionIndexMemoryForTest();
  const edited = await recall(config, storage, QUERY) ?? "";
  assert.match(edited, /yellow/);
  assert.match(edited, /silver/);
  assert.doesNotMatch(edited, /purple/);
  await rm(memory.path);
  entityMentionEpoch.bump(memoryDir);
  resetEntityMentionIndexMemoryForTest();
  assert.doesNotMatch(await recall(config, storage, QUERY) ?? "", /yellow/);
  assert.equal(bulk.mock.callCount(), 0, "verified stamps should reconcile pathless and mixed invalidations");
});

test("duplicate memory snippets with conflicting origins remain fenced on replay", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-origin");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  const entityRef = await storage.writeEntity("Cedar Lattice", "project", ["Cedar Lattice watches the pier."]);
  const content = "The west light glows purple.";
  const untrusted = await storage.writeMemory("preference", content, { entityRef, origin: "tool_output" });
  await recall(config, storage, QUERY);
  await storage.writeMemory("fact", content, { entityRef, origin: "assistant" });
  resetEntityMentionIndexMemoryForTest();
  const section = await recall(config, storage, QUERY, { originAuthorityEnabled: true, untrustedOrigins: ["tool_output", "unknown"] });
  assert.match(section ?? "", /> The west light glows purple/);
  await rm(untrusted.memory.path);
  entityMentionEpoch.bump(memoryDir);
  resetEntityMentionIndexMemoryForTest();
  const restored = await recall(config, storage, QUERY, { originAuthorityEnabled: true, untrustedOrigins: ["tool_output", "unknown"] });
  assert.match(restored ?? "", /The west light glows purple/);
  assert.doesNotMatch(restored ?? "", /> The west light glows purple/);
});

test("replay does not keep a duplicate snippet's higher confidence after its source is removed", async t => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-confidence");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  const entityRef = await storage.writeEntity("Cedar Lattice", "project", ["Cedar Lattice watches the pier."]);
  const content = "The west light glows purple.";
  await storage.writeMemory("preference", content, { entityRef, confidence: 0.1 });
  const reliable = await storage.writeMemory("fact", content, { entityRef, confidence: 0.9 });
  const gated = { ...config, recallConfidenceGateEnabled: true };
  assert.match(await recall(gated, storage, QUERY) ?? "", /The west light glows purple/);

  await rm(reliable.memory.path);
  entityMentionEpoch.bump(memoryDir);
  resetEntityMentionIndexMemoryForTest();
  const section = await recall(gated, storage, QUERY);
  assert.match(section ?? "", /not reliable enough/);
  assert.doesNotMatch(section ?? "", /The west light glows purple/);
});

test("a broken category does not block recall from a healthy category during replay", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-category");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  const entityRef = await storage.writeEntity("Cedar Lattice", "project", ["Cedar Lattice watches the pier."]);
  await recall(config, storage, QUERY);
  await storage.writeMemory("preference", "The west light glows purple.", { entityRef });
  const facts = path.join(memoryDir, "facts");
  await rm(facts, { recursive: true, force: true });
  await writeFile(facts, "not a directory");
  resetEntityMentionIndexMemoryForTest();
  assert.match(await recall(config, storage, QUERY) ?? "", /glows purple/);
});

test("editing one of two same-named entities preserves the tie-break", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-order");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  const person = await storage.writeEntity("Cedar Lattice", "person", ["Person by the pier."]);
  await storage.writeEntity("Cedar Lattice", "project", ["Project by the pier."]);
  const query = "Who is Cedar Lattice?";
  assert.match(await recall(config, storage, query, { maxHints: 1 }) ?? "", /\(person\)/);
  await storage.addEntityRelationship(person, { target: "North Pier", label: "supports" });
  resetEntityMentionIndexMemoryForTest();
  assert.match(await recall(config, storage, query, { maxHints: 1 }) ?? "", /\(person\)/);
});

test("targeted entity read failures fall back except for cancellation and resource exhaustion", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-race");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  await seed(storage);
  await recall(config, storage, QUERY);
  await storage.writeEntity("Fern Relay", "project", ["Fern Relay watches the fog line."]);
  const bulk = t.mock.method(storage, "readAllEntityFiles");
  const read = t.mock.method(storage, "readMentionEntity");
  for (const error of [new DOMException("cancelled", "AbortError"), Object.assign(new Error("too many files"), { code: "EMFILE" })]) {
    resetEntityMentionIndexMemoryForTest();
    read.mock.mockImplementationOnce(async () => { throw error; });
    await assert.rejects(recall(config, storage, QUERY), error);
  }
  assert.equal(bulk.mock.callCount(), 0);
  resetEntityMentionIndexMemoryForTest();
  read.mock.mockImplementationOnce(async () => { throw Object.assign(new Error("renamed"), { code: "ENOENT" }); });
  assert.match(await recall(config, storage, QUERY) ?? "", /harbor lights/);
  assert.equal(bulk.mock.callCount(), 1);
});

test("a partial scan cannot certify an unread memory as unchanged on replay", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-partial");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  await seed(storage);
  const reads = t.mock.method(storage, "readAllMemories");
  reads.mock.mockImplementationOnce(async () => []);
  assert.doesNotMatch(await recall(config, storage, QUERY) ?? "", /nightly/);
  await storage.writeMemory("fact", "An unrelated update.", {});
  resetEntityMentionIndexMemoryForTest();
  assert.match(await recall(config, storage, QUERY) ?? "", /nightly/);
});

test("colliding entity files keep targeted replay and agree with a full scan after winner changes", async (t) => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-collision");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  await seed(storage);
  const cedar = "project-cedar-lattice";
  const fern = await storage.writeEntity("Fern Relay", "project", ["Fern Relay runs the west beacon."]);
  const tide = await storage.writeEntity("Tide Tables", "project", ["Tide Tables track ebb tides."]);
  const unrelated = await storage.writeMemory("fact", "Unrelated tidal marker.", { entityRef: tide });
  const original = path.join(memoryDir, "entities", `${cedar}.md`);
  const duplicate = path.join(memoryDir, "entities", "project-legacy-beacon.md");
  const content = await readFile(original, "utf8");
  await writeFile(duplicate, content.replaceAll("harbor lights", "signal flags"));
  const file = path.join(memoryDir, "state", "entity-mention-index.json");
  const restart = async (q = QUERY) => {
    resetEntityMentionIndexMemoryForTest();
    return (await recall(config, storage, q)) ?? "";
  };
  const initial = await restart();
  assert.match(initial, /nightly/);
  const subset = t.mock.method(storage, "readMentionContributors");
  const bulk = t.mock.method(storage, "readAllMemories");
  const pages = t.mock.method(storage, "readAllEntityFiles");
  const reads = t.mock.method(storage, "readMemoryByPath");
  const linked = await storage.writeMemory("fact", "The bronze bell sounds.", { entityRef: cedar });
  await storage.addEntityRelationship(fern, { target: "North Pier", label: "supports" });
  assert.match(await restart("Who is Fern Relay?"), /North Pier/);
  assert.match(await restart(), /bronze bell/);
  assert.equal(bulk.mock.callCount(), 0);
  assert.equal(pages.mock.callCount(), 0);
  assert.deepEqual(subset.mock.calls[0]?.arguments[0], new Set([cedar, "project-legacy-beacon", fern]));
  assert.ok(JSON.parse(await readFile(`${file}.meta`, "utf8")).inputsDigest);
  assert.doesNotMatch(await readFile(`${file}.inputs`, "utf8"), /legacy-beacon/);

  // Remove whichever contributor the store chose, not a hard-coded filename order.
  const legacyWon = initial.includes("signal flags");
  await storage.writeMemoryFrontmatter(linked.memory, { entityRef: fern });
  await rm(legacyWon ? duplicate : original);
  const after = await restart();
  assert.match(after, legacyWon ? /harbor lights/ : /signal flags/);
  assert.match(after, /nightly/);
  assert.doesNotMatch(after, /bronze bell/);
  assert.match(await restart("Who is Fern Relay?"), /bronze bell/);
  assert.equal(bulk.mock.callCount(), 0);
  assert.ok(reads.mock.calls.every(c => c.arguments[0] !== unrelated.memory.path));
  const replayed = JSON.parse(await readFile(file, "utf8")).entities;
  bulk.mock.restore();
  dropEntityMentionIndexCache();
  assert.equal(await recall(config, storage, QUERY), after);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).entities, replayed);
});

test("a new collision includes the unchanged direct contributor without poisoning the full entity cache", async t => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-new-collision");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  await seed(storage);
  const fern = await storage.writeEntity("Fern Relay", "project", ["Fern Relay runs the west beacon."]);
  const first = await recall(config, storage, QUERY);
  assert.match(first ?? "", /nightly/);
  const file = path.join(memoryDir, "entities", "project-cedar-lattice.md");
  const copy = path.join(memoryDir, "entities", "zzz-legacy.md");
  const subset = t.mock.method(storage, "readMentionContributors");
  const bulk = t.mock.method(storage, "readAllMemories");
  await storage.writeMemory("fact", "The bronze bell sounds.", { entityRef: fern });
  await writeFile(copy, (await readFile(file, "utf8")).replaceAll("harbor lights", "signal flags"));
  resetEntityMentionIndexMemoryForTest();
  const result = await recall(config, storage, QUERY);
  assert.equal(bulk.mock.callCount(), 0);
  assert.deepEqual(subset.mock.calls.at(-1)?.arguments[0], new Set(["project-cedar-lattice", "zzz-legacy"]));
  assert.equal((await storage.readAllEntityFiles()).length, 3);
  const index = path.join(memoryDir, "state", "entity-mention-index.json");
  const replayed = JSON.parse(await readFile(index, "utf8")).entities;
  dropEntityMentionIndexCache();
  assert.equal(await recall(config, storage, QUERY), result);
  assert.deepEqual(JSON.parse(await readFile(index, "utf8")).entities, replayed);
});

test("cold replay reuses unchanged contributor slots in scan order across edits and removals", async t => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-slots");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  const entityRef = await storage.writeEntity("Cedar Lattice", "project", ["Cedar Lattice watches the pier."]);
  const peer = new StorageManager(memoryDir, config.entitySchemas);
  const first = await peer.writeMemory("fact", "The bronze beacon glows.", { entityRef });
  for (let i = 0; i < 12; i++) {
    await peer.writeMemory("fact", `Confidential signal ${i}.`, { entityRef, origin: "tool_output" });
  }
  await recall(config, storage, QUERY);
  const file = path.join(memoryDir, "state", "entity-mention-index.json");
  assert.doesNotMatch(await readFile(`${file}.inputs`, "utf8"), /Confidential|tool_output|beacon/);
  const reads = t.mock.method(storage, "readMemoryByPath");
  const bulk = t.mock.method(storage, "readAllMemories");
  const restart = async () => {
    resetEntityMentionIndexMemoryForTest();
    await recall(config, storage, QUERY);
    return JSON.parse(await readFile(file, "utf8")).entities;
  };
  await peer.updateMemory(first.id, "The silver beacon glows.");
  assert.match(JSON.stringify(await restart()), /silver beacon/);
  assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), [first.memory.path]);
  await rm(first.memory.path);
  entityMentionEpoch.bump(memoryDir);
  await restart();
  await peer.addEntityRelationship(entityRef, { target: "North Pier", label: "supports" });
  const replayed = await restart();
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(bulk.mock.callCount(), 0);
  bulk.mock.restore();
  dropEntityMentionIndexCache();
  await recall(config, storage, QUERY);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).entities, replayed);
});

test("legacy replay inputs populate positions without a bulk rebuild", async t => {
  const { memoryDir, workspaceDir, config, storage } = await buildHarness("remnic-delta-legacy");
  t.after(() => removeHarness(memoryDir, workspaceDir));
  await seed(storage);
  await recall(config, storage, QUERY);
  const file = path.join(memoryDir, "state", "entity-mention-index.json");
  const meta = JSON.parse(await readFile(`${file}.meta`, "utf8"));
  const { files, links, stamps } = JSON.parse(await readFile(`${file}.inputs`, "utf8"));
  const legacy = JSON.stringify({ files, links, stamps });
  meta.inputsDigest = createHash("sha256").update(legacy).digest("hex");
  await writeFile(`${file}.inputs`, legacy);
  await writeFile(`${file}.meta`, JSON.stringify(meta));
  const reads = t.mock.method(storage, "readMemoryByPath");
  const scans = t.mock.method(storage, "readAllMemories");
  for (const target of ["North Pier", "South Pier"]) {
    await storage.addEntityRelationship("project-cedar-lattice", { target, label: "supports" });
    resetEntityMentionIndexMemoryForTest();
    assert.match(await recall(config, storage, QUERY) ?? "", /nightly/);
    assert.equal(scans.mock.callCount(), 0);
    assert.equal(reads.mock.callCount(), 1);
  }
});
