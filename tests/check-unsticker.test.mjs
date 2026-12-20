import assert from "node:assert/strict";
import test from "node:test";
import { hasLateCodexSummary, planGuardReruns } from "../scripts/check-unsticker.mjs";

const run = (createdAt, conclusion, status = "completed", id = createdAt) => ({
  id,
  created_at: createdAt,
  status,
  conclusion,
});

test("a late Codex summary can wake the failed PR-head gate once per update", () => {
  const gate = { head_sha: "a".repeat(40), run_started_at: "2026-08-16T00:00:00Z" };
  const comment = {
    user: { login: "chatgpt-codex-connector[bot]", type: "Bot" },
    performed_via_github_app: { slug: "chatgpt-codex-connector" },
    created_at: "2026-08-15T00:00:00Z",
    updated_at: "2026-08-16T00:09:00Z",
    body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${gate.head_sha}"}} -->`,
  };
  assert.equal(hasLateCodexSummary([comment], gate), true);
  assert.equal(hasLateCodexSummary([comment], { ...gate, run_started_at: "2026-08-16T00:10:00Z" }), false);
  assert.equal(hasLateCodexSummary([comment], { ...gate, head_sha: "b".repeat(40) }), false);
  assert.equal(hasLateCodexSummary([{ ...comment, performed_via_github_app: null }], gate), false);
  assert.equal(hasLateCodexSummary([{ ...comment, user: { login: "other", type: "User" } }], gate), false);
});

test("green guard exits without a rerun or thread lookup", () => {
  const runs = [run("2026-08-16T00:05:00Z", "success")];
  assert.deepEqual(planGuardReruns(runs, 0), []);
});

test("an older failed guard suite remains eligible after a newer success", () => {
  const runs = [
    run("2026-08-16T00:00:00Z", "failure", "completed", 1),
    run("2026-08-16T00:05:00Z", "success", "completed", 2),
  ];
  assert.deepEqual(
    planGuardReruns(runs, 0).map((candidate) => candidate.id),
    [1]
  );
});

test("failed guard with resolved threads reruns failed suites", () => {
  const runs = [
    run("2026-08-16T00:00:00Z", "failure", "completed", 1),
    run("2026-08-16T00:05:00Z", "failure", "completed", 2),
  ];
  assert.deepEqual(
    planGuardReruns(runs, 0).map((candidate) => candidate.id),
    [1, 2]
  );
});

test("failed guard with open threads does not rerun", () => {
  const runs = [run("2026-08-16T00:05:00Z", "failure", "completed", 1)];
  assert.deepEqual(planGuardReruns(runs, 2), []);
});

test("an active latest guard run does not hide an older failed suite", () => {
  const runs = [run("2026-08-16T00:00:00Z", "failure"), run("2026-08-16T00:05:00Z", "", "in_progress")];
  assert.deepEqual(
    planGuardReruns(runs, 0).map((candidate) => candidate.id),
    ["2026-08-16T00:00:00Z"]
  );
});
