import test from "node:test";
import assert from "node:assert/strict";
import { QmdClient } from "@remnic/core/qmd";
import { registerTools } from "../src/tools.js";
import { sealedWriteToLegacyArgs, type SealedMemoryEnvelope } from "@remnic/core/write-envelope";
import { makeStorageDir } from "./helpers/fake-storage-dir.js";

// Sealed-write stub fidelity (issue #1989 PR2; AGENTS.md §21): production
// callers now write via `writeSealedMemory`. Test doubles keep stubbing
// `writeMemory`; this decorator adds a sealed entry that delegates through
// the PRODUCTION mapping (`sealedWriteToLegacyArgs`), so mock behavior
// cannot drift from the real envelope→options translation.
function withSealedWrite<T extends { writeMemory: (...args: never[]) => unknown }>(stub: T): T {
  const decorated = stub as T & {
    writeSealedMemory?: (envelope: SealedMemoryEnvelope, extras?: Record<string, unknown>) => unknown;
  };
  decorated.writeSealedMemory = (envelope, extras = {}) => {
    const { category, content, options } = sealedWriteToLegacyArgs(envelope, extras);
    return (stub.writeMemory as (c: unknown, b: unknown, o: unknown) => unknown)(category, content, options);
  };
  return decorated;
}


/**
 * Regression test for: memory_store not triggering QMD sync after write.
 *
 * The bug: QmdClient.update() and embed() did not pass `-c <collection>`,
 * and memory_store never called update()/embed() after writing a file,
 * so new memories were never indexed and never searchable.
 */

test("update and embed scope the worker to the same collection and use separate deadlines", async () => {
  const client = new QmdClient("scoped", 3, {
    updateMinIntervalMs: 0, updateTimeoutMs: 60_000, embedTimeoutMs: 900_000,
  });
  const calls: [string[], number][] = [];
  Object.assign(client, {
    async runQmdCommand(args: string[], timeoutMs: number) {
      calls.push([args, timeoutMs]);
      return { stdout: "", stderr: "" };
    },
  });
  try {
    await client.update();
    await client.embed();
    assert.deepEqual(calls, [
      [["update", "-c", "scoped"], 60_000],
      [["embed", "-c", "scoped"], 900_000],
    ]);
  } finally {
    client.resetUpdateThrottles();
    await client.dispose();
  }
});

test("memory_store queues orchestrator-maintained QMD sync after write", async (t) => {
  type RegisteredTool = {
    name: string;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<{ content: Array<{ type: string; text: string }>; details: undefined }>;
  };
  const tools = new Map<string, RegisteredTool>();
  const api = {
    registerTool(
      spec: {
        name: string;
        label: string;
        description: string;
        parameters: unknown;
        execute: (
          toolCallId: string,
          params: Record<string, unknown>,
          signal?: AbortSignal,
        ) => Promise<{ content: Array<{ type: string; text: string }>; details: undefined }>;
      },
      _options: { name: string },
    ) {
      tools.set(spec.name, { name: spec.name, execute: spec.execute });
    },
  };

  const writeCalls: Array<{ category: string; content: string }> = [];
  const storageDir = await makeStorageDir(t);
  let maintenanceRequests = 0;
  let lifecycleEvents = 0;
  const orchestrator = {
    config: {
      defaultNamespace: "default",
      sharedNamespace: "shared",
      feedbackEnabled: false,
      namespacesEnabled: false,
    },
    getStorage: async () => withSealedWrite({
      dir: storageDir,
      readAllMemories: async () => [],
      writeMemory: async (category: string, content: string) => {
        writeCalls.push({ category, content });
        return { id: "fact-test-1", tombstoneBlocked: false };
      },
      appendMemoryLifecycleEvents: async (events: unknown[]) => {
        lifecycleEvents += events.length;
        return events.length;
      },
      getMemoryById: async () => null,
    }),
    requestQmdMaintenanceForTool: (reason: string) => {
      assert.equal(reason, "memory_store");
      maintenanceRequests += 1;
    },
    qmd: {
      search: async () => [],
      searchGlobal: async () => [],
    },
    lastRecall: {
      get: () => null,
      getMostRecent: () => null,
    },
    recordMemoryFeedback: async () => {},
    storage: {
      readProfile: async () => "",
      readIdentity: async () => "",
      resolveQuestion: async () => false,
      listQuestions: async () => [],
      getMemoryById: async () => null,
    },
    summarizeNow: async () => undefined,
    runConversationIndexUpdate: async () => ({ indexedSessions: 0, indexedChunks: 0, embeddedRuns: 0 }),
    sharedContext: null,
    compoundingEngine: null,
  };

  registerTools(api as any, orchestrator as any);

  const memoryStore = tools.get("memory_store");
  assert.ok(memoryStore, "memory_store tool should be registered");

  const out = await memoryStore!.execute("tc-1", {
    content: "Store this durable memory",
  });

  assert.equal(writeCalls.length, 1);
  assert.deepEqual(writeCalls[0], {
    category: "fact",
    content: "Store this durable memory",
  });
  assert.equal(lifecycleEvents, 1);
  assert.equal(maintenanceRequests, 1);
  assert.match(out.content[0].text, /Memory stored: fact-test-1/);
});
