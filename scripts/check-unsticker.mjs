// The ruleset evaluates each failed suite on the head, so every failed run
// remains eligible until a rerun replaces it.
export function latestFailedGuardRuns(runs) {
  return runs.filter((run) => run.status === "completed" && run.conclusion === "failure");
}

export function planGuardReruns(runs, unresolvedCount) {
  if (unresolvedCount !== 0) return [];
  return latestFailedGuardRuns(runs);
}

// A retry hint only. The gate checks the structured verdict and all blockers.
export function hasLateCodexSummary(comments, run) {
  const started = Date.parse(run.run_started_at ?? run.created_at);
  return comments.some(c =>
    c.user?.login === "chatgpt-codex-connector[bot]" && c.user.type === "Bot" &&
    c.performed_via_github_app?.slug === "chatgpt-codex-connector" &&
    Date.parse(c.updated_at) >= started &&
    c.body?.startsWith("<!-- codex-pull-request-review-summary -->") &&
    c.body.split("\n", 2)[1]?.includes(run.head_sha)
  );
}
