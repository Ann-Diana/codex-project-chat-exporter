// Archive export for local Claude Code sessions (pilot).
//
// Reuses the source-independent export layer: source protection, export
// generations, stable Raw snapshots, the deduplicated asset store, the shared
// document model and the DOCX/PDF renderers. The archive follows archive
// format version 1 so a later export into the same folder is verified the
// same way as a Codex export.
import { PRODUCT_NAME } from "./product-name.mjs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { displayField } from "./claude-display.mjs";
import { indexUrl, renderHtmlIndex } from "./archive-index.mjs";
import { DeduplicatedAssetStore, normalizeSessionReference, probeHardLinkSupport } from "./asset-store.mjs";
import {
  CLAUDE_CODE_SOURCE,
  CLAUDE_READING_ROLE,
  CONTEXT_PROVENANCE,
  claudeProjectIdentity,
  compareTimestamps,
  discoverClaudeCodeSessions,
  projectClaudeCodeRecord,
  readClaudeCodeSessionMeta,
  readClaudePickerTitle,
  readClaudeCodeSessionRoute,
  resolveClaudeHome,
  resolveDiscoveryLimits,
  ROUTE_READ_LIMIT_BYTES,
  resolveMetadataLimits,
  transcriptVersion,
} from "./claude-code-source.mjs";
import { createDocumentMessage, createSessionDocumentHeader } from "./document-model.mjs";
import { buildDeterministicDocx, resolveVerifiedAsset, validateCanonicalDocx } from "./docx-renderer.mjs";
import { throwIfExportAborted } from "./export-abort.mjs";
import { ExportError } from "./export-error.mjs";
import {
  ARCHIVE_FORMAT_VERSION,
  ASSET_MANIFEST_PATH,
  assertGenerationDestinationWritable,
  beginExportGeneration,
  completeExportGeneration,
} from "./export-generation.mjs";
import {
  acquireExportLock,
  assertSeparatedExportRoot,
  createSourceProtection,
  ensureSeparatedOutputDirectory,
  inspectSeparatedPath,
  isPathInside,
  probeExportBase,
  reserveExportSubdirectory,
  releaseExportLock,
  toPosixPath,
} from "./path-safety.mjs";
import { buildDeterministicPdf, resolveVerifiedPdfAsset, validateCanonicalPdfFile } from "./pdf-renderer.mjs";
import { normalizeReadableMessageText } from "./reading-content.mjs";
import { RAW_COPY_STATUS, copyStableRawSnapshot, createFileHandleWritable, writeSeparatedOutputFile } from "./safe-publication.mjs";
import { markdownMetadata, mdCell } from "./markdown-escape.mjs";
import { redactSecrets } from "./secret-redaction.mjs";
import { MAX_PROJECTED_RECORD_BYTES, createSessionReaderSummary, streamSessionRecords } from "./session-record-reader.mjs";

export { claudeProjectIdentity };
export { displayField };

export const CLAUDE_EXPORT_PROFILES = Object.freeze({
  complete: Object.freeze({ raw: true, markdown: true, html: true }),
  readable: Object.freeze({ raw: false, markdown: true, html: true }),
});

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STORAGE_LABEL = "Claude Code (local)";
// Upper bound for the text of one reading message assembled from several
// records. The shared reader retains at most this much per record, so a
// message split into fragments gets no larger budget than an unsplit one, and
// normalization and masking work on a bounded string. A larger message stops
// the export with MESSAGE_SIZE_LIMIT; nothing is shortened.
export const MAX_MESSAGE_TEXT_BYTES = MAX_PROJECTED_RECORD_BYTES;
const FRAGMENT_SEPARATOR = "\n\n";
const NAMED_OMISSIONS = Object.freeze({
  thinking: "reasoning (thinking) blocks",
  "tool-call": "tool calls",
  "tool-result": "tool results",
});

// Lists Claude Code projects without exporting anything. Listing is an
// explicit request to read every transcript's metadata.
export async function listClaudeCodeProjects(options = {}) {
  const claudeHome = resolveClaudeHome(options.claudeHome, options.env);
  const limits = resolveInventoryLimits(options.metadataLimits);
  const discoveryLimits = resolveDiscoveryLimits(options.discoveryLimits);
  const discovered = await discoverSources(claudeHome, options.abortSignal, discoveryLimits);
  const metas = await readSessionMetas(discovered.sessions, { abortSignal: options.abortSignal, limits });
  const projects = new Map();
  for (const meta of metas) {
    const key = projectKey(meta);
    const project = projects.get(key) || { cwd: meta.cwd, projectStorageDirs: [], sessions: 0, latestTimestamp: "" };
    project.sessions += 1;
    if (!project.projectStorageDirs.includes(meta.projectStorageDir)) project.projectStorageDirs.push(meta.projectStorageDir);
    if (meta.latestTimestamp && (!project.latestTimestamp || compareTimestamps(meta.latestTimestamp, project.latestTimestamp) > 0)) project.latestTimestamp = meta.latestTimestamp;
    projects.set(key, project);
  }
  return { claudeHome, projectsRoot: discovered.projectsRoot, projects: [...projects.values()], skipped: discovered.skipped };
}

// VS Code picks from the same bounded routing pass that a project export uses.
export async function listRoutableClaudeProjects(options = {}) {
  const { abortSignal } = options;
  const home = resolveClaudeHome(options.claudeHome, options.env);
  const discovered = await discoverSources(home, abortSignal, resolveDiscoveryLimits(options.discoveryLimits));
  if (options.outputBase) {
    const protection = await createSourceProtection(discovered.sessions, [{ root: discovered.projectsRoot }], [], abortSignal);
    await probeExportBase(options.outputBase, protection, { sourceRoots: [discovered.projectsRoot], abortSignal });
  }
  const limits = resolveInventoryLimits(options.metadataLimits);
  const charge = inventoryBudget(limits);
  const pickerTitles = options.includeSessionTitles !== false;
  const canonicalProjects = pickerTitles ? path.join(await fsp.realpath(home), "projects") : undefined;
  const routes = await readSessionRoutes(discovered.sessions, { abortSignal, limits, maxReadBytes: options.maxRouteReadBytes, pickerTitles, charge });
  const groups = new Map();
  for (const route of routes) {
    if (!route.cwd) continue;
    const key = projectKey(route);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(route);
  }
  const projects = [];
  for (const entries of groups.values()) {
    const binding = await routeBinding(entries, abortSignal);
    const project = { cwd: entries[0].cwd, sessionCount: entries.length, binding };
    if (pickerTitles && entries.length === 1) {
      project.sessionTitle = await readClaudePickerTitle(entries[0], canonicalProjects, abortSignal);
      charge(Buffer.byteLength(project.sessionTitle, "utf8"));
      if (binding !== await routeBinding(entries, abortSignal)) throw sourceChanged(entries[0]);
    }
    projects.push(project);
  }
  return projects;
}

