import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  cleanupQmdPatchWorkDir,
  defaultQmdPatchDir,
  ensureQmdPatchedBuild,
  planQmdPatch,
  probeQmdInstall,
  resolveQmdBinary,
  type QmdInstallProbe,
  type QmdPatchRunner,
} from "./qmd-patched-build.js";
import { parseQmdVersion } from "./qmd-preflight.js";

const PATCHED_LLM_JS = [
  "const pad = process.env.QMD_VRAM_PADDING_MB;",
  "function isJsonRpcStdoutChunk(line) { return true; }",
  'log.warn("qmd rerank aborted");',
].join("\n");
const STOCK_MARKERS = { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, questionArchives: false, stableLifecycle: false, lexicalJoin: false, freshFirst: false, boundedCleanup: false, searchPlan: false, memoryMap: false, sliceIo: false };
const PREVIOUS_STORE_JS = "process.env.REMNIC_QMD_SKIP_QUESTION_ARCHIVES\nprocess.env.REMNIC_QMD_STABLE_LIFECYCLE";
const LEXICAL_STORE_JS = PREVIOUS_STORE_JS + '\nscoped ? "CROSS JOIN" : "JOIN"';
const FRESH_STORE_JS = LEXICAL_STORE_JS + "\nremnic_embed_priority";
const PRE_FAIR_STORE_JS = FRESH_STORE_JS + "\nINDEXED BY idx_documents_hash";
const CHECKPOINT_STORE_JS = PRE_FAIR_STORE_JS + "\nremnic_resume_turn:";
const TIER_STORE_JS = CHECKPOINT_STORE_JS + "\nremnic_tier_turn:";
const PATCHED_STORE_JS = TIER_STORE_JS + "\nSELECT count(*) n FROM remnic_embed_parts\nHAVING tier=0";
const RELEASE_PATCHES = [
  "qmd-2.9.0-stdio-stdout.patch",
  "qmd-2.9.0-vram-padding.patch",
  "qmd-2.9.0-mcp-cancel.patch",
  "qmd-2.9.0-question-archives.patch",
  "qmd-2.9.0-stable-lifecycle.patch",
  "qmd-2.9.0-lexical-join.patch",
  "qmd-2.9.0-fresh-first.patch",
  "qmd-2.9.0-bounded-cleanup.patch",
  "qmd-2.9.0-search-plan.patch",
  "qmd-2.9.0-mmap.patch",
  "qmd-2.9.0-slice-io.patch",
];
const STOCK_LLM_JS = "export async function getLlama() { return null; }\n";
const PREVIOUS_CLI_JS = "// QMD_VRAM_PADDING_MB documented\nprocess.env.REMNIC_QMD_STABLE_LIFECYCLE\n";
const FRESH_CLI_JS = PREVIOUS_CLI_JS + "QMD_EMBED_SLICE ";
const CLI_JS_PATCHED = FRESH_CLI_JS + "\nremnicCleanupRows";
const SEARCH_PLAN_JS = "\nWHERE model GLOB 'remote-openai:*' LIMIT 1";
const PATCHED_DB_JS = "db.exec(`PRAGMA mmap_size = ${mmapBytes()}`);\n";
const STOCK_DB_JS = "enableWal(db, busyTimeoutMs);\n";
const CLI_JS_STOCK = "// cli bundle\n";

async function makeQmdPackage(options: {
  version?: string;
  llmJs?: string;
  cliJs?: string;
  storeJs?: string;
  metadataJs?: string;
  dbJs?: string;
  vecJs?: string;
  includeDist?: boolean;
}): Promise<{ root: string; pkg: string; bin: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "qmd-pkg-"));
  const pkg = path.join(root, "@tobilu", "qmd");
  const binDir = path.join(pkg, "bin");
  await mkdir(binDir, { recursive: true });
  const bin = path.join(binDir, "qmd");
  await writeFile(bin, "#!/bin/sh\nexec node \"$(dirname \"$0\")/../dist/cli/qmd.js\" \"$@\"\n");
  await chmod(bin, 0o755);
  await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "@tobilu/qmd", version: options.version ?? "2.9.0" }));
  if (options.includeDist !== false) {
    const distDir = path.join(pkg, "dist");
    await mkdir(path.join(distDir, "cli"), { recursive: true });
    await writeFile(path.join(distDir, "store.js"), options.storeJs ?? PATCHED_STORE_JS + SEARCH_PLAN_JS);
    await writeFile(path.join(distDir, "metadata-store.js"), options.metadataJs ?? "(d.collection, d.path) IN (");
    await writeFile(path.join(distDir, "llm.js"), options.llmJs ?? PATCHED_LLM_JS);
    await writeFile(path.join(distDir, "cli", "qmd.js"), options.cliJs ?? CLI_JS_PATCHED);
    await writeFile(path.join(distDir, "vec-layout.js"), options.vecJs ?? 'collection ? "CROSS JOIN" : "JOIN"');
    await writeFile(path.join(distDir, "db.js"), options.dbJs ?? PATCHED_DB_JS);
  }
  return { root, pkg, bin };
}

