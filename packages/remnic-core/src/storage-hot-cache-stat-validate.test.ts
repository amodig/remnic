/**
 * COS-825 — the hot-memories cache survives version churn by stat validation.
 *
 * The write path already patches the hot entry in place and re-keys it to the
 * version it produced, so this process's own writes never re-read the corpus.
 * What forced full re-reads was version churn the patch cannot see: peer
 * processes (other daemons, CLI runs, converge sync) append to the same
 * corpus-version sentinel, bulk mutations bump it, and every readAllMemories
 * then re-read the whole store. The read path now validates the mismatched
 * entry against its per-file stat snapshot (mtime + size + path set) and
 * promotes it instead — the disk is provably unchanged, so the promoted entry
 * is exactly what a fresh scan would return. Any real disk change fails
 * validation and forces the scan.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { clearMemoryCache, hotCacheReadStats } from "./memory-cache.js";
import { StorageManager } from "./storage.js";
import { bumpMemoryCorpusVersionForDir } from "./memory-corpus-version.js";

async function withDir(run: (memoryDir: string, storage: StorageManager) => Promise<void>) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-hot-stat-"));
  // The read counters are process-global: reset them so assertions measure
  // only this test's reads.
  clearMemoryCache();
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await run(memoryDir, storage);
  } finally {
    clearMemoryCache();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

test("lifecycle bookkeeping updates warm reads without scheduling another embedding", async () => {
  await withDir(async (_, storage) => {
    const writes: string[] = [];
    storage.onMemoryWrite = file => writes.push(file);
    await storage.writeMemory("fact", "score me", { source: "test" });
    const [memory] = await storage.readAllMemories();
    assert.ok(memory);
    assert.deepEqual(writes, [memory.path]);
    assert.ok(await storage.writeMemoryFrontmatter(memory, { heatScore: 0.75, lifecycleState: "stale" }));
    const [updated] = await storage.readAllMemories();
    assert.equal(updated?.frontmatter.heatScore, 0.75);
    assert.equal(updated?.frontmatter.lifecycleState, "stale");
    assert.deepEqual(writes, [memory.path]);
  });
});

for (const peerWrite of [false, true]) {
  test(`metadata during a cold scan: ${peerWrite ? "a peer bump forces a fresh read" : "replay just the edited row"}`, async () => {
    await withDir(async (dir, storage) => {
      await storage.writeMemory("fact", "score me", { source: "test" });
      await storage.writeMemory("fact", "keep me", { source: "test" });
      const initial = await storage.readAllMemories();
      const target = initial.find(m => m.content.includes("score me"))!;
      const other = initial.find(m => m.content.includes("keep me"))!;
      clearMemoryCache();
      const writer = new StorageManager(dir);
      // Interleave after the scan read the old bytes, before it can publish them.
      const read = storage["_readAllMemoriesFromDisk"].bind(storage);
      let once = true;
      storage["_readAllMemoriesFromDisk"] = async (...args) => {
        const rows = await read(...args);
        if (once) {
          once = false;
          assert.ok(await writer.writeMemoryFrontmatter(target, { heatScore: 0.25 }));
          if (peerWrite) {
            await writeFile(other.path, (await readFile(other.path, "utf8")).replace("keep me", "changed"));
            bumpMemoryCorpusVersionForDir(dir);
          }
          assert.ok(await writer.writeMemoryFrontmatter(target, { heatScore: 0.75 }));
        }
        return rows;
      };
      const raced = await storage.readAllMemories();
      const next = await storage.readAllMemories();
      assert.equal(next.find(m => m.path === target.path)?.frontmatter.heatScore, 0.75);
      assert.ok(next.some(m => m.content.includes(peerWrite ? "changed" : "keep me")));
      assert.equal(hotCacheReadStats.fullScans, peerWrite ? 2 : 1);
      assert.equal(hotCacheReadStats.replayedScans, peerWrite ? 0 : 1);
      if (!peerWrite) {
        assert.equal(raced.find(m => m.path === target.path)?.frontmatter.heatScore, 0.75);
        assert.strictEqual(next.find(m => m.path === other.path), raced.find(m => m.path === other.path));
      }
    });
  });
}

test("a peer process version bump promotes the unchanged entry instead of re-reading (COS-825)", async () => {
  await withDir(async (_memoryDir, storage) => {
    await storage.writeMemory("fact", "alpha stat fact", { source: "test" });
    await storage.writeMemory("fact", "bravo stat fact", { source: "test" });
    await storage.readAllMemories();
    const scansAfterFirst = hotCacheReadStats.fullScans;
    assert.equal(scansAfterFirst, 1, "first read is a full scan");

    // A peer process bump (shared sentinel append, no local file change):
    // the disk is unchanged, so stat validation must promote the entry.
    bumpMemoryCorpusVersionForDir(storage.dir);
    const memories = await storage.readAllMemories();
    assert.equal(hotCacheReadStats.fullScans, scansAfterFirst, "no full scan for an unchanged disk");
    assert.equal(hotCacheReadStats.validatedHits, 1, "the entry was validated and promoted");
    assert.equal(memories.length, 2);
  });
});

test("a write patch unvouches the written path, so peer churn still costs a full scan (COS-825)", async () => {
  await withDir(async (_memoryDir, storage) => {
    await storage.writeMemory("fact", "alpha patch fact", { source: "test" });
    await storage.readAllMemories();
    const scansAfterFirst = hotCacheReadStats.fullScans;
    await storage.writeMemory("fact", "charlie patch fact", { source: "test" });
    // Own writes patch + re-key the entry: the fast path serves without a scan.
    let memories = await storage.readAllMemories();
    assert.equal(hotCacheReadStats.fullScans, scansAfterFirst, "a patched write needs no scan");
    assert.ok(memories.some((memory) => memory.content.includes("charlie patch fact")), "patched content is fresh");
    // The patch unvouches the written path's stamp (a peer may have rewritten
    // the same path between content and stat), so the later peer bump must
    // re-read: promoting a corpus the write path cannot fully vouch would be
    // a false pass. The scan reuses the records the write did not touch.
    bumpMemoryCorpusVersionForDir(storage.dir);
    memories = await storage.readAllMemories();
    assert.equal(hotCacheReadStats.fullScans, scansAfterFirst + 1, "peer churn after a patch re-reads (fail closed)");
    assert.equal(hotCacheReadStats.validatedHits, 0);
    assert.equal(memories.length, 2);
    assert.ok(memories.some((memory) => memory.content.includes("charlie patch fact")), "the scan serves fresh content");
  });
});

test("an out-of-band delete fails stat validation and forces a full scan (COS-825)", async () => {
  await withDir(async (_memoryDir, storage) => {
    const a = await storage.writeMemory("fact", "alpha delete fact", { source: "test" });
    await storage.writeMemory("fact", "bravo delete fact", { source: "test" });
    await storage.readAllMemories();
    const scansAfterFirst = hotCacheReadStats.fullScans;

    const memoryPath = (await storage.getMemoryById(a.id))!.path;
    await unlink(memoryPath);
    bumpMemoryCorpusVersionForDir(storage.dir);
    const memories = await storage.readAllMemories();
    assert.equal(hotCacheReadStats.fullScans, scansAfterFirst + 1, "a real disk change forces the scan");
    assert.equal(hotCacheReadStats.validatedHits, 0, "no validated hit when a file vanished");
    assert.ok(!memories.some((memory) => memory.content.includes("alpha delete fact")));
  });
});

test("an out-of-band edit fails stat validation and the new content is served (COS-825)", async () => {
  await withDir(async (_memoryDir, storage) => {
    const a = await storage.writeMemory("fact", "alpha edit fact", { source: "test" });
    await storage.readAllMemories();
    const scansAfterFirst = hotCacheReadStats.fullScans;

    const memoryPath = (await storage.getMemoryById(a.id))!.path;
    // Preserve the frontmatter: edit the raw file text like an out-of-band writer.
    await writeFile(memoryPath, (await readFile(memoryPath, "utf8")).replace("alpha", "OMEGA"));
    await utimes(memoryPath, new Date(), new Date(Date.now() + 5_000));
    bumpMemoryCorpusVersionForDir(storage.dir);
    const memories = await storage.readAllMemories();
    assert.equal(hotCacheReadStats.fullScans, scansAfterFirst + 1, "the edit forces the scan");
    assert.ok(memories.some((memory) => memory.content.includes("OMEGA")), "new content is visible");
  });
});