async function routeBinding(entries, abortSignal) {
  const hash = createHash("sha256");
  for (const entry of entries) {
    throwIfExportAborted(abortSignal);
    const version = await routeFileVersion(entry);
    if (entry.pickerVersion && entry.pickerVersion !== version.join(":")) throw sourceChanged(entry);
    hash.update(JSON.stringify([entry.file, entry.cwd, ...version]));
  }
  return hash.digest("hex");
}

async function routeFileVersion(entry) {
  const stat = await fsp.lstat(entry.file, { bigint: true });
  if (!stat.isFile() || stat.ino <= 0n) throw sourceChanged(entry);
  return transcriptVersion(stat);
}

export async function exportClaudeCodeArchive(options = {}) {
  const abortSignal = options.abortSignal;
  // Only the two named profiles are accepted; inherited object keys such as
  // "constructor" are not profiles. Nothing is read or created before this.
  const exportProfile = options.exportProfile === undefined ? "complete" : options.exportProfile;
  if (typeof exportProfile !== "string" || !Object.hasOwn(CLAUDE_EXPORT_PROFILES, exportProfile)) {
    throw new ExportError("INVALID_EXPORT_PROFILE", `Unsupported Claude Code export profile: ${String(exportProfile)}. Use complete or readable.`);
  }
  const documentFormats = resolveFormats(options.documentFormats);
  const formats = Object.freeze({ ...CLAUDE_EXPORT_PROFILES[exportProfile], docx: documentFormats.includes("docx"), pdf: documentFormats.includes("pdf"), attachments: true });
  const includeTools = Boolean(options.includeTools);
  const redact = options.redactMarkdown !== false;
  const maxMessageBytes = resolveMessageLimit(options.maxMessageBytes);
  const promptParentLimits = resolvePromptParentLimits(options.promptParentLimits);
  const omissionLimits = resolveOmissionLimits(options.omissionLimits);
  const limits = resolveInventoryLimits(options.metadataLimits);
  const discoveryLimits = resolveDiscoveryLimits(options.discoveryLimits);
  if (!options.outputDirectory) throw new ExportError("NO_OUTPUT_DIRECTORY", "Choose an output folder with --out <folder>.");
  let outputDir = path.resolve(options.outputDirectory);
  const scopeAll = options.scope === "all";
  if (!scopeAll && (typeof options.project !== "string" || !options.project)) throw new ExportError("NO_SELECTION", "Choose --all or --project <recorded working directory>.");
  if (!options.allowOutputInToolDir && isPathInside(outputDir, TOOL_ROOT)) throw new ExportError("OUTPUT_IN_TOOL_DIR", `Refusing to export into the tool/repository folder: ${outputDir}`);

  // The output folder is checked and probed before any transcript content is
  // read. Discovery and source protection only list folders and inspect file
  // metadata (type, identity, canonical path).
  const claudeHome = resolveClaudeHome(options.claudeHome, options.env);
  const discovered = await discoverSources(claudeHome, abortSignal, discoveryLimits);
  const sourceProtection = await createSourceProtection(discovered.sessions.map((entry) => ({ file: entry.file })), [{ root: discovered.projectsRoot }], [], abortSignal);
  const newSubfolder = options.createExportSubdirectory === true;
  const destination = { sourceRoots: [discovered.projectsRoot], abortSignal };
  if (newSubfolder) await probeExportBase(outputDir, sourceProtection, destination);
  else await assertSeparatedExportRoot(outputDir, [discovered.projectsRoot]);
  let generationStarted = false;
  let createdOutput = null;
  let reservedOutput = null;
  let exportLock = null;
  let assetStore = null;
  try {
    if (!newSubfolder) {
      createdOutput = await createOwnOutputDirectory(outputDir, sourceProtection);
      await ensureSeparatedOutputDirectory(outputDir, sourceProtection);
      await probeHardLinkSupport(outputDir, { abortSignal });
      exportLock = await acquireExportLock(outputDir, sourceProtection);
    }

    // A project export reads every transcript only up to its first recorded
    // working directory, within a fixed read budget, and fully reads only the
    // selected sessions.
    let selected;
    let skipped;
    let notRouted = 0;
    if (scopeAll) {
      selected = await readSessionMetas(discovered.sessions, { abortSignal, limits });
      skipped = { listed: discovered.skipped, outside: 0 };
    } else {
      const wanted = options.expectedProjectBinding ? projectKey({ cwd: options.project }) : selectionIdentity(options.project);
      const routes = await readSessionRoutes(discovered.sessions, { abortSignal, limits, maxReadBytes: options.maxRouteReadBytes });
      // Only a session whose working directory is found within the read
      // budget and matches the selection is read completely. A session without
      // a working directory there (budget reached, or none recorded at all) is
      // not read again, whatever folder it is stored in: it is counted once in
      // sessions_not_routed and never named. A shared storage folder is no
      // evidence of project membership.
      const matches = (route) => Boolean(wanted) && Boolean(route.cwd) && projectKey(route) === wanted;
      notRouted = routes.filter((route) => !route.cwd).length;
      const chosen = routes.filter(matches);
      if (options.expectedProjectBinding && await routeBinding(chosen, abortSignal) !== options.expectedProjectBinding) {
        throw new ExportError("RECORDED_PROJECT_INVENTORY_CHANGED", "The selected Claude Code project changed. Review the project selection again.");
      }
      if (!chosen.length) {
        const hint = notRouted ? ` ${notRouted} transcript(s) record no working directory within their first ${ROUTE_READ_LIMIT_BYTES / (1024 * 1024)} MiB and were not assigned to a project; an --all export includes them.` : "";
        throw new ExportError("NO_PROJECT_MATCH", `No Claude Code sessions were recorded for that working directory. Use --list to see recorded projects.${hint}`);
      }
      selected = await readSessionMetas(chosen.map(routeEntry), { abortSignal, limits });
      if (selected.some((meta) => projectKey(meta) !== wanted)) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A selected Claude Code session changed its recorded working directory while it was read");
      if (options.expectedProjectBinding && await routeBinding(chosen, abortSignal) !== options.expectedProjectBinding) {
        throw new ExportError("RECORDED_PROJECT_INVENTORY_CHANGED", "The selected Claude Code project changed while its metadata was read.");
      }
      skipped = scopeSkippedSources(discovered, routes, selected);
    }
    skipped.notRouted = notRouted;

    if (newSubfolder) {
      if (options.onConfirmSources) {
        const hash = createHash("sha256");
        hash.update(await routeBinding(selected, abortSignal));
        for (const meta of selected) hash.update(JSON.stringify([meta.file, meta.fileSha256]));
        options.onConfirmSources(hash.digest("hex"));
      }
      throwIfExportAborted(abortSignal);
      reservedOutput = await reserveExportSubdirectory(outputDir, sourceProtection, destination);
      outputDir = reservedOutput.absolutePath;
      createdOutput = reservedOutput.identity;
      await probeHardLinkSupport(outputDir, { abortSignal });
      const current = await inspectSeparatedPath(outputDir, { rejectAliases: true, requireDirectory: true, requireReliableIdentity: true });
      if (current.identity !== createdOutput) throw new ExportError("UNSAFE_EXPORT_PATH", "The new export folder changed before use");
      throwIfExportAborted(abortSignal);
      exportLock = await acquireExportLock(outputDir, sourceProtection);
    }
    const tasks = planTasks(selected, formats);
    const plannedPaths = ["manifest.json", "README.txt", "index.html", "index.md", ASSET_MANIFEST_PATH];
    for (const task of tasks) plannedPaths.push(...[task.rawRel, task.markdownRel, task.docxRel, task.pdfRel].filter(Boolean));
    const generation = await beginExportGeneration(outputDir, sourceProtection, { plannedPaths, abortSignal, reservedOutput });
    generationStarted = true;
    for (const directory of ["markdown", "assets", ...(formats.raw ? ["raw"] : []), ...(formats.docx ? ["docx"] : []), ...(formats.pdf ? ["pdf"] : [])]) {
      await ensureSeparatedOutputDirectory(path.join(outputDir, directory), sourceProtection);
    }
    assetStore = await DeduplicatedAssetStore.create({
      assetRoot: path.join(outputDir, "assets"),
      exportRoot: outputDir,
      assertDestination: (destinationPath) => assertGenerationDestinationWritable(destinationPath, generation),
      publishManifest: (content) => writeSeparatedOutputFile(path.join(outputDir, ASSET_MANIFEST_PATH), sourceProtection, (handle) => handle.writeFile(content, "utf8"), generation),
      abortSignal,
    });

    const rows = [];
    for (let index = 0; index < tasks.length; index += 1) {
      throwIfExportAborted(abortSignal);
      options.onProgress?.({ phase: "processing", current: index + 1, total: tasks.length });
      rows.push(await exportSession(tasks[index], { outputDir, sourceProtection, generation, assetStore, formats, exportProfile, includeTools, redact, maxMessageBytes, promptParentLimits, omissionLimits, abortSignal }));
    }
    const assetPublication = await assetStore.publish();
    // Reuse the previous generation time so an unchanged re-export is byte-identical.
    const generatedAt = generation.generatedAt || new Date().toISOString();
    const manifest = {
      archive_format_version: ARCHIVE_FORMAT_VERSION,
      session_source: CLAUDE_CODE_SOURCE,
      canonical_representation: "raw_jsonl",
      canonical_representation_included: formats.raw,
      export_profile: exportProfile,
      formats,
      include_tools: includeTools,
      redact_reading_views: redact,
      thinking_in_reading_views: false,
      generated_at: generatedAt,
      claude_home: claudeHome,
      projects_dir: discovered.projectsRoot,
      skipped_sources: skipped.listed.map((entry) => ({ file: entry.path, reason: entry.reason })),
      skipped_sources_outside_selection: skipped.outside,
      sessions_not_routed: skipped.notRouted,
      assets_manifest: ASSET_MANIFEST_PATH,
      asset_occurrences: assetPublication.summary.assetOccurrences,
      unique_assets: assetPublication.summary.uniqueAssets,
      unique_asset_bytes: assetPublication.summary.uniqueAssetBytes,
      deduplicated_asset_bytes_saved: assetPublication.summary.deduplicatedBytesSaved,
      sessions: rows,
    };
    await writeText(path.join(outputDir, "index.md"), renderMarkdownIndex(rows, formats, generatedAt), sourceProtection, generation);
    const projectCount = new Set(rows.map((row) => row.project_dir)).size;
    const indexRows = [...rows].sort((a, b) => {
      if (!a.updated_at || !b.updated_at) return Number(Boolean(b.updated_at)) - Number(Boolean(a.updated_at));
      return compareTimestamps(b.updated_at, a.updated_at);
    });
    const htmlIndex = renderHtmlIndex(indexRows, generatedAt, { source: CLAUDE_CODE_SOURCE, assetStore, projectCount, uniqueAssets: assetPublication.summary.uniqueAssets });
    await writeText(path.join(outputDir, "index.html"), htmlIndex, sourceProtection, generation);
    await writeText(path.join(outputDir, "README.txt"), renderReadme(rows, formats, skipped, generatedAt), sourceProtection, generation);
    await writeText(path.join(outputDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, sourceProtection, generation);
    await completeExportGeneration(generation);
    return {
      outputDirectory: outputDir,
      manifestPath: path.join(outputDir, "manifest.json"),
      htmlIndexPath: path.join(outputDir, "index.html"),
      markdownIndexPath: path.join(outputDir, "index.md"),
      exportProfile,
      formats: { ...formats },
      exportedSessionCount: rows.length,
      exportedProjectCount: projectCount,
      skippedSources: skipped.listed.length,
      skippedSourcesOutsideSelection: skipped.outside,
      sessionsNotRouted: skipped.notRouted,
      assetSummary: assetPublication.summary,
      rows,
    };
  } catch (error) {
    if (reservedOutput && error.code === "EXPORT_DESTINATION_COLLISION") {
      error.outputDirectory = outputDir;
      error.outputIdentity = reservedOutput.identity;
    }
    try { await assetStore?.abort(); } catch (cleanupError) {
      const cleanupFailure = new ExportError("ASSET_CLEANUP_ERROR", "Asset cleanup failed while aborting an incomplete export");
      cleanupFailure.cause = new AggregateError([error, cleanupError]);
      throw cleanupFailure;
    }
    throw error;
  } finally {
    if (exportLock) await releaseExportLock(exportLock);
    if (!generationStarted && createdOutput) await removeCreatedEmptyOutput(outputDir, createdOutput);
  }
}

// Upper bound for what the inventory keeps for all sessions together. Every
// kept session is charged INVENTORY_BYTES_PER_SESSION for its record plus the
// UTF-8 length of every text it keeps (paths, IDs, title, recorded values), so
// many sessions with few recorded values stay bounded as well. A recorded
// session costs about 1.5 KiB, which leaves room for over 40,000 sessions.
export const MAX_INVENTORY_METADATA_BYTES = 64 * 1024 * 1024;
export const INVENTORY_BYTES_PER_SESSION = 512;

function resolveInventoryLimits(value = {}) {
  if (value === null || typeof value !== "object") throw new RangeError("Invalid metadata limits");
  const { maxInventoryBytes, ...session } = value;
  if (maxInventoryBytes !== undefined && (!Number.isSafeInteger(maxInventoryBytes) || maxInventoryBytes < 1 || maxInventoryBytes > MAX_INVENTORY_METADATA_BYTES)) throw new RangeError("Invalid metadata limit: maxInventoryBytes");
  return { session: resolveMetadataLimits(session), maxInventoryBytes: maxInventoryBytes ?? MAX_INVENTORY_METADATA_BYTES };
}

async function discoverSources(claudeHome, abortSignal, limits) {
  const discovered = await discoverClaudeCodeSessions(claudeHome, { abortSignal, limits });
  if (!discovered.sessions.length) throw new ExportError("NO_SESSIONS", `No Claude Code session transcripts found under: ${discovered.projectsRoot}`);
  return discovered;
}

async function readSessionMetas(sessions, { abortSignal, limits }) {
  const charge = inventoryBudget(limits);
  const metas = [];
  for (const entry of sessions) {
    throwIfExportAborted(abortSignal);
    const meta = await readClaudeCodeSessionMeta(entry, { abortSignal, limits: limits.session });
    charge(inventoryEntryBytes(meta));
    metas.push(meta);
  }
  return metas;
}

async function readSessionRoutes(sessions, { abortSignal, limits, maxReadBytes, pickerTitles = false, charge = inventoryBudget(limits) }) {
  const routes = [];
  for (const entry of sessions) {
    throwIfExportAborted(abortSignal);
    const version = pickerTitles ? await routeFileVersion(entry) : undefined;
    const route = await readClaudeCodeSessionRoute(entry, { abortSignal, limits: limits.session, maxReadBytes, pickerTitles });
    if (version) route.pickerVersion = version.join(":");
    charge(inventoryEntryBytes(route));
    routes.push(route);
  }
  return routes;
}

// The discovered entry of a routed session, without its routing result.
function routeEntry({ cwd: _cwd, routeUnresolved: _unresolved, ...entry }) {
  return entry;
}

export function inventoryEntryBytes(entry) {
  return INVENTORY_BYTES_PER_SESSION + retainedBytes(entry);
}

function retainedBytes(value) {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (Array.isArray(value)) return value.reduce((total, item) => total + retainedBytes(item), 0);
  if (value && typeof value === "object") {
    let total = 0;
    for (const [key, item] of Object.entries(value)) total += Buffer.byteLength(key, "utf8") + retainedBytes(item);
    return total;
  }
  return 8;
}

function inventoryBudget(limits) {
  let bytes = 0;
  return (added) => {
    bytes += added;
    if (bytes > limits.maxInventoryBytes) throw new ExportError("INVENTORY_METADATA_LIMIT", `The Claude Code sessions record more metadata together than supported (more than ${limits.maxInventoryBytes} bytes). The export was stopped; the sources are unchanged.`);
  };
}

// Creates the output folder exclusively and returns its identity, or null
// when the folder already exists (made by the user or a parallel run) or its
// identity is not reliable. Missing parent folders are created first and are
// never removed.
export async function createOwnOutputDirectory(outputDir, sourceProtection) {
  await ensureSeparatedOutputDirectory(path.dirname(outputDir), sourceProtection, { rejectSourceDescendants: false });
  try {
    await fsp.mkdir(outputDir);
  } catch (error) {
    // Some systems report another code for an existing folder, such as a drive root.
    if (error?.code === "EEXIST" || (await fsp.lstat(outputDir).then(() => true, () => false))) return null;
    throw error;
  }
  return directoryIdentity(outputDir);
}

async function directoryIdentity(directory) {
  const stat = await fsp.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino <= 0n) return null;
  return `${stat.dev}:${stat.ino}`;
}