function versionRunner(versionOutput: string): QmdPatchRunner {
  return async (command, args) => {
    if (args[0] === "--version") {
      return { code: 0, stdout: versionOutput, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

function probeWith(overrides: Partial<QmdInstallProbe>): QmdInstallProbe {
  return {
    qmdPath: "qmd",
    version: "2.9.0",
    versionTuple: parseQmdVersion("2.9.0"),
    binaryPath: "/usr/local/bin/qmd",
    packageDir: "/usr/local/lib/node_modules/@tobilu/qmd",
    markers: { vramPadding: true, stdoutJsonRpc: true, cancelCursor: true, questionArchives: true, stableLifecycle: true, lexicalJoin: true, freshFirst: true, boundedCleanup: true, searchPlan: true, memoryMap: true, sliceIo: true },
    patched: true,
    ...overrides,
  };
}

test("resolveQmdBinary finds an executable on PATH and rejects missing names", async () => {
  const { bin } = await makeQmdPackage({});
  const env: NodeJS.ProcessEnv = { PATH: path.dirname(bin) };
  assert.equal(await resolveQmdBinary("qmd", env), bin);
  assert.equal(await resolveQmdBinary("qmd-does-not-exist", env), null);
  assert.equal(await resolveQmdBinary(bin, env), bin);
});

test("probeQmdInstall reports patched markers for a patched package", async () => {
  const { bin } = await makeQmdPackage({});
  const probe = await probeQmdInstall({
    qmdPath: bin,
    run: versionRunner("qmd 2.9.0 (aa247d0-dirty)\n"),
  });
  assert.equal(probe.versionTuple?.join("."), "2.9.0");
  assert.equal(probe.packageDir !== null, true);
  assert.equal(probe.patched, true);
  assert.deepEqual(probe.markers, {
    vramPadding: true,
    stdoutJsonRpc: true,
    cancelCursor: true,
    questionArchives: true,
    stableLifecycle: true,
    lexicalJoin: true,
    freshFirst: true,
    boundedCleanup: true,
    searchPlan: true,
    memoryMap: true,
    sliceIo: true,
  });
});

test("probeQmdInstall reports patched=false for a stock package", async () => {
  const { bin } = await makeQmdPackage({ llmJs: STOCK_LLM_JS, cliJs: CLI_JS_STOCK, storeJs: "", metadataJs: "", dbJs: STOCK_DB_JS });
  const probe = await probeQmdInstall({
    qmdPath: bin,
    run: versionRunner("qmd 2.9.0\n"),
  });
  assert.equal(probe.patched, false);
  assert.equal(probe.markers?.vramPadding, false);
  assert.equal(probe.markers?.stdoutJsonRpc, false);
  assert.equal(probe.markers?.cancelCursor, false);
  assert.equal(probe.markers?.searchPlan, false);
  assert.equal(probe.markers?.memoryMap, false);
});

test("the ten-patch build and either half of the slice I/O patch need an upgrade", async t => {
  const storeJs = TIER_STORE_JS + SEARCH_PLAN_JS;
  for (const options of [{ storeJs, vecJs: "" }, { storeJs }, { vecJs: "" }]) {
    const { root, bin } = await makeQmdPackage(options);
    t.after(() => rm(root, { recursive: true, force: true }));
    const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
    assert.equal(probe.markers?.freshFirst, true);
    assert.equal(probe.markers?.sliceIo, false);
    assert.equal(planQmdPatch(probe, "2.9.0").action, "build");
  }
});

for (const storeJs of [PRE_FAIR_STORE_JS, CHECKPOINT_STORE_JS]) {
  test(`fresh-first without ${storeJs === PRE_FAIR_STORE_JS ? "checkpoint" : "tier"} rotation needs an upgrade`, async t => {
    const { root, bin } = await makeQmdPackage({ storeJs: storeJs + SEARCH_PLAN_JS });
    t.after(() => rm(root, { recursive: true, force: true }));
    const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
    assert.equal(probe.markers?.freshFirst, false);
    assert.equal(planQmdPatch(probe, "2.9.0").action, "build");
  });
}

test("the seven-patch build and either half of bounded cleanup need an upgrade", async t => {
  for (const options of [{ storeJs: FRESH_STORE_JS, cliJs: FRESH_CLI_JS }, { storeJs: FRESH_STORE_JS }, { cliJs: FRESH_CLI_JS }]) {
    const { root, bin } = await makeQmdPackage(options);
    t.after(() => rm(root, { recursive: true, force: true }));
    const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
    assert.equal(probe.markers?.boundedCleanup, false);
    assert.equal(planQmdPatch(probe, "2.9.0").action, "build");
  }
});

test("the six-patch build and either half of the slice protocol need an upgrade", async t => {
  for (const options of [{ storeJs: LEXICAL_STORE_JS, cliJs: PREVIOUS_CLI_JS }, { storeJs: LEXICAL_STORE_JS }, { cliJs: PREVIOUS_CLI_JS }]) {
    const { root, bin } = await makeQmdPackage(options);
    t.after(() => rm(root, { recursive: true, force: true }));
    const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
    assert.equal(probe.markers?.freshFirst, false);
    assert.equal(planQmdPatch(probe, "2.9.0").action, "build");
  }
});

test("the five-patch build and either half of the lexical patch need an upgrade", async t => {
  for (const options of [{ storeJs: PREVIOUS_STORE_JS, metadataJs: "" }, { storeJs: PREVIOUS_STORE_JS }, { metadataJs: "" }]) {
    const { root, bin } = await makeQmdPackage(options);
    t.after(() => rm(root, { recursive: true, force: true }));
    const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
    assert.equal(probe.markers?.lexicalJoin, false);
    assert.equal(planQmdPatch(probe, "2.9.0").action, "build");
  }
});

test("the four-patch build and a store-only upgrade both need lifecycle support", async t => {
  for (const storeJs of ["process.env.REMNIC_QMD_SKIP_QUESTION_ARCHIVES", undefined]) {
    const { root, bin } = await makeQmdPackage({ storeJs, cliJs: "// QMD_VRAM_PADDING_MB" });
    t.after(() => rm(root, { recursive: true, force: true }));
    const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
    assert.equal(probe.markers?.stableLifecycle, false);
    assert.equal(planQmdPatch(probe, "2.9.0").action, "build");
  }
});

test("a previous three-patch QMD needs the archive filter", async t => {
  const { root, bin } = await makeQmdPackage({ storeJs: "" });
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
  assert.equal(probe.markers?.questionArchives, false);
  assert.equal(planQmdPatch(probe, "2.9.0").action, "build");
});

test("probeQmdInstall treats a half-applied tree as unpatched", async () => {
  const { bin } = await makeQmdPackage({
    llmJs: PATCHED_LLM_JS,
    cliJs: CLI_JS_STOCK, // llm.js patched but cli bundle missing the doctor marker
  });
  const probe = await probeQmdInstall({
    qmdPath: bin,
    run: versionRunner("qmd 2.9.0\n"),
  });
  assert.equal(probe.markers?.vramPadding, false);
  assert.equal(probe.patched, false);
});

test("a build with all fork patches but no search-plan patch is rebuilt", async t => {
  const { root, bin } = await makeQmdPackage({ storeJs: PATCHED_STORE_JS });
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
  assert.equal(probe.markers?.cancelCursor, true);
  assert.equal(probe.markers?.searchPlan, false);
  assert.equal(probe.patched, false);
  assert.equal(planQmdPatch(probe).action, "build");
});

test("a build without the memory map is rebuilt", async t => {
  const { root, bin } = await makeQmdPackage({ dbJs: STOCK_DB_JS });
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
  assert.equal(probe.markers?.searchPlan, true);
  assert.equal(probe.markers?.memoryMap, false);
  assert.equal(probe.patched, false);
  assert.equal(planQmdPatch(probe).action, "build");
});

test("probeQmdInstall resolves the package dir through a wrapper script", async () => {
  // jarvis-ml layout: ~/.npm-global/bin/qmd is a shell wrapper that execs an
  // absolute .../dist/cli/qmd.js inside a managed build directory.
  const { pkg: pkgDir } = await makeQmdPackage({});
  const wrapperDir = await mkdtemp(path.join(os.tmpdir(), "qmd-bin-"));
  const jsPath = path.join(pkgDir, "dist", "cli", "qmd.js");
  const wrapper = path.join(wrapperDir, "qmd");
  await writeFile(
    wrapper,
    `#!/bin/sh\nexec /usr/bin/node ${jsPath} "$@"\n`,
  );
  await chmod(wrapper, 0o755);
  const probe = await probeQmdInstall({
    qmdPath: wrapper,
    run: versionRunner("qmd 2.9.0 (aa247d0-dirty)\n"),
  });
  assert.equal(probe.packageDir, pkgDir);
  assert.equal(probe.patched, true);
});

test("probeQmdInstall returns nulls when qmd is absent", async () => {
  const probe = await probeQmdInstall({
    qmdPath: "/nonexistent/qmd",
    run: versionRunner(""),
  });
  assert.equal(probe.binaryPath, null);
  assert.equal(probe.version, null);
  assert.equal(probe.patched, null);
});

test("planQmdPatch noops on a patched build at the supported version", () => {
  const plan = planQmdPatch(probeWith({}), "2.9.0");
  assert.equal(plan.action, "noop");
});

test("planQmdPatch builds for a stock build at the supported version", () => {
  const plan = planQmdPatch(
    probeWith({
      markers: STOCK_MARKERS,
      patched: false,
    }),
    "2.9.0",
  );
  assert.equal(plan.action, "build");
  if (plan.action === "build") {
    assert.equal(plan.release.commit, "aa247d0ee2e5dc3b83e1270714c0f06ca94e2514");
    assert.deepEqual(plan.release.patches, RELEASE_PATCHES);
  }
});

test("planQmdPatch builds when a patched older build needs the upgrade", () => {
  const plan = planQmdPatch(
    probeWith({
      version: "2.8.3",
      versionTuple: parseQmdVersion("2.8.3"),
      patched: true,
    }),
    "2.9.0",
  );
  assert.equal(plan.action, "build");
});

test("planQmdPatch needs-manual when the version cannot be parsed", () => {
  const plan = planQmdPatch(
    probeWith({ version: null, versionTuple: null, patched: null }),
    "2.9.0",
  );
  assert.equal(plan.action, "needs-manual");
});

test("planQmdPatch needs-manual when patch markers cannot be verified", () => {
  const plan = planQmdPatch(
    probeWith({ packageDir: null, markers: null, patched: null }),
    "2.9.0",
  );
  assert.equal(plan.action, "needs-manual");
});

test("planQmdPatch needs-manual for a supported version with no patch set", () => {
  const plan = planQmdPatch(probeWith({ patched: false }), "9.9.9");
  assert.equal(plan.action, "needs-manual");
});

test("planQmdPatch needs-manual for a newer unpatched build instead of downgrading", () => {
  const plan = planQmdPatch(
    probeWith({
      version: "2.9.1",
      versionTuple: parseQmdVersion("2.9.1"),
      markers: STOCK_MARKERS,
      patched: false,
    }),
    "2.9.0",
  );
  assert.equal(plan.action, "needs-manual");
});

test("ensureQmdPatchedBuild noops without invoking the build runner", async () => {
  let ran = false;
  const run: QmdPatchRunner = async () => {
    ran = true;
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => probeWith({}),
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
  });
  assert.equal(result.ok, true);
  assert.equal(result.action, "noop");
  assert.equal(ran, false);
});

test("ensureQmdPatchedBuild runs the pinned build sequence and re-probes", async () => {
  const calls: string[] = [];
  const patchedProbe = probeWith({});
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  let probeCalls = 0;
  const run: QmdPatchRunner = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "npm" && args[0] === "pack") {
      // npm pack writes the tarball into --pack-destination; emulate it.
      const destIndex = args.indexOf("--pack-destination");
      const dest = args[destIndex + 1]!;
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(dest, "qmd-2.9.0.tgz"), "fake");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => {
      probeCalls += 1;
      // First probe: stock. Post-install probe: patched.
      return probeCalls === 1 ? stockProbe : patchedProbe;
    },
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.action, "built");
  assert.equal(result.installedVersion, "2.9.0");
  const joined = calls.join("\n");
  assert.match(joined, /git init/);
  assert.match(joined, /fetch --depth 1 origin aa247d0ee2e5dc3b83e1270714c0f06ca94e2514/);
  assert.equal((joined.match(/ apply \S*qmd-2\.9\.0/g) ?? []).length, RELEASE_PATCHES.length);
  assert.match(joined, /npm install -g .*qmd-2\.9\.0\.tgz/);
});

test("ensureQmdPatchedBuild fails cleanly when a build step exits nonzero", async () => {
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "git" && args.includes("fetch")) {
      return { code: 128, stdout: "", stderr: "fatal: repository not found" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "failed");
  assert.match(result.message, /fetch failed/);
});

test("ensureQmdPatchedBuild reports needs-manual when the probe has no version", async () => {
  const result = await ensureQmdPatchedBuild({
    probe: async () =>
      probeWith({ version: null, versionTuple: null, binaryPath: null, patched: null }),
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "needs-manual");
});

test("ensureQmdPatchedBuild reports needs-manual when a patch file is missing", async () => {
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), "qmd-patches-"));
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    patchDir: emptyDir,
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "needs-manual");
  assert.match(result.message, /patch file missing/);
  await rm(emptyDir, { recursive: true, force: true });
});

