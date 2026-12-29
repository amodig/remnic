import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parseConfig } from "../config.js";
import { bumpMemoryCorpusVersionForDir } from "../memory-corpus-version.js";
import { readConsolidatedPreferences, warmPreferenceCache } from "../orchestration/compounding-recall-sections.js";
import { isEncryptedFile, migrateMemoryDirToEncrypted } from "../secure-store/secure-fs.js";
import { StorageManager } from "../storage.js";
import { consolidatePreferences } from "./preference-consolidator.js";
import { indexedPreferences } from "./preference-index.js";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "preference-index-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const store = new StorageManager(dir);
  await store.ensureDirectories();
  return { dir, store, index: path.join(dir, ".remnic", "preferences-v1.json") };
}

test("startup seeds the exact recall key, and a cold reader validates the snapshot without reading source bodies", async t => {
  const { dir, store, index } = await fixture(t);
  await store.writeMemory("fact", "The user likes amber themes for dashboards.");
  const config = parseConfig({ memoryDir: dir });
  const reads = t.mock.method(store, "readAllMemories");
  const touch = t.mock.fn();
  store.onCatalogWrite = touch;
  await warmPreferenceCache(store, config, new AbortController().signal);
  const options = { maxPreferences: config.ircMaxPreferences, includeCorrections: config.ircIncludeCorrections, minConfidence: config.ircMinConfidence };
  const walk = t.mock.method(store, "collectActiveMemoryPaths");
  const expected = await readConsolidatedPreferences([store], options);
  assert.match(expected[0].statement, /amber/);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(touch.mock.callCount(), 0);
  assert.equal(walk.mock.callCount(), 0);
  assert.match(await readFile(index, "utf8"), /amber/);
  const cold = new StorageManager(dir);
  const bulk = t.mock.method(cold, "readAllMemories");
  const single = t.mock.method(cold, "readMemoryByPath");
  assert.deepEqual(await indexedPreferences([cold], options), expected);
  assert.equal(bulk.mock.callCount(), 0);
  assert.equal(single.mock.callCount(), 0);
  const raw = await readFile(index, "utf8");
  await writeFile(index, raw.replace("amber", "forged"));
  assert.deepEqual(await indexedPreferences([cold], options), expected);
  assert.equal(bulk.mock.callCount(), 1);
});

test("only changed files are read, including formerly irrelevant facts; deletion drops winners", async t => {
  const { store, dir } = await fixture(t);
  const first = await store.writeMemory("preference", "The user prefers charcoal backgrounds.");
  const second = await store.writeMemory("fact", "The user saw a coral display yesterday.");
  const stamp = new Date(1700000000000);
  await utimes(second.memory.path, stamp, stamp);
  assert.equal((await readConsolidatedPreferences([store], {})).length, 1);
  const bulk = t.mock.method(store, "readAllMemories");
  const single = t.mock.method(store, "readMemoryByPath");
  const body = await readFile(second.memory.path, "utf8");
  await writeFile(second.memory.path, body.replace("saw a", "likes"));
  await utimes(second.memory.path, stamp, stamp);
  bumpMemoryCorpusVersionForDir(dir);
  const changed = await readConsolidatedPreferences([store], {});
  assert.equal(changed.length, 2);
  assert.deepEqual(single.mock.calls.map(call => call.arguments[0]), [second.memory.path]);
  await rm(first.memory.path);
  bumpMemoryCorpusVersionForDir(dir);
  assert.deepEqual((await readConsolidatedPreferences([store], {})).map(p => p.sourceIds), [[second.id]]);
  assert.equal(single.mock.callCount(), 1);
  assert.equal(bulk.mock.callCount(), 0);
});

test("deduplication and option changes match full consolidation without crossing roots", async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  const text = "The user prefers cobalt blue for charts.";
  await a.store.writeMemory("fact", text, { confidence: 0.9 });
  await b.store.writeMemory("correction", text, { confidence: 0.6 });
  await b.store.writeMemory("preference", "The user prefers grapefruits for breakfast.");
  for (const stores of [[a.store, b.store], [b.store, a.store], [a.store]]) {
    const memories = (await Promise.all(stores.map(s => s.readAllMemories()))).flat();
    for (const options of [{}, { maxPreferences: 1, includeCorrections: false }, { minConfidence: 0.8 }]) {
      assert.deepEqual(await indexedPreferences(stores, options), consolidatePreferences(memories, options).preferences);
    }
  }
  assert.doesNotMatch(await readFile(a.index, "utf8"), /grapefruits/);
});

test("the index ranks full statements and fills the limit after rejected or private evidence", async t => {
  const { store } = await fixture(t);
  const common = "The user likes to review a proposed deployment with the whole engineering team before applying ";
  const first = await store.writeMemory("preference", common + "schema changes.", { confidence: 0.8 });
  const second = await store.writeMemory("preference", common + "service changes.", { confidence: 0.7 });
  await store.writeMemory("preference", "The user prefers private cards.", { confidence: 1, tags: ["support-passport-card"] });
  for (let i = 0; i < 4; i++) {
    await store.writeMemory("fact", `The user doesn't dislike answer number ${i}.`, { confidence: 0.95 });
  }
  assert.deepEqual((await indexedPreferences([store], { maxPreferences: 1 })).map(p => p.sourceIds), [[first.id]]);
  assert.deepEqual((await indexedPreferences([store], { maxPreferences: 2 })).map(p => p.sourceIds), [[first.id], [second.id]]);
});

test("secure-store migration protects preferences; locking cannot reuse an unlocked result", async t => {
  const { store, dir, index } = await fixture(t);
  const key = Buffer.alloc(32, 7);
  await store.writeMemory("preference", "The user prefers confidentialtoken.");
  await indexedPreferences([store], {});
  assert.deepEqual((await migrateMemoryDirToEncrypted(dir, key)).errors, []);
  assert.ok(isEncryptedFile(await readFile(index)));
  await store.setSecureStoreKeyAndWait(key);
  assert.equal((await readConsolidatedPreferences([store], {})).length, 1);
  assert.ok(isEncryptedFile(await readFile(index)));
  store.setSecureStoreKey(null);
  await assert.rejects(readConsolidatedPreferences([store], {}), { name: "SecureStoreLockedError" });
});
