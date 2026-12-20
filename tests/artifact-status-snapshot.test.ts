import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { StorageManager } from "@remnic/core/storage";
import { Orchestrator } from "@remnic/core/orchestrator";
import { parseConfig } from "@remnic/core/config";

function makeOrchestrator(tmpBase: string): Orchestrator {
  const cfg = parseConfig({
    memoryDir: path.join(tmpBase, "memory"),
    workspaceDir: path.join(tmpBase, "workspace"),
    qmdEnabled: false,
    transcriptEnabled: false,
    hourlySummariesEnabled: false,
    conversationIndexEnabled: false,
    sharedContextEnabled: false,
    compoundingEnabled: false,
    intentRoutingEnabled: false,
    verbatimArtifactsEnabled: false,
  });
  return new Orchestrator(cfg);
}

test("artifact source status never authorizes or caches a read under sustained write churn", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "engram-status-snapshot-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const orchestrator = makeOrchestrator(tmp);
  const storage = new StorageManager(path.join(tmp, "memory"));

  let churnVersion = 0;
  t.mock.method(storage, "getMemoryStatusVersion", () => ++churnVersion);
  t.mock.method(storage, "findExistingMemoryPaths", async () =>
    new Map([["m-churn", ["churn.md"]], ["m-active", ["active.md"]]]));
  t.mock.method(storage, "readMemoryByPath", async (file: string) => ({
    frontmatter: file === "churn.md" ? { id: "m-churn", status: "archived" } : { id: "m-active" },
  }));
  const churn = await orchestrator["resolveArtifactSourceStatuses"](storage, ["m-churn", "m-active"]);
  assert.equal(churn.get("m-active"), "missing");
  assert.equal(churn.get("m-churn"), "archived");
  assert.equal(orchestrator["artifactSourceStatusCache"].has(storage), false);
});

test("artifact lookup reads only candidate files and invalidates after another writer archives a source", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "remnic-artifact-status-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const orchestrator = makeOrchestrator(tmp);
  const reader = new StorageManager(path.join(tmp, "memory"));
  const writer = new StorageManager(path.join(tmp, "memory"));
  await writer.ensureDirectories();
  const { id } = await writer.writeMemory("fact", "source for the deployment quote");
  await writer.writeMemory("fact", "unrelated fact");
  const source = (await writer.readAllMemories()).find(m => m.frontmatter.id === id);
  assert.ok(source);
  const lookup = orchestrator["resolveArtifactSourceStatuses"].bind(orchestrator);
  t.mock.method(reader, "readAllMemories", () => assert.fail("must not hydrate the corpus"));
  const scan = t.mock.method(reader, "collectActiveMemoryPaths");
  const read = t.mock.method(reader, "readMemoryByPath");
  const first = await lookup(reader, [id, "absent"]);
  assert.equal(first.get(id), "active");
  assert.equal(first.get("absent"), "missing");
  assert.deepEqual(await lookup(reader, [id, "absent"]), first);
  assert.equal(scan.mock.callCount(), 1);
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), [source.path]);
  await writer.archiveMemory(source);
  assert.notEqual((await lookup(reader, [id])).get(id), "active");
});

test("cancelled artifact status reads never publish and ambiguous or mismatched sources fail closed", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "remnic-artifact-cancel-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const orchestrator = makeOrchestrator(tmp);
  const lookup = orchestrator["resolveArtifactSourceStatuses"].bind(orchestrator);
  const storage = new StorageManager(path.join(tmp, "memory"));
  const controller = new AbortController();
  t.mock.method(storage, "findExistingMemoryPaths", async () => new Map([
    ["duplicate", ["one.md", "two.md"]], ["mismatch", ["other.md"]],
  ]));
  t.mock.method(storage, "readMemoryByPath", async () => {
    controller.abort();
    return { frontmatter: { id: "duplicate", status: "active" } };
  });
  const ids = ["duplicate", "mismatch"];
  await assert.rejects(lookup(storage, ids, { abortSignal: controller.signal }), { name: "AbortError" });
  assert.equal(orchestrator["artifactSourceStatusCache"].has(storage), false);
  assert.deepEqual([...(await lookup(storage, ids)).values()], ["missing", "missing"]);
});