test("ensureQmdPatchedBuild verifies the PATH binary when npm installs to a different prefix", async () => {
  const stockProbe = probeWith({
    qmdPath: "/old/bin/qmd",
    markers: STOCK_MARKERS,
    patched: false,
  });
  const staleProbe = probeWith({
    qmdPath: "/old/bin/qmd",
    markers: STOCK_MARKERS,
    patched: false,
  });
  const pathProbe = probeWith({ qmdPath: "qmd" });
  const probedPaths: (string | undefined)[] = [];
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "npm" && args[0] === "pack") {
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(args[args.indexOf("--pack-destination") + 1]!, "qmd-2.9.0.tgz"), "fake");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    qmdPath: "/old/bin/qmd",
    probe: async (o) => {
      probedPaths.push(o.qmdPath);
      if (o.qmdPath === "qmd") return pathProbe;
      return probedPaths.length === 1 ? stockProbe : staleProbe;
    },
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.action, "built");
  assert.ok(probedPaths.includes("qmd"), `expected a PATH re-probe, saw ${probedPaths.join(",")}`);
});

test("ensureQmdPatchedBuild refuses to run build steps on an aborted signal", async () => {
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  let ran = false;
  const controller = new AbortController();
  controller.abort();
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run: async () => {
      ran = true;
      return { code: 0, stdout: "", stderr: "" };
    },
    signal: controller.signal,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(ran, false);
});

