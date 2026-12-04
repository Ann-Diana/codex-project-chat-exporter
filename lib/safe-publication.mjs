import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Writable } from "node:stream";

import { throwIfExportAborted } from "./export-abort.mjs";
import { ExportError } from "./export-error.mjs";
import { assertGenerationDestinationWritable, isCanonicalIsoTimestamp, previousRawSession } from "./export-generation.mjs";
import {
  assertDistinctPathIdentity,
  assertSeparatedOutputPath,
  filesHaveIdenticalVerifiedBytes,
  inspectSeparatedPath,
  moveExistingDestinationAside,
  moveExistingOutputAside,
  reliableFileIdentity,
  removeOwnedTemporary,
  restorePreviousDestination,
  rollbackPublishedDestination,
  sameCanonicalPath,
  sameFileVersion,
  sameReliableFileIdentity,
  sha256File,
} from "./path-safety.mjs";

export const RAW_COPY_STATUS = Object.freeze({
  VERIFIED_AT_EXPORT: "VERIFIED_AT_EXPORT",
  NOT_INCLUDED: "NOT_INCLUDED",
});

export async function copyStableRawSnapshot(sourcePath, destinationPath, options = {}) {
  const io = { copyOpenedFile: (source, destination, size) => copyOpenedFile(source, destination, size, options.abortSignal), hashFile: (file) => sha256File(file, options.abortSignal), link: fsp.link, lstat: fsp.lstat, open: fsp.open, realpath: fsp.realpath, rename: fsp.rename, rm: fsp.rm, stat: fsp.stat, statIdentity: (file) => fsp.stat(file, { bigint: true }), ...options.io };
  const maxAttempts = Math.max(1, options.maxAttempts || 3);
  const diagnostic = typeof options.diagnostic === "function" ? options.diagnostic : () => {};
  const diagnosticContext = options.diagnosticContext || {};
  throwIfExportAborted(options.abortSignal);
  const sourceIdentity = await inspectSeparatedPath(sourcePath, { io, requireRegularFile: true, requireReliableIdentity: true });
  await assertSnapshotDestinationSeparated(sourceIdentity, destinationPath, io);
  const generationDestination = options.generation ? await assertGenerationDestinationWritable(destinationPath, options.generation) : null;
  await fsp.mkdir(path.dirname(destinationPath), { recursive: true });
  let lastReason = "source changed during export";
  let routingSnapshotReusable = isStableRoutingSnapshot(options.routingSnapshot);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfExportAborted(options.abortSignal);
    options.profiler?.recordSnapshotAttempt(options.profileSession);
    const attemptStartedAt = performance.now();
    diagnostic("snapshot_attempt_start", { ...diagnosticContext, attempt });
    const temporaryPath = options.makeTemporaryPath
      ? options.makeTemporaryPath({ destinationPath, attempt })
      : `${destinationPath}.partial-${process.pid}-${attempt}-${randomUUID()}`;
    let published = false;
    let temporaryOwned = false;
    let previousDestination = null;
    let publishedIdentity = null;
    let destinationCompromised = false;
    await assertSnapshotTemporarySeparated(sourceIdentity, destinationPath, temporaryPath, io);
    try {
      const before = await timedSnapshotStat(sourcePath, "source_before_copy", attempt);
      if (before.identity !== sourceIdentity.identity) throw new ExportError("UNSAFE_EXPORT_PATH", "The source session identity changed before snapshot copying");
      let sourceSha256 = "";
      let sourceHashBasis = "FALLBACK";
      if (routingSnapshotReusable && routingSnapshotMatches(options.routingSnapshot, before)) {
        sourceSha256 = options.routingSnapshot.sha256;
        sourceHashBasis = "ROUTING";
        diagnostic("source_hash_reused", { ...diagnosticContext, attempt, bytes: before.size });
      } else {
        const sourceHashBefore = await timedSnapshotStat(sourcePath, "source_before_hash", attempt);
        const sourceHashStart = performance.now();
        diagnostic("source_hash_start", { ...diagnosticContext, attempt, stage: "fallback" });
        sourceSha256 = await io.hashFile(sourcePath);
        throwIfExportAborted(options.abortSignal);
        const sourceHashMs = performance.now() - sourceHashStart;
        diagnostic("source_hash_end", { ...diagnosticContext, attempt, stage: "fallback", duration_ms: roundMs(sourceHashMs), bytes: sourceHashBefore.size });
        options.profiler?.addPhase("source_hashing", sourceHashMs, sourceHashBefore.size, 0);
        options.profiler?.recordSession(options.profileSession, "source_hash_ms", sourceHashMs, sourceHashBefore.size, 0);
        const sourceHashAfter = await timedSnapshotStat(sourcePath, "source_after_hash", attempt);
        if (sourceHashBefore.identity !== sourceIdentity.identity || sourceHashAfter.identity !== sourceIdentity.identity || !sameFileVersion(sourceHashBefore, sourceHashAfter) || !sameFileVersion(before, sourceHashAfter)) {
          lastReason = "source size or modification time changed while calculating its hash";
          routingSnapshotReusable = false;
          diagnostic("snapshot_attempt_end", { ...diagnosticContext, attempt, status: "RETRY", reason: "SOURCE_CHANGED", duration_ms: roundMs(performance.now() - attemptStartedAt) });
          if (attempt < maxAttempts) options.profiler?.recordSnapshotRetryCount(1);
          continue;
        }
      }
      if (options.requiredSourceSha256 && sourceSha256 !== options.requiredSourceSha256) {
        throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "The selected session changed after the project inventory was read; select it again");
      }
      if (options.beforeCopy) await options.beforeCopy({ attempt, sourcePath, temporaryPath, sourceHashBasis });
      throwIfExportAborted(options.abortSignal);
      const copyStart = performance.now();
      diagnostic("snapshot_copy_start", { ...diagnosticContext, attempt });
      let sourceHandle;
      let temporaryHandle;
      try {
        sourceHandle = await io.open(sourcePath, "r");
        const openedSourceStat = await sourceHandle.stat({ bigint: true });
        if (!openedSourceStat.isFile() || reliableFileIdentity(openedSourceStat) !== sourceIdentity.identity) {
          throw new ExportError("UNSAFE_EXPORT_PATH", "The opened source session does not match the validated source file");
        }
        temporaryHandle = await io.open(temporaryPath, "wx");
        const openedTemporaryStat = await temporaryHandle.stat({ bigint: true });
        if (!openedTemporaryStat.isFile()) throw new ExportError("UNSAFE_EXPORT_PATH", `Expected a regular raw snapshot temporary file: ${path.basename(temporaryPath)}`);
        const openedTemporaryIdentity = reliableFileIdentity(openedTemporaryStat);
        if (!openedTemporaryIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", `Reliable file identity is unavailable for ${path.basename(temporaryPath)}`);
        if (openedTemporaryIdentity === sourceIdentity.identity) throw new ExportError("OUTPUT_OVERLAPS_SOURCE", "Raw temporary file aliases its source session file");
        temporaryOwned = { path: temporaryPath, identity: { identity: openedTemporaryIdentity } };
        await io.copyOpenedFile(sourceHandle, temporaryHandle, before.size);
        throwIfExportAborted(options.abortSignal);
        const writtenTemporaryStat = await temporaryHandle.stat({ bigint: true });
        if (reliableFileIdentity(writtenTemporaryStat) !== openedTemporaryIdentity) {
          throw new ExportError("UNSAFE_EXPORT_PATH", `Raw temporary file identity changed while copying: ${path.basename(temporaryPath)}`);
        }
      } finally {
        await temporaryHandle?.close().catch(() => {});
        await sourceHandle?.close().catch(() => {});
      }
      const copiedIdentity = await inspectSeparatedPath(temporaryPath, { io, requireRegularFile: true, requireReliableIdentity: true });
      if (!sameReliableFileIdentity(temporaryOwned?.identity, copiedIdentity)) {
        temporaryOwned = null;
        throw new ExportError("UNSAFE_EXPORT_PATH", `Raw temporary file was replaced after copying: ${path.basename(temporaryPath)}`);
      }
      assertDistinctPathIdentity(sourceIdentity, copiedIdentity, "Raw temporary file aliases its source session file");
      const copiedStat = await timedSnapshotStat(temporaryPath, "temporary_after_copy", attempt);
      const copyMs = performance.now() - copyStart;
      diagnostic("snapshot_copy_end", { ...diagnosticContext, attempt, duration_ms: roundMs(copyMs), bytes: copiedStat.size });
      options.profiler?.addPhase("raw_snapshot_copy", copyMs, before.size, copiedStat.size);
      options.profiler?.recordSession(options.profileSession, "raw_copy_ms", copyMs, before.size, copiedStat.size);
      if (options.afterCopy) await options.afterCopy({ attempt, sourcePath, temporaryPath });
      const afterCopy = await timedSnapshotStat(sourcePath, "source_after_copy", attempt);
      const stableMetadata = afterCopy.identity === sourceIdentity.identity && sameFileVersion(before, afterCopy) && copiedStat.size === before.size;
      if (stableMetadata) {
        if (options.beforeExportVerification) await options.beforeExportVerification({ attempt, sourcePath, temporaryPath });
        const publicationCandidate = await inspectSeparatedPath(temporaryPath, { io, requireRegularFile: true, requireReliableIdentity: true });
        if (!sameReliableFileIdentity(temporaryOwned?.identity, publicationCandidate)) {
          temporaryOwned = null;
          throw new ExportError("UNSAFE_EXPORT_PATH", `Raw temporary file was replaced before publication: ${path.basename(temporaryPath)}`);
        }
        assertDistinctPathIdentity(sourceIdentity, publicationCandidate, "Raw temporary file aliases its source session file");
        if (options.generation) {
          const currentDestination = await inspectSeparatedPath(destinationPath, { allowMissing: true, io, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
          if (generationDestination.exists !== currentDestination.exists || (generationDestination.exists && !sameReliableFileIdentity(generationDestination, currentDestination))) {
            throw new ExportError("UNSAFE_EXPORT_PATH", `Raw destination changed before reuse verification: ${path.basename(destinationPath)}`);
          }
          if (currentDestination.exists) {
            assertDistinctPathIdentity(sourceIdentity, currentDestination, "Existing Raw destination aliases its source session file");
            const exportedBeforeVerification = await timedSnapshotStat(destinationPath, "published_before_verification", attempt);
            if (exportedBeforeVerification.identity !== currentDestination.identity) {
              throw new ExportError("UNSAFE_EXPORT_PATH", `Existing Raw destination changed before verification: ${path.basename(destinationPath)}`);
            }
            const exportHashStart = performance.now();
            const exportHashStage = options.verifyPublishedSnapshot ? "snapshot_parse" : "snapshot";
            diagnostic("export_hash_start", { ...diagnosticContext, attempt, stage: exportHashStage });
            let verification;
            try {
              verification = options.verifyPublishedSnapshot
                ? await options.verifyPublishedSnapshot(destinationPath)
                : { sha256: await io.hashFile(destinationPath), sizeBytes: exportedBeforeVerification.size, stable: true, value: null };
            } catch (error) {
              throw new ExportError("EXPORT_DESTINATION_COLLISION", `Refusing to replace an existing Raw file that cannot be verified as the stable source: ${path.basename(destinationPath)}`);
            }
            const exportHashMs = performance.now() - exportHashStart;
            diagnostic("export_hash_end", { ...diagnosticContext, attempt, stage: exportHashStage, duration_ms: roundMs(exportHashMs), bytes: verification.sizeBytes ?? exportedBeforeVerification.size });
            if (!options.verifyPublishedSnapshot) {
              options.profiler?.addPhase("export_hashing", exportHashMs, exportedBeforeVerification.size, 0);
              options.profiler?.recordSession(options.profileSession, "snapshot_hash_ms", exportHashMs, exportedBeforeVerification.size, 0);
            }
            const exportedAfterVerification = await timedSnapshotStat(destinationPath, "published_after_verification", attempt);
            if (exportedAfterVerification.identity !== currentDestination.identity) {
              throw new ExportError("UNSAFE_EXPORT_PATH", `Existing Raw destination changed during verification: ${path.basename(destinationPath)}`);
            }
            const exportedStable = verification.stable !== false && sameFileVersion(exportedBeforeVerification, exportedAfterVerification);
            if (!exportedStable || verification.sizeBytes !== before.size || verification.sha256 !== sourceSha256) {
              throw new ExportError("EXPORT_DESTINATION_COLLISION", `Refusing to replace an existing Raw file whose bytes do not match the stable source: ${path.basename(destinationPath)}`);
            }
            await removeOwnedTemporary(temporaryOwned, io);
            temporaryOwned = null;
            const previousSession = previousRawSession(options.generation, destinationPath);
            const verifiedAt = previousSession?.raw_sha256 === verification.sha256 && isCanonicalIsoTimestamp(previousSession.raw_verified_at)
              ? previousSession.raw_verified_at
              : new Date().toISOString();
            diagnostic("snapshot_attempt_end", { ...diagnosticContext, attempt, status: "STABLE", duration_ms: roundMs(performance.now() - attemptStartedAt) });
            return {
              sha256: verification.sha256,
              sizeBytes: exportedAfterVerification.size,
              sourceAfterMtimeMs: afterCopy.mtimeMs,
              sourceAfterSizeBytes: afterCopy.size,
              sourceBeforeMtimeMs: before.mtimeMs,
              sourceBeforeSizeBytes: before.size,
              attempts: attempt,
              sourceHashBasis,
              verificationValue: verification.value || null,
              copyStatus: RAW_COPY_STATUS.VERIFIED_AT_EXPORT,
              verifiedAt,
            };
          }
        }
        const runOwnedIdentity = temporaryOwned.identity;
        if (options.generation) {
          await io.link(temporaryPath, destinationPath);
        } else {
          previousDestination = await moveExistingDestinationAside(sourceIdentity, destinationPath, io);
          await io.rename(temporaryPath, destinationPath);
          temporaryOwned = null;
        }
        publishedIdentity = await inspectSeparatedPath(destinationPath, { io, requireRegularFile: true, requireReliableIdentity: true });
        if (!sameReliableFileIdentity(runOwnedIdentity, publishedIdentity)) {
          destinationCompromised = true;
          publishedIdentity = null;
          throw new ExportError("UNSAFE_EXPORT_PATH", `Published Raw destination was replaced during publication: ${path.basename(destinationPath)}`);
        }
        assertDistinctPathIdentity(sourceIdentity, publishedIdentity, "Published Raw destination aliases its source session file");
        if (options.generation) {
          await removeOwnedTemporary(temporaryOwned, io);
          temporaryOwned = null;
        }
        published = true;
        const exportedBeforeVerification = await timedSnapshotStat(destinationPath, "published_before_verification", attempt);
        if (exportedBeforeVerification.identity !== publishedIdentity.identity) {
          destinationCompromised = true;
          published = false;
          publishedIdentity = null;
          throw new ExportError("UNSAFE_EXPORT_PATH", `Published Raw destination changed before verification: ${path.basename(destinationPath)}`);
        }
        const exportHashStart = performance.now();
        const exportHashStage = options.verifyPublishedSnapshot ? "snapshot_parse" : "snapshot";
        diagnostic("export_hash_start", { ...diagnosticContext, attempt, stage: exportHashStage });
        const verification = options.verifyPublishedSnapshot
          ? await options.verifyPublishedSnapshot(destinationPath)
          : { sha256: await io.hashFile(destinationPath), sizeBytes: exportedBeforeVerification.size, stable: true, value: null };
        const exportHashMs = performance.now() - exportHashStart;
        diagnostic("export_hash_end", { ...diagnosticContext, attempt, stage: exportHashStage, duration_ms: roundMs(exportHashMs), bytes: verification.sizeBytes ?? exportedBeforeVerification.size });
        if (!options.verifyPublishedSnapshot) {
          options.profiler?.addPhase("export_hashing", exportHashMs, exportedBeforeVerification.size, 0);
          options.profiler?.recordSession(options.profileSession, "snapshot_hash_ms", exportHashMs, exportedBeforeVerification.size, 0);
        }
        const exportedAfterVerification = await timedSnapshotStat(destinationPath, "published_after_verification", attempt);
        if (exportedAfterVerification.identity !== publishedIdentity.identity) {
          destinationCompromised = true;
          published = false;
          publishedIdentity = null;
          throw new ExportError("UNSAFE_EXPORT_PATH", `Published Raw destination changed during verification: ${path.basename(destinationPath)}`);
        }
        const exportedStable = verification.stable !== false && sameFileVersion(exportedBeforeVerification, exportedAfterVerification);
        if (exportedStable && verification.sizeBytes === before.size && verification.sha256 === sourceSha256) {
          await removeOwnedTemporary(previousDestination, io);
          previousDestination = null;
          diagnostic("snapshot_attempt_end", { ...diagnosticContext, attempt, status: "STABLE", duration_ms: roundMs(performance.now() - attemptStartedAt) });
          return {
            sha256: verification.sha256,
            sizeBytes: exportedAfterVerification.size,
            sourceAfterMtimeMs: afterCopy.mtimeMs,
            sourceAfterSizeBytes: afterCopy.size,
            sourceBeforeMtimeMs: before.mtimeMs,
            sourceBeforeSizeBytes: before.size,
            attempts: attempt,
            sourceHashBasis,
            verificationValue: verification.value || null,
            copyStatus: RAW_COPY_STATUS.VERIFIED_AT_EXPORT,
            verifiedAt: new Date().toISOString(),
          };
        }
        lastReason = exportedStable ? "published bytes differ from the stable source hash" : "published snapshot changed while it was verified";
        routingSnapshotReusable = false;
        diagnostic("snapshot_attempt_end", { ...diagnosticContext, attempt, status: "RETRY", reason: exportedStable ? "HASH_MISMATCH" : "EXPORT_CHANGED", duration_ms: roundMs(performance.now() - attemptStartedAt) });
        await rollbackPublishedDestination(destinationPath, publishedIdentity, previousDestination, io);
        previousDestination = null;
        published = false;
      } else {
        lastReason = copiedStat.size === before.size ? "source size or modification time changed" : "copied snapshot size differs from the source";
        routingSnapshotReusable = false;
        diagnostic("snapshot_attempt_end", { ...diagnosticContext, attempt, status: "RETRY", reason: copiedStat.size === before.size ? "SOURCE_CHANGED" : "COPY_INCOMPLETE", duration_ms: roundMs(performance.now() - attemptStartedAt) });
      }
    } catch (error) {
      diagnostic("snapshot_attempt_end", { ...diagnosticContext, attempt, status: "ERROR", error_code: error?.code || "UNKNOWN", duration_ms: roundMs(performance.now() - attemptStartedAt) });
      if (published) {
        try {
          await rollbackPublishedDestination(destinationPath, publishedIdentity, previousDestination, io);
          previousDestination = null;
        } catch (rollbackError) {
          throw new ExportError("UNSAFE_EXPORT_PATH", `Could not safely roll back the published raw snapshot: ${rollbackError?.message || rollbackError}`);
        }
      }
      if (destinationCompromised) {
        throw new ExportError("UNSAFE_EXPORT_PATH", `The Raw destination changed during publication and was left untouched for manual inspection: ${path.basename(destinationPath)}`);
      }
      if (temporaryOwned) await removeOwnedTemporary(temporaryOwned, io);
      if (previousDestination) await restorePreviousDestination(destinationPath, previousDestination, io);
      if (error instanceof ExportError || error?.code === "EXPORT_CANCELLED") throw error;
      if (["EACCES", "EBUSY", "EPERM"].includes(error?.code)) throw new ExportError("SOURCE_SNAPSHOT_LOCKED", `Could not create a stable raw snapshot because the source file is locked or inaccessible: ${path.basename(sourcePath)}`);
      throw new ExportError("SOURCE_SNAPSHOT_FAILED", `Could not create a stable raw snapshot for ${path.basename(sourcePath)}: ${error?.message || error}`);
    }
    if (temporaryOwned) await removeOwnedTemporary(temporaryOwned, io);
    if (attempt < maxAttempts) options.profiler?.recordSnapshotRetryCount(1);
  }

  throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", `Could not create a stable raw snapshot because ${lastReason}: ${path.basename(sourcePath)}`);

  async function timedSnapshotStat(file, checkpoint, attempt) {
    throwIfExportAborted(options.abortSignal);
    const startedAt = performance.now();
    const [stat, identityStat] = await Promise.all([io.stat(file), io.statIdentity(file)]);
    const durationMs = performance.now() - startedAt;
    options.profiler?.addPhase("snapshot_stability_checks", durationMs);
    options.profiler?.recordSession(options.profileSession, "snapshot_stability_check_ms", durationMs);
    diagnostic("snapshot_stability_check", { ...diagnosticContext, attempt, checkpoint, duration_ms: roundMs(durationMs), size_bytes: stat.size });
    return { identity: reliableFileIdentity(identityStat), mtimeMs: stat.mtimeMs, size: stat.size };
  }
}

async function copyOpenedFile(sourceHandle, destinationHandle, expectedSize, abortSignal = undefined) {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  while (position < expectedSize) {
    throwIfExportAborted(abortSignal);
    const requested = Math.min(buffer.length, expectedSize - position);
    const { bytesRead } = await sourceHandle.read(buffer, 0, requested, position);
    if (bytesRead === 0) break;
    let written = 0;
    while (written < bytesRead) {
      throwIfExportAborted(abortSignal);
      const result = await destinationHandle.write(buffer, written, bytesRead - written, position + written);
      if (result.bytesWritten === 0) throw new Error("Could not write the complete raw snapshot temporary file");
      written += result.bytesWritten;
    }
    position += bytesRead;
  }
  if (position !== expectedSize) throw new Error("Copied raw snapshot size differs from the validated source size");
}

function isStableRoutingSnapshot(snapshot) {
  return Boolean(snapshot?.stable
    && snapshot.sha256
    && Number.isFinite(snapshot.beforeSizeBytes)
    && Number.isFinite(snapshot.beforeMtimeMs)
    && snapshot.beforeSizeBytes === snapshot.afterSizeBytes
    && snapshot.beforeMtimeMs === snapshot.afterMtimeMs);
}

function routingSnapshotMatches(snapshot, stat) {
  return isStableRoutingSnapshot(snapshot)
    && snapshot.afterSizeBytes === stat.size
    && snapshot.afterMtimeMs === stat.mtimeMs;
}

export function createFileHandleWritable(handle) {
  return new Writable({
    write(chunk, encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      writeCompleteBuffer(handle, bytes).then(() => callback(), callback);
    },
  });
}

async function writeCompleteBuffer(handle, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null);
    if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0) throw new ExportError("EXPORT_WRITE_FAILED", "PDF stream made no progress while writing its temporary file");
    offset += bytesWritten;
  }
}

