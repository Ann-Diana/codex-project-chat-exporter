import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { probeHardLinkSupport } from "./asset-store.mjs";
import { throwIfExportAborted } from "./export-abort.mjs";
import { ExportError } from "./export-error.mjs";

export function sameFileVersion(left, right) {
  return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

export async function acquireExportLock(outputRoot, sourceProtection) {
  const lockPath = path.join(outputRoot, ".codex-export.lock");
  await assertSeparatedOutputPath(lockPath, sourceProtection, { allowMissing: true });
  let handle;
  try {
    handle = await fsp.open(lockPath, "wx");
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() })}\n`, "utf8");
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error?.code === "EEXIST") throw new ExportError("EXPORT_ALREADY_RUNNING", `Another export is already using the output folder: ${path.basename(outputRoot)}`);
    throw new ExportError("EXPORT_LOCK_FAILED", `Could not lock the output folder: ${error?.message || error}`);
  }
  await handle.close();
  const identity = await inspectSeparatedPath(lockPath, { requireRegularFile: true, requireReliableIdentity: true });
  return { path: lockPath, identity };
}

export async function releaseExportLock(lock) {
  await removeOwnedTemporary(lock, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
}

export async function createSourceProtection(files, locations, protectedInputPaths = [], abortSignal = undefined) {
  const rootCanonicalPaths = new Set();
  const fileCanonicalPaths = new Set();
  const fileIdentities = new Set();
  for (const location of locations) {
    throwIfExportAborted(abortSignal);
    const root = await inspectSeparatedPath(location.root, { requireDirectory: true });
    rootCanonicalPaths.add(normalizePathForCompare(root.canonicalPath));
  }
  for (const entry of files) {
    throwIfExportAborted(abortSignal);
    const source = await inspectSeparatedPath(entry.file, { requireRegularFile: true, requireReliableIdentity: true });
    fileCanonicalPaths.add(normalizePathForCompare(source.canonicalPath));
    fileIdentities.add(source.identity);
  }
  for (const protectedInputPath of protectedInputPaths) {
    throwIfExportAborted(abortSignal);
    const input = await inspectSeparatedPath(protectedInputPath, { allowMissing: true, requireRegularFile: true, requireReliableIdentity: true });
    fileCanonicalPaths.add(normalizePathForCompare(input.canonicalPath));
    if (input.identity) fileIdentities.add(input.identity);
  }
  return Object.freeze({ rootCanonicalPaths, fileCanonicalPaths, fileIdentities });
}

async function inspectExportBase(base, sourceProtection, context) {
  const sourceRoots = context.sourceRoots ?? [context.sessionsDir, context.archivedSessionsDir];
  const before = await inspectSeparatedPath(base, { allowMissing: true, rejectAliases: true });
  assertSeparatedFromSources(before, sourceProtection, { rejectSourceDescendants: false });
  if ((context.sessionIndexPath && isPathInside(before.canonicalPath, context.sessionIndexPath)) || sourceRoots.some(root => isPathInside(before.canonicalPath, root))) {
    throw new ExportError("OUTPUT_OVERLAPS_SOURCE", "The export base folder is inside a session source");
  }
  if (before.exists && !before.stat.isDirectory()) throw new ExportError("EXPORT_BASE_UNAVAILABLE", "The selected export base is a file");
  return before;
}

export async function probeExportBase(base, sourceProtection, context) {
  let candidate = await inspectExportBase(base, sourceProtection, context);
  // Probe the destination volume without creating the chosen base or claiming a child.
  while (!candidate.exists) {
    candidate = await inspectSeparatedPath(path.dirname(candidate.absolutePath), { allowMissing: true, rejectAliases: true });
  }
  await probeHardLinkSupport(candidate.canonicalPath, { io: context.assetStoreOptions?.basePreflightIo, abortSignal: context.abortSignal });
}

export async function reserveExportSubdirectory(base, sourceProtection, context) {
  const { abortSignal } = context;
  const sourceRoots = context.sourceRoots ?? [context.sessionsDir, context.archivedSessionsDir];
  const before = await inspectExportBase(base, sourceProtection, context);
  throwIfExportAborted(abortSignal);
  const parent = await ensureSeparatedOutputDirectory(base, sourceProtection, { rejectSourceDescendants: false });
  if (before.exists && !sameReliableFileIdentity(before, parent)) throw new ExportError("UNSAFE_EXPORT_PATH", "The export base folder changed during validation");
  const date = new Date();
  const pad = value => String(value).padStart(2, "0");
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join("-");
  const stem = 'Codex-Export_' + day + '_' + time;
  let name = stem;
  while (true) {
    const currentParent = await inspectSeparatedPath(base, { rejectAliases: true, requireDirectory: true, requireReliableIdentity: true });
    if (!sameReliableFileIdentity(currentParent, parent)) throw new ExportError("UNSAFE_EXPORT_PATH", "The export base folder changed before use");
    const candidate = path.join(parent.canonicalPath, name);
    assertSeparatedFromSources({ canonicalPath: candidate }, sourceProtection);
    if (sourceRoots.some(root => pathsOverlap(candidate, root))) throw new ExportError("OUTPUT_OVERLAPS_SOURCE", "The new export folder overlaps a session source");
    throwIfExportAborted(abortSignal);
    try {
      // Non-recursive mkdir claims a new name atomically across exporter processes.
      await fsp.mkdir(candidate);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      name = stem + "-" + randomUUID();
      continue;
    }
    const created = await inspectSeparatedPath(candidate, { rejectAliases: true, requireDirectory: true, requireReliableIdentity: true });
    assertSeparatedFromSources(created, sourceProtection);
    return created;
  }
}

export async function ensureSeparatedOutputDirectory(directoryPath, sourceProtection, options = {}) {
  const candidate = await inspectSeparatedPath(directoryPath, { allowMissing: true, rejectAliases: true });
  assertSeparatedFromSources(candidate, sourceProtection, options);
  await fsp.mkdir(directoryPath, { recursive: true });
  const created = await inspectSeparatedPath(directoryPath, { rejectAliases: true, requireDirectory: true });
  assertSeparatedFromSources(created, sourceProtection, options);
  return created;
}

export async function assertSeparatedOutputPath(candidatePath, sourceProtection, options = {}) {
  const parent = await inspectSeparatedPath(path.dirname(candidatePath), { rejectAliases: true, requireDirectory: true });
  assertSeparatedFromSources(parent, sourceProtection, { rejectSourceDescendants: false });
  const candidate = await inspectSeparatedPath(candidatePath, { allowMissing: options.allowMissing === true, rejectAliases: true, requireRegularFile: options.requireRegularFile === true, requireReliableIdentity: options.requireReliableIdentity === true });
  assertSeparatedFromSources(candidate, sourceProtection);
  return candidate;
}

export function assertSeparatedFromSources(candidate, sourceProtection, options = {}) {
  const canonicalKey = normalizePathForCompare(candidate.canonicalPath);
  if (sourceProtection.fileCanonicalPaths.has(canonicalKey) || (candidate.identity && sourceProtection.fileIdentities.has(candidate.identity))) {
    throw new ExportError("OUTPUT_OVERLAPS_SOURCE", `Refusing to write an export file that aliases a protected Codex input: ${path.basename(candidate.absolutePath)}`);
  }
  for (const sourceRoot of sourceProtection.rootCanonicalPaths) {
    const insideSource = isPathInside(candidate.canonicalPath, sourceRoot);
    const containsSource = options.rejectSourceDescendants !== false && isPathInside(sourceRoot, candidate.canonicalPath);
    if (insideSource || containsSource) throw new ExportError("OUTPUT_OVERLAPS_SOURCE", `Refusing to write inside or above a Codex session source folder: ${path.basename(candidate.absolutePath)}`);
  }
}

export async function moveExistingOutputAside(destinationPath, destination, sourceProtection) {
  if (!destination.exists) return null;
  assertSeparatedFromSources(destination, sourceProtection);
  const backupPath = `${destinationPath}.previous-${process.pid}-${randomUUID()}`;
  const backup = await assertSeparatedOutputPath(backupPath, sourceProtection, { allowMissing: true });
  if (backup.exists) throw new ExportError("UNSAFE_EXPORT_PATH", `Refusing to reuse an existing export backup file: ${path.basename(backupPath)}`);
  await fsp.rename(destinationPath, backupPath);
  const moved = await assertSeparatedOutputPath(backupPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(destination, moved)) {
    await restoreUnexpectedMove(destinationPath, backupPath, moved, { lstat: fsp.lstat, realpath: fsp.realpath, rename: fsp.rename, stat: fsp.stat });
    throw new ExportError("UNSAFE_EXPORT_PATH", "Existing export destination identity changed while it was moved aside");
  }
  return { path: backupPath, identity: moved };
}

export async function assertPerformanceProfileSeparated(profilePath, outputRoot, sourceProtection) {
  const profile = await inspectSeparatedPath(profilePath, { allowMissing: true, rejectAliases: true });
  assertSeparatedFromSources(profile, sourceProtection);
  const output = await inspectSeparatedPath(outputRoot, { allowMissing: true, rejectAliases: true });
  if (pathsOverlap(profile.canonicalPath, output.canonicalPath)) throw new ExportError("UNSAFE_EXPORT_PATH", "The performance profile must be stored outside the export output folder");
}

export async function assertSeparatedExportRoot(candidateOutputRoot, sourceRoots) {
  const output = await inspectSeparatedPath(candidateOutputRoot, { allowMissing: true, rejectAliases: true });
  for (const sourceRoot of sourceRoots) {
    const source = await inspectSeparatedPath(sourceRoot, { requireDirectory: true });
    if (pathsOverlap(output.canonicalPath, source.canonicalPath)) {
      throw new ExportError("OUTPUT_OVERLAPS_SOURCE", `Refusing to export into or above a Codex session source folder: ${path.basename(candidateOutputRoot)}`);
    }
  }
}

export async function moveExistingDestinationAside(sourceIdentity, destinationPath, io) {
  const destination = await inspectSeparatedPath(destinationPath, { allowMissing: true, io, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!destination.exists) return null;
  assertDistinctPathIdentity(sourceIdentity, destination, "Existing Raw destination aliases its source session file");
  const backupPath = `${destinationPath}.previous-${process.pid}-${randomUUID()}`;
  const backup = await inspectSeparatedPath(backupPath, { allowMissing: true, io, rejectAliases: true });
  if (backup.exists) throw new ExportError("UNSAFE_EXPORT_PATH", `Refusing to reuse an existing raw snapshot backup file: ${path.basename(backupPath)}`);
  await io.rename(destinationPath, backupPath);
  const moved = await inspectSeparatedPath(backupPath, { io, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(destination, moved)) {
    await restoreUnexpectedMove(destinationPath, backupPath, moved, io);
    throw new ExportError("UNSAFE_EXPORT_PATH", "Existing Raw destination identity changed while it was moved aside");
  }
  return { path: backupPath, identity: moved };
}

export async function rollbackPublishedDestination(destinationPath, publishedIdentity, previousDestination, io) {
  if (!publishedIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", "Published Raw destination identity was not established");
  const current = await inspectSeparatedPath(destinationPath, { io, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(publishedIdentity, current)) throw new ExportError("UNSAFE_EXPORT_PATH", "Published Raw destination was replaced before rollback");
  const failedPath = `${destinationPath}.failed-${process.pid}-${randomUUID()}`;
  const failedCandidate = await inspectSeparatedPath(failedPath, { allowMissing: true, io, rejectAliases: true });
  if (failedCandidate.exists) throw new ExportError("UNSAFE_EXPORT_PATH", `Refusing to reuse an existing failed snapshot path: ${path.basename(failedPath)}`);
  await io.rename(destinationPath, failedPath);
  const failedIdentity = await inspectSeparatedPath(failedPath, { io, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(publishedIdentity, failedIdentity)) {
    await restoreUnexpectedMove(destinationPath, failedPath, failedIdentity, io);
    throw new ExportError("UNSAFE_EXPORT_PATH", "Published Raw destination identity changed during rollback");
  }
  if (previousDestination) await restorePreviousDestination(destinationPath, previousDestination, io);
  await removeOwnedTemporary({ path: failedPath, identity: failedIdentity }, io);
}

export async function restorePreviousDestination(destinationPath, previousDestination, io) {
  const destination = await inspectSeparatedPath(destinationPath, { allowMissing: true, io, rejectAliases: true });
  if (destination.exists) throw new ExportError("UNSAFE_EXPORT_PATH", "Refusing to overwrite a destination while restoring the previous Raw snapshot");
  const previous = await inspectSeparatedPath(previousDestination.path, { io, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(previousDestination.identity, previous)) throw new ExportError("UNSAFE_EXPORT_PATH", "Previous Raw destination identity changed before restoration");
  await io.rename(previousDestination.path, destinationPath);
}

async function restoreUnexpectedMove(destinationPath, movedPath, movedIdentity, io) {
  const destination = await inspectSeparatedPath(destinationPath, { allowMissing: true, io, rejectAliases: true });
  if (destination.exists) throw new ExportError("UNSAFE_EXPORT_PATH", "Could not restore a moved file because the destination was replaced");
  const moved = await inspectSeparatedPath(movedPath, { io, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(movedIdentity, moved)) throw new ExportError("UNSAFE_EXPORT_PATH", "Could not restore a moved file because its identity changed");
  await io.rename(movedPath, destinationPath);
}

export async function removeOwnedTemporary(owned, io) {
  if (!owned) return;
  const current = await inspectSeparatedPath(owned.path, { io, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(owned.identity, current)) throw new ExportError("UNSAFE_EXPORT_PATH", `Refusing to remove a temporary file whose identity changed: ${path.basename(owned.path)}`);
  await io.rm(owned.path);
}

export async function inspectSeparatedPath(candidatePath, options = {}) {
  const io = { lstat: fsp.lstat, realpath: fsp.realpath, stat: fsp.stat, statIdentity: (file) => fsp.stat(file, { bigint: true }), ...options.io };
  const absolutePath = path.resolve(candidatePath);
  let lstat;
  try {
    lstat = await io.lstat(absolutePath);
  } catch (error) {
    if (error?.code !== "ENOENT" || !options.allowMissing) throw new ExportError("UNSAFE_EXPORT_PATH", `Could not inspect path separation for ${path.basename(candidatePath)}: ${error?.message || error}`);
  }
  if (lstat) {
    if (lstat.isSymbolicLink()) throw new ExportError("UNSAFE_EXPORT_PATH", `Symbolic-link or junction path is not accepted for snapshot publication: ${path.basename(candidatePath)}`);
    const canonicalPath = await io.realpath(absolutePath);
    if (options.rejectAliases && !sameCanonicalPath(canonicalPath, absolutePath)) {
      throw new ExportError("UNSAFE_EXPORT_PATH", `Output path resolves through a symbolic-link, junction or alias component: ${path.basename(candidatePath)}`);
    }
    const [stat, identityStat] = await Promise.all([io.stat(canonicalPath), io.statIdentity(canonicalPath)]);
    if (options.requireRegularFile && !stat.isFile()) throw new ExportError("UNSAFE_EXPORT_PATH", `Expected a regular file while checking path separation: ${path.basename(candidatePath)}`);
    if (options.requireDirectory && !stat.isDirectory()) throw new ExportError("UNSAFE_EXPORT_PATH", `Expected a directory while checking path separation: ${path.basename(candidatePath)}`);
    const identity = reliableFileIdentity(identityStat);
    if (options.requireReliableIdentity && !identity) throw new ExportError("UNSAFE_EXPORT_PATH", `Reliable file identity is unavailable for ${path.basename(candidatePath)}`);
    return { absolutePath, canonicalPath, exists: true, identity, stat };
  }
  const canonicalPath = await canonicalizeMissingPath(absolutePath, io);
  if (options.rejectAliases && !sameCanonicalPath(canonicalPath, absolutePath)) {
    throw new ExportError("UNSAFE_EXPORT_PATH", `Output path resolves through a symbolic-link, junction or alias component: ${path.basename(candidatePath)}`);
  }
  return { absolutePath, canonicalPath, exists: false, identity: null, stat: null };
}

async function canonicalizeMissingPath(absolutePath, io) {
  let ancestor = absolutePath;
  const suffix = [];
  while (true) {
    try {
      const lstat = await io.lstat(ancestor);
      if (lstat.isSymbolicLink()) throw new ExportError("UNSAFE_EXPORT_PATH", `Symbolic-link or junction ancestor is not accepted: ${path.basename(ancestor)}`);
      const realAncestor = await io.realpath(ancestor);
      return path.join(realAncestor, ...suffix);
    } catch (error) {
      if (error instanceof ExportError) throw error;
      if (error?.code !== "ENOENT") throw new ExportError("UNSAFE_EXPORT_PATH", `Could not resolve path separation for ${path.basename(absolutePath)}: ${error?.message || error}`);
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new ExportError("UNSAFE_EXPORT_PATH", `No existing ancestor could be resolved for ${path.basename(absolutePath)}`);
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

export function reliableFileIdentity(stat) {
  if (typeof stat?.dev === "bigint" && typeof stat?.ino === "bigint") {
    if (stat.dev < 0n || stat.ino <= 0n) return null;
    return `${stat.dev}:${stat.ino}`;
  }
  if (!Number.isSafeInteger(stat?.dev) || !Number.isSafeInteger(stat?.ino) || stat.dev < 0 || stat.ino <= 0) return null;
  return `${stat.dev}:${stat.ino}`;
}

export async function filesHaveIdenticalVerifiedBytes(leftPath, leftIdentity, rightPath, rightIdentity, sourceProtection) {
  const leftBefore = await assertSeparatedOutputPath(leftPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
  const rightBefore = await assertSeparatedOutputPath(rightPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(leftIdentity, leftBefore) || !sameReliableFileIdentity(rightIdentity, rightBefore)) {
    throw new ExportError("UNSAFE_EXPORT_PATH", "An export file changed before byte comparison");
  }
  if (leftBefore.stat.size !== rightBefore.stat.size) return false;
  const [leftHash, rightHash] = await Promise.all([sha256File(leftPath), sha256File(rightPath)]);
  const leftAfter = await assertSeparatedOutputPath(leftPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
  const rightAfter = await assertSeparatedOutputPath(rightPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(leftBefore, leftAfter) || !sameReliableFileIdentity(rightBefore, rightAfter)
    || !sameFileVersion(leftBefore.stat, leftAfter.stat) || !sameFileVersion(rightBefore.stat, rightAfter.stat)) {
    throw new ExportError("UNSAFE_EXPORT_PATH", "An export file changed during byte comparison");
  }
  return leftHash === rightHash;
}

export function sameReliableFileIdentity(left, right) {
  return Boolean(left?.identity && right?.identity && left.identity === right.identity);
}

export function assertDistinctPathIdentity(left, right, message) {
  if (sameCanonicalPath(left.canonicalPath, right.canonicalPath) || sameReliableFileIdentity(left, right)) throw new ExportError("OUTPUT_OVERLAPS_SOURCE", message);
  if (left.exists && right.exists && (!left.identity || !right.identity)) throw new ExportError("UNSAFE_EXPORT_PATH", "Reliable file identity is required to prove source and destination separation");
}

export function sameCanonicalPath(left, right) {
  return normalizePathForCompare(left) === normalizePathForCompare(right);
}

function pathsOverlap(left, right) {
  return isPathInside(left, right) || isPathInside(right, left);
}

export async function sha256File(file, abortSignal = undefined) {
  const hash = createHash("sha256");
  const input = fs.createReadStream(file);
  for await (const chunk of input) {
    throwIfExportAborted(abortSignal);
    hash.update(chunk);
  }
  throwIfExportAborted(abortSignal);
  return hash.digest("hex");
}

export function normalizePathForCompare(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInside(candidate, root) {
  const normalizedCandidate = normalizePathForCompare(candidate);
  const normalizedRoot = normalizePathForCompare(root);
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

export function toPosixPath(value) { return String(value || "").split(path.sep).join("/"); }