test("ensureQmdPatchedBuild dry-run reports the plan and runs nothing", async () => {
  let ran = false;
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  const result = await ensureQmdPatchedBuild({
    dryRun: true,
    probe: async () => stockProbe,
    run: async () => {
      ran = true;
      return { code: 0, stdout: "", stderr: "" };
    },
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.action, "planned");
  assert.match(result.message, /dry-run/);
  assert.ok(result.message.includes(`apply ${RELEASE_PATCHES.length} patch(es)`));
  assert.equal(result.workDir, undefined);
  assert.equal(ran, false);
});

test("ensureQmdPatchedBuild dry-run still reports needs-manual and noop", async () => {
  const dry = { dryRun: true, run: async () => ({ code: 0, stdout: "", stderr: "" }) };
  const noop = await ensureQmdPatchedBuild({ ...dry, probe: async () => probeWith({}) });
  assert.equal(noop.action, "noop");
  const manual = await ensureQmdPatchedBuild({
    ...dry,
    probe: async () => probeWith({ version: null, versionTuple: null, patched: null }),
  });
  assert.equal(manual.action, "needs-manual");
});

test("ensureQmdPatchedBuild rolls back applied patches on a patch mismatch", async () => {
  const calls: string[] = [];
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    // The second patch's --check fails: upstream drifted (mismatch).
    if (command === "git" && args.includes("apply") && args.includes("--check")
        && args.some((a) => a.includes("vram-padding"))) {
      return { code: 1, stdout: "", stderr: "error: patch failed: llm.ts:120" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "failed");
  const joined = calls.join("\n");
  // The first patch applied, so the mismatch rolls it back; nothing installs.
  assert.match(joined, /apply -R \S*qmd-2\.9\.0-stdio-stdout\.patch/);
  assert.doesNotMatch(joined, /npm install -g/);
  assert.equal(result.rollback?.attempted, true);
  assert.equal(result.rollback?.ok, true);
  assert.match(result.message, /reverted 1 applied patch/);
});

test("ensureQmdPatchedBuild reports a first-patch mismatch with nothing to revert", async () => {
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "git" && args.includes("apply") && args.includes("--check")) {
      return { code: 1, stdout: "", stderr: "error: patch failed" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.rollback?.attempted, false);
  assert.match(result.message, /installed qmd was never touched/);
});

async function upgradePatched(t: TestContext, failure?: "stock" | "missing" | "symlink" | "foreign" | "install" | "incomplete" | "missing-metadata" | "missing-layout") {
  const original = failure === "install" ? PATCHED_LLM_JS.replace("qmd rerank aborted", "") : PATCHED_LLM_JS;
  const { root, pkg, bin } = await makeQmdPackage({ version: "2.8.3", llmJs: original });
  t.after(() => rm(root, { recursive: true, force: true }));
  const binDir = path.dirname(bin);
  const llm = path.join(pkg, "dist", "llm.js");
  const installs: string[] = [];
  let version = "2.8.3";
  const run: QmdPatchRunner = async (command, args) => {
    let stdout = "";
    if (args[0] === "--version") stdout = "qmd " + version;
    if (command === "npm" && args[0] === "root") stdout = failure === "foreign" ? pkg : root;
    if (command === "npm" && args[0] === "pack") {
      const dest = args[args.indexOf("--pack-destination") + 1]!;
      if (args.includes(pkg)) {
        assert.ok(args.includes("--ignore-scripts"));
        const archive = path.join(dest, "previous.tgz");
        if (failure === "symlink") await symlink(llm, archive);
        else if (failure !== "missing") await writeFile(archive, await readFile(llm));
        const files = [{ path: "dist/llm.js" }, { path: "dist/store.js" }];
        if (failure !== "incomplete") files.push({ path: "dist/cli/qmd.js" });
        if (failure !== "missing-metadata") files.push({ path: "dist/metadata-store.js" });
        if (failure !== "missing-layout") files.push({ path: "dist/vec-layout.js" });
        stdout = JSON.stringify([{ name: "@tobilu/qmd", version, files }]);
      } else {
        await writeFile(path.join(dest, "candidate.tgz"), STOCK_LLM_JS);
      }
    }
    if (command === "npm" && args[0] === "install" && args[1] === "-g") {
      const source = args[2]!;
      installs.push(source);
      version = installs.length === 1 ? "2.9.0" : "2.8.3";
      await writeFile(llm, failure === "stock" || source.startsWith("@") ? STOCK_LLM_JS : await readFile(source));
      if (failure === "install" && installs.length === 1) throw new Error("interrupted install");
    }
    return { code: 0, stdout, stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({ env: { PATH: binDir }, run, cacheDir: root, log: () => {} });
  assert.equal(result.ok, false);
  if (failure !== "stock") assert.equal(await readFile(llm, "utf8"), original, result.message);
  return { result, installs };
}

test("failed verification restores the previously installed patched artifact, not stock of the same version", async (t) => {
  const { result, installs } = await upgradePatched(t);
  assert.deepEqual(installs.map((p) => path.basename(p)), ["candidate.tgz", "previous.tgz"]);
  assert.equal(result.rollback?.ok, true, result.message);
  assert.equal(result.patched, true);
});

test("rollback rejects a stock result even when npm succeeded and the version matches", async (t) => {
  const { result, installs } = await upgradePatched(t, "stock");
  assert.equal(result.rollback?.ok, false);
  assert.equal(result.patched, false);
  assert.match(result.rollback?.detail ?? "", /verification failed/);
  await cleanupQmdPatchWorkDir(result.workDir);
  assert.equal(await readFile(installs[1]!, "utf8"), PATCHED_LLM_JS, "manual recovery copy must survive cleanup");
});

test("an interrupted install restores even a partially patched prior build", async (t) => {
  const { result } = await upgradePatched(t, "install");
  assert.match(result.message, /interrupted install/);
  assert.equal(result.rollback?.ok, true);
});

for (const failure of ["foreign", "missing", "symlink", "incomplete", "missing-metadata", "missing-layout"] as const) {
  test("no global changes with " + failure + " rollback source", async (t) => {
    const { result, installs } = await upgradePatched(t, failure);
    assert.equal(installs.length, 0);
    assert.match(result.message, /npm global|tarball/);
  });
}

test("ensureQmdPatchedBuild restores the previous version when the post-install probe fails", async () => {
  const calls: string[] = [];
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "npm" && args[0] === "pack") {
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(args[args.indexOf("--pack-destination") + 1]!, "qmd-2.9.0.tgz"), "fake");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe, // probes stay stock — the verify leg fails
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "failed");
  const joined = calls.join("\n");
  assert.match(joined, /npm install -g .*qmd-2\.9\.0\.tgz/); // the attempt
  assert.match(joined, /npm install -g @tobilu\/qmd@2\.9\.0/); // the rollback
  assert.equal(result.rollback?.attempted, true);
  assert.equal(result.rollback?.ok, true);
  assert.match(result.rollback?.detail ?? "", /restored @tobilu\/qmd@2\.9\.0/);
});

test("ensureQmdPatchedBuild reports a failed rollback honestly", async () => {
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "npm" && args[0] === "pack") {
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(args[args.indexOf("--pack-destination") + 1]!, "qmd-2.9.0.tgz"), "fake");
    }
    if (command === "npm" && args[0] === "install" && args.includes("@tobilu/qmd@2.9.0")) {
      return { code: 1, stdout: "", stderr: "npm ERR! network" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.rollback?.attempted, true);
  assert.equal(result.rollback?.ok, false);
  assert.match(result.rollback?.detail ?? "", /rollback to @tobilu\/qmd@2\.9\.0 failed/);
});

test("ensureQmdPatchedBuild rolls back from the parsed version, not the version line", async () => {
  const calls: string[] = [];
  const before = probeWith({
    version: "@tobilu/qmd 2.9.0",
    versionTuple: parseQmdVersion("2.9.0"),
    markers: STOCK_MARKERS,
    patched: false,
  });
  const failed = probeWith({
    version: "2.9.0",
    patched: false,
    markers: STOCK_MARKERS,
  });
  const restored = probeWith({ version: "2.8.3", versionTuple: parseQmdVersion("2.8.3"), patched: false });
  let probes = 0;
  const run: QmdPatchRunner = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "npm" && args[0] === "pack") {
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(args[args.indexOf("--pack-destination") + 1]!, "qmd-2.9.0.tgz"), "fake");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => {
      probes += 1;
      if (probes === 1) return before;
      if (probes === 2) return failed;
      return restored;
    },
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  const joined = calls.join("\n");
  assert.match(joined, /npm install -g @tobilu\/qmd@2\.9\.0(?! )/);
  assert.doesNotMatch(joined, /@tobilu\/qmd@@tobilu\/qmd/);
  assert.equal(result.installedVersion, "2.8.3");
  assert.equal(result.patched, false);
  assert.equal(result.rollback?.ok, false, "the restored version differs from the original");
  assert.match(result.message, /post-install probe failed: version=2\.9\.0/);
});

test("ensureQmdPatchedBuild records a failed patch reversal", async () => {
  const stockProbe = probeWith({
    markers: STOCK_MARKERS,
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "git" && args.includes("--check") && args.some((arg) => arg.includes("vram-padding"))) {
      return { code: 1, stdout: "", stderr: "error: patch failed: llm.ts:120" };
    }
    if (command === "git" && args.includes("-R")) {
      return { code: 1, stdout: "", stderr: "error: apply -R rejected" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.rollback?.attempted, true);
  assert.equal(result.rollback?.ok, false);
  assert.match(result.rollback?.detail ?? "", /patch reversal failed/);
  assert.match(result.message, /patch failed: llm\.ts:120/);
});

test("the patches shipped in core match the pinned manual install", async () => {
  const dir = defaultQmdPatchDir();
  for (const name of RELEASE_PATCHES) {
    const shipped = await readFile(path.join(dir, name));
    const manual = await readFile(path.resolve(dir, "../../../docs/patches", name));
    assert.deepEqual(shipped, manual, name);
  }
});