// Removes the output folder this run created itself when the run stops before
// an export generation began: only while it is still the same folder, and
// rmdir removes only an empty one. A folder that cannot be removed stays and
// never hides the error that stopped the run.
export async function removeCreatedEmptyOutput(outputDir, identity) {
  try {
    if ((await directoryIdentity(outputDir)) === identity) await fsp.rmdir(outputDir);
  } catch {
    // The folder stays.
  }
}

function resolveFormats(value) {
  if (!value || (Array.isArray(value) && !value.length)) return [];
  const values = Array.isArray(value) ? value : String(value).split(",");
  if (values.some((format) => format !== "docx" && format !== "pdf") || new Set(values).size !== values.length) {
    throw new ExportError("INVALID_EXPORT_FORMAT", `Unsupported export format selection: ${values.join(",")}`);
  }
  return ["docx", "pdf"].filter((format) => values.includes(format));
}

function resolveMessageLimit(value) {
  if (value === undefined) return MAX_MESSAGE_TEXT_BYTES;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_MESSAGE_TEXT_BYTES) throw new RangeError("Invalid message size limit");
  return value;
}

// Project identity of a session: its recorded working directory, compared
// lexically (see claudeProjectIdentity). A relative or otherwise unusable
// recorded value is kept literally and only matches itself.
function projectKey(meta) {
  if (!meta.cwd) return `dir\0${meta.projectStorageDir}`;
  return claudeProjectIdentity(meta.cwd) || `literal\0${meta.cwd}`;
}

