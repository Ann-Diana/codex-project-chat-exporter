import { PRODUCT_NAME } from "./product-name.mjs";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

import { ASSET_EXTENSIONS } from "./asset-store.mjs";
import { throwIfExportAborted } from "./export-abort.mjs";
import { ExportError } from "./export-error.mjs";
import {
  assertSeparatedFromSources,
  assertSeparatedOutputPath,
  inspectSeparatedPath,
  isPathInside,
  reliableFileIdentity,
  removeOwnedTemporary,
  sameCanonicalPath,
  sameFileVersion,
  sameReliableFileIdentity,
  toPosixPath,
} from "./path-safety.mjs";
import { isCompressedRolloutPath } from "./rollout-source.mjs";

export const ARCHIVE_FORMAT_VERSION = 1;
export const INCOMPLETE_MARKER_NAME = "EXPORT_INCOMPLETE.txt";
const GENERATION_ROOT_FILES = Object.freeze(["manifest.json", "README.txt", "index.html", "index.md"]);
export const ASSET_MANIFEST_PATH = "assets/manifest.json";

export async function beginExportGeneration(outputRoot, sourceProtection, options = {}) {
  throwIfExportAborted(options.abortSignal);
  const root = path.resolve(outputRoot);
  const markerPath = path.join(root, INCOMPLETE_MARKER_NAME);
  const existingMarker = await fsp.lstat(markerPath).then(() => true, (error) => {
    if (error?.code === "ENOENT") return false;
    throw error;
  });
  if (existingMarker) {
    throw new ExportError("INCOMPLETE_EXPORT_EXISTS", `The output folder already contains ${INCOMPLETE_MARKER_NAME}. Use a new empty output folder, or manually inspect and remove the incomplete export.`);
  }
  const markerCandidate = await assertSeparatedOutputPath(markerPath, sourceProtection, { allowMissing: true, requireRegularFile: true, requireReliableIdentity: true });
  if (markerCandidate.exists) {
    throw new ExportError("INCOMPLETE_EXPORT_EXISTS", `The output folder already contains ${INCOMPLETE_MARKER_NAME}. Use a new empty output folder, or manually inspect and remove the incomplete export.`);
  }

  let previous;
  if (options.reservedOutput) {
    const current = await inspectSeparatedPath(root, { rejectAliases: true, requireDirectory: true, requireReliableIdentity: true });
    if (!sameReliableFileIdentity(current, options.reservedOutput)) throw new ExportError("UNSAFE_EXPORT_PATH", "The new export folder was replaced");
    if ((await fsp.readdir(root)).some(name => name !== ".codex-export.lock")) {
      throw new ExportError("EXPORT_DESTINATION_COLLISION", "The new export folder was populated before writing started");
    }
    previous = { describedPaths: new Map(), generatedAt: new Date().toISOString(), rawSessions: new Map() };
  } else {
    previous = await inspectPreviousExportGeneration(root, sourceProtection);
  }
  const generation = {
    root,
    sourceProtection,
    marker: null,
    describedPreviousPaths: previous.describedPaths,
    generatedAt: previous.generatedAt,
    previousRawSessions: previous.rawSessions,
    abortSignal: options.abortSignal,
  };
  for (const candidate of options.plannedPaths || []) await assertGenerationDestinationWritable(candidate, generation);

  const temporaryPath = `${markerPath}.partial-${process.pid}-${randomUUID()}`;
  await assertSeparatedOutputPath(temporaryPath, sourceProtection, { allowMissing: true });
  let handle;
  let temporaryOwned = null;
  let markerPublished = false;
  try {
    handle = await fsp.open(temporaryPath, "wx");
    const openedStat = await handle.stat({ bigint: true });
    const openedIdentity = reliableFileIdentity(openedStat);
    if (!openedStat.isFile() || !openedIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", `Reliable file identity is unavailable for ${INCOMPLETE_MARKER_NAME}`);
    temporaryOwned = { path: temporaryPath, identity: { identity: openedIdentity } };
    await handle.writeFile([
      PRODUCT_NAME,
      "Status: INCOMPLETE",
      "",
      "This export generation did not complete successfully.",
      "Do not use manifest.json, index.html or index.md while this marker exists.",
      "Use a new empty output folder, or manually inspect and remove this incomplete export.",
      "",
    ].join("\n"), "utf8");
    throwIfExportAborted(options.abortSignal);
    await handle.sync();
    const writtenStat = await handle.stat({ bigint: true });
    if (reliableFileIdentity(writtenStat) !== openedIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", `The ${INCOMPLETE_MARKER_NAME} identity changed while it was written`);
    await handle.close();
    handle = null;
    const temporary = await assertSeparatedOutputPath(temporaryPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
    if (temporary.identity !== openedIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", `The temporary ${INCOMPLETE_MARKER_NAME} was replaced before publication`);
    temporaryOwned = { path: temporaryPath, identity: temporary };
    await fsp.link(temporaryPath, markerPath);
    markerPublished = true;
    const published = await assertSeparatedOutputPath(markerPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
    if (published.identity !== openedIdentity) throw new ExportError("UNSAFE_EXPORT_PATH", `The published ${INCOMPLETE_MARKER_NAME} does not match the run-owned marker`);
    await removeOwnedTemporary(temporaryOwned, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
    temporaryOwned = null;
    generation.marker = { path: markerPath, identity: published };
    return generation;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (temporaryOwned) await removeOwnedTemporary(temporaryOwned, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
    if (error?.code === "EEXIST") throw new ExportError("INCOMPLETE_EXPORT_EXISTS", `The output folder already contains ${INCOMPLETE_MARKER_NAME}. Use a new empty output folder, or manually inspect and remove the incomplete export.`);
    if (markerPublished) throw new ExportError(error?.code || "EXPORT_MARKER_FAILED", `${error?.message || error}. ${INCOMPLETE_MARKER_NAME} remains present and the export is incomplete.`);
    throw error;
  }
}

async function inspectPreviousExportGeneration(outputRoot, sourceProtection) {
  const manifestPath = path.join(outputRoot, "manifest.json");
  const manifestBefore = await assertSeparatedOutputPath(manifestPath, sourceProtection, { allowMissing: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!manifestBefore.exists) {
    for (const name of GENERATION_ROOT_FILES.filter((value) => value !== "manifest.json")) {
      const candidate = await assertSeparatedOutputPath(path.join(outputRoot, name), sourceProtection, { allowMissing: true, requireRegularFile: true, requireReliableIdentity: true });
      if (candidate.exists) throw new ExportError("UNOWNED_EXPORT_FILE", `Refusing to overwrite ${name} because no valid previous manifest assigns it to an exporter generation`);
    }
    await verifyPreviousAssetDirectoryOwnership(outputRoot, new Map(), sourceProtection);
    return { describedPaths: new Map(), generatedAt: new Date().toISOString(), rawSessions: new Map() };
  }

  let manifest;
  try {
    manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
  } catch (error) {
    throw new ExportError("INVALID_PREVIOUS_MANIFEST", `The previous manifest is not valid JSON: ${error?.message || error}`);
  }
  const manifestAfter = await assertSeparatedOutputPath(manifestPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(manifestBefore, manifestAfter) || manifestBefore.stat.size !== manifestAfter.stat.size || manifestBefore.stat.mtimeMs !== manifestAfter.stat.mtimeMs) {
    throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest changed while it was being validated");
  }

  const assetManifest = await readPreviousAssetManifest(outputRoot, manifest, sourceProtection);
  const describedPaths = collectPreviousGenerationPaths(manifest, assetManifest);
  for (const name of GENERATION_ROOT_FILES) {
    const candidate = await assertSeparatedOutputPath(path.join(outputRoot, name), sourceProtection, { allowMissing: true, requireRegularFile: true, requireReliableIdentity: true });
    if (candidate.exists && !describedPaths.has(generationPathKey(name))) {
      throw new ExportError("UNOWNED_EXPORT_FILE", `Refusing to reuse ${name} because the previous manifest does not describe it`);
    }
  }
  await verifyPreviousAssetDirectoryOwnership(outputRoot, describedPaths, sourceProtection);
  const rawSessions = new Map();
  for (const session of manifest.sessions) {
    if (!session.raw_export_file) continue;
    rawSessions.set(generationPathKey(validatedGenerationRelativePath(session.raw_export_file, "raw")), session);
  }
  return {
    describedPaths,
    generatedAt: isCanonicalIsoTimestamp(manifest.generated_at) ? manifest.generated_at : new Date().toISOString(),
    rawSessions,
  };
}

async function readPreviousAssetManifest(outputRoot, manifest, sourceProtection) {
  if (manifest.assets_manifest === undefined) return null;
  const relativePath = validatedGenerationRelativePath(manifest.assets_manifest, "asset_manifest");
  const manifestPath = path.join(outputRoot, ...relativePath.split("/"));
  const before = await assertSeparatedOutputPath(manifestPath, sourceProtection, { allowMissing: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!before.exists) throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous root manifest points to a missing asset manifest");
  let assetManifest;
  try {
    assetManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
  } catch (error) {
    throw new ExportError("INVALID_PREVIOUS_MANIFEST", `The previous asset manifest is not valid JSON: ${error?.message || error}`);
  }
  const after = await assertSeparatedOutputPath(manifestPath, sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(before, after) || !sameFileVersion(before.stat, after.stat)) {
    throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous asset manifest changed while it was being validated");
  }
  return assetManifest;
}

async function verifyPreviousAssetDirectoryOwnership(outputRoot, describedPaths, sourceProtection) {
  const assetsDirectory = path.join(outputRoot, "assets");
  const inspected = await inspectSeparatedPath(assetsDirectory, { allowMissing: true, rejectAliases: true, requireDirectory: true, requireReliableIdentity: true });
  assertSeparatedFromSources(inspected, sourceProtection);
  if (!inspected.exists) return;
  const entries = await fsp.readdir(assetsDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) throw new ExportError("UNOWNED_EXPORT_FILE", `Refusing to reuse an unowned or non-regular assets entry: ${entry.name}`);
    const relativePath = validatedGenerationRelativePath(`assets/${entry.name}`, entry.name === "manifest.json" ? "asset_manifest" : "asset");
    if (!describedPaths.has(generationPathKey(relativePath))) throw new ExportError("UNOWNED_EXPORT_FILE", `Refusing to reuse ${relativePath} because the previous manifests do not describe it`);
    await assertSeparatedOutputPath(path.join(assetsDirectory, entry.name), sourceProtection, { requireRegularFile: true, requireReliableIdentity: true });
  }
  const after = await inspectSeparatedPath(assetsDirectory, { rejectAliases: true, requireDirectory: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(inspected, after)) throw new ExportError("UNSAFE_EXPORT_PATH", "The assets directory changed while previous-generation ownership was validated");
}

function collectPreviousGenerationPaths(manifest, assetManifest = null) {
  if (!manifest || manifest.archive_format_version !== ARCHIVE_FORMAT_VERSION || !Array.isArray(manifest.sessions) || !manifest.formats || typeof manifest.formats !== "object") {
    throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest does not match archive format version 1");
  }
  const authorized = new Map();
  addAuthorizedGenerationPath(authorized, "manifest.json", "root");
  addAuthorizedGenerationPath(authorized, "README.txt", "root");
  if (manifest.formats.html === true) addAuthorizedGenerationPath(authorized, "index.html", "root");
  if (manifest.formats.markdown === true) addAuthorizedGenerationPath(authorized, "index.md", "root");
  if ((manifest.formats.attachments === true) !== Boolean(assetManifest)) throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous root and asset manifest attachment declarations disagree");
  if (assetManifest) {
    if (manifest.assets_manifest !== ASSET_MANIFEST_PATH || ![1, 2].includes(assetManifest.schema_version) || assetManifest.hash_algorithm !== "sha256" || !Array.isArray(assetManifest.assets)) {
      throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous asset manifest does not match a supported schema version");
    }
    addAuthorizedGenerationPath(authorized, ASSET_MANIFEST_PATH, "asset_manifest");
    const sortedAssetHashes = assetManifest.assets.map((asset) => asset?.sha256);
    const lexicalAssetHashes = [...sortedAssetHashes].sort((left, right) => String(left) < String(right) ? -1 : String(left) > String(right) ? 1 : 0);
    if (JSON.stringify(sortedAssetHashes) !== JSON.stringify(lexicalAssetHashes)) throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous asset manifest is not sorted by SHA-256");
    const sessionOrder = new Map();
    for (let index = 0; index < manifest.sessions.length; index += 1) {
      const sessionId = manifest.sessions[index]?.session_id;
      if (typeof sessionId !== "string" || sessionOrder.has(sessionId)) throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest cannot establish a unique asset session order");
      sessionOrder.set(sessionId, index);
    }
    for (const asset of assetManifest.assets) {
      if (!isValidPreviousAssetEntry(asset, sessionOrder, assetManifest.schema_version)) throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous asset manifest contains an invalid asset record");
      addAuthorizedGenerationPath(authorized, asset.path, "asset");
    }
    const occurrences = assetManifest.assets.reduce((sum, asset) => sum + asset.uses.length, 0);
    const uniqueBytes = assetManifest.assets.reduce((sum, asset) => sum + asset.bytes, 0);
    const occurrenceBytes = assetManifest.assets.reduce((sum, asset) => sum + asset.bytes * asset.uses.length, 0);
    if (manifest.asset_occurrences !== occurrences || manifest.unique_assets !== assetManifest.assets.length || manifest.unique_asset_bytes !== uniqueBytes || manifest.deduplicated_asset_bytes_saved !== occurrenceBytes - uniqueBytes) {
      throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous root manifest asset summaries do not match its asset manifest");
    }
  }
  for (const session of manifest.sessions) {
    if (!session || typeof session !== "object") throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest contains an invalid session record");
    if (session.raw_export_file) addAuthorizedGenerationPath(authorized, session.raw_export_file, "raw");
    if (session.markdown_file) addAuthorizedGenerationPath(authorized, session.markdown_file, "markdown");
    if (session.docx_file) {
      if (manifest.formats.docx !== true) throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest contains a DOCX path without declaring the DOCX format");
      addAuthorizedGenerationPath(authorized, session.docx_file, "docx");
    }
    if (session.pdf_file) {
      if (manifest.formats.pdf !== true) throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest contains a PDF path without declaring the PDF format");
      addAuthorizedGenerationPath(authorized, session.pdf_file, "pdf");
    }
  }
  const sessionIds = new Set(manifest.sessions.map((session) => session.session_id));
  const selectedRawPaths = new Set(manifest.sessions.map((session) => session.raw_export_file).filter(Boolean).map((value) => validatedGenerationRelativePath(value, "raw")));
  if (manifest.history_reference_closure !== undefined && !Array.isArray(manifest.history_reference_closure)) {
    throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest contains an invalid paginated history closure collection");
  }
  const derivedHistoryPaths = new Map();
  const closureSessionIds = new Set();
  for (const closure of manifest.history_reference_closure || []) {
    if (!closure || typeof closure !== "object" || Object.keys(closure).some((key) => !["session_id", "segments"].includes(key)) || !sessionIds.has(closure.session_id) || closureSessionIds.has(closure.session_id) || !Array.isArray(closure.segments) || !closure.segments.length) {
      throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest contains an invalid paginated history closure");
    }
    closureSessionIds.add(closure.session_id);
    for (const segment of closure.segments) {
      if (!isValidHistoryClosureSegment(segment)) throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest contains an invalid paginated history segment");
      if (segment.snapshot_kind === "DERIVED_EXACT_PREFIX") {
        const relativePath = validatedGenerationRelativePath(segment.snapshot_file, "raw");
        const key = generationPathKey(relativePath);
        const signature = `${segment.rollout_id}\0${segment.end_ordinal_exclusive}\0${segment.end_byte_offset}\0${segment.prefix_sha256}`;
        const existing = derivedHistoryPaths.get(key);
        if (existing && existing !== signature) throw new ExportError("INVALID_PREVIOUS_MANIFEST", "A derived history snapshot path describes conflicting source prefixes");
        if (!existing) {
          addAuthorizedGenerationPath(authorized, relativePath, "raw");
          derivedHistoryPaths.set(key, signature);
        }
      }
      if (segment.snapshot_kind === "SELECTED_FULL_SOURCE" && !selectedRawPaths.has(validatedGenerationRelativePath(segment.snapshot_file, "raw"))) {
        throw new ExportError("INVALID_PREVIOUS_MANIFEST", "A paginated history closure does not reference a selected Raw snapshot");
      }
    }
  }
  return authorized;
}

export function isValidHistoryClosureSegment(segment) {
  if (!segment || typeof segment !== "object") return false;
  const allowed = new Set(["rollout_id", "thread_id", "storage", "source_root", "source_relative_path", "source_representation", "end_ordinal_exclusive", "end_byte_offset", "prefix_size_bytes", "prefix_sha256", "snapshot_kind", "snapshot_file"]);
  if (Object.keys(segment).some((key) => !allowed.has(key))) return false;
  if (![segment.rollout_id, segment.thread_id].every((value) => typeof value === "string" && value.length > 0 && value.length <= 256)) return false;
  if (![["active", "sessions"], ["archived", "archived_sessions"]].some(([storage, root]) => segment.storage === storage && segment.source_root === root)) return false;
  try { validatedGenerationRelativePath(segment.source_relative_path, "source"); } catch { return false; }
  if (!['jsonl', 'jsonl_zstd'].includes(segment.source_representation)) return false;
  if (!Number.isSafeInteger(segment.end_ordinal_exclusive) || segment.end_ordinal_exclusive <= 0 || !Number.isSafeInteger(segment.end_byte_offset) || segment.end_byte_offset <= 0 || segment.prefix_size_bytes !== segment.end_byte_offset) return false;
  if (!isLowerHexSha256Text(segment.prefix_sha256) || !["NOT_INCLUDED", "SELECTED_FULL_SOURCE", "DERIVED_EXACT_PREFIX"].includes(segment.snapshot_kind)) return false;
  if (segment.snapshot_kind === "NOT_INCLUDED") return segment.snapshot_file === "";
  return typeof segment.snapshot_file === "string" && segment.snapshot_file.length > 0;
}

function isValidPreviousAssetEntry(asset, sessionOrder, schemaVersion) {
  if (!asset || typeof asset !== "object" || !isLowerHexSha256Text(asset.sha256) || !ASSET_EXTENSIONS.includes(asset.extension)) return false;
  if (asset.path !== `assets/${asset.sha256}.${asset.extension}` || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0 || typeof asset.renderable !== "boolean" || !Array.isArray(asset.uses)) return false;
  const expectedMime = { bin: "application/octet-stream", gif: "image/gif", jpg: "image/jpeg", png: "image/png", webp: "image/webp" }[asset.extension];
  const allowedKeys = new Set(["sha256", "path", "mime_type", "extension", "bytes", "renderable", "uses"]);
  if (Object.keys(asset).some((key) => !allowedKeys.has(key)) || !asset.uses.every((use) => isValidPreviousAssetUse(use, expectedMime, sessionOrder, schemaVersion))) return false;
  for (let index = 1; index < asset.uses.length; index += 1) {
    if (compareAssetUses(asset.uses[index - 1], asset.uses[index], sessionOrder) > 0) return false;
  }
  return asset.mime_type === expectedMime && asset.renderable === (asset.extension !== "bin");
}

function isValidPreviousAssetUse(use, canonicalMime, sessionOrder, schemaVersion) {
  if (!use || typeof use !== "object" || !isSafeAssetSessionReference(use.session_id) || !sessionOrder.has(use.session_id) || !Number.isSafeInteger(use.record_ordinal) || use.record_ordinal <= 0 || !Number.isSafeInteger(use.attachment_ordinal) || use.attachment_ordinal <= 0) return false;
  const hasMime = Object.hasOwn(use, "declared_mime");
  const legacyKeys = hasMime
    ? new Set(["attachment_ordinal", "record_ordinal", "session_id", "declared_mime", "mime_mismatch"])
    : new Set(["attachment_ordinal", "record_ordinal", "session_id"]);
  const provenanceKeys = new Set([
    "canonical_attachment_ordinal", "canonical_record_ordinal", "classification", "content_type", "mirror_kind",
    "reading_disposition", "record_type", "role", "timestamp", "tool_origin",
  ]);
  const allowedKeys = schemaVersion === 2 ? new Set([...legacyKeys, ...provenanceKeys]) : legacyKeys;
  if (Object.keys(use).some((key) => !allowedKeys.has(key))) return false;
  if (hasMime && (!isSafeDeclaredMime(use.declared_mime) || use.mime_mismatch !== (use.declared_mime !== canonicalMime))) return false;
  if (schemaVersion === 1) return true;
  if ([...provenanceKeys].some((key) => !Object.hasOwn(use, key))) return false;
  const nullableOrdinal = (value) => value === null || (Number.isSafeInteger(value) && value > 0);
  return nullableOrdinal(use.canonical_attachment_ordinal)
    && nullableOrdinal(use.canonical_record_ordinal)
    && [use.classification, use.content_type, use.mirror_kind, use.reading_disposition, use.record_type, use.role, use.timestamp, use.tool_origin].every(isSafeManifestUseText);
}

function isSafeManifestUseText(value) {
  if (typeof value !== "string" || value.length > 256) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function compareAssetUses(left, right, sessionOrder) {
  return sessionOrder.get(left.session_id) - sessionOrder.get(right.session_id)
    || left.record_ordinal - right.record_ordinal
    || left.attachment_ordinal - right.attachment_ordinal;
}

function isSafeAssetSessionReference(value) {
  const text = typeof value === "string" ? value : "";
  if (!text || text.length > 256 || text !== text.trim()) return false;
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || "/\\:".includes(character)) return false;
  }
  return true;
}

function isSafeDeclaredMime(value) {
  if (typeof value !== "string" || !value || value.length > 127 || value !== value.toLowerCase() || value.split("/").length !== 2) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    const alphanumeric = (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
    if (!alphanumeric && !"!#$&^_.+-/".includes(character)) return false;
  }
  return true;
}

function isLowerHexSha256Text(value) {
  if (typeof value !== "string" || value.length !== 64) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

function addAuthorizedGenerationPath(authorized, value, kind) {
  const relativePath = validatedGenerationRelativePath(value, kind);
  const key = generationPathKey(relativePath);
  if (authorized.has(key)) throw new ExportError("INVALID_PREVIOUS_MANIFEST", `The previous manifest assigns the same export path more than once: ${relativePath}`);
  authorized.set(key, relativePath);
}

export function validatedGenerationRelativePath(value, kind = "any") {
  if (typeof value !== "string" || !value || value.includes("\0") || path.win32.isAbsolute(value) || path.posix.isAbsolute(value)) {
    throw new ExportError("INVALID_PREVIOUS_MANIFEST", "The previous manifest contains an absolute or invalid export path");
  }
  const portable = toPosixPath(value);
  const segments = portable.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.includes(":"))) {
    throw new ExportError("INVALID_PREVIOUS_MANIFEST", `The previous manifest contains a non-canonical export path: ${portable}`);
  }
  const normalized = segments.join("/");
  const validRoot = GENERATION_ROOT_FILES.includes(normalized);
  const validRaw = normalized.startsWith("raw/") && (normalized.toLowerCase().endsWith(".jsonl") || isCompressedRolloutPath(normalized));
  const validMarkdown = (normalized.startsWith("md/") || normalized.startsWith("markdown/")) && normalized.toLowerCase().endsWith(".md");
  const validDocx = normalized.startsWith("docx/") && normalized.toLowerCase().endsWith(".docx");
  const validPdf = normalized.startsWith("pdf/") && normalized.toLowerCase().endsWith(".pdf");
  const validAssetManifest = normalized === ASSET_MANIFEST_PATH;
  const validAsset = isCanonicalAssetPath(normalized);
  const validSource = normalized.toLowerCase().endsWith(".jsonl") || normalized.toLowerCase().endsWith(".jsonl.zst");
  if ((kind === "root" && !validRoot) || (kind === "raw" && !validRaw) || (kind === "source" && !validSource) || (kind === "markdown" && !validMarkdown) || (kind === "docx" && !validDocx) || (kind === "pdf" && !validPdf) || (kind === "asset_manifest" && !validAssetManifest) || (kind === "asset" && !validAsset) || (kind === "any" && !validRoot && !validRaw && !validMarkdown && !validDocx && !validPdf && !validAssetManifest && !validAsset)) {
    throw new ExportError("INVALID_PREVIOUS_MANIFEST", `The previous manifest contains an unexpected export path: ${normalized}`);
  }
  return normalized;
}

function isCanonicalAssetPath(value) {
  const segments = String(value).split("/");
  if (segments.length !== 2 || segments[0] !== "assets") return false;
  const nameParts = segments[1].split(".");
  return nameParts.length === 2 && isLowerHexSha256Text(nameParts[0]) && ASSET_EXTENSIONS.includes(nameParts[1]);
}

export function generationPathKey(value) {
  const normalized = toPosixPath(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function generationAbsolutePath(outputRoot, relativePath) {
  const validated = validatedGenerationRelativePath(relativePath);
  const absolutePath = path.resolve(outputRoot, ...validated.split("/"));
  if (!isPathInside(absolutePath, outputRoot) || sameCanonicalPath(absolutePath, outputRoot)) throw new ExportError("INVALID_PREVIOUS_MANIFEST", `Export path escapes the output folder: ${validated}`);
  return absolutePath;
}

export async function assertGenerationDestinationWritable(candidatePath, generation) {
  const absolutePath = path.isAbsolute(candidatePath) ? path.resolve(candidatePath) : generationAbsolutePath(generation.root, candidatePath);
  if (!isPathInside(absolutePath, generation.root) || sameCanonicalPath(absolutePath, generation.root)) throw new ExportError("UNSAFE_EXPORT_PATH", "Export generation path is outside the output folder");
  const relativePath = validatedGenerationRelativePath(path.relative(generation.root, absolutePath));
  const key = generationPathKey(relativePath);
  const candidate = await inspectSeparatedPath(absolutePath, { allowMissing: true, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
  assertSeparatedFromSources(candidate, generation.sourceProtection);
  if (candidate.exists && !generation.describedPreviousPaths.has(key)) {
    throw new ExportError("UNOWNED_EXPORT_FILE", `Refusing to reuse ${relativePath} because the previous manifest does not describe it`);
  }
  return candidate;
}

export function previousRawSession(generation, destinationPath) {
  if (!generation?.previousRawSessions) return null;
  const relativePath = validatedGenerationRelativePath(path.relative(generation.root, destinationPath), "raw");
  return generation.previousRawSessions.get(generationPathKey(relativePath)) || null;
}

export async function completeExportGeneration(generation) {
  if (!generation?.marker) throw new ExportError("EXPORT_VERIFICATION_FAILED", "The export generation has no verified incomplete marker");
  throwIfExportAborted(generation.abortSignal);
  await removeOwnedTemporary(generation.marker, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
  generation.marker = null;
}

export function isCanonicalIsoTimestamp(value) {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}
