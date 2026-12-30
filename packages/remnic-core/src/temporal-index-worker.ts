import type { JsonValue } from "./extraction-reply-diagnostic.js";
import { readFileSync, writeFileSync } from "node:fs";
import { parentPort, type MessagePort } from "node:worker_threads";
import {
  applyTagIndexCompatibilityMutation,
  applyTemporalIndexCompatibilityMutation,
  hasCurrentTemporalIndexSchemaForCompatibility,
  type TemporalIndexCompatibilityMutation,
  type TagIndex,
  type TemporalIndex,
} from "./temporal-index.js";

export interface StagedPrefilter {
  currentSchema: boolean;
  dates: TemporalIndex["dates"];
  tags: TagIndex;
}

export interface IndexStageRequest {
  mutation: TemporalIndexCompatibilityMutation;
  temporal: string;
  tags: string;
  nextTemporal: string;
  nextTags: string;
}

function load(file: string): JsonValue {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return null;
    throw error;
  }
}

// Only the parent can publish. A failed worker leaves both committed files untouched.
parentPort?.on("message", ({ job, reply }: { job: IndexStageRequest; reply: MessagePort }) => {
  try {
    const { mutation, temporal, tags, nextTemporal, nextTags } = job;
    const time = applyTemporalIndexCompatibilityMutation(load(temporal), mutation);
    writeFileSync(nextTemporal, JSON.stringify(time), { flag: "wx", mode: 0o600 });
    const tag = applyTagIndexCompatibilityMutation(load(tags), mutation);
    writeFileSync(nextTags, JSON.stringify(tag), { flag: "wx", mode: 0o600 });
    // The prefilter needs dates and tags, never the large event/token history.
    reply.postMessage({ currentSchema: hasCurrentTemporalIndexSchemaForCompatibility(time), dates: time.dates, tags: tag } satisfies StagedPrefilter);
  } catch {
    // The host treats a closed channel without a result as a failed stage.
  } finally {
    reply.close();
  }
});