// --project is either a recorded path as --list prints it (POSIX or Windows,
// from any operating system) or a local path, which is resolved first.
function selectionIdentity(project) {
  if (typeof project !== "string" || !project) return "";
  return claudeProjectIdentity(project) || claudeProjectIdentity(path.resolve(project));
}

// Skipped files are attributed by their storage folder. In a project export
// only folders whose sessions all belong to the selection are listed; files in
// other or shared folders are counted, not named, so a project archive never
// carries paths of other projects. An --all export lists every skipped file.
function scopeSkippedSources(inventory, routes, selected) {
  const selectedKeys = new Set(selected.map(projectKey));
  const folderInScope = new Map();
  for (const meta of routes) {
    const inside = selectedKeys.has(projectKey(meta));
    folderInScope.set(meta.projectStorageDir, (folderInScope.get(meta.projectStorageDir) ?? true) && inside);
  }
  const listed = [];
  let outside = 0;
  for (const entry of inventory.skipped) {
    const relative = path.relative(inventory.projectsRoot, entry.path).split(path.sep);
    const inFolder = relative.length > 1 && relative[0] && relative[0] !== "..";
    if (inFolder && folderInScope.get(relative[0]) === true) listed.push(entry);
    else outside += 1;
  }
  return { listed, outside };
}

