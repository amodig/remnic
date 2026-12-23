// GENERATED FILE — do not edit.
// Source: packages/remnic-core/src/corpus-scan-worker.entry.ts
// Regenerate: npm run sync:corpus-scan-worker


// packages/remnic-core/src/corpus-scan-worker.entry.ts
import { lstatSync } from "node:fs";
import { parentPort } from "node:worker_threads";

// packages/remnic-core/src/abort-error.ts
function abortError(message) {
  const err = new Error(message);
  Object.defineProperty(err, "name", { value: "AbortError" });
  return err;
}

// packages/remnic-core/src/storage-paths.ts
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
function formatStorageFileStamp(st) {
  if (st?.isFile()) return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}
async function storageFileStamp(file) {
  const st = await lstat(file, { bigint: true }).catch(() => void 0);
  return formatStorageFileStamp(st);
}
function isPathInsideStorageRoot(rootAbs, targetAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  if (rel === "") return true;
  if (rel === "..") return false;
  if (rel.startsWith(`..${path.sep}`)) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}
function resolvePathInsideStorageRoot(root, ...parts) {
  const rootAbs = path.resolve(root);
  const targetAbs = path.resolve(rootAbs, ...parts);
  if (!isPathInsideStorageRoot(rootAbs, targetAbs)) {
    throw new Error(`resolved storage path escapes root: ${targetAbs}`);
  }
  return targetAbs;
}
async function assertNoSymlinkInExistingPath(rootAbs, targetAbs) {
  let current = rootAbs;
  while (current !== path.dirname(current)) {
    const stat2 = await lstat(current).catch(() => null);
    if (stat2 !== null) {
      if (stat2.isSymbolicLink()) {
        throw new Error(`storage path must not pass through a symlink: ${current}`);
      }
      break;
    }
    current = path.dirname(current);
  }
  const relative = path.relative(rootAbs, targetAbs);
  if (relative === "") return;
  current = rootAbs;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const stat2 = await lstat(current).catch(() => null);
    if (stat2 === null) return;
    if (stat2.isSymbolicLink()) {
      throw new Error(`storage path must not pass through a symlink: ${current}`);
    }
  }
}
async function assertRealPathInsideStorageRoot(rootAbs, targetAbs) {
  const rootReal = await resolvePossiblyMissingRealPath(rootAbs);
  const targetReal = await resolvePossiblyMissingRealPath(targetAbs);
  if (!isPathInsideStorageRoot(rootReal, targetReal)) {
    throw new Error(`resolved storage path escapes root: ${targetAbs}`);
  }
}
async function resolvePossiblyMissingRealPath(absPath) {
  let existing = absPath;
  const suffix = [];
  while (existing !== path.dirname(existing)) {
    const stat2 = await lstat(existing).catch(() => null);
    if (stat2 !== null) break;
    suffix.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  const existingReal = await realpath(existing).catch(() => existing);
  return suffix.length > 0 ? path.join(existingReal, ...suffix) : existingReal;
}
async function resolveSafeStoragePath(root, ...parts) {
  const rootAbs = path.resolve(root);
  const targetAbs = resolvePathInsideStorageRoot(rootAbs, ...parts);
  await assertNoSymlinkInExistingPath(rootAbs, targetAbs);
  await assertRealPathInsideStorageRoot(rootAbs, targetAbs);
  return targetAbs;
}

// packages/remnic-core/src/corpus-scan.ts
import { createHash } from "node:crypto";
import { lstat as lstat2, readdir, realpath as realpath2, stat } from "node:fs/promises";
import path2 from "node:path";
import { setImmediate } from "node:timers/promises";

// packages/remnic-core/src/utils/errno.ts
function isErrnoCode(error, code) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

// packages/remnic-core/src/utils/macos-replication-junk.ts
function isMacOsReplicationJunkBasename(basename) {
  return basename === ".DS_Store" || basename.startsWith("._");
}

// packages/remnic-core/src/corpus-scan.ts
function isPropagatableReadError(error) {
  return error.code !== void 0 && error.code !== "ENOENT";
}
async function collectContainedMarkdownPaths(options) {
  const { baseDir, startDirs, propagateReadErrors = false, checkCancelled } = options;
  const filePaths = [];
  try {
    await realpath2(baseDir);
  } catch (error) {
    const failure = error;
    if (propagateReadErrors && isPropagatableReadError(failure)) throw error;
    return filePaths;
  }
  const collectPaths = async (dir) => {
    checkCancelled?.();
    let dirStat;
    try {
      dirStat = await lstat2(dir);
    } catch (error) {
      const failure = error;
      if (propagateReadErrors && isPropagatableReadError(failure)) throw error;
      return;
    }
    if (dirStat.isSymbolicLink()) return;
    if (!dirStat.isDirectory()) {
      if (propagateReadErrors) {
        throw new Error(`corpus scan: expected a directory but found a non-directory at ${dir}`);
      }
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      const failure = error;
      if (propagateReadErrors && isPropagatableReadError(failure)) throw error;
      return;
    }
    const subdirs = [];
    for (const entry of entries) {
      checkCancelled?.();
      if (entry.isSymbolicLink()) continue;
      if (isMacOsReplicationJunkBasename(entry.name)) continue;
      const fullPath = path2.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
      } else if (entry.name.endsWith(".md")) {
        filePaths.push(fullPath);
      }
    }
    for (const subdir of subdirs) {
      await collectPaths(subdir);
    }
  };
  for (const dir of startDirs) {
    await collectPaths(dir);
  }
  checkCancelled?.();
  return filePaths;
}
async function fingerprintEntityEntries(entitiesDir) {
  let names;
  try {
    names = (await readdir(entitiesDir)).filter((name) => path2.extname(name) === ".md" && !isMacOsReplicationJunkBasename(name)).sort();
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return "missing";
    throw error;
  }
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(`${name.length}:${name}:`);
    try {
      const entry = await lstat2(path2.join(entitiesDir, name), { bigint: true });
      hash.update(`${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      hash.update("missing");
    }
    hash.update("\n");
  }
  return hash.digest("hex");
}
async function collectMentionStamps(dir, paths, checkCancelled, stampSync) {
  const root = path2.resolve(dir);
  const checked = /* @__PURE__ */ new Set();
  const stamps = [];
  const batchSize = 128;
  for (let start = 0; start < paths.length; start += batchSize) {
    if (start > 0) await setImmediate();
    checkCancelled?.();
    const files = paths.slice(start, start + batchSize).map((file) => path2.resolve(file));
    for (const file of files) {
      const parent = file === root ? root : path2.dirname(file);
      if (checked.has(parent)) continue;
      await resolveSafeStoragePath(root, parent);
      checkCancelled?.();
      checked.add(parent);
    }
    const tokens = stampSync ? files.map(stampSync) : await Promise.all(files.map(storageFileStamp));
    checkCancelled?.();
    for (const [i, file] of files.entries()) {
      const key = createHash("sha256").update(path2.relative(root, file)).digest("hex");
      stamps.push({ key, token: tokens[i] });
    }
  }
  return stamps;
}
async function statMtimes(paths) {
  const results = new Array(paths.length).fill(null);
  const STAT_BATCH_SIZE = 256;
  for (let start = 0; start < paths.length; start += STAT_BATCH_SIZE) {
    await Promise.all(paths.slice(start, start + STAT_BATCH_SIZE).map(async (filePath, offset) => {
      try {
        const entry = await stat(filePath);
        results[start + offset] = entry.mtimeMs;
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return;
        throw error;
      }
    }));
  }
  return results;
}

// packages/remnic-core/src/corpus-scan-worker.entry.ts
if (!parentPort) throw new Error("corpus scan worker must run as a worker thread");
var port = parentPort;
var active = /* @__PURE__ */ new Set();
function serializeError(error) {
  const payload = {
    name: error.name,
    message: error instanceof Error ? error.message : String(error)
  };
  if (error.code !== void 0) payload.code = error.code;
  return payload;
}
function storageFileStampSync(file) {
  let st;
  try {
    st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  } catch {
    return void 0;
  }
  return formatStorageFileStamp(st);
}
async function runJob(id, payload) {
  const checkCancelled = () => {
    if (!active.has(id)) throw abortError("corpus read aborted");
  };
  switch (payload.kind) {
    case "walk":
      return await collectContainedMarkdownPaths({
        baseDir: payload.baseDir,
        startDirs: payload.startDirs,
        propagateReadErrors: payload.propagateReadErrors,
        checkCancelled
      });
    case "entity-entries-fingerprint":
      return await fingerprintEntityEntries(payload.entitiesDir);
    case "mention-stamps":
      return await collectMentionStamps(payload.dir, payload.paths, checkCancelled, storageFileStampSync);
    case "stat-mtimes":
      return await statMtimes(payload.paths);
  }
}
port.on("message", (message) => {
  if (message.cancel) {
    active.delete(message.id);
    return;
  }
  const { id } = message;
  const payload = message.payload;
  if (!payload) return;
  active.add(id);
  void runJob(id, payload).then((result) => {
    port.postMessage({ id, ok: true, result });
  }).catch((error) => {
    port.postMessage({ id, ok: false, error: serializeError(error) });
  }).finally(() => {
    active.delete(id);
  });
});
