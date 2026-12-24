import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

test("the self-hosted package runner is restricted to the upstream repository", async () => {
  const ci = parse(await readFile(".github/workflows/ci.yml", "utf8"));
  const runner = ci.jobs.tests["runs-on"];
  assert.ok(runner.startsWith("${{ github.repository == 'joshuaswarren/remnic' &&"));
  assert.ok(runner.endsWith("&& 'remnic' || 'ubuntu-latest' }}"));
});

test("Biome lint gate is wired into local preflight and CI", async () => {
  const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const preflight = await readFile("scripts/pr-preflight.sh", "utf8");
  const ci = await readFile(".github/workflows/ci.yml", "utf8");

  assert.match(packageJson.devDependencies?.["@biomejs/biome"] ?? "", /\d+\.\d+\.\d+/);
  assert.match(packageJson.scripts?.lint ?? "", /biome check/);
  assert.match(preflight, /run npm run lint/);
  assert.match(ci, /run: pnpm run lint/);
});