// Archive keys must be unique across the whole archive: manifest rows and
// asset uses refer to them. A base that occurs once is its key. Repeated
// bases get "<base>~<n>", skipping every key that is a base or already
// assigned, so a derived key never equals another session's key. Every key
// must be a session reference the asset manifest stores unchanged.
export function assignArchiveKeys(ids) {
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
  const taken = new Set(ids);
  const next = new Map();
  const keys = ids.map((id) => {
    if (counts.get(id) === 1) return id;
    let ordinal = next.get(id) || 1;
    while (taken.has(`${id}~${ordinal}`)) ordinal += 1;
    const key = `${id}~${ordinal}`;
    taken.add(key);
    next.set(id, ordinal + 1);
    return key;
  });
  if (keys.some((key) => normalizeSessionReference(key) !== key)) throw new ExportError("ARCHIVE_KEY_INVALID", "An archive session key is not a stable session reference");
  if (new Set(keys).size !== keys.length) throw new ExportError("ARCHIVE_KEY_COLLISION", "Archive session keys are not unique");
  return keys;
}

// The asset manifest stores a session reference only in its normalized form
// (no outer whitespace, no control characters, no / \ :, at most 256
// characters). A recorded session ID is the key base only when that form
// leaves it unchanged and it is short enough for a "~<n>" suffix; otherwise
// the transcript's file name UUID is. source_session_id keeps the recorded ID.
export const MAX_RECORDED_KEY_LENGTH = 128;

export function archiveKeyBase(meta) {
  const id = meta.id;
  return typeof id === "string" && id.length <= MAX_RECORDED_KEY_LENGTH && normalizeSessionReference(id) === id ? id : meta.fileSessionId;
}

function planTasks(selected, formats) {
  const projectDirs = new Map();
  const sessionKeys = assignArchiveKeys(selected.map(archiveKeyBase));
  return selected.map((meta, index) => {
    const key = projectKey(meta);
    if (!projectDirs.has(key)) {
      const display = meta.cwd ? meta.cwd.split(/[\\/]+/).filter(Boolean).pop() || "root" : meta.projectStorageDir;
      // UTF-8 would collapse an unpaired UTF-16 unit onto a genuine U+FFFD.
      const hash = createHash("sha256");
      if (key.isWellFormed()) hash.update(key);
      else hash.update(Buffer.from([0xff])).update(key, "utf16le");
      projectDirs.set(key, `${slug(display).slice(0, 48)}-${hash.digest("hex").slice(0, 8)}`);
    }
    const projectDir = projectDirs.get(key);
    // Session IDs are only unique per transcript file; a copied transcript can
    // reuse one. Keep every exported session distinguishable in the archive.
    const sessionKey = sessionKeys[index];
    const sessionCode = `s${String(index + 1).padStart(4, "0")}`;
    return {
      meta,
      projectDir,
      sessionKey,
      sessionCode,
      rawRel: formats.raw ? toPosixPath(path.join("raw", projectDir, `${sessionCode}.jsonl`)) : "",
      markdownRel: toPosixPath(path.join("markdown", projectDir, `${sessionCode}.md`)),
      docxRel: formats.docx ? toPosixPath(path.join("docx", projectDir, `${sessionCode}.docx`)) : "",
      pdfRel: formats.pdf ? toPosixPath(path.join("pdf", projectDir, `${sessionCode}.pdf`)) : "",
    };
  });
}

async function exportSession(task, context) {
  const { outputDir, sourceProtection, generation, assetStore, formats, exportProfile, includeTools, redact, maxMessageBytes, promptParentLimits, omissionLimits, abortSignal } = context;
  const { meta } = task;
  const title = redact ? redactSecrets(meta.title) : meta.title;
  for (const rel of [task.rawRel, task.markdownRel, task.docxRel, task.pdfRel].filter(Boolean)) {
    await ensureSeparatedOutputDirectory(path.dirname(path.join(outputDir, rel)), sourceProtection);
  }
  let snapshot = null;
  if (formats.raw) {
    snapshot = await copyStableRawSnapshot(meta.file, path.join(outputDir, task.rawRel), {
      requiredSourceSha256: meta.fileSha256,
      generation,
      abortSignal,
    });
  }
  const parsePath = snapshot ? path.join(outputDir, task.rawRel) : meta.file;
  const expectedSha256 = snapshot ? snapshot.sha256 : meta.fileSha256;
  // Pass 1 publishes the shown attachments and counts what the reading view
  // shows and omits. It keeps no message text, so the header can name every
  // omission before pass 2 streams the messages.
  const reading = await scanSessionForReading(parsePath, task.sessionKey, { assetStore, includeTools, maxMessageBytes, promptParentLimits, omissionLimits, abortSignal });
  if (reading.sha256 !== expectedSha256) throw sourceChanged(meta);

  const notices = readingNotices(reading, meta, formats);
  const markdownPath = path.join(outputDir, task.markdownRel);
  // DOCX and PDF are built from one in-memory document per session, as in the
  // Codex export. Markdown alone keeps at most one message in memory.
  const documentMessages = formats.docx || formats.pdf ? [] : null;
  const prepareText = (message) => {
    const text = exportProfile === "readable" && (message.role === CLAUDE_READING_ROLE.USER || message.role === CLAUDE_READING_ROLE.ASSISTANT)
      ? normalizeReadableMessageText(message.text, { role: message.role })
      : message.text;
    return redact ? redactSecrets(text) : text;
  };
  await writeSeparatedOutputFile(markdownPath, sourceProtection, async (handle) => {
    const out = guardStreamErrors(fs.createWriteStream(markdownPath, { fd: handle.fd, encoding: "utf8", autoClose: false }));
    try {
      await writeChunk(out, markdownSessionHeader(task, title, notices, redact));
      const rendered = await renderSessionMessages(parsePath, { includeTools, maxMessageBytes, abortSignal }, async (message) => {
        const text = prepareText(message);
        await writeChunk(out, `## ${markdownMetadata(message.label)}${message.timestamp ? ` · ${message.timestamp}` : ""}\n\n`);
        if (text.trim()) await writeChunk(out, `${text}\n\n`);
        await writeChunk(out, markdownAttachments(message.attachments, assetStore, markdownPath));
        documentMessages?.push({ ...message, text });
      });
      if (rendered.sha256 !== expectedSha256) throw sourceChanged(meta);
      out.end();
      await finished(out);
    } catch (error) {
      out.destroy();
      await finished(out).catch(() => {});
      throw error;
    }
  }, generation);

  if (documentMessages) {
    const header = createSessionDocumentHeader({
      id: task.sessionKey,
      displayTitle: title,
      cwd: documentPathLabel(meta.cwd),
      storage: STORAGE_LABEL,
      timestamp: meta.timestamp,
      latestTimestamp: meta.latestTimestamp,
      models: meta.models,
      readingNotice: notices.join(" "),
      rawReference: task.rawRel,
      abortSignal,
    });
    const documentModel = [];
    for (const message of documentMessages) {
      throwIfExportAborted(abortSignal);
      documentModel.push(createDocumentMessage({
        sessionId: task.sessionKey,
        recordOrdinal: message.recordNumber,
        role: message.role,
        label: message.label,
        text: message.text,
        attachments: message.attachments,
        timestamp: message.timestamp,
        abortSignal,
      }));
    }
    documentMessages.length = 0;
    const subject = `Claude Code session ${meta.id}`;
    if (formats.docx) {
      const buffer = await buildDeterministicDocx({ header, messages: documentModel, resolveAsset: (attachment) => resolveVerifiedAsset(assetStore, outputDir, attachment), subject, abortSignal });
      await validateCanonicalDocx(buffer, { abortSignal });
      await writeSeparatedOutputFile(path.join(outputDir, task.docxRel), sourceProtection, (handle) => handle.writeFile(buffer), generation);
    }
    if (formats.pdf) {
      await writeSeparatedOutputFile(path.join(outputDir, task.pdfRel), sourceProtection, async (handle, temporaryPath) => {
        const outputStream = createFileHandleWritable(handle);
        await buildDeterministicPdf({ header, messages: documentModel, resolveAsset: (attachment) => resolveVerifiedPdfAsset(assetStore, outputDir, attachment), outputStream, subject, keywords: "Claude Code session export", abortSignal });
        await handle.sync();
        await validateCanonicalPdfFile(temporaryPath, { abortSignal });
      }, generation);
    }
  }

  return {
    session_id: task.sessionKey,
    source: CLAUDE_CODE_SOURCE,
    source_session_id: meta.id,
    source_session_ids_in_records: meta.sessionIds,
    session_id_mismatch: meta.sessionIdMismatch,
    source_file_name: path.basename(meta.file),
    project_storage_dir: meta.projectStorageDir,
    project: meta.cwd,
    project_paths: meta.cwds,
    project_dir: task.projectDir,
    storage: STORAGE_LABEL,
    title,
    started_at: meta.timestamp,
    updated_at: meta.latestTimestamp,
    claude_code_versions: meta.versions,
    models: meta.models,
    raw_export_file: task.rawRel,
    raw_copy_status: snapshot ? snapshot.copyStatus : RAW_COPY_STATUS.NOT_INCLUDED,
    raw_sha256: snapshot ? snapshot.sha256 : "",
    raw_size_bytes: snapshot ? snapshot.sizeBytes : 0,
    raw_verified_at: snapshot ? snapshot.verifiedAt : "",
    source_sha256: meta.fileSha256,
    markdown_file: task.markdownRel,
    docx_file: task.docxRel,
    pdf_file: task.pdfRel,
    record_count: reading.recordCount,
    reading_entries: reading.entryCounts,
    runtime_context_identified_by_tag_only: reading.taggedContexts,
    reading_view_omissions: reading.omissions,
    branch_points: reading.branchPoints,
    subagent_transcripts_not_included: meta.subagentTranscripts,
    spilled_tool_results_not_included: meta.spilledToolResults,
    companion_paths_not_inspected: meta.companionPathsNotInspected,
  };
}

