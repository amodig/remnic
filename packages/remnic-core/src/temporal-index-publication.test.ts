import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  indexMemoryAsync, queryByDateRangeAsync, queryByTagsAsync, readIndexSnapshotAsync,
} from "./temporal-index.js";

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(join(tmpdir(), "remnic-index-publish-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const write = (name: string) => indexMemoryAsync(dir, name, "2026-03-09", ["shared"]);
  const read = () => readIndexSnapshotAsync(dir, () => Promise.all([
    queryByDateRangeAsync(dir, "2026-03-09", "2026-03-10"), queryByTagsAsync(dir, ["shared"]),
  ]));
  await write("old");
  assert.deepEqual(await read(), [new Set(["old"]), new Set(["old"])]);
  return { dir, read, write };
}

test("recall reads the prior pair while the writer waits on a file lock", async t => {
  const { dir, read, write } = await fixture(t);
  const lock = join(dir, "state/index_tags.json.lock.d");
  await fs.mkdir(lock);
  const attempted = Promise.withResolvers<void>();
  const mkdir = fs.mkdir;
  t.mock.method(fs, "mkdir", (...args: Parameters<typeof mkdir>) => {
    if (args[0] === lock) attempted.resolve();
    return mkdir(...args);
  });
  const pending = write("new");
  try {
    await attempted.promise;
    const result = await Promise.race([read(), delay(1000, null, { ref: false })]);
    assert.deepEqual(result, [new Set(["old"]), new Set(["old"])]);
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
    await pending;
  }
  assert.deepEqual(await read(), [new Set(["old", "new"]), new Set(["old", "new"])]);
});

test("a failed tag rename restores the old pair and never publishes partial state", async t => {
  const { dir, read, write } = await fixture(t);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    if (args[1] === join(dir, "state/index_tags.json")) throw new Error("injected tag failure");
    return rename(...args);
  });
  await write("rejected");
  assert.deepEqual(await read(), [new Set(["old"]), new Set(["old"])]);
  assert.deepEqual((await fs.readdir(join(dir, "state"))).sort(), ["index_tags.json", "index_time.json"]);
});

test("an async edit never serializes the full index on the caller thread", async t => {
  const { read, write } = await fixture(t);
  const encode = JSON.stringify;
  let encoded = 0;
  t.mock.method(JSON, "stringify", (...args: Parameters<typeof encode>) => {
    if (args[0]?.events || args[0]?.tags?.shared) encoded++;
    return encode(...args);
  });
  await write("new");
  assert.deepEqual(await read(), [new Set(["old", "new"]), new Set(["old", "new"])]);
  assert.equal(encoded, 0);
});

test("recall cannot observe the gap between paired renames, including a transient failure", async t => {
  const { dir, read, write } = await fixture(t);
  const rename = fs.rename;
  let attempts = 0;
  let during: ReturnType<typeof read> | undefined;
  t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    if (args[1] === join(dir, "state/index_tags.json") && ++attempts === 1) {
      during = read();
      throw new Error("transient sharing violation");
    }
    return rename(...args);
  });
  await write("new");
  assert.equal(attempts, 2);
  assert.deepEqual(await during, [new Set(["old", "new"]), new Set(["old", "new"])]);
});