export async function writeSeparatedOutputFile(destinationPath, sourceProtection, writer, generation = null) {
  throwIfExportAborted(generation?.abortSignal);
  const generationDestination = generation ? await assertGenerationDestinationWritable(destinationPath, generation) : null;
  const destinationBefore = await assertSeparatedOutputPath(destinationPath, sourceProtection, { allowMissing: true, requireRegularFile: true, requireReliableIdentity: true });
  const temporaryPath = `${destinationPath}.partial-${process.pid}-${randomUUID()}`;
  await assertSeparatedOutputPath(temporaryPath, sourceProtection, { allowMissing: true });
  let handle;
  let temporaryOwned = null;
  let previousDestination = null;
  let publishedIdentity = null;
  try {
    handle = await fsp.open(temporaryPath, "wx");
    const openedStat = await handle.stat({ bigint: true });
    if (!openedStat.isFile()) throw new ExportError("UNSAFE_EXPORT_PATH", `Expected a regular export file: ${path.basename(destinationPath)}`);
    const openedIdentity = reliableFileIdentity(openedStat);
    if (!openedIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", `Reliable file identity is unavailable for ${path.basename(temporaryPath)}`);
    temporaryOwned = { path: temporaryPath, identity: { identity: openedIdentity } };
    await writer(handle, temporaryPath);
    throwIfExportAborted(generation?.abortSignal);
    const writtenStat = await handle.stat({ bigint: true });
    if (reliableFileIdentity(writtenStat) !== openedIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", `Export destination identity changed while writing: ${path.basename(destinationPath)}`);
    await handle.close();
    handle = null;
    const temporary = await assertSeparatedOutputPath(temporaryPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
    if (temporary.identity !== openedIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", `Temporary export file was replaced before publication: ${path.basename(destinationPath)}`);
    temporaryOwned = { path: temporaryPath, identity: temporary };
    const currentDestination = await assertSeparatedOutputPath(destinationPath, sourceProtection, { allowMissing: true, requireRegularFile: true, requireReliableIdentity: true });
    throwIfExportAborted(generation?.abortSignal);
    if (destinationBefore.exists !== currentDestination.exists || (destinationBefore.exists && !sameReliableFileIdentity(destinationBefore, currentDestination))) {
      throw new ExportError("UNSAFE_EXPORT_PATH", `Export destination changed before publication: ${path.basename(destinationPath)}`);
    }
    if (generation && currentDestination.exists) {
      if (!generationDestination.exists || !sameReliableFileIdentity(generationDestination, currentDestination)) {
        throw new ExportError("UNSAFE_EXPORT_PATH", `Export destination changed before reuse verification: ${path.basename(destinationPath)}`);
      }
      const identical = await filesHaveIdenticalVerifiedBytes(temporaryPath, temporary, destinationPath, currentDestination, sourceProtection);
      if (!identical) throw new ExportError("EXPORT_DESTINATION_COLLISION", `Refusing to replace an existing export file whose bytes differ: ${path.basename(destinationPath)}`);
      await removeOwnedTemporary(temporaryOwned, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
      temporaryOwned = null;
      return;
    }
    if (!generation) previousDestination = await moveExistingOutputAside(destinationPath, currentDestination, sourceProtection);
    throwIfExportAborted(generation?.abortSignal);
    await fsp.link(temporaryPath, destinationPath);
    publishedIdentity = await assertSeparatedOutputPath(destinationPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
    if (publishedIdentity.identity !== openedIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", `Published export file does not match its temporary file: ${path.basename(destinationPath)}`);
    await removeOwnedTemporary(temporaryOwned, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
    temporaryOwned = null;
    await removeOwnedTemporary(previousDestination, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
    previousDestination = null;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (publishedIdentity) {
      await rollbackPublishedDestination(destinationPath, publishedIdentity, previousDestination, { lstat: fsp.lstat, realpath: fsp.realpath, rename: fsp.rename, rm: fsp.rm, stat: fsp.stat });
      previousDestination = null;
    }
    if (temporaryOwned) await removeOwnedTemporary(temporaryOwned, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
    if (previousDestination) await restorePreviousDestination(destinationPath, previousDestination, { lstat: fsp.lstat, realpath: fsp.realpath, rename: fsp.rename, stat: fsp.stat });
    throw error;
  }
}

async function assertSnapshotDestinationSeparated(sourceIdentity, destinationPath, io) {
  const destination = await inspectSeparatedPath(destinationPath, { allowMissing: true, io, rejectAliases: true });
  assertDistinctPathIdentity(sourceIdentity, destination, "Raw destination aliases its source session file");
}

async function assertSnapshotTemporarySeparated(sourceIdentity, destinationPath, temporaryPath, io) {
  const destination = await inspectSeparatedPath(destinationPath, { allowMissing: true, io, rejectAliases: true });
  const temporary = await inspectSeparatedPath(temporaryPath, { allowMissing: true, io, rejectAliases: true });
  if (temporary.exists) throw new ExportError("UNSAFE_EXPORT_PATH", `Refusing to reuse an existing raw snapshot temporary file: ${path.basename(temporaryPath)}`);
  assertDistinctPathIdentity(sourceIdentity, destination, "Raw destination aliases its source session file");
  assertDistinctPathIdentity(sourceIdentity, temporary, "Raw temporary path aliases its source session file");
  if (sameCanonicalPath(destination.canonicalPath, temporary.canonicalPath)) throw new ExportError("UNSAFE_EXPORT_PATH", "Raw destination and temporary path resolve to the same path");
}

export function roundMs(value) {
  return Math.round(Number(value || 0) * 1000) / 1000;
}