// Pass 1: publishes the embedded attachments that the reading view shows and
// counts entries, omissions and branch points. No message text is retained.
export async function scanSessionForReading(file, sessionKey, { assetStore, includeTools, maxMessageBytes = MAX_MESSAGE_TEXT_BYTES, promptParentLimits, omissionLimits = OMISSION_LIMITS, abortSignal }) {
  const summary = createSessionReaderSummary();
  const entryCounts = {};
  const omissions = new OmissionCounter(omissionLimits);
  const branches = new PromptBranchCounter(promptParentLimits);
  let taggedContexts = 0;
  let pending = null;
  // Counts messages exactly as pass 2 renders them and checks the size limit
  // before any reading view is written. No text is kept.
  const assembler = new MessageAssembler({ file, maxMessageBytes, keepText: false });
  const count = (message) => { if (message) entryCounts[message.role] = (entryCounts[message.role] || 0) + 1; };
  for await (const record of streamSessionRecords(file, {
    calculateSha256: true,
    summary,
    abortSignal,
    onAttachmentStart: (info) => assetStore.beginAttachment(info),
    onRecordAbort: (recordNumber) => assetStore.abortRecord(recordNumber),
    beforeRecordCommit: (current, recordNumber) => {
      const projection = projectClaudeCodeRecord(current.item, { includeTools });
      const shown = new Set(projection.entries.flatMap((entry) => entry.attachments));
      const ordinals = [];
      current.attachments.forEach((descriptor, index) => { if (shown.has(descriptor)) ordinals.push(index + 1); });
      pending = { recordNumber, projection };
      return assetStore.commitRecord(sessionKey, recordNumber, current.attachments, { storedAttachmentOrdinals: ordinals });
    },
  })) {
    throwIfExportAborted(abortSignal);
    if (!pending || pending.recordNumber !== record.recordNumber) throw new ExportError("SESSION_READER_STATE_ERROR", "Claude Code record projection is out of order");
    const { projection } = pending;
    pending = null;
    for (const entry of projection.entries) {
      count(assembler.add(entry, record.recordNumber));
      if (entry.provenance === CONTEXT_PROVENANCE.TAG_ONLY) taggedContexts += 1;
    }
    for (const reason of projection.omitted) omissions.add(reason);
    branches.observe(record.item, projection);
  }
  count(assembler.finish());
  if (!summary.stable) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A Claude Code session changed while it was read");
  return { entryCounts: sortObject(entryCounts), omissions: sortObject(omissions.counts), taggedContexts, branchPoints: branches.branchPoints, sha256: summary.fileSha256, recordCount: summary.recordCount };
}

// Pass 2: streams the same records again and hands each reading message to
// onMessage in file order. Fragments of one assistant or subagent response
// are joined first, so normalization and masking see the whole message. Only
// the message being assembled is held in memory, within maxMessageBytes.
export async function renderSessionMessages(file, { includeTools, maxMessageBytes = MAX_MESSAGE_TEXT_BYTES, abortSignal }, onMessage) {
  const summary = createSessionReaderSummary();
  const assembler = new MessageAssembler({ file, maxMessageBytes, keepText: true });
  for await (const record of streamSessionRecords(file, { calculateSha256: true, summary, abortSignal })) {
    throwIfExportAborted(abortSignal);
    for (const entry of projectClaudeCodeRecord(record.item, { includeTools }).entries) {
      const message = assembler.add(entry, record.recordNumber);
      if (message) await onMessage(message);
    }
  }
  const last = assembler.finish();
  if (last) await onMessage(last);
  if (!summary.stable) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A Claude Code session changed while it was read");
  return { sha256: summary.fileSha256 };
}

// Upper bound for the distinct kinds of omitted content one session's
// reading view counts. Kinds come from recorded record and part types (at
// most 79 characters each); a recorded session shows about ten. Within the
// limit every kind keeps its exact count. A session with more kinds stops
// the export with OMISSION_CATEGORY_LIMIT instead of merging or dropping any.
export const OMISSION_LIMITS = Object.freeze({
  maxCategories: 1024,
});

