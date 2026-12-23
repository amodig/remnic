import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

const workflow = readFileSync(new URL("../.github/workflows/release-drafter.yml", import.meta.url), "utf8");

test("release drafter runs only on pushes to main", () => {
  const { on, jobs } = parse(workflow);
  assert.deepEqual(on, { push: { branches: ["main"] } });
  assert.deepEqual(jobs.update_release_draft.permissions, { contents: "write", "pull-requests": "read" });
});

test("release-drafter action is pinned to a full commit SHA", () => {
  const match = workflow.match(/uses:\s+release-drafter\/release-drafter@([^\s#]+)/);

  assert.ok(match, "release-drafter action use was not found");
  assert.match(match[1], /^[0-9a-f]{40}$/);
});