function resolveOmissionLimits(value = {}) {
  if (value === null || typeof value !== "object") throw new RangeError("Invalid omission limits");
  const { maxCategories = OMISSION_LIMITS.maxCategories } = value;
  if (!Number.isSafeInteger(maxCategories) || maxCategories < 1 || maxCategories > OMISSION_LIMITS.maxCategories) throw new RangeError("Invalid omission limit: maxCategories");
  return { maxCategories };
}

class OmissionCounter {
  #limits;
  #size = 0;
  counts = Object.create(null);

  constructor(limits) {
    this.#limits = limits;
  }

  add(kind) {
    if (!Object.hasOwn(this.counts, kind)) {
      if (this.#size >= this.#limits.maxCategories) {
        throw new ExportError("OMISSION_CATEGORY_LIMIT", `A Claude Code session records more than ${this.#limits.maxCategories} distinct kinds of content the reading view omits. Nothing was merged or dropped; the export stopped.`);
      }
      this.#size += 1;
      this.counts[kind] = 0;
    }
    this.counts[kind] += 1;
  }
}

// Upper bounds for the prompt parents one session's branch count keeps.
// Recorded parents are 36-character UUIDs, one per prompt. Beyond either
// limit the branch points are not counted (branch_points: null) and the
// reading view says so; the export itself goes on.
export const PROMPT_PARENT_LIMITS = Object.freeze({
  maxDistinctParents: 262144,
  maxBytes: 16 * 1024 * 1024,
});

function resolvePromptParentLimits(value = {}) {
  if (value === null || typeof value !== "object") throw new RangeError("Invalid prompt parent limits");
  const limits = { ...PROMPT_PARENT_LIMITS };
  for (const key of Object.keys(PROMPT_PARENT_LIMITS)) {
    if (value[key] === undefined) continue;
    if (!Number.isSafeInteger(value[key]) || value[key] < 1 || value[key] > PROMPT_PARENT_LIMITS[key]) throw new RangeError(`Invalid prompt parent limit: ${key}`);
    limits[key] = value[key];
  }
  return limits;
}

// A rewind or edited prompt leaves two user prompts with the same parent.
// Parallel tool calls also create siblings, but never two user prompts. A
// prompt that only consists of tagged text counts too: it may be typed text.
// Branch points are counted as they occur; each parent is kept once, within
// the limits above.
class PromptBranchCounter {
  #limits;
  #parents = new Map();
  #bytes = 0;
  branchPoints = 0;

  constructor(limits) {
    this.#limits = resolvePromptParentLimits(limits);
  }

  observe(item, projection) {
    if (this.branchPoints === null) return;
    if (item?.type !== "user" || item.isMeta === true || item.isSidechain === true || typeof item.parentUuid !== "string") return;
    if (!projection.entries.some((entry) => entry.role === CLAUDE_READING_ROLE.USER || entry.provenance === CONTEXT_PROVENANCE.TAG_ONLY)) return;
    const seen = this.#parents.get(item.parentUuid);
    if (seen === undefined) {
      this.#bytes += Buffer.byteLength(item.parentUuid, "utf8");
      if (this.#parents.size + 1 > this.#limits.maxDistinctParents || this.#bytes > this.#limits.maxBytes) {
        this.#parents.clear();
        this.branchPoints = null;
        return;
      }
      this.#parents.set(item.parentUuid, false);
    } else if (seen === false) {
      this.#parents.set(item.parentUuid, true);
      this.branchPoints += 1;
    }
  }
}

// Claude Code writes one record per content block, so a response with several
// text blocks arrives as consecutive records with the same message ID. Only
// response text of the same kind (assistant or subagent), message and agent
// is joined; inputs, tool entries and other messages always start anew.
function continuesMessage(previous, entry) {
  return Boolean(previous && previous.continuable && entry.continuable
    && entry.role === previous.role && entry.label === previous.label
    && entry.messageId && entry.messageId === previous.messageId && entry.agentId === previous.agentId
    && !entry.attachments.length && !previous.attachments.length);
}

// Assembles reading messages from projected entries, one message at a time.
// add() returns the previous message once a new one starts; finish() returns
// the last one. A response that consists only of whitespace is not shown, as
// before; whitespace fragments inside a response are kept.
class MessageAssembler {
  #file;
  #maxBytes;
  #keepText;
  #current = null;
  #last = null;

  constructor({ file, maxMessageBytes, keepText }) {
    this.#file = file;
    this.#maxBytes = maxMessageBytes;
    this.#keepText = keepText;
  }

  add(entry, recordNumber) {
    if (this.#current && continuesMessage(this.#last, entry)) {
      this.#grow(Buffer.byteLength(FRAGMENT_SEPARATOR) + Buffer.byteLength(entry.text), recordNumber);
      if (this.#keepText) this.#current.texts.push(entry.text);
      if (entry.text.trim()) this.#current.visible = true;
      this.#last = entry;
      return null;
    }
    const done = this.finish();
    this.#current = {
      entry: { ...entry, recordNumber },
      texts: this.#keepText ? [entry.text] : null,
      bytes: 0,
      visible: !entry.continuable || Boolean(entry.text.trim()),
    };
    this.#last = entry;
    this.#grow(Buffer.byteLength(entry.text), recordNumber);
    return done;
  }

  finish() {
    const current = this.#current;
    this.#current = null;
    this.#last = null;
    if (!current || !current.visible) return null;
    const { entry, texts } = current;
    return texts ? { ...entry, text: texts.join(FRAGMENT_SEPARATOR) } : { ...entry, text: undefined };
  }

  #grow(bytes, recordNumber) {
    this.#current.bytes += bytes;
    if (this.#current.bytes <= this.#maxBytes) return;
    throw new ExportError("MESSAGE_SIZE_LIMIT", `One "${this.#current.entry.label}" message in ${path.basename(this.#file)} (records ${this.#current.entry.recordNumber}–${recordNumber}) has more than ${this.#maxBytes} bytes of text. The export was stopped; nothing was shortened and the source is unchanged.`);
  }
}

// Keeps a write stream's errors from going unhandled between writes, for
// example while the next record is read. A recorded error is rethrown by the
// next writeChunk and by finished(), so it reaches the regular abort path.
export function guardStreamErrors(out) {
  out.on("error", () => {});
  return out;
}

// Rethrows an earlier stream error and waits for the stream to drain when its
// buffer is full. once() rejects if the stream fails while waiting.
export async function writeChunk(out, text) {
  if (out.errored) throw out.errored;
  if (text && !out.write(text)) await once(out, "drain");
  if (out.errored) throw out.errored;
}

function sourceChanged(meta) {
  return new ExportError("SOURCE_CHANGED_DURING_EXPORT", `A Claude Code session changed while it was exported: ${path.basename(meta.file)}`);
}

// Word XML and PDF fonts cannot represent unpaired UTF-16 units. Escape only the derived path label.
function documentPathLabel(cwd) {
  return cwd.isWellFormed() ? cwd : displayField(cwd);
}

function readingNotices(reading, meta, formats) {
  const notices = [];
  const where = formats.raw ? "They remain in the Raw JSONL snapshot." : "They remain only in the source transcript, which this profile does not copy.";
  const named = [];
  let other = 0;
  for (const [reason, count] of Object.entries(reading.omissions)) {
    if (NAMED_OMISSIONS[reason]) named.push(`${count} ${NAMED_OMISSIONS[reason]}`);
    else other += count;
  }
  if (other) named.push(`${other} metadata records or parts (listed in manifest.json)`);
  if (named.length) notices.push(`Not shown in this reading view: ${named.join("; ")}. ${where}`);
  if (meta.subagentTranscripts) notices.push(`${meta.subagentTranscripts} subagent transcript(s) stored next to this session are not included in this export.`);
  if (meta.spilledToolResults) notices.push(`${meta.spilledToolResults} large tool output file(s) stored next to this session are not included in this export.`);
  if (meta.companionPathsNotInspected.length) notices.push(`Companion folder(s) next to this session were not inspected because they are links, aliases or changed while they were read: ${meta.companionPathsNotInspected.map((entry) => entry.path).join(", ")}. Their files are not counted and not included.`);
  if (reading.taggedContexts) notices.push(`${reading.taggedContexts} text block(s) in user records start with a tag Claude Code uses for automatic context (such as <system-reminder>) and are labelled as probable runtime context. The transcript does not record their origin; text a person typed in that form is labelled the same way.`);
  if (reading.branchPoints === null) notices.push("Branch points were not counted: this session records more distinct prompt parents than the branch count keeps. All records are shown in file order.");
  if (reading.branchPoints) notices.push(`This session contains ${reading.branchPoints} branch point(s), for example after a rewind. All records are shown in file order.`);
  if (meta.sessionIdMismatch) notices.push("Some records name a different session ID than the transcript file.");
  if (meta.cwds.length > 1) notices.push(`The working directory changed during this session: ${meta.cwds.map(documentPathLabel).join(" → ")}.`);
  return notices;
}

function markdownSessionHeader(task, title, notices, redact) {
  const { meta } = task;
  const lines = [
    `# ${markdownMetadata(title)}`,
    "",
    `- Source: Claude Code`,
    `- Project: ${markdownMetadata(meta.cwd)}`,
    `- Session ID: ${markdownMetadata(meta.id)}`,
    `- Started: ${meta.timestamp}`,
    `- Updated: ${meta.latestTimestamp}`,
  ];
  if (meta.models.length) lines.push(`- ${meta.models.length > 1 ? "Models" : "Model"}: ${markdownMetadata(meta.models.join(" → "))}`);
  if (meta.versions.length) lines.push(`- Claude Code version: ${markdownMetadata(meta.versions.join(", "))}`);
  if (task.rawRel) lines.push(`- Raw JSONL: ${markdownMetadata(task.rawRel)}`);
  lines.push("", task.rawRel ? "> Markdown is a classified, derived reading view. The raw JSONL file is the canonical lossless session snapshot." : "> Markdown is a classified, derived reading view.");
  if (redact) lines.push(task.rawRel ? "> Known token-shaped secrets are masked when detected in this reading view; the raw snapshot remains unchanged." : "> Known token-shaped secrets are masked when detected in this reading view.");
  for (const notice of notices) lines.push(`> ${markdownMetadata(notice)}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function markdownAttachments(attachments, assetStore, markdownPath) {
  return attachments.map((descriptor, index) => {
    const asset = assetStore.assetForDescriptor(descriptor);
    if (!asset) throw new ExportError("ASSET_REFERENCE_MISSING", "A rendered attachment has no published local asset");
    const target = encodeURI(toPosixPath(path.relative(path.dirname(markdownPath), path.join(assetStore.exportRoot, ...asset.path.split("/")))));
    return asset.renderable ? `![Attachment ${index + 1}](${target})\n\n` : `[Attachment ${index + 1} (file)](${target})\n\n`;
  }).join("");
}

function renderMarkdownIndex(rows, formats, generatedAt) {
  const files = [["Markdown", "markdown_file"], ["DOCX", "docx_file"], ["PDF", "pdf_file"], ["Raw", "raw_export_file"]]
    .filter(([, key]) => rows.some((row) => row[key]));
  const columns = ["Project", "Title", "Started", ...files.map(([label]) => label)];
  const lines = [`# ${PRODUCT_NAME}`, "", "Source: Claude Code", "", `Generated: ${generatedAt}`, "", `| ${columns.join(" | ")} |`, `| ${columns.map(() => "---").join(" | ")} |`];
  for (const row of rows) {
    const cells = [mdCell(row.project || row.project_storage_dir), mdCell(row.title), row.started_at, ...files.map(([, key]) => markdownLink(row[key]))];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  if (!formats.raw) lines.push("", "Raw JSONL snapshots are not included in the readable profile.");
  return `${lines.join("\n")}\n`;
}

function renderReadme(rows, formats, skipped, generatedAt) {
  return [
    PRODUCT_NAME,
    "Source: Claude Code",
    "",
    `Generated: ${generatedAt}`,
    `Sessions: ${rows.length}`,
    `Raw JSONL snapshots: ${formats.raw ? "included (canonical, byte-identical)" : "not included (readable profile)"}`,
    `Skipped source files: ${skipped.listed.length} (see manifest.json)`,
    ...(skipped.outside ? [`Skipped source files outside this project selection: ${skipped.outside} (not listed; see an --all export)`] : []),
    ...(skipped.notRouted ? [`Transcripts not assigned to a project: ${skipped.notRouted} (no working directory recorded within their first ${ROUTE_READ_LIMIT_BYTES / (1024 * 1024)} MiB; not read further, not listed; see an --all export)`] : []),
    "",
    "Markdown, HTML, DOCX and PDF files are derived reading views.",
    "Claude Code's transcript format is internal and can change between versions;",
    "manifest.json records the Claude Code versions seen in every session.",
    "",
  ].join("\n");
}

async function writeText(destination, content, sourceProtection, generation) {
  await writeSeparatedOutputFile(destination, sourceProtection, (handle) => handle.writeFile(content, "utf8"), generation);
}

function markdownLink(rel) {
  return rel ? `[${mdCell(path.posix.basename(rel), true)}](${indexUrl(rel)})` : "";
}

function slug(value) {
  return String(value || "").normalize("NFKD").replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "project";
}

function sortObject(value) {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
}
