#!/usr/bin/env node
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  SESSION_READER_IMPLEMENTATION,
  attachmentIdentity,
  createSessionReaderSummary,
  isAttachmentDescriptor,
  streamSessionRecords,
} from "../lib/session-record-reader.mjs";
import {
  ASSET_EXTENSIONS,
  AssetStoreError,
  DeduplicatedAssetStore,
  probeHardLinkSupport,
} from "../lib/asset-store.mjs";
import {
  DOCUMENT_ROLE,
  createDocumentMessage,
  createSessionDocumentHeader,
} from "../lib/document-model.mjs";
import {
  buildDeterministicDocx,
  resolveVerifiedAsset,
  validateCanonicalDocx,
} from "../lib/docx-renderer.mjs";
import {
  buildDeterministicPdf,
  resolveVerifiedPdfAsset,
  validateCanonicalPdfFile,
} from "../lib/pdf-renderer.mjs";
import { extractReadingText, normalizeReadableMessageText } from "../lib/reading-content.mjs";
import { ReadingAssetSelection } from "../lib/reading-asset-selection.mjs";
import { ReadingProjection, inspectProjectedMessage } from "../lib/reading-projection.mjs";
import { CoverageLedger, assertCoverageInvariants } from "../lib/coverage-ledger.mjs";
import { streamJsonlTokens } from "../lib/jsonl-token-adapter.mjs";
import {
  MODEL_HISTORY_STATUS,
  createRuntimeModelHistoryTracker,
  formatModelHistory,
  normalizeModelHistory,
} from "../lib/model-history.mjs";
import { ExportCancellationError, throwIfAborted } from "../lib/export-abort.mjs";
import {
  RolloutSourceError,
  createRolloutPrefixStream,
  createRolloutReadStream,
  isCompressedRolloutPath,
} from "../lib/rollout-source.mjs";

const VERSION = "0.4.0";
const ARCHIVE_FORMAT_VERSION = 1;
const EXPORT_PROFILE = Object.freeze({
  COMPLETE: "complete",
  READABLE: "readable",
  SOURCE_SNAPSHOTS: "source-snapshots",
});
const EXPORT_PROFILES = Object.freeze({
  [EXPORT_PROFILE.COMPLETE]: Object.freeze({ raw: true, markdown: true, html: true }),
  [EXPORT_PROFILE.READABLE]: Object.freeze({ raw: false, markdown: true, html: true }),
  [EXPORT_PROFILE.SOURCE_SNAPSHOTS]: Object.freeze({ raw: true, markdown: false, html: true }),
});
const RAW_COPY_STATUS = Object.freeze({
  VERIFIED_AT_EXPORT: "VERIFIED_AT_EXPORT",
  NOT_INCLUDED: "NOT_INCLUDED",
});
const INCOMPLETE_MARKER_NAME = "EXPORT_INCOMPLETE.txt";
const GENERATION_ROOT_FILES = Object.freeze(["manifest.json", "README.txt", "index.html", "index.md"]);
const ASSET_MANIFEST_PATH = "assets/manifest.json";
const ADDITIONAL_EXPORT_FORMATS = Object.freeze({ attachments: true });
const MIRRORED_USER_EVENT_MAX_DELAY_MS = 100;
const attachmentSequenceHashes = new WeakMap();
const USER_RECORD_KIND = Object.freeze({
  DIRECT_USER_TURN: "DIRECT_USER_TURN",
  SUBAGENT_INPUT: "SUBAGENT_INPUT",
  AUTOMATIC_RUNTIME_CONTEXT: "AUTOMATIC_RUNTIME_CONTEXT",
  UNCLASSIFIED_USER_ROLE_RECORD: "UNCLASSIFIED_USER_ROLE_RECORD",
});
const SESSION_KIND = Object.freeze({
  DIRECT_USER: "DIRECT_USER",
  SUBAGENT: "SUBAGENT",
  FORK: "FORK",
  UNKNOWN: "UNKNOWN",
});
const cliArgv = process.argv.slice(2);
const { args: cliArgs, error: argumentError } = parseCliInvocation(cliArgv);
const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isCli = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

class ExportError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ExportError";
    this.code = code;
    if (details.relationStatus) this.relationStatus = details.relationStatus;
  }
}

function cliUsageError(code, message) {
  const error = new Error(message);
  error.name = "CliUsageError";
  error.code = code;
  return error;
}

if (isCli) runCliProcess().catch((error) => {
  console.error(formatCliError(error, requestedJsonReport(cliArgv), 1));
  process.exitCode = 1;
});

async function runCliProcess() {
  const json = requestedJsonReport(cliArgv);
  if (argumentError) {
    console.error(formatCliError(argumentError, json, 2));
    process.exitCode = 2;
    return;
  }
  const abortController = new AbortController();
  const onSigint = () => abortController.abort(new ExportCancellationError("Export cancelled by SIGINT"));
  process.on("SIGINT", onSigint);
  try {
    const context = createExportContext(cliArgs, process.cwd(), { abortSignal: abortController.signal });
    const result = await runCommand(context, { print: !json });
    if (json) console.log(JSON.stringify(cliSuccessObject(cliArgs, result)));
  } catch (error) {
    const cancelled = error?.code === "EXPORT_CANCELLED" || abortController.signal.aborted;
    const exitCode = cancelled ? 130 : (String(error?.code || "").startsWith("CLI_") ? 2 : 1);
    console.error(formatCliError(error, json, exitCode));
    process.exitCode = exitCode;
  } finally {
    process.off("SIGINT", onSigint);
  }
}

function requestedJsonReport(argv) {
  let requested;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--report-format") continue;
    const value = argv[index + 1];
    requested = value && !value.startsWith("--") ? value : undefined;
  }
  return requested === "json";
}

function formatCliError(error, json, exitCode) {
  const code = error?.code || (exitCode === 2 ? "CLI_USAGE_ERROR" : "EXPORT_FAILED");
  const message = error?.message || String(error);
  if (json) return JSON.stringify({ schema_version: 1, kind: "error", code, message, ...(error?.relationStatus ? { relation_status: error.relationStatus } : {}), exit_code: exitCode });
  if (exitCode === 2) return `Argument error: ${message}\nUse --help to show supported options.`;
  return `\n${formatErrorWithHints(error)}`;
}

function cliSuccessObject(args, result) {
  if (args.help) return { schema_version: 1, kind: "help", message: `Codex Project Chat Exporter ${VERSION}`, exit_code: 0 };
  if (args.version) return { schema_version: 1, kind: "version", message: VERSION, exit_code: 0, version: VERSION };
  if (args.list) return { schema_version: 1, kind: "project-list", message: `Detected ${result.sessionCount} session(s) in ${result.projectInventory.length} recorded project path identity group(s).`, exit_code: 0, session_count: result.sessionCount, projects: result.projectInventory };
  if (args["list-sessions"]) return { schema_version: 1, kind: "session-list", message: `Detected ${result.sessionInventory.length} session(s).`, exit_code: 0, sessions: result.sessionInventory };
  if (args.diagnose) return { schema_version: 1, kind: "diagnostic", message: `Inspected ${result.scannedFiles} source file(s) and retained ${result.sessionCount} session(s).`, exit_code: 0, scanned_file_count: result.scannedFiles, session_count: result.sessionCount, files_needing_attention: result.warningCount };
  return {
    schema_version: 1,
    kind: "export-result",
    message: `Exported ${result.exportedSessionCount} session(s).`,
    exit_code: 0,
    output_directory: result.outputDirectory,
    exported_session_count: result.exportedSessionCount,
    exported_project_count: result.exportedProjectCount,
    active_session_count: result.activeSessionCount,
    archived_session_count: result.archivedSessionCount,
    formats: result.formats,
    profile: result.exportProfile,
  };
}


function formatErrorWithHints(error) {
  const message = error?.message || String(error);
  const lines = ["Export failed:", message, ""];
  if (error?.code === "NO_SESSIONS") {
    lines.push("Common reasons:");
    lines.push("- Codex has not created local session files on this machine.");
    lines.push("- You are using a different CODEX_HOME.");
    lines.push("- Use --sessions-dir, --archived-dir or --codex-home to point at the right folder.");
    lines.push("");
  } else if (error?.code === "NO_SELECTION") {
    lines.push("Choose one:");
    lines.push("  node ./bin/export-codex-project-chats.mjs --all");
    lines.push("  node ./bin/export-codex-project-chats.mjs --project my-project");
    lines.push("  node ./bin/export-codex-project-chats.mjs --list");
    lines.push("  node ./bin/export-codex-project-chats.mjs --list-sessions");
    lines.push("  node ./bin/export-codex-project-chats.mjs --diagnose");
    lines.push("");
  } else if (error?.code === "NO_PROJECT_MATCH") {
    lines.push("Try this:");
    lines.push("  node ./bin/export-codex-project-chats.mjs --list");
    lines.push("");
    lines.push("Common reasons:");
    lines.push("- The project/work folder name differs from what Codex stored in cwd.");
    lines.push("- The session is not present as a local Codex session file.");
    lines.push("- You are pointing at the wrong Codex home or sessions directory.");
    lines.push("");
  } else if (error?.code === "OUTPUT_IN_TOOL_DIR") {
    lines.push("Common reasons:");
    lines.push("- The output folder points into this exporter tool or repository folder.");
    lines.push("- Generated exports may contain private chat data and should stay outside the public project folder.");
    lines.push("- Choose a separate output folder such as C:\\cx\\codex-export.");
    lines.push("If you really know what you are doing, use:");
    lines.push("  --allow-output-in-tool-dir");
    lines.push("");
  } else if (error?.code === "EXPORT_VERIFICATION_FAILED") {
    lines.push("Common reasons:");
    lines.push("- The output folder is on a restricted or unreliable location.");
    lines.push("- Windows path length or security software interfered with file creation.");
    lines.push("- Try a short output path such as C:\\cx\\codex-export.");
    lines.push("");
  } else if (error?.code === "INCOMPLETE_EXPORT_EXISTS") {
    lines.push("The output folder contains EXPORT_INCOMPLETE.txt and cannot be reused automatically.");
    lines.push("Use a new empty output folder, or manually inspect and remove the incomplete export before retrying.");
    lines.push("");
  }
  lines.push("See FAQ.md in the tool folder for common fixes.");
  return lines.join("\n");
}

async function exportArchive(options = {}) {
  const scope = options.scope || (options.workspacePath ? "project" : "all");
  const context = createExportContext(argsFromExportOptions(options), options.cwd || process.cwd(), {
    createExportSubdirectory: options.createExportSubdirectory === true,
    onConfirmSources: options.onConfirmSources,
    onConfirmHistoryProject: options.onConfirmHistoryProject,
    onProgress: options.onProgress,
    progressThrottleMs: options.progressThrottleMs,
    onDiagnostic: options.onDiagnostic,
    readerImplementation: options._readerImplementation,
    readerOptions: options._readerOptions,
    assetStoreOptions: options._assetStoreOptions,
    docxOptions: options._docxOptions,
    pdfOptions: options._pdfOptions,
    historyOptions: options._historyOptions,
    projectionLifecycleObserver: options._projectionLifecycleObserver,
    exactWorkspacePath: scope === "project" && typeof options.workspacePath === "string",
    onSelectRecordedProject: options.onSelectRecordedProject,
    abortSignal: options.abortSignal,
  });
  return runCommand(context, { print: false });
}

function argsFromExportOptions(options) {
  const next = {};
  const scope = options.scope || (options.workspacePath ? "project" : "all");
  if (!["all", "project", "recorded-project"].includes(scope)) throw new ExportError("INVALID_EXPORT_SCOPE", "Unsupported export scope");
  if (scope === "all") next.all = true;
  else if (scope === "recorded-project") {
    if (options.recordedProjectPath !== undefined && (typeof options.recordedProjectPath !== "string" || !options.recordedProjectPath)) throw new ExportError("INVALID_PROJECT_SELECTION", "A recorded project path must be a nonempty string");
    if (options.recordedProjectPath && !recordedPathIdentity(options.recordedProjectPath)) throw new ExportError("INVALID_PROJECT_SELECTION", "A recorded project path must be absolute");
    if (!options.recordedProjectPath && typeof options.onSelectRecordedProject !== "function") throw new ExportError("INVALID_PROJECT_SELECTION", "Recorded-project export requires a path or selection callback");
    next["recorded-project"] = options.recordedProjectPath || "";
  } else next.project = options.workspacePath || options.projectFilter || "";
  if (options.recordedProjectPath !== undefined && scope !== "recorded-project") throw new ExportError("INVALID_PROJECT_SELECTION", "recordedProjectPath requires recorded-project scope");
  if (options.historyProjects !== undefined) {
    if (!Array.isArray(options.historyProjects) || options.historyProjects.some(cwd => !historyProjectIdentity(cwd))) throw new ExportError("INVALID_PROJECT_SELECTION", "History projects must be absolute recorded paths");
    next["history-project"] = [...options.historyProjects];
  }
  if (options.outputDirectory) next.out = options.outputDirectory;
  if (options.codexHome) next["codex-home"] = options.codexHome;
  if (options.sessionsDir) next["sessions-dir"] = options.sessionsDir;
  if (options.archivedDir) next["archived-dir"] = options.archivedDir;
  if (options.sessionIndexPath) next["session-index"] = options.sessionIndexPath;
  if (options.pathStyle === "readable") next["readable-paths"] = true;
  if (options.includeTools) next["include-tools"] = true;
  if (options.exportProfile) next.profile = options.exportProfile;
  else if (options.includeOriginalJsonl === false) next["no-raw"] = true;
  if (options.redactMarkdown === false) next["no-redact-markdown"] = true;
  if (options.includeArchived === false) next["no-archived"] = true;
  if (options.allowOutputInToolDir) next["allow-output-in-tool-dir"] = true;
  if (options.performanceProfilePath) next["performance-profile"] = options.performanceProfilePath;
  if (options.documentFormats !== undefined) next.format = resolveDocumentFormats(options.documentFormats);
  return next;
}

function createExportContext(args = {}, cwd = process.cwd(), runtimeOptions = {}) {
  const codexHome = path.resolve(args["codex-home"] || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const sessionsDir = path.resolve(args["sessions-dir"] || path.join(codexHome, "sessions"));
  const archivedSessionsDir = path.resolve(args["archived-dir"] || path.join(codexHome, "archived_sessions"));
  const sessionIndexPath = path.resolve(args["session-index"] || path.join(codexHome, "session_index.jsonl"));
  const pathStyle = args["readable-paths"] ? "readable" : "short";
  const markdownDirName = pathStyle === "readable" ? "markdown" : "md";
  const outputPrefix = pathStyle === "readable" ? "codex-chat-export" : "cx";
  const defaultOutputBase = isPathInside(cwd, toolRoot) ? path.join(os.homedir(), "Documents") : cwd;
  const outputDir = path.resolve(args.out || path.join(defaultOutputBase, `${outputPrefix}-${stampForName(new Date())}`));
  const recordedProjectSelection = Object.hasOwn(args, "recorded-project");
  const projectFilter = recordedProjectSelection ? args["recorded-project"] : args.project || "";
  const exportAll = Boolean(args.all || (!projectFilter && !recordedProjectSelection));
  const exportProfile = resolveExportProfile(args.profile, Boolean(args["no-raw"]));
  const documentFormats = resolveDocumentFormats(args.format);
  const exportFormats = Object.freeze({ ...EXPORT_PROFILES[exportProfile], docx: documentFormats.includes("docx"), pdf: documentFormats.includes("pdf"), ...ADDITIONAL_EXPORT_FORMATS });
  return Object.freeze({
    args: Object.freeze({ ...args }),
    createExportSubdirectory: runtimeOptions.createExportSubdirectory === true,
    onConfirmSources: runtimeOptions.onConfirmSources,
    onConfirmHistoryProject: runtimeOptions.onConfirmHistoryProject,
    codexHome,
    sessionsDir,
    archivedSessionsDir,
    sessionIndexPath,
    pathStyle,
    markdownDirName,
    outputPrefix,
    defaultOutputBase,
    outputDir,
    projectFilter,
    exportAll,
    recordedProjectSelection,
    exactProjectMatch: recordedProjectSelection || runtimeOptions.exactWorkspacePath === true,
    exactWorkspacePath: runtimeOptions.exactWorkspacePath === true,
    onSelectRecordedProject: runtimeOptions.onSelectRecordedProject,
    abortSignal: runtimeOptions.abortSignal,
    includeTools: Boolean(args["include-tools"]),
    copyRaw: exportFormats.raw,
    redactMarkdown: !args["no-redact-markdown"],
    listOnly: Boolean(args.list),
    listSessionsOnly: Boolean(args["list-sessions"]),
    diagnoseOnly: Boolean(args.diagnose),
    includeArchived: !args["no-archived"],
    allowOutputInToolDir: Boolean(args["allow-output-in-tool-dir"]),
    performanceProfilePath: args["performance-profile"] ? path.resolve(args["performance-profile"]) : "",
    exportProfile,
    documentFormats,
    exportFormats,
    progressReporter: createProgressReporter(runtimeOptions.onProgress, runtimeOptions.progressThrottleMs),
    diagnosticReporter: createDiagnosticReporter(runtimeOptions.onDiagnostic),
    readerImplementation: runtimeOptions.readerImplementation || SESSION_READER_IMPLEMENTATION.STREAMING,
    readerOptions: runtimeOptions.readerOptions || Object.freeze({}),
    assetStoreOptions: runtimeOptions.assetStoreOptions || Object.freeze({}),
    docxOptions: runtimeOptions.docxOptions || Object.freeze({}),
    pdfOptions: runtimeOptions.pdfOptions || Object.freeze({}),
    historyOptions: runtimeOptions.historyOptions || Object.freeze({}),
    projectionLifecycleObserver: typeof runtimeOptions.projectionLifecycleObserver === "function" ? runtimeOptions.projectionLifecycleObserver : null,
  });
}

function resolveDocumentFormats(requestedFormat) {
  if (!requestedFormat) return Object.freeze([]);
  const values = Array.isArray(requestedFormat) ? [...requestedFormat] : String(requestedFormat).split(",");
  if (Array.isArray(requestedFormat) && values.length === 0) return Object.freeze([]);
  if (!values.length || values.some((format) => format !== "docx" && format !== "pdf")) throw new ExportError("INVALID_EXPORT_FORMAT", `Unsupported export format selection: ${values.join(",")}`);
  const unique = new Set(values);
  if (unique.size !== values.length || unique.size > 2) throw new ExportError("INVALID_EXPORT_FORMAT", `Unsupported export format selection: ${values.join(",")}`);
  return Object.freeze(["docx", "pdf"].filter((format) => unique.has(format)));
}

function resolveExportProfile(requestedProfile, legacyNoRaw = false) {
  if (requestedProfile) {
    if (!Object.hasOwn(EXPORT_PROFILES, requestedProfile)) throw new ExportError("INVALID_EXPORT_PROFILE", `Unsupported export profile: ${requestedProfile}`);
    return requestedProfile;
  }
  return legacyNoRaw ? EXPORT_PROFILE.READABLE : EXPORT_PROFILE.COMPLETE;
}

function createProgressReporter(callback, throttleMs = 125) {
  if (typeof callback !== "function") return () => {};
  const minimumInterval = Math.max(0, Number.isFinite(throttleMs) ? throttleMs : 125);
  let lastAt = 0;
  let lastPhase = "";
  return (event) => {
    const now = performance.now();
    const phaseChanged = event.phase !== lastPhase;
    const terminal = event.phase === "complete" || (event.phase === "processing" && event.current === event.total);
    if (!phaseChanged && !terminal && now - lastAt < minimumInterval) return;
    lastAt = now;
    lastPhase = event.phase;
    try { callback({ ...event }); } catch {}
  };
}

function createDiagnosticReporter(callback) {
  if (typeof callback !== "function") return () => {};
  return (event, details = {}) => {
    try {
      callback({ monotonic_ms: roundMs(performance.now()), scope: "core", event, ...details });
    } catch {}
  };
}

async function runCommand(context, { print }) {
  const { performanceProfilePath, copyRaw, exportAll, exportProfile } = context;
  const profiler = performanceProfilePath ? createPerformanceProfiler({ rawEnabled: copyRaw, scope: exportAll ? "all" : "workspace", profile: exportProfile }) : null;
  const runState = { sourceProtection: null };
  let result;
  let failure;
  try {
    result = await runCommandInternal(context, { print, profiler, runState });
  } catch (error) {
    failure = context.abortSignal?.aborted && error?.code !== "EXPORT_CANCELLED"
      ? new ExportError("EXPORT_CANCELLED", "Export cancelled")
      : error;
  }
  if (failure && runState.reservedOutput) {
    const reserved = runState.reservedOutput;
    if (failure.code === "EXPORT_DESTINATION_COLLISION") {
      failure.outputDirectory = reserved.absolutePath;
      failure.outputIdentity = reserved.identity;
    }
    // An early cancellation or preflight failure can leave an empty reservation.
    // Keep incomplete generations, foreign contents, and replaced directories.
    const current = await inspectSeparatedPath(reserved.absolutePath, { allowMissing: true, rejectAliases: true, requireDirectory: true }).catch(() => null);
    if (sameReliableFileIdentity(current, reserved)) {
      await fsp.rmdir(reserved.absolutePath).catch(error => {
        if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error?.code)) throw error;
      });
    }
  }
  if (profiler && runState.sourceProtection) {
    const profile = profiler.finish({ status: failure ? "FAILED" : "COMPLETED", errorCode: failure?.code || "" });
    await assertPerformanceProfileSeparated(performanceProfilePath, runState.reservedOutput?.absolutePath || context.outputDir, runState.sourceProtection);
    await ensureSeparatedOutputDirectory(path.dirname(performanceProfilePath), runState.sourceProtection, { rejectSourceDescendants: false });
    await writeSeparatedOutputFile(performanceProfilePath, runState.sourceProtection, (handle) => handle.writeFile(`${JSON.stringify(profile, null, 2)}\n`, "utf8"));
    if (result) {
      result.performanceProfilePath = performanceProfilePath;
      result.performanceProfile = profile;
    }
  }
  if (failure) throw failure;
  return result;
}

async function runCommandInternal(context, { print, profiler, runState }) {
  const {
    args,
    codexHome,
    sessionsDir,
    archivedSessionsDir,
    sessionIndexPath,
    pathStyle,
    markdownDirName,
    projectFilter,
    exportAll,
    copyRaw,
    listOnly,
    listSessionsOnly,
    diagnoseOnly,
    includeArchived,
    allowOutputInToolDir,
    exportProfile,
    exportFormats,
    progressReporter,
    diagnosticReporter,
  } = context;
  let outputDir = context.outputDir;
  const coreStartedAt = performance.now();
  const runtimeTimings = {
    discovery_ms: 0,
    routing_ms: 0,
    snapshots_ms: 0,
    processing_ms: 0,
    indexes_manifest_ms: 0,
    verification_ms: 0,
  };
  diagnosticReporter("core_start", { profile: exportProfile, scope_kind: exportAll ? "all" : "workspace" });
  throwIfExportAborted(context.abortSignal);
  if (args.help) {
    if (print) printHelp();
    return null;
  }

  if (args.version) {
    if (print) console.log(VERSION);
    return null;
  }

  if (!args.all && !projectFilter && !context.recordedProjectSelection && !listOnly && !listSessionsOnly && !diagnoseOnly) {
    throw new ExportError("NO_SELECTION", "Choose --all or --project <name-or-path>.");
  }

  if (!listOnly && !listSessionsOnly && !diagnoseOnly && !allowOutputInToolDir && isPathInside(outputDir, toolRoot)) {
    throw new ExportError("OUTPUT_IN_TOOL_DIR", `Refusing to export into the tool/repository folder: ${outputDir}`);
  }

  progressReporter({ phase: "discovery", message: "Discovering sessions" });
  throwIfExportAborted(context.abortSignal);
  diagnosticReporter("discovery_start");
  const discoveryStart = performance.now();
  const locations = [];
  if (fs.existsSync(sessionsDir)) locations.push({ root: sessionsDir, storage: "active" });
  if (includeArchived && fs.existsSync(archivedSessionsDir)) locations.push({ root: archivedSessionsDir, storage: "archived" });
  if (!locations.length) {
    throw new ExportError("NO_SESSIONS", `No Codex session folders found under: ${codexHome}`);
  }

  const files = [];
  for (const location of locations) {
    for (const file of await findJsonlFiles(location.root, context.abortSignal)) files.push({ file, sourceRootPath: location.root, storage: location.storage });
  }
  if (!files.length) {
    throw new ExportError("NO_SESSIONS", `No rollout JSONL files found under: ${locations.map((location) => location.root).join(", ")}`);
  }
  files.sort((a, b) => a.file.localeCompare(b.file));
  const sourceProtection = await createSourceProtection(files, locations, [sessionIndexPath], context.abortSignal);
  runState.sourceProtection = sourceProtection;
  const { exportableFiles, shadowedFiles } = partitionRolloutSources(files);
  for (const entry of shadowedFiles) {
    const stat = await fsp.stat(entry.file, { bigint: true });
    if (!stat.isFile() || !reliableFileIdentity(stat)) throw new ExportError("UNSAFE_SESSION_SOURCE", "A shadowed compressed session source is not a stable regular file");
    entry.sizeBytes = stat.size.toString();
  }
  if (!listOnly && !listSessionsOnly && !diagnoseOnly && context.createExportSubdirectory) {
    await probeExportBase(outputDir, sourceProtection, context);
  } else if (!listOnly && !listSessionsOnly && !diagnoseOnly) {
    await assertSeparatedExportRoot(outputDir, locations.map((location) => location.root));
    await ensureSeparatedOutputDirectory(outputDir, sourceProtection);
    await probeHardLinkSupport(outputDir, { io: context.assetStoreOptions.preflightIo, abortSignal: context.abortSignal });
  }
  throwIfExportAborted(context.abortSignal);
  const titleIndex = await readSessionIndex(sessionIndexPath, profiler, context.abortSignal);
  profiler?.addPhase("session_discovery_and_metadata", performance.now() - discoveryStart);
  runtimeTimings.discovery_ms = roundMs(performance.now() - discoveryStart);
  profiler?.setCounts({ scannedSessions: files.length });
  diagnosticReporter("discovery_end", { duration_ms: roundMs(performance.now() - discoveryStart), scanned_sessions: files.length });
  const hasCompressedRollout = exportableFiles.some((entry) => isCompressedRolloutPath(entry.file));
  const needsCompleteInventory = listSessionsOnly || diagnoseOnly || (exportProfile === EXPORT_PROFILE.READABLE && exportAll && !hasCompressedRollout);
  const parsedEntries = [];
  const inventoryEntries = [];
  let metas;
  let projectListMetas;
  if (needsCompleteInventory) {
    for (const entry of exportableFiles) {
      throwIfExportAborted(context.abortSignal);
      const enriched = await readAndEnrichSession(entry, titleIndex, profiler, "initial_parse_ms", context);
      parsedEntries.push(enriched);
      inventoryEntries.push(enriched);
    }
  } else {
    progressReporter({ phase: "routing", message: "Routing sessions" });
    const allRoutingStartedAt = performance.now();
    diagnosticReporter("routing_start", { scanned_sessions: exportableFiles.length });
    for (let routingIndex = 0; routingIndex < exportableFiles.length; routingIndex += 1) {
      const entry = exportableFiles[routingIndex];
      const routingStart = performance.now();
      throwIfExportAborted(context.abortSignal);
      const routing = await readSessionDiscoveryMeta(entry.file, { abortSignal: context.abortSignal });
      const routingMs = performance.now() - routingStart;
      diagnosticReporter("routing_metadata_end", {
        ordinal: routingIndex + 1,
        total: exportableFiles.length,
        short_id: shortenSessionId(routing.id || routing.session_id || ""),
        size_bytes: routing.fileSize || 0,
        metadata_bytes_read: routing.discoverySnapshot?.bytesRead || 0,
      });
      profiler?.addPhase("routing", routingMs, routing.discoverySnapshot?.bytesRead || 0, 0);
      profiler?.recordSession(routing, "routing_metadata_ms", routingMs, routing.discoverySnapshot?.bytesRead || 0, 0);
      const retained = { ...routing, file: entry.file, sourceRootPath: entry.sourceRootPath, storage: entry.storage };
      inventoryEntries.push(retained);
      diagnosticReporter("routing_session_end", {
        ordinal: routingIndex + 1,
        total: exportableFiles.length,
        short_id: shortenSessionId(routing.id || routing.session_id || ""),
        size_bytes: routing.fileSize || 0,
        duration_ms: roundMs(performance.now() - routingStart),
        storage: entry.storage,
      });
    }
    runtimeTimings.routing_ms = roundMs(performance.now() - allRoutingStartedAt);
    diagnosticReporter("routing_end", { duration_ms: roundMs(performance.now() - allRoutingStartedAt), inventoried_sources: inventoryEntries.length });
  }

  const physicalInventory = await analyzePhysicalSourceInventory(inventoryEntries, context.abortSignal, shadowedFiles);
  metas = physicalInventory.metas;
  projectListMetas = metas;

  if (listOnly) {
    throwIfExportAborted(context.abortSignal);
    const projectInventory = recordedProjectInventory(metas, physicalInventory.registryEntries);
    if (print) printProjectList(metas, context);
    return { projects: metas.length, locations, projectInventory, sessionCount: metas.length };
  }

  if (listSessionsOnly) {
    throwIfExportAborted(context.abortSignal);
    if (print) printSessionList(metas, context);
    const sessionInventory = metas.map((meta) => ({
      session_id: meta.id || meta.session_id || "",
      recorded_path: meta.cwd || "",
      storage: meta.storage || "active",
      started_at: formatDerivedTimestamp(meta.timestamp),
      source_filename: path.basename(meta.file || ""),
    }));
    return { sessions: metas.length, locations, sessionInventory };
  }

  if (diagnoseOnly) {
    throwIfExportAborted(context.abortSignal);
    if (print) printDiagnostics(parsedEntries, metas, locations, context);
    const warningCount = parsedEntries.filter((entry) => !entry.hasSessionMeta || !entry.id || !entry.cwd || !entry.title || entry.invalidJsonLines || entry.metadataIdMismatch).length;
    return { parsedEntries: parsedEntries.length, sessions: metas.length, locations, scannedFiles: parsedEntries.length, sessionCount: metas.length, warningCount };
  }

  const historyRegistry = await createHistoryRegistry(physicalInventory.registryEntries, context.abortSignal);

  let exactSelection = !exportAll && context.exactProjectMatch;
  let selected = metas.filter((meta) => exportAll || (projectFilter && (exactSelection
    ? sameRecordedPathIdentity(meta.cwd, projectFilter)
    : matchesProject(meta.cwd, projectFilter))));
  const requestedSelection = context.recordedProjectSelection && !projectFilter;
  if ((requestedSelection || !selected.length) && typeof context.onSelectRecordedProject === "function") {
    const projects = recordedProjectInventory(metas, physicalInventory.registryEntries);
    const chosen = await context.onSelectRecordedProject(Object.freeze({ projects, reason: requestedSelection ? "requested" : "no-match" }));
    if (chosen === null || chosen === undefined) throw new ExportError("EXPORT_CANCELLED", "Recorded-project selection was cancelled");
    const chosenProject = typeof chosen === "string"
      ? projects.find((project) => project.recordedPaths.includes(chosen) || sameRecordedPathIdentity(project.cwd, chosen))
      : null;
    if (!chosenProject) throw new ExportError("INVALID_PROJECT_SELECTION", "Selected project was not in the recorded inventory");
    const chosenIdentity = recordedPathIdentity(chosenProject.cwd);
    selected = metas.filter((meta) => chosenIdentity ? sameRecordedPathIdentity(meta.cwd, chosenProject.cwd) : meta.cwd === chosenProject.cwd);
    exactSelection = true;
  }
  if (!selected.length) {
    if (print) printProjectList(projectListMetas || metas, context);
    throw new ExportError("NO_PROJECT_MATCH", "No sessions were recorded for the current workspace path. The project may have been moved, renamed or previously opened from another folder.");
  }
  if (inventoryEntries.some((meta) => meta.discoverySnapshot?.firstRecordTruncated)) {
    throw new ExportError("SESSION_METADATA_LIMIT_EXCEEDED", "Session metadata exceeds the bounded discovery limit and cannot be classified safely");
  }
  assertSelectedSourceRelations(selected);
  const compressedSources = new Map();
  const allowedProjects = new Set([...selected.map(entry => entry.cwd), ...(args["history-project"] || [])].map(historyProjectIdentity).filter(Boolean));
  async function authorizePredecessor(entry) {
    if (exportAll) return;
    const id = historyProjectIdentity(entry.cwd);
    if (!id) throw new ExportError("HISTORY_PROJECT_UNKNOWN", "The project of a referenced history source cannot be established.");
    if (allowedProjects.has(id)) return;
    if (!context.onConfirmHistoryProject) throw new ExportError("HISTORY_PROJECT_CONFIRMATION_REQUIRED", "Referenced history belongs to another project: " + JSON.stringify(entry.cwd) + ". Review it and use --history-project with its exact recorded path to include its referenced history.");
    const accepted = await context.onConfirmHistoryProject(entry.cwd);
    throwIfExportAborted(context.abortSignal);
    if (accepted !== true) throw new ExportError("EXPORT_CANCELLED", "Additional history project was not confirmed.");
    allowedProjects.add(id);
  }
  const planned = [];
  for (const candidate of selected) {
    const meta = await verifyCompressedSource(candidate, compressedSources, context.abortSignal);
    const historyPlan = await resolveHistoryPlan(meta, historyRegistry, context.abortSignal, compressedSources, authorizePredecessor);
    planned.push({ ...meta, historyPlan });
  }
  selected = planned;
  profiler?.setCounts({ exportedSessions: selected.length });

  if (exactSelection) {
    for (const meta of selected) await assertDiscoveryMetadataUnchanged(meta, context.abortSignal);
  }

  if (context.createExportSubdirectory) {
    if (context.onConfirmSources) {
      const sources = indexSourceDependencies(physicalInventory.registryEntries)(selected);
      const hash = createHash("sha256").update(inventoryFingerprint(sources));
      // Full-parse inventories already bind content, but also bind file replacement and timestamps.
      for (const file of [...sources.keys()].sort()) {
        throwIfExportAborted(context.abortSignal);
        if (!sources.get(file).discoverySnapshot) hash.update(JSON.stringify(historySourceVersion(await fsp.stat(file, { bigint: true }))));
      }
      context.onConfirmSources(hash.digest("hex"));
    }
    throwIfExportAborted(context.abortSignal);
    runState.reservedOutput = await reserveExportSubdirectory(outputDir, sourceProtection, context);
    outputDir = runState.reservedOutput.absolutePath;
    context = Object.freeze({ ...context, outputDir });
    await probeHardLinkSupport(outputDir, { io: context.assetStoreOptions.preflightIo, abortSignal: context.abortSignal });
    const current = await inspectSeparatedPath(outputDir, { rejectAliases: true, requireDirectory: true, requireReliableIdentity: true });
    if (!sameReliableFileIdentity(current, runState.reservedOutput)) throw new ExportError("UNSAFE_EXPORT_PATH", "The new export folder changed before use");
    throwIfExportAborted(context.abortSignal);
  } else {
    await assertSeparatedExportRoot(outputDir, locations.map((location) => location.root));
    await ensureSeparatedOutputDirectory(outputDir, sourceProtection);
  }
  const exportLock = await acquireExportLock(outputDir, sourceProtection);
  let assetStore = null;
  try {
  const logicalProjects = logicalProjectGroups(selected);
  const projectDirs = new Map();
  const tasks = selected.map((meta, selectedIndex) => {
    const projectIdentity = logicalProjectIdentity(meta);
    const logicalProject = logicalProjects.get(projectIdentity);
    const projectDir = pathStyle === "readable"
      ? readableProjectDir(projectDirs, projectIdentity, logicalProject.displayPath)
      : shortProjectDir(projectDirs, projectIdentity, logicalProject.displayPath);
    const sessionCode = `s${String(selectedIndex + 1).padStart(4, "0")}`;
    const sourceOriginalFilename = path.basename(meta.file);
    const rawExportName = pathStyle === "readable" ? `${sessionCode}-${sourceOriginalFilename}` : `${sessionCode}${isCompressedRolloutPath(meta.file) ? ".jsonl.zst" : ".jsonl"}`;
    const rawRel = path.join("raw", projectDir, rawExportName);
    return { meta, projectDir, projectIdentity, projectName: logicalProject.projectName, sessionCode, sourceOriginalFilename, rawExportName, rawRel, snapshot: null, assetSnapshot: null, parsedSnapshotMeta: null, metadataAlreadyParsed: needsCompleteInventory && !meta.historyPlan?.inherited };
  });
  const historyClosure = prepareHistoryClosure(tasks, copyRaw);
  const plannedPaths = ["manifest.json", "README.txt", ASSET_MANIFEST_PATH];
  if (exportFormats.html) plannedPaths.push("index.html");
  if (exportFormats.markdown) plannedPaths.push("index.md");
  if (copyRaw) plannedPaths.push(...tasks.map((task) => task.rawRel));
  plannedPaths.push(...historyClosure.derivedSnapshots.map((entry) => entry.snapshotFile));
  const generation = await beginExportGeneration(outputDir, sourceProtection, { plannedPaths, reservedOutput: runState.reservedOutput, abortSignal: context.abortSignal });

  if (exportFormats.markdown) await ensureSeparatedOutputDirectory(path.join(outputDir, markdownDirName), sourceProtection);
  if (exportFormats.docx) await ensureSeparatedOutputDirectory(path.join(outputDir, "docx"), sourceProtection);
  if (exportFormats.pdf) await ensureSeparatedOutputDirectory(path.join(outputDir, "pdf"), sourceProtection);
  if (copyRaw) await ensureSeparatedOutputDirectory(path.join(outputDir, "raw"), sourceProtection);
  await ensureSeparatedOutputDirectory(path.join(outputDir, "assets"), sourceProtection);
  assetStore = await DeduplicatedAssetStore.create({
    assetRoot: path.join(outputDir, "assets"),
    exportRoot: outputDir,
    assertDestination: (destinationPath) => assertGenerationDestinationWritable(destinationPath, generation),
    publishManifest: (content) => writeSeparatedOutputFile(path.join(outputDir, ASSET_MANIFEST_PATH), sourceProtection, (handle) => handle.writeFile(content, "utf8"), generation),
    io: context.assetStoreOptions.io,
    abortSignal: context.abortSignal,
  });

  const snapshotsStartedAt = performance.now();
  if (copyRaw) progressReporter({ phase: "snapshot", message: "Verifying source snapshots" });
  for (let selectedIndex = 0; selectedIndex < tasks.length; selectedIndex += 1) {
    throwIfExportAborted(context.abortSignal);
    const task = tasks[selectedIndex];
    const { meta, projectDir, sessionCode, sourceOriginalFilename, rawExportName, rawRel } = task;
    const sessionStartedAt = performance.now();
    const diagnosticContext = {
      ordinal: selectedIndex + 1,
      total: selected.length,
      short_id: shortenSessionId(meta.id || meta.session_id || ""),
      size_bytes: meta.fileSize || 0,
      storage: meta.storage || "active",
    };
    diagnosticReporter("session_start", diagnosticContext);
    progressReporter({
      phase: "processing",
      message: `Processing session ${selectedIndex + 1} of ${selected.length}`,
      current: selectedIndex + 1,
      total: selected.length,
      sessionId: shortenSessionId(meta.id || meta.session_id || ""),
    });
    throwIfExportAborted(context.abortSignal);
    let snapshot = null;
    if (copyRaw) {
      await ensureSeparatedOutputDirectory(path.join(outputDir, "raw", projectDir), sourceProtection);
      const rawPath = path.join(outputDir, rawRel);
      const verifyPublishedSnapshot = (exportFormats.markdown || exportFormats.docx || exportFormats.pdf) && !needsCompleteInventory && !meta.compressed
        ? async (publishedPath) => {
            const parseStart = performance.now();
            const parsedMeta = await readSessionMeta(publishedPath, {
              fallbackSessionId: meta.idSource === "metadata_fallback" ? "" : meta.id,
              fallbackTimestamp: meta.timestamp,
              collectAttachmentMetrics: Boolean(profiler),
              calculateSha256: true,
              readerImplementation: context.readerImplementation,
              readerOptions: context.readerOptions,
              abortSignal: context.abortSignal,
            });
            const parseMs = performance.now() - parseStart;
            profiler?.addPhase("parse_and_classify", parseMs, parsedMeta.fileSize, 0);
            profiler?.recordSession(meta, "snapshot_parse_ms", parseMs, parsedMeta.fileSize, 0);
            return {
              sha256: parsedMeta.fileSha256,
              sizeBytes: parsedMeta.fileReadAfterSizeBytes,
              stable: parsedMeta.fileReadStable,
              value: parsedMeta,
            };
          }
        : null;
      snapshot = await copyStableRawSnapshot(meta.file, rawPath, {
        profiler,
        profileSession: meta,
        diagnostic: diagnosticReporter,
        diagnosticContext,
        routingSnapshot: meta.routingSnapshot,
        requiredSourceSha256: meta.compressedProof?.physicalSha256 || (exactSelection ? meta.routingSnapshot?.sha256 || meta.fileSha256 : undefined),
        verifyPublishedSnapshot,
        generation,
        abortSignal: context.abortSignal,
      });
    }
    task.snapshot = snapshot;
    task.parsedSnapshotMeta = snapshot?.verificationValue || null;
    diagnosticReporter("session_end", { ...diagnosticContext, duration_ms: roundMs(performance.now() - sessionStartedAt), snapshot_attempts: snapshot?.attempts || 0 });
  }
  runtimeTimings.snapshots_ms = roundMs(performance.now() - snapshotsStartedAt);
  await writeHistoryPrefixSnapshots(historyClosure.derivedSnapshots, outputDir, sourceProtection, generation, context.abortSignal, context.historyOptions);

  progressReporter({ phase: "assets", message: "Collecting deduplicated assets" });
  throwIfExportAborted(context.abortSignal);
  const assetsStartedAt = performance.now();
  diagnosticReporter("assets_start", { sessions: tasks.length });
  for (const task of tasks) {
    throwIfExportAborted(context.abortSignal);
    const parsePath = copyRaw ? path.join(outputDir, task.rawRel) : task.meta.file;
    task.assetSnapshot = await collectSessionAssets(parsePath, task.parsedSnapshotMeta?.id || task.meta.id || task.meta.session_id, assetStore, context.exportProfile, context.includeTools, context.readerImplementation, context.readerOptions, context.abortSignal, historyPlanForPrimaryFile(task.meta.historyPlan, parsePath), {
      readingViewEnabled: Boolean(context.exportFormats.markdown || context.exportFormats.docx || context.exportFormats.pdf),
      sourceMeta: { ...task.meta, sourceOriginalFile: task.meta.file },
      onProjectionLifecycle: context.projectionLifecycleObserver,
    });
    const expectedSha256 = task.meta.compressedProof?.logicalSha256 || (copyRaw ? task.snapshot?.sha256 : task.meta.fileSha256);
    if (!task.meta.historyPlan?.inherited && expectedSha256 && task.assetSnapshot.sha256 !== expectedSha256) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "Session content changed before its assets were collected");
  }
  runtimeTimings.assets_ms = roundMs(performance.now() - assetsStartedAt);
  profiler?.addPhase("assets", performance.now() - assetsStartedAt);
  diagnosticReporter("assets_end", { duration_ms: runtimeTimings.assets_ms, sessions: tasks.length });

  if (exportFormats.markdown || exportFormats.docx || exportFormats.pdf) progressReporter({ phase: "rendering", message: "Rendering reading views" });
  throwIfExportAborted(context.abortSignal);
  const processingStartedAt = performance.now();
  const rows = [];
  const guardianViews = new Map();
  const origins = new Map();
  for (const { assetSnapshot: { guardianOrigin } } of tasks) {
    const id = guardianOrigin.sessionId;
    origins.set(id, origins.has(id) ? null : guardianOrigin);
  }
  const roots = new Map();
  for (const task of tasks) {
    throwIfExportAborted(context.abortSignal);
    const { row, readingView } = await processExportTask(task, titleIndex, profiler, context, sourceProtection, generation, assetStore);
    rows.push(row);
    if (isConfirmedGuardian(task.assetSnapshot.guardianOrigin, origins, roots)) guardianViews.set(row, readingView);
  }
  runtimeTimings.processing_ms = roundMs(performance.now() - processingStartedAt);

  throwIfExportAborted(context.abortSignal);
  const assetPublication = await assetStore.publish();
  throwIfExportAborted(context.abortSignal);

  progressReporter({ phase: "writing", message: "Writing indexes and manifest" });
  throwIfExportAborted(context.abortSignal);
  const indexesManifestStartedAt = performance.now();
  diagnosticReporter("indexes_and_manifest_start");
  const manifest = await writeIndexFiles(outputDir, rows, profiler, context, sourceProtection, generation, assetPublication.summary, assetStore, guardianViews);
  const summaryStart = performance.now();
  diagnosticReporter("summary_start");
  await writeSummary(outputDir, rows, context, sourceProtection, generation, assetPublication.summary, logicalProjects);
  throwIfExportAborted(context.abortSignal);
  profiler?.addPhase("other", performance.now() - summaryStart, 0, (await fsp.stat(path.join(outputDir, "README.txt"))).size);
  diagnosticReporter("summary_end", { duration_ms: roundMs(performance.now() - summaryStart) });
  let verificationElapsedMs = 0;
  const contentVerificationStartedAt = performance.now();
  diagnosticReporter("verification_start", { sessions: rows.length });
  await verifyExport(outputDir, rows, profiler, context, { assetManifest: assetPublication.content, assetStore, includeManifest: false });
  throwIfExportAborted(context.abortSignal);
  verificationElapsedMs += performance.now() - contentVerificationStartedAt;
  const manifestStart = performance.now();
  diagnosticReporter("manifest_start", { sessions: rows.length });
  await writeSeparatedOutputFile(path.join(outputDir, "manifest.json"), sourceProtection, (handle) => handle.writeFile(manifest, "utf8"), generation);
  throwIfExportAborted(context.abortSignal);
  profiler?.addPhase("manifest", performance.now() - manifestStart, 0, Buffer.byteLength(manifest));
  diagnosticReporter("manifest_end", { duration_ms: roundMs(performance.now() - manifestStart), bytes_written: Buffer.byteLength(manifest) });
  diagnosticReporter("indexes_and_manifest_end");
  runtimeTimings.indexes_manifest_ms = roundMs(performance.now() - indexesManifestStartedAt);
  const finalVerificationStartedAt = performance.now();
  await verifyExport(outputDir, rows, profiler, context, { assetManifest: assetPublication.content, assetStore, includeManifest: true, expectedManifest: manifest });
  throwIfExportAborted(context.abortSignal);
  diagnosticReporter("finalization_start", { sessions: rows.length });
  throwIfExportAborted(context.abortSignal);
  const usedSources = indexSourceDependencies(physicalInventory.registryEntries)(selected);
  for (const source of usedSources.values()) {
    throwIfExportAborted(context.abortSignal);
    const expected = source.discoverySnapshot;
    if (expected) {
      const current = await fsp.stat(source.file, { bigint: true }).catch(() => null);
      if (!matchesDiscoveryStat(current, expected)) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "An inventoried session source changed before export completion");
    }
  }
  await completeExportGeneration(generation);
  verificationElapsedMs += performance.now() - finalVerificationStartedAt;
  runtimeTimings.verification_ms = roundMs(verificationElapsedMs);
  diagnosticReporter("verification_end", { duration_ms: runtimeTimings.verification_ms, sessions: rows.length });
  progressReporter({ phase: "complete", message: "Export complete" });
  diagnosticReporter("core_end", { duration_ms: roundMs(performance.now() - coreStartedAt), exported_sessions: rows.length });

  const result = {
    outputDirectory: outputDir,
    htmlIndexPath: exportFormats.html ? path.join(outputDir, "index.html") : "",
    markdownIndexPath: exportFormats.markdown ? path.join(outputDir, "index.md") : "",
    manifestPath: path.join(outputDir, "manifest.json"),
    assetManifestPath: path.join(outputDir, ...ASSET_MANIFEST_PATH.split("/")),
    assetSummary: assetPublication.summary,
    exportProfile,
    formats: { ...exportFormats },
    exportedProjectCount: logicalProjects.size,
    exportedSessionCount: rows.length,
    activeSessionCount: rows.filter((row) => row.storage === "active").length,
    archivedSessionCount: rows.filter((row) => row.storage === "archived").length,
    warnings: [],
    runtimeTimings: {
      ...runtimeTimings,
      total_ms: roundMs(performance.now() - coreStartedAt),
    },
    rows,
  };

  if (print) printExportResult(result, context);
  return result;
  } catch (error) {
    try { await assetStore?.abort(); } catch (cleanupError) {
      throw new AssetStoreError("ASSET_CLEANUP_ERROR", "Asset cleanup failed while aborting an incomplete export", new AggregateError([error, cleanupError]));
    }
    throw error;
  } finally {
    await releaseExportLock(exportLock);
  }
}

function printExportResult(result, context) {
  const { exportProfile, pathStyle, exportFormats, markdownDirName, copyRaw } = context;
  console.log("");
  console.log(`Export complete: ${result.outputDirectory}`);
  console.log(`Sessions: ${result.exportedSessionCount}`);
  console.log(`Active: ${result.activeSessionCount}`);
  console.log(`Archived: ${result.archivedSessionCount}`);
  console.log(`Assets: ${result.assetSummary.assetOccurrences} occurrence(s), ${result.assetSummary.uniqueAssets} unique, ${result.assetSummary.uniqueAssetBytes} byte(s)`);
  console.log(`Profile: ${exportProfile}`);
  console.log(`Path style: ${pathStyle}`);
  if (exportFormats.markdown) console.log(`Markdown: ${path.join(result.outputDirectory, markdownDirName)}`);
  if (copyRaw) console.log(`Raw data: ${path.join(result.outputDirectory, "raw")}`);
  console.log(`Asset data: ${path.join(result.outputDirectory, "assets")}`);
  if (result.htmlIndexPath) console.log(`HTML index: ${result.htmlIndexPath}`);
  if (result.markdownIndexPath) console.log(`Markdown index: ${result.markdownIndexPath}`);
  console.log("");
  console.log("Next steps:");
  const nextSteps = [];
  if (result.htmlIndexPath) nextSteps.push(`Open ${result.htmlIndexPath} to browse the export in your browser.`);
  if (exportFormats.markdown) nextSteps.push(`Spot-check a few files in ${path.join(result.outputDirectory, markdownDirName)}.${result.markdownIndexPath ? ` Markdown users can also open ${result.markdownIndexPath}.` : ""}`);
  if (copyRaw) nextSteps.push("Keep the raw/ folder private.");
  nextSteps.push("Keep assets/ and both manifests private until they have been reviewed.");
  nextSteps.forEach((step, index) => console.log(`${index + 1}. ${step}`));
}
function partitionRolloutSources(files) {
  const plain = new Set(files.filter(entry => !isCompressedRolloutPath(entry.file)).map(entry => normalizePathForCompare(entry.file)));
  const exportableFiles = [];
  const shadowedFiles = [];
  for (const entry of files) {
    const sibling = isCompressedRolloutPath(entry.file) && entry.file.slice(0, -4);
    if (sibling && plain.has(normalizePathForCompare(sibling))) shadowedFiles.push({ ...entry, shadowedBy: sibling });
    else exportableFiles.push(entry);
  }
  return { exportableFiles, shadowedFiles };
}

async function summarizeRecordedSources(entries, abortSignal) {
  const inventory = await analyzePhysicalSourceInventory(entries, abortSignal);
  return Object.freeze({ projects: recordedProjectInventory(inventory.metas, inventory.registryEntries), sessionCount: inventory.metas.length });
}

function indexSourceDependencies(entries) {
  const byPath = new Map(entries.map(entry => [entry.file, entry]));
  const byRollout = new Map();
  for (const entry of entries) {
    const id = entry.rolloutId?.toLowerCase();
    if (!id) continue;
    if (!byRollout.has(id)) byRollout.set(id, []);
    byRollout.get(id).push(entry);
  }
  return function dependencies(selected) {
    const pending = [...selected];
    const sources = new Map();
    const groups = new Set();
    while (pending.length) {
      const entry = pending.pop();
      if (sources.has(entry.file)) continue;
      sources.set(entry.file, entry);
      const group = entry.physicalSourceGroup;
      if (group && !groups.has(group)) {
        groups.add(group);
        for (const member of group.members) {
          const peer = byPath.get(member.file);
          if (peer) pending.push(peer);
        }
      }
      for (const parent of byRollout.get(String(entry.historyBase?.thread_id || "").toLowerCase()) || []) pending.push(parent);
    }
    return sources;
  };
}

function inventoryFingerprint(sources) {
  const hash = createHash("sha256");
  for (const file of [...sources.keys()].sort()) {
    const entry = sources.get(file);
    const snapshot = entry.discoverySnapshot;
    const member = physicalGroupMember(entry, file);
    hash.update(JSON.stringify([file, entry.storage, entry.id, snapshot?.identity, snapshot?.sizeBytes,
      snapshot?.mtimeNs, snapshot?.ctimeNs, snapshot?.firstRecordSha256, member?.proof?.sha256, entry.fileSha256]));
  }
  return hash.digest("hex");
}

function recordedProjectInventory(metas, entries = metas) {
  const dependencies = indexSourceDependencies(entries);
  const groups = new Map();
  for (const meta of metas) {
    if (typeof meta.cwd !== "string" || !meta.cwd) continue;
    const recordedPath = meta.cwd;
    const identity = recordedPathIdentity(recordedPath) || `literal\0${recordedPath}`;
    let group = groups.get(identity);
    if (!group) {
      group = { selected: [], recordedPaths: new Set(), sessionCount: 0, activeSessionCount: 0, archivedSessionCount: 0, sourceBytes: 0, firstSessionAt: "", lastSessionAt: "" };
      groups.set(identity, group);
    }
    if (recordedPath) group.recordedPaths.add(recordedPath);
    group.selected.push(meta);
    group.sessionCount++;
    group[meta.storage === "archived" ? "archivedSessionCount" : "activeSessionCount"]++;
    group.sourceBytes += Number.isSafeInteger(meta.fileSize) && meta.fileSize > 0 ? meta.fileSize : 0;
    const startedAt = typeof meta.timestamp === "string" ? Date.parse(meta.timestamp) : NaN;
    const updatedValue = meta.recordedLastSessionAt || meta.timestamp;
    const updatedAt = typeof updatedValue === "string" ? Date.parse(updatedValue) : NaN;
    if (Number.isFinite(startedAt) && (!group.firstSessionAt || startedAt < Date.parse(group.firstSessionAt))) group.firstSessionAt = new Date(startedAt).toISOString();
    if (Number.isFinite(updatedAt) && (!group.lastSessionAt || updatedAt > Date.parse(group.lastSessionAt))) group.lastSessionAt = new Date(updatedAt).toISOString();
  }
  return Object.freeze([...groups.values()].map((group) => {
    const recordedPaths = Object.freeze([...group.recordedPaths].sort((left, right) => left.localeCompare(right)));
    return Object.freeze({
      sourceFingerprint: inventoryFingerprint(dependencies(group.selected)),
      cwd: recordedPaths[0],
      recordedPaths,
      sessionCount: group.sessionCount,
      activeSessionCount: group.activeSessionCount,
      archivedSessionCount: group.archivedSessionCount,
      sourceBytes: group.sourceBytes,
      firstSessionAt: group.firstSessionAt,
      lastSessionAt: group.lastSessionAt,
    });
  }).sort((a, b) => a.cwd.localeCompare(b.cwd)));
}

function observeRecordedTimestamp(meta, value) {
  if (typeof value !== "string") return;
  const milliseconds = Date.parse(value);
  if (Number.isFinite(milliseconds) && (meta.recordedLastSessionMs === undefined || milliseconds > meta.recordedLastSessionMs)) {
    meta.recordedLastSessionMs = milliseconds;
    meta.recordedLastSessionAt = new Date(milliseconds).toISOString();
  }
}

function parseArgs(argv) {
  const parsed = {};
  const flagArgs = new Set(["all", "include-tools", "no-raw", "no-redact-markdown", "no-archived", "list", "list-sessions", "diagnose", "help", "version", "readable-paths", "allow-output-in-tool-dir"]);
  const valueArgs = new Set(["project", "recorded-project", "history-project", "out", "codex-home", "sessions-dir", "archived-dir", "session-index", "performance-profile", "profile", "format", "report-format"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "-v") {
      parsed.version = true;
      continue;
    }
    if (!arg.startsWith("--")) throw cliUsageError("CLI_UNEXPECTED_POSITIONAL", `Unexpected positional argument: ${arg}`);
    const name = arg.slice(2);
    if (flagArgs.has(name)) {
      parsed[name] = true;
    } else if (valueArgs.has(name)) {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw cliUsageError("CLI_MISSING_VALUE", `Argument --${name} needs a value.`);
      if (name === "history-project") {
        if (!historyProjectIdentity(value)) throw cliUsageError("CLI_UNSUPPORTED_VALUE", "--history-project requires an absolute recorded path.");
        (parsed[name] ||= []).push(value);
      } else parsed[name] = value;
      i += 1;
    } else {
      throw cliUsageError("CLI_UNKNOWN_OPTION", `Unknown option: --${name}`);
    }
  }
  if ([parsed.all, parsed.project, parsed["recorded-project"]].filter(Boolean).length > 1) throw cliUsageError("CLI_SELECTION_CONFLICT", "Use only one of --all, --project or --recorded-project.");
  if (parsed.profile && !Object.hasOwn(EXPORT_PROFILES, parsed.profile)) throw cliUsageError("CLI_UNSUPPORTED_VALUE", `Unsupported export profile: ${parsed.profile}`);
  if (parsed["report-format"] && !["text", "json"].includes(parsed["report-format"])) throw cliUsageError("CLI_UNSUPPORTED_VALUE", `Unsupported report format: ${parsed["report-format"]}`);
  if (parsed["recorded-project"] && !recordedPathIdentity(parsed["recorded-project"])) throw cliUsageError("CLI_UNSUPPORTED_VALUE", "Argument --recorded-project requires an absolute recorded path.");
  if (parsed.format) {
    try { parsed.format = resolveDocumentFormats(parsed.format); }
    catch { throw cliUsageError("CLI_UNSUPPORTED_VALUE", `Unsupported export format selection: ${parsed.format}`); }
  }
  return parsed;
}

function throwIfExportAborted(signal) {
  throwIfAborted(signal, "export processing");
}

async function findJsonlFiles(root, signal) {
  const results = [];
  async function walk(dir) {
    throwIfExportAborted(signal);
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      throwIfExportAborted(signal);
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && (entry.name.toLowerCase().endsWith(".jsonl") || entry.name.toLowerCase().endsWith(".jsonl.zst"))) results.push(full);
    }
  }
  await walk(root);
  return results;
}

async function createHistoryRegistry(entries, abortSignal) {
  const byRolloutId = new Map();
  for (const entry of entries) {
    throwIfExportAborted(abortSignal);
    const rolloutId = entry.rolloutId || extractRolloutIdFromFilename(entry.file);
    if (!rolloutId) continue;
    const normalized = rolloutId.toLowerCase();
    const values = byRolloutId.get(normalized) || [];
    values.push(Object.freeze({
      ...entry,
      rolloutId,
      sessionKind: classifySessionKind({
        source: entry.source,
        thread_source: entry.threadSource,
        parent_thread_id: entry.parentThreadId,
        forked_from_id: entry.forkedFromId,
      }),
    }));
    byRolloutId.set(normalized, values);
  }
  return Object.freeze({ byRolloutId });
}

async function verifyCompressedSource(source, cache, abortSignal) {
  if (!source.compressed) return source;
  let proof = cache.get(source.file);
  if (!proof) {
    await assertDiscoveryMetadataUnchanged(source, abortSignal);
    const before = await fsp.stat(source.file, { bigint: true });
    if (source.discoverySnapshot && !matchesDiscoveryStat(before, source.discoverySnapshot)) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "Compressed source changed after discovery");
    const sourceVersion = historySourceVersion(before);
    const physical = createHash("sha256");
    const logical = createHash("sha256");
    let logicalSize = 0n;
    const stream = createRolloutReadStream(source.file, { signal: abortSignal, onPhysicalChunk: chunk => physical.update(chunk) });
    for await (const chunk of stream) {
      throwIfExportAborted(abortSignal);
      logical.update(chunk);
      logicalSize += BigInt(chunk.length);
    }
    await assertHistorySourceVersion({ file: source.file, sourceVersion });
    proof = { sourceVersion, physicalSha256: physical.digest("hex"), logicalSha256: logical.digest("hex"), logicalSize: String(logicalSize) };
    const member = physicalGroupMember(source, source.file);
    if (member?.proof && member.proof.sha256 !== proof.physicalSha256) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "Compressed source differs from its inventory hash");
    cache.set(source.file, proof);
  }
  return { ...source, compressedProof: proof };
}

function historySourceVersion(stat) {
  return Object.freeze({ identity: reliableFileIdentity(stat), size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) });
}

async function resolveHistoryPlan(meta, registry, abortSignal, compressedSources, authorizePredecessor) {
  if (!meta.historyBase) return null;
  if (meta.historyMode !== "paginated") throw new ExportError("HISTORY_MODE_INVALID", "A history reference requires paginated history mode");
  const childRolloutId = meta.rolloutId || extractRolloutIdFromFilename(meta.file);
  if (!childRolloutId) throw new ExportError("HISTORY_ROLLOUT_ID_INVALID", "A paginated rollout requires a canonical rollout filename ID");
  const seen = new Set([childRolloutId.toLowerCase()]);
  const reverseSegments = [];
  let current = meta;
  while (current.historyBase) {
    throwIfExportAborted(abortSignal);
    const boundary = normalizedHistoryBoundary(current.historyBase);
    const candidates = [];
    for (const entry of registry.byRolloutId.get(boundary.threadId.toLowerCase()) || []) {
      await authorizePredecessor(entry);
      candidates.push(await verifyCompressedSource(entry, compressedSources, abortSignal));
    }
    if (!candidates.length) throw new ExportError("HISTORY_PARENT_MISSING", "A referenced paginated history source is missing", { relationStatus: "REFERENCED_SOURCE_MISSING" });
    if (seen.has(boundary.threadId.toLowerCase())) throw new ExportError("HISTORY_REFERENCE_CYCLE", "A paginated history reference cycle was detected", { relationStatus: "REFERENCE_CYCLE" });
    let source;
    let validation;
    let prefixAliases = [];
    if (candidates.length === 1) {
      source = candidates[0];
      validation = await validateHistoryBoundary(source, boundary, abortSignal);
    } else {
      const verified = [];
      for (const candidate of candidates) {
        try {
          verified.push({ source: candidate, validation: await validateHistoryBoundary(candidate, boundary, abortSignal) });
        } catch (error) {
          if (error?.code === "SOURCE_CHANGED_DURING_EXPORT" || error?.code === "EXPORT_CANCELLED") throw error;
          throw new ExportError("HISTORY_PARENT_AMBIGUOUS", "Present candidates for a referenced history source do not validate as the same prefix", { relationStatus: "CONFLICTING_REFERENCE" });
        }
      }
      const signatures = new Set(verified.map((entry) => `${boundary.endByteOffset}:${entry.validation.sha256}`));
      if (signatures.size !== 1) throw new ExportError("HISTORY_PARENT_AMBIGUOUS", "Present candidates for a referenced history source have conflicting prefix bytes", { relationStatus: "CONFLICTING_REFERENCE" });
      source = preferredPhysicalSource(verified.map((entry) => entry.source));
      validation = verified.find((entry) => normalizePathForCompare(entry.source.file) === normalizePathForCompare(source.file)).validation;
      prefixAliases = verified.filter((entry) => normalizePathForCompare(entry.source.file) !== normalizePathForCompare(source.file));
    }
    const sourceRolloutId = source.rolloutId.toLowerCase();
    seen.add(sourceRolloutId);
    if (source.historyMode !== "paginated") throw new ExportError("HISTORY_MODE_INVALID", "Every source in a paginated history chain must use paginated history mode");
    reverseSegments.push(Object.freeze({
      ...source,
      boundary: Object.freeze(boundary),
      prefixSha256: validation.sha256,
      prefixRecordCount: validation.recordCount,
      prefixAliases: Object.freeze(prefixAliases.map((entry) => Object.freeze({ ...entry.source, prefixSha256: entry.validation.sha256, prefixRecordCount: entry.validation.recordCount, sourceVersion: entry.validation.sourceVersion }))),
      sourceVersion: validation.sourceVersion,
    }));
    current = source;
  }
  return Object.freeze({
    inherited: true,
    child: Object.freeze({
      ...meta,
      rolloutId: childRolloutId,
      sessionKind: classifySessionKind({ source: meta.source, thread_source: meta.threadSource, parent_thread_id: meta.parentThreadId, forked_from_id: meta.forkedFromId }),
    }),
    segments: Object.freeze(reverseSegments.reverse()),
  });
}

function normalizedHistoryBoundary(value) {
  const threadId = typeof value?.thread_id === "string" ? value.thread_id.trim() : "";
  const endOrdinalExclusive = value?.end_ordinal_exclusive;
  const endByteOffset = value?.end_byte_offset;
  if (!isSafeHistoryIdentifier(threadId) || !Number.isSafeInteger(endOrdinalExclusive) || endOrdinalExclusive <= 0 || !Number.isSafeInteger(endByteOffset) || endByteOffset <= 0) {
    throw new ExportError("HISTORY_INVALID_BOUNDARY", "A paginated history reference contains an invalid boundary");
  }
  return { threadId, endOrdinalExclusive, endByteOffset };
}

function isSafeHistoryIdentifier(value) {
  if (typeof value !== "string" || !value || value.length > 256) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    const asciiAlphaNumeric = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!asciiAlphaNumeric && character !== "-" && character !== "_") return false;
  }
  return true;
}

async function validateHistoryBoundary(source, boundary, abortSignal) {
  const before = await fsp.stat(source.file, { bigint: true });
  if (source.discoverySnapshot && !matchesDiscoveryStat(before, source.discoverySnapshot)) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "History project metadata changed after discovery");
  const beforeIdentity = reliableFileIdentity(before);
  if (!before.isFile() || !beforeIdentity) throw new ExportError("UNSAFE_SESSION_SOURCE", "A referenced history source is not a stable regular file");
  const prefix = createRolloutPrefixStream(source.file, boundary.endByteOffset, { signal: abortSignal });
  const hash = createHash("sha256");
  let bytes = 0;
  let lastByte = -1;
  async function* observed() {
    for await (const chunk of prefix) {
      throwIfExportAborted(abortSignal);
      hash.update(chunk);
      bytes += chunk.length;
      if (chunk.length) lastByte = chunk[chunk.length - 1];
      yield chunk;
    }
  }
  let recordOrdinal = null;
  let ordinalCount = 0;
  let recordCount = 0;
  let lastOrdinal = null;
  let firstOrdinal = null;
  try {
    for await (const token of streamJsonlTokens(observed())) {
      throwIfExportAborted(abortSignal);
      if (token.type === "record_start") {
        recordOrdinal = null;
        ordinalCount = 0;
      } else if (token.path.length === 1 && token.path[0] === "ordinal" && token.type === "number") {
        recordOrdinal = token.value;
        ordinalCount += 1;
      } else if (token.type === "record_end") {
        if (ordinalCount !== 1 || !Number.isSafeInteger(recordOrdinal) || recordOrdinal < 0) {
          throw new ExportError("HISTORY_ORDINAL_INVALID", "A referenced paginated source contains an invalid rollout ordinal");
        }
        if (recordOrdinal >= boundary.endOrdinalExclusive) throw new ExportError("HISTORY_BOUNDARY_MISMATCH", "History ordinal and byte boundaries do not identify the same prefix");
        if (firstOrdinal === null) firstOrdinal = recordOrdinal;
        lastOrdinal = recordOrdinal;
        recordCount += 1;
      }
    }
  } catch (error) {
    if (error instanceof ExportError || error?.code === "EXPORT_CANCELLED") throw error;
    const sourceError = errorCauseWithCode(error, "HISTORY_BYTE_OFFSET_OUT_OF_RANGE");
    if (sourceError) throw new ExportError(sourceError.code, sourceError.message);
    const compressionError = errorCauseWithCode(error, "COMPRESSED_ROLLOUT_INVALID");
    if (compressionError) throw compressionError;
    throw new ExportError("HISTORY_BOUNDARY_NOT_RECORD_ALIGNED", "A history byte boundary does not end at a complete JSONL record");
  } finally {
    prefix.destroy();
  }
  if (bytes !== boundary.endByteOffset) throw new ExportError("HISTORY_BYTE_OFFSET_OUT_OF_RANGE", "A history prefix byte offset exceeds the logical rollout length");
  if (lastByte !== 0x0a) throw new ExportError("HISTORY_BOUNDARY_NOT_RECORD_ALIGNED", "A history byte boundary falls inside a JSONL record");
  if (lastOrdinal !== boundary.endOrdinalExclusive - 1) throw new ExportError("HISTORY_BOUNDARY_MISMATCH", "History ordinal and byte boundaries do not identify the same prefix");
  const expectedSourceMetadataOrdinal = source.historyBase?.end_ordinal_exclusive ?? 0;
  if (firstOrdinal !== expectedSourceMetadataOrdinal) throw new ExportError("HISTORY_SOURCE_ORDINAL_MISMATCH", "A referenced paginated source starts at an unexpected rollout ordinal");
  const after = await fsp.stat(source.file, { bigint: true });
  const sourceVersion = historySourceVersion(before);
  if (!matchesHistorySourceVersion(after, sourceVersion)) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A referenced history source changed while its boundary was validated");
  return Object.freeze({ sha256: hash.digest("hex"), sourceVersion, recordCount });
}

function matchesHistorySourceVersion(stat, expected) {
  return Boolean(stat?.isFile?.()
    && reliableFileIdentity(stat) === expected?.identity
    && stat.size.toString() === expected?.size
    && stat.mtimeNs.toString() === expected?.mtimeNs
    && stat.ctimeNs.toString() === expected?.ctimeNs);
}

async function assertHistorySourceVersion(segment) {
  if (!segment.sourceVersion) return;
  const stat = await fsp.stat(segment.file, { bigint: true }).catch(() => null);
  if (!matchesHistorySourceVersion(stat, segment.sourceVersion)) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A referenced history source changed after its boundary was validated");
}

function errorCauseWithCode(error, code) {
  let current = error;
  const seen = new Set();
  while (current && !seen.has(current)) {
    if (current.code === code) return current;
    seen.add(current);
    current = current.cause;
  }
  return null;
}

async function* streamLogicalSessionRecords(source, options = {}) {
  const plan = source.historyPlan;
  if (!plan?.inherited) {
    const rolloutId = source.rolloutId || extractRolloutIdFromFilename(source.file) || "";
    const sessionKind = source.sessionKind && source.sessionKind !== SESSION_KIND.UNKNOWN ? source.sessionKind : "";
    const originalBeforeRecordCommit = options.beforeRecordCommit;
    yield* streamSessionRecords(source.file, {
      ...options,
      beforeRecordCommit: async (record, recordNumber) => {
        const enriched = { ...record, sourceSessionKind: sessionKind, sourceRolloutId: rolloutId, sourceIsChild: true, sourceRecordNumber: recordNumber };
        await options.onPhysicalRecord?.(enriched, {
          ...source,
          file: source.sourceOriginalFile || source.file,
          boundary: null,
          includedInLogicalView: true,
          logicalRecordNumber: recordNumber,
          sourceKey: normalizePathForCompare(source.sourceOriginalFile || source.file),
          sourceRecordNumber: recordNumber,
        });
        return originalBeforeRecordCommit?.(enriched, recordNumber);
      },
    });
    return;
  }
  const summary = options.summary || createSessionReaderSummary();
  const compositeHash = options.calculateSha256 ? createHash("sha256") : null;
  let recordNumber = 0;
  let stable = true;
  let physicalLines = 0;
  let invalidRecords = 0;
  let physicalBytes = 0;
  const commit = async (record, source, sourceRecordNumber) => {
    recordNumber += 1;
    const sourceSessionKind = source.sessionKind;
    const sourceRolloutId = source.rolloutId || "";
    const sourceIsChild = sourceRolloutId.toLowerCase() === plan.child.rolloutId.toLowerCase();
    const logicalRecord = { ...record, sourceSessionKind, sourceRolloutId, sourceIsChild, sourceRecordNumber };
    await options.beforeRecordCommit?.(logicalRecord, recordNumber);
    summary.recordCount = recordNumber;
    summary.nonEmptyLineCount = recordNumber;
    summary.attachmentCount += record.attachments.length;
    return { item: record.item, attachments: record.attachments, recordNumber, sourceRecordNumber, sourceSessionKind, sourceRolloutId, sourceIsChild };
  };

  const childBefore = await fsp.stat(plan.child.file, { bigint: true });
  const childIdentity = reliableFileIdentity(childBefore);
  if (!childBefore.isFile() || !childIdentity) throw new ExportError("UNSAFE_SESSION_SOURCE", "A paginated child source is not a stable regular file");
  const childSourceVersion = historySourceVersion(childBefore);
  let childMeta = null;
  for await (const record of streamSessionRecords(plan.child.file, { ...options, beforeRecordCommit: undefined, onRecordAbort: undefined, summary: createSessionReaderSummary(), calculateSha256: false })) {
    if (record.item?.type !== "session_meta") throw new ExportError("HISTORY_CHILD_METADATA_INVALID", "A paginated child rollout must begin with session metadata");
    childMeta = record;
    break;
  }
  await assertHistorySourceVersion({ file: plan.child.file, sourceVersion: childSourceVersion });
  if (!childMeta) throw new ExportError("HISTORY_CHILD_METADATA_INVALID", "A paginated child rollout is missing session metadata");
  if (childMeta.item.ordinal !== plan.child.historyBase.end_ordinal_exclusive) throw new ExportError("HISTORY_CHILD_ORDINAL_MISMATCH", "A paginated child rollout starts at an unexpected rollout ordinal");
  await options.onPhysicalRecord?.({ item: childMeta.item, attachments: childMeta.attachments, sourceRecordNumber: childMeta.recordNumber }, {
    ...plan.child,
    file: plan.child.sourceOriginalFile || plan.child.file,
    boundary: null,
    includedInLogicalView: true,
    logicalRecordNumber: 1,
    sourceKey: normalizePathForCompare(plan.child.sourceOriginalFile || plan.child.file),
    sourceRecordNumber: childMeta.recordNumber,
  });
  yield await commit({ item: childMeta.item, attachments: childMeta.attachments }, plan.child, childMeta.recordNumber);

  const segments = [...plan.segments, Object.freeze({ ...plan.child, boundary: null, sourceVersion: childSourceVersion })];
  try {
    for (const segment of segments) {
      throwIfExportAborted(options.abortSignal);
      await assertHistorySourceVersion(segment);
      const segmentSummary = createSessionReaderSummary();
      const expectedMetadataOrdinal = segment.historyBase?.end_ordinal_exclusive ?? 0;
      const segmentOptions = {
        ...options,
        beforeRecordCommit: undefined,
        onRecordAbort: undefined,
        onAttachmentStart: async (info) => {
          if (info.recordNumber === 1) return null;
          return options.onAttachmentStart?.({ ...info, recordNumber: recordNumber + 1 });
        },
        calculateSha256: Boolean(compositeHash),
        summary: segmentSummary,
      };
      if (segment.boundary) segmentOptions.io = { ...options.io, createReadStream: () => createRolloutPrefixStream(segment.file, segment.boundary.endByteOffset, { signal: options.abortSignal }) };
      let firstSegmentRecord = true;
      for await (const record of streamSessionRecords(segment.file, segmentOptions)) {
        if (firstSegmentRecord) {
          firstSegmentRecord = false;
          if (record.item?.type !== "session_meta") throw new ExportError("HISTORY_SOURCE_METADATA_INVALID", "A paginated rollout segment must begin with session metadata");
          if (record.item.ordinal !== expectedMetadataOrdinal) throw new ExportError("HISTORY_SOURCE_ORDINAL_MISMATCH", "A paginated rollout starts at an unexpected metadata ordinal");
          if (normalizePathForCompare(segment.file) !== normalizePathForCompare(plan.child.file)) {
            await options.onPhysicalRecord?.({ item: record.item, attachments: record.attachments, sourceRecordNumber: record.recordNumber }, {
              ...segment,
              file: segment.sourceOriginalFile || segment.file,
              includedInLogicalView: false,
              logicalRecordNumber: null,
              sourceKey: normalizePathForCompare(segment.sourceOriginalFile || segment.file),
              sourceRecordNumber: record.recordNumber,
            });
          }
          continue;
        }
        const ordinal = record.item?.ordinal;
        if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw new ExportError("HISTORY_ORDINAL_INVALID", "A paginated rollout contains an invalid ordinal");
        await options.onPhysicalRecord?.({ item: record.item, attachments: record.attachments, sourceRecordNumber: record.recordNumber }, {
          ...segment,
          file: segment.sourceOriginalFile || segment.file,
          includedInLogicalView: true,
          logicalRecordNumber: recordNumber + 1,
          sourceKey: normalizePathForCompare(segment.sourceOriginalFile || segment.file),
          sourceRecordNumber: record.recordNumber,
        });
        yield await commit({ item: record.item, attachments: record.attachments }, segment, record.recordNumber);
      }
      const expectedHash = segment.boundary ? segment.prefixSha256 : segment.compressedProof?.logicalSha256;
      if (compositeHash && expectedHash && segmentSummary.fileSha256 !== expectedHash) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "History segment differs from its validated bytes");
      stable &&= segmentSummary.stable;
      physicalLines += segmentSummary.physicalLineCount;
      invalidRecords += segmentSummary.invalidRecordCount;
      physicalBytes += segmentSummary.afterSizeBytes || 0;
      if (compositeHash) compositeHash.update(`${segment.rolloutId}\0${segment.boundary?.endByteOffset || "full"}\0${segmentSummary.fileSha256}\n`);
      await assertHistorySourceVersion(segment);
    }
  } catch (error) {
    try { await options.onRecordAbort?.(recordNumber + 1, error); } catch (cleanupError) { throw new AggregateError([error, cleanupError]); }
    throw error;
  }
  summary.physicalLineCount = physicalLines;
  summary.invalidRecordCount = invalidRecords;
  summary.beforeSizeBytes = physicalBytes;
  summary.afterSizeBytes = physicalBytes;
  summary.beforeMtimeMs = null;
  summary.afterMtimeMs = null;
  summary.stable = stable;
  summary.fileSha256 = compositeHash?.digest("hex") || "";
}

function historyPlanForPrimaryFile(plan, file) {
  if (!plan?.inherited) return null;
  return Object.freeze({ ...plan, child: Object.freeze({ ...plan.child, sourceOriginalFile: plan.child.sourceOriginalFile || plan.child.file, file }) });
}

function prepareHistoryClosure(tasks, copyRaw) {
  const selectedBySource = new Map(tasks.map((task) => [normalizePathForCompare(task.meta.file), task]));
  const derivedByKey = new Map();
  for (const task of tasks) {
    const segments = task.meta.historyPlan?.segments || [];
    if (!segments.length) {
      task.historyReference = null;
      continue;
    }
    const closureSegments = [];
    for (const segment of segments) {
      const selectedParent = selectedBySource.get(normalizePathForCompare(segment.file));
      let snapshotKind = "NOT_INCLUDED";
      let snapshotFile = "";
      if (copyRaw && selectedParent) {
        snapshotKind = "SELECTED_FULL_SOURCE";
        snapshotFile = toPosixPath(selectedParent.rawRel);
      } else if (copyRaw) {
        snapshotKind = "DERIVED_EXACT_PREFIX";
        const key = `${segment.rolloutId.toLowerCase()}\0${segment.boundary.endByteOffset}`;
        let derived = derivedByKey.get(key);
        if (!derived) {
          const name = `${slug(segment.rolloutId).slice(0, 64)}-o${segment.boundary.endOrdinalExclusive}-b${segment.boundary.endByteOffset}-${segment.prefixSha256.slice(0, 12)}.jsonl`;
          derived = {
            source: segment,
            snapshotFile: path.join("raw", "history-prefixes", name),
          };
          derivedByKey.set(key, derived);
        }
        snapshotFile = toPosixPath(derived.snapshotFile);
      }
      closureSegments.push(Object.freeze({
        rollout_id: segment.rolloutId,
        thread_id: extractSessionIdFromFilename(segment.file) || segment.metadataId || segment.id || "",
        storage: segment.storage,
        source_root: segment.storage === "archived" ? "archived_sessions" : "sessions",
        source_relative_path: validatedSourceRelativePath(segment.file, segment.sourceRootPath),
        source_representation: segment.compressed || isCompressedRolloutPath(segment.file) ? "jsonl_zstd" : "jsonl",
        end_ordinal_exclusive: segment.boundary.endOrdinalExclusive,
        end_byte_offset: segment.boundary.endByteOffset,
        prefix_size_bytes: segment.boundary.endByteOffset,
        prefix_sha256: segment.prefixSha256,
        snapshot_kind: snapshotKind,
        snapshot_file: snapshotFile,
      }));
    }
    task.historyReference = Object.freeze({ session_id: task.meta.id || task.meta.session_id || "", segments: Object.freeze(closureSegments) });
  }
  return Object.freeze({ derivedSnapshots: Object.freeze([...derivedByKey.values()]) });
}

async function writeHistoryPrefixSnapshots(entries, outputDir, sourceProtection, generation, abortSignal, historyOptions = {}) {
  for (const entry of entries) {
    throwIfExportAborted(abortSignal);
    const destination = path.join(outputDir, entry.snapshotFile);
    await ensureSeparatedOutputDirectory(path.dirname(destination), sourceProtection);
    const before = await fsp.stat(entry.source.file, { bigint: true });
    const beforeIdentity = reliableFileIdentity(before);
    if (!before.isFile() || !beforeIdentity) throw new ExportError("UNSAFE_SESSION_SOURCE", "A referenced history source is not a stable regular file");
    if (!matchesHistorySourceVersion(before, entry.source.sourceVersion)) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A referenced history source changed before prefix publication");
    let written = 0;
    const hash = createHash("sha256");
    await writeSeparatedOutputFile(destination, sourceProtection, async (handle) => {
      const stream = createRolloutPrefixStream(entry.source.file, entry.source.boundary.endByteOffset, { signal: abortSignal });
      try {
        for await (const chunk of stream) {
          throwIfExportAborted(abortSignal);
          await historyOptions.beforePrefixChunk?.({ source: entry.source.file, destination, bytesWritten: written, chunkBytes: chunk.length });
          throwIfExportAborted(abortSignal);
          hash.update(chunk);
          written += chunk.length;
          await handle.write(chunk);
        }
      } finally {
        stream.destroy();
      }
    }, generation);
    const after = await fsp.stat(entry.source.file, { bigint: true });
    if (reliableFileIdentity(after) !== beforeIdentity || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A referenced history source changed during prefix publication");
    }
    if (written !== entry.source.boundary.endByteOffset || hash.digest("hex") !== entry.source.prefixSha256) {
      throw new ExportError("HISTORY_PREFIX_VERIFICATION_FAILED", "A published history prefix does not match its validated source range");
    }
    await historyOptions.afterPrefixPublication?.({ source: entry.source.file, destination, bytesWritten: written });
  }
}

// Charge bounded physical lines before JSON parsing, then bound the retained index.
const TITLE_INDEX_LIMITS = Object.freeze({
  lineBytes: 1024 * 1024, retainedBytes: 32 * 1024 * 1024,
  idBytes: 4096, titleBytes: 64 * 1024, timestampBytes: 256,
});

async function readSessionIndex(indexPath, profiler = null, signal = undefined, limits = TITLE_INDEX_LIMITS) {
  const result = new Map();
  throwIfExportAborted(signal);
  if (!fs.existsSync(indexPath)) return result;
  const indexStat = await fsp.stat(indexPath);
  profiler?.addPhase("session_discovery_and_metadata", 0, indexStat.size, 0);
  const buffer = Buffer.allocUnsafe(limits.lineBytes);
  let length = 0;
  let retainedBytes = 0;
  function sizeOf(id, threadName, updatedAt) {
    // Charge each Map entry even when its fields are short.
    return 128 + Buffer.byteLength(id) + Buffer.byteLength(threadName) + Buffer.byteLength(updatedAt);
  }
  function consumeLine() {
    if (!length) return;
    let item;
    try { item = JSON.parse(buffer.toString("utf8", 0, length)); } catch { return; }
    if (!item || !Object.hasOwn(item, "id") || item.id == null || item.id === "") return;
    const { id, thread_name: title, updated_at: updated } = item;
    const threadName = title ?? "";
    const updatedAt = updated ?? "";
    for (const [value, max] of [[id, limits.idBytes], [threadName, limits.titleBytes], [updatedAt, limits.timestampBytes]]) {
      if (typeof value !== "string") throw new ExportError("SESSION_INDEX_INVALID_FIELD", "A session index field must be text");
      if (Buffer.byteLength(value) > max) throw new ExportError("SESSION_INDEX_LIMIT_EXCEEDED", "A session index field exceeds its byte limit");
    }
    const previous = result.get(id);
    if (previous) retainedBytes -= sizeOf(id, previous.threadName, previous.updatedAt);
    retainedBytes += sizeOf(id, threadName, updatedAt);
    if (retainedBytes > limits.retainedBytes) throw new ExportError("SESSION_INDEX_LIMIT_EXCEEDED", "The retained session index exceeds its byte limit");
    // Detach small retained slices from the complete parsed line while preserving UTF-16.
    const detach = value => Buffer.from(value, "utf16le").toString("utf16le");
    result.set(detach(id), { threadName: detach(threadName), updatedAt: detach(updatedAt) });
  }
  const input = fs.createReadStream(indexPath, { signal });
  for await (const chunk of input) {
    throwIfExportAborted(signal);
    let start = 0;
    for (let pos = 0; pos <= chunk.length; pos++) {
      if (pos < chunk.length && chunk[pos] !== 10 && chunk[pos] !== 13) continue;
      const bytes = pos - start;
      if (bytes > buffer.length - length) throw new ExportError("SESSION_INDEX_LIMIT_EXCEEDED", "A session index line exceeds its byte limit");
      chunk.copy(buffer, length, start, pos);
      length += bytes;
      if (pos < chunk.length) {
        consumeLine();
        length = 0;
      }
      start = pos + 1;
    }
  }
  consumeLine();
  return result;
}

async function readSessionMeta(file, {
  fallbackSessionId = "",
  fallbackTimestamp = "",
  collectAttachmentMetrics = false,
  calculateSha256 = false,
  readerImplementation = SESSION_READER_IMPLEMENTATION.STREAMING,
  readerOptions = {},
  abortSignal = undefined,
  historyPlan = null,
} = {}) {
  const filenameId = extractSessionIdFromFilename(file);
  const rolloutId = extractRolloutIdFromFilename(file) || filenameId;
  const stat = await fsp.stat(file).catch(() => null);
  const readerSummary = createSessionReaderSummary();
  const classifier = createSessionEventClassifier();
  const meta = {
    file,
    id: filenameId || fallbackSessionId,
    session_id: filenameId || fallbackSessionId,
    idSource: filenameId ? "filename" : (fallbackSessionId ? "source_mapping" : ""),
    rolloutId,
    compressed: isCompressedRolloutPath(file),
    metadataId: "",
    metadataIdMismatch: false,
    cwd: "",
    timestamp: "",
    source: "",
    threadSource: "",
    parentThreadId: "",
    forkedFromId: "",
    historyMode: "",
    historyBase: null,
    model: "",
    modelHistory: Object.freeze([]),
    modelHistoryStatus: MODEL_HISTORY_STATUS.NOT_OBSERVED,
    firstUserText: "",
    firstCwdText: "",
    hasSessionMeta: false,
    parsedLines: 0,
    jsonlLineCount: 0,
    parsedEventCount: 0,
    invalidJsonLines: 0,
    fileSize: stat?.size || 0,
    latestTimestamp: "",
    attachmentMetrics: collectAttachmentMetrics ? createAttachmentMetrics() : null,
    fileSha256: "",
    fileReadBeforeSizeBytes: stat?.size ?? null,
    fileReadBeforeMtimeMs: stat?.mtimeMs ?? null,
    fileReadAfterSizeBytes: null,
    fileReadAfterMtimeMs: null,
    fileReadStable: false,
  };
  const modelHistoryTracker = createRuntimeModelHistoryTracker({ allowForkInheritance: Boolean(historyPlan?.inherited) });
  for await (const { item, recordNumber, sourceSessionKind, sourceIsChild } of streamLogicalSessionRecords({ file, historyPlan }, {
    ...readerOptions,
    calculateSha256,
    implementation: readerImplementation,
    summary: readerSummary,
    abortSignal,
  })) {
    if (meta.attachmentMetrics) observeAttachmentMetrics(item, meta.attachmentMetrics);
    classifier.observe(item, recordNumber, sourceSessionKind);
    modelHistoryTracker.observe(item, recordNumber);
    observeRecordedTimestamp(meta, item.timestamp);
    if (item.timestamp && (!meta.latestTimestamp || item.timestamp > meta.latestTimestamp)) meta.latestTimestamp = item.timestamp;
    if (item.type === "session_meta" && item.payload) {
      const payloadId = item.payload.id || item.payload.session_id || "";
      if (!meta.hasSessionMeta) {
        meta.hasSessionMeta = true;
        meta.metadataId = payloadId;
        if (!meta.id && payloadId) {
          meta.id = payloadId;
          meta.session_id = item.payload.session_id || payloadId;
          meta.idSource = "session_meta";
        } else if (payloadId && meta.id && payloadId !== meta.id) {
          meta.metadataIdMismatch = true;
        }
        meta.cwd = item.payload.cwd || meta.cwd;
        meta.timestamp = item.payload.timestamp || item.timestamp || meta.timestamp;
        meta.source = item.payload.source || meta.source;
        meta.threadSource = item.payload.thread_source || meta.threadSource;
        meta.parentThreadId = item.payload.parent_thread_id || meta.parentThreadId;
        meta.forkedFromId = item.payload.forked_from_id || meta.forkedFromId;
        meta.historyMode = item.payload.history_mode || meta.historyMode;
        meta.historyBase = item.payload.history_base || meta.historyBase;
      } else {
        meta.cwd = meta.cwd || item.payload.cwd || "";
        meta.timestamp = meta.timestamp || item.payload.timestamp || item.timestamp || "";
      }
    }
    if (item.type === "turn_context" && item.payload && (!historyPlan?.inherited || sourceIsChild)) {
      meta.cwd = item.payload.cwd || meta.cwd;
    }
    const projectedMessage = inspectProjectedMessage(item);
    if (projectedMessage?.role === "user" && !meta.firstCwdText) meta.firstCwdText = projectedMessage.text;
  }
  if (meta.attachmentMetrics) finishAttachmentMetrics(meta.attachmentMetrics);
  meta.parsedLines = readerSummary.physicalLineCount;
  meta.jsonlLineCount = readerSummary.nonEmptyLineCount;
  meta.parsedEventCount = readerSummary.recordCount;
  meta.invalidJsonLines = readerSummary.invalidRecordCount;
  const eventAnalysis = classifier.finish();
  const modelHistory = modelHistoryTracker.finish();
  meta.eventAnalysis = eventAnalysis;
  meta.firstUserText = eventAnalysis.firstDirectUserText;
  meta.sessionKind = eventAnalysis.sessionKind;
  meta.modelHistory = modelHistory.models;
  meta.modelHistoryChanges = modelHistory.changes;
  meta.modelHistoryStatus = modelHistory.status;
  meta.model = modelHistory.models.at(-1) || "";
  if (!meta.cwd && meta.firstCwdText) meta.cwd = extractCwdFromText(meta.firstCwdText) || meta.cwd;
  if (!meta.timestamp) meta.timestamp = fallbackTimestamp || (stat ? stat.mtime.toISOString() : "");
  if (!meta.latestTimestamp) meta.latestTimestamp = meta.timestamp;
  if (calculateSha256) {
    meta.fileSha256 = readerSummary.fileSha256;
    meta.fileReadAfterSizeBytes = readerSummary.afterSizeBytes;
    meta.fileReadAfterMtimeMs = readerSummary.afterMtimeMs;
    meta.fileReadStable = readerSummary.stable;
  }
  return meta;
}

const DISCOVERY_RECORD_MAX_BYTES = 16 * 1024 * 1024;
const DISCOVERY_TYPE_PROBE_MAX_BYTES = 64 * 1024;
// Type probing stays small so a non-metadata first record stops immediately.
// Confirmed metadata is tokenized from a bounded first-record stream without
// retaining unrelated fields. At most 4095 bytes beyond its newline can enter
// the read buffer, and those bytes are never tokenized, hashed, or exposed.
const DISCOVERY_TYPE_READ_CHUNK_BYTES = 64;
const DISCOVERY_METADATA_READ_CHUNK_BYTES = 4096;
const DISCOVERY_FIELD_LIMITS = Object.freeze({
  type: 64,
  "payload.cwd": 32 * 1024,
  "payload.id": 4 * 1024,
  "payload.session_id": 4 * 1024,
  "payload.timestamp": 256,
  "payload.source": 4 * 1024,
  "payload.thread_source": 4 * 1024,
  "payload.parent_thread_id": 4 * 1024,
  "payload.forked_from_id": 4 * 1024,
  "payload.history_mode": 64,
  "payload.history_base.thread_id": 4 * 1024,
  "payload.history_base.end_ordinal_exclusive": 64,
  "payload.history_base.end_byte_offset": 64,
});

async function readSessionDiscoveryMeta(file, { abortSignal, maxRecordBytes = DISCOVERY_RECORD_MAX_BYTES, io = {} } = {}) {
  if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes <= 0) throw new TypeError("maxRecordBytes must be a positive safe integer");
  function checkCancellation(bytesRead = 0) {
    if (abortSignal?.aborted) throw Object.assign(new ExportCancellationError("Export cancelled during discovery"), { bytesRead });
  }
  checkCancellation();
  const before = await (io.stat || fsp.stat)(file, { bigint: true });
  checkCancellation();
  const beforeIdentity = reliableFileIdentity(before);
  if (!before.isFile() || !beforeIdentity) throw new ExportError("UNSAFE_SESSION_SOURCE", "Session discovery requires a regular source with reliable identity");
  const compressed = isCompressedRolloutPath(file);
  const probe = compressed
    ? { bytesRead: 0, firstRecordPrefixSha256: "", prefixSizeBytes: 0, type: { status: "FOUND", value: "session_meta" } }
    : await probeDiscoveryRecordType(file, { abortSignal, io });
  checkCancellation(probe.bytesRead);
  const metadataTypeConfirmed = probe.type.status === "FOUND" && ["session_meta", "turn_context"].includes(probe.type.value);
  const streamed = metadataTypeConfirmed
    ? (compressed
      ? await streamCompressedDiscoveryRecordFields(file, { abortSignal, maxRecordBytes, size: before.size, io })
      : await streamDiscoveryRecordFields(file, { abortSignal, maxRecordBytes, io }))
    : null;
  const bytesRead = probe.bytesRead + (streamed?.bytesRead || 0);
  checkCancellation(bytesRead);
  const after = await (io.stat || fsp.stat)(file, { bigint: true });
  checkCancellation(bytesRead);
  if (reliableFileIdentity(after) !== beforeIdentity || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "Session metadata changed while it was discovered");
  }
  const filenameId = extractSessionIdFromFilename(file);
  const rolloutId = extractRolloutIdFromFilename(file) || filenameId;
  const fields = streamed?.fields || null;
  const firstRecordSha256 = streamed?.firstRecordSha256 || probe.firstRecordPrefixSha256;
  const payloadId = fields?.type === "session_meta" ? fields.id || fields.sessionId || "" : "";
  const fallbackId = `metadata-${firstRecordSha256.slice(0, 16)}`;
  return {
    file,
    id: filenameId || payloadId || fallbackId,
    session_id: filenameId || fields?.sessionId || payloadId || fallbackId,
    idSource: filenameId ? "filename" : (payloadId ? "session_meta" : "metadata_fallback"),
    metadataId: payloadId,
    metadataIdMismatch: Boolean(filenameId && payloadId && filenameId !== payloadId),
    cwd: fields?.cwd || "",
    timestamp: fields?.timestamp || new Date(Number(before.mtimeMs)).toISOString(),
    recordedLastSessionAt: fields?.timestamp || "",
    source: fields?.source || "",
    threadSource: fields?.threadSource || "",
    parentThreadId: fields?.parentThreadId || "",
    forkedFromId: fields?.forkedFromId || "",
    historyMode: fields?.historyMode || "",
    historyBase: fields?.historyBase || null,
    rolloutId,
    compressed,
    hasSessionMeta: fields?.type === "session_meta",
    fileSize: Number(before.size),
    discoverySnapshot: Object.freeze({
      bytesRead,
      firstRecordSizeBytes: streamed?.firstRecordSizeBytes ?? probe.prefixSizeBytes,
      firstRecordTruncated: streamed?.truncated === true,
      firstRecordSha256,
      identity: beforeIdentity,
      ctimeNs: before.ctimeNs.toString(),
      sizeBytes: Number(before.size),
      mtimeNs: before.mtimeNs.toString(),
    }),
  };
}

async function streamCompressedDiscoveryRecordFields(file, { abortSignal, maxRecordBytes, size, io }) {
  const maxPhysicalBytes = Math.min(maxRecordBytes, DISCOVERY_RECORD_MAX_BYTES) + 128 * 1024;
  let physicalStream;
  let physicalClosed;
  const source = createRolloutReadStream(file, {
    highWaterMark: DISCOVERY_METADATA_READ_CHUNK_BYTES, signal: abortSignal,
    maxPhysicalBytes, physicalInputTruncated: size > maxPhysicalBytes, maxFrames: 4096,
    createPhysicalStream(file, options) {
      physicalStream = (io.createReadStream || fs.createReadStream)(file, options);
      physicalClosed = new Promise(resolve => physicalStream.once("close", resolve));
      return physicalStream;
    },
  });
  const sourceClosed = finished(source, { cleanup: true }).catch(() => {});
  const state = { firstRecordSizeBytes: 0, firstChunk: true, truncated: false };
  const firstRecordHash = createHash("sha256");
  async function* firstRecordChunks() {
    try {
      for await (const chunk of source) {
        throwIfExportAborted(abortSignal);
        const newline = chunk.indexOf(0x0a);
        const part = newline >= 0 ? chunk.subarray(0, newline) : chunk;
        const remaining = maxRecordBytes - state.firstRecordSizeBytes;
        if (part.length > remaining) {
          const retained = part.subarray(0, Math.max(0, remaining));
          if (retained.length) {
            firstRecordHash.update(retained);
            state.firstRecordSizeBytes += retained.length;
            yield state.firstChunk && retained.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? retained.subarray(3) : retained;
          }
          state.truncated = true;
          return;
        }
        firstRecordHash.update(part);
        state.firstRecordSizeBytes += part.length;
        const tokenBytes = state.firstChunk && part.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? part.subarray(3) : part;
        state.firstChunk = false;
        if (tokenBytes.length) yield tokenBytes;
        if (newline >= 0) return;
      }
    } finally {
      source.destroy();
    }
  }
  let fields = null;
  let failure;
  try {
    fields = await collectDiscoveryFields(streamJsonlTokens(firstRecordChunks(), { maxStringChunkChars: 256 }), abortSignal);
  } catch (error) {
    failure = errorCauseWithCode(error, "SESSION_DISCOVERY_LIMIT_EXCEEDED") || (error instanceof RolloutSourceError ? error
      : new ExportError("COMPRESSED_ROLLOUT_INVALID", "A compressed Codex rollout has an invalid Zstandard or JSONL metadata record"));
  } finally {
    source.destroy();
    // An outstanding filesystem read may complete after the logical first record.
    physicalStream?.destroy();
    await sourceClosed;
    await physicalClosed;
  }
  if (abortSignal?.aborted) failure = new ExportCancellationError("Export cancelled during compressed discovery");
  if (failure) {
    failure.bytesRead = physicalStream?.bytesRead || 0;
    throw failure;
  }
  if (!fields && !state.truncated) throw new ExportError("COMPRESSED_ROLLOUT_INVALID", "A compressed Codex rollout has an invalid JSONL metadata record");
  return {
    bytesRead: physicalStream?.bytesRead || 0,
    fields: state.truncated ? null : fields,
    firstRecordSha256: firstRecordHash.digest("hex"),
    firstRecordSizeBytes: state.firstRecordSizeBytes,
    truncated: state.truncated,
  };
}

async function probeDiscoveryRecordType(file, { abortSignal, io }) {
  const handle = await (io.open || fsp.open)(file, "r");
  const chunks = [];
  let prefixSizeBytes = 0;
  let bytesRead = 0;
  let position = 0;
  let type = { status: "UNCERTAIN", value: "" };
  try {
    while (prefixSizeBytes <= DISCOVERY_TYPE_PROBE_MAX_BYTES) {
      throwIfExportAborted(abortSignal);
      const buffer = Buffer.allocUnsafe(DISCOVERY_TYPE_READ_CHUNK_BYTES);
      const result = await handle.read(buffer, 0, buffer.length, position);
      if (!result.bytesRead) break;
      bytesRead += result.bytesRead;
      position += result.bytesRead;
      const chunk = buffer.subarray(0, result.bytesRead);
      const newline = chunk.indexOf(0x0a);
      const part = newline >= 0 ? chunk.subarray(0, newline) : chunk;
      chunks.push(Buffer.from(part));
      prefixSizeBytes += part.length;
      const probeText = Buffer.concat(chunks, prefixSizeBytes).toString("utf8");
      type = readTopLevelJsonEventTypePrefix(probeText.charCodeAt(0) === 0xfeff ? probeText.slice(1) : probeText);
      if (type.status === "FOUND" || newline >= 0 || prefixSizeBytes > DISCOVERY_TYPE_PROBE_MAX_BYTES) break;
    }
  } finally {
    await handle.close();
  }
  const prefixBytes = Buffer.concat(chunks, prefixSizeBytes);
  return { bytesRead, firstRecordPrefixSha256: createHash("sha256").update(prefixBytes).digest("hex"), prefixSizeBytes, type };
}

async function streamDiscoveryRecordFields(file, { abortSignal, maxRecordBytes, io }) {
  const handle = await (io.open || fsp.open)(file, "r");
  const state = { bytesRead: 0, firstRecordSizeBytes: 0, firstChunk: true, inputError: null, truncated: false };
  const firstRecordHash = createHash("sha256");
  async function* firstRecordChunks() {
    let position = 0;
    try {
      while (true) {
        throwIfExportAborted(abortSignal);
        const buffer = Buffer.allocUnsafe(DISCOVERY_METADATA_READ_CHUNK_BYTES);
        let result;
        try { result = await handle.read(buffer, 0, buffer.length, position); }
        catch (error) { state.inputError = error; throw error; }
        if (!result.bytesRead) return;
        state.bytesRead += result.bytesRead;
        position += result.bytesRead;
        const chunk = buffer.subarray(0, result.bytesRead);
        const newline = chunk.indexOf(0x0a);
        const part = newline >= 0 ? chunk.subarray(0, newline) : chunk;
        const remaining = maxRecordBytes - state.firstRecordSizeBytes;
        if (part.length > remaining) {
          const retained = part.subarray(0, Math.max(0, remaining));
          if (retained.length) {
            firstRecordHash.update(retained);
            state.firstRecordSizeBytes += retained.length;
            yield state.firstChunk && retained.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? retained.subarray(3) : retained;
          }
          state.truncated = true;
          return;
        }
        firstRecordHash.update(part);
        state.firstRecordSizeBytes += part.length;
        const tokenBytes = state.firstChunk && part.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? part.subarray(3) : part;
        state.firstChunk = false;
        if (tokenBytes.length) yield tokenBytes;
        if (newline >= 0) return;
      }
    } finally {
      await handle.close();
    }
  }

  let fields = null;
  try {
    fields = await collectDiscoveryFields(streamJsonlTokens(firstRecordChunks(), { maxStringChunkChars: 256 }), abortSignal);
  } catch (error) {
    throwIfExportAborted(abortSignal);
    if (state.inputError) throw state.inputError;
    fields = null;
  }
  return {
    bytesRead: state.bytesRead,
    fields: state.truncated ? null : fields,
    firstRecordSha256: firstRecordHash.digest("hex"),
    firstRecordSizeBytes: state.firstRecordSizeBytes,
    truncated: state.truncated,
  };
}

async function collectDiscoveryFields(tokens, abortSignal) {
  const values = new Map(Object.keys(DISCOVERY_FIELD_LIMITS).map((field) => [field, []]));
  const keyCounts = new Map(Object.keys(DISCOVERY_FIELD_LIMITS).map((field) => [field, 0]));
  let payloadKeyCount = 0;
  let payloadObjectCount = 0;
  let active = null;
  for await (const token of tokens) {
    throwIfExportAborted(abortSignal);
    if (token.recordIndex !== 1) break;
    const field = discoveryFieldForPath(token.path);
    if (token.type === "key" && field) keyCounts.set(field, keyCounts.get(field) + 1);
    if (token.type === "key" && token.path.length === 1 && token.path[0] === "payload") payloadKeyCount += 1;
    if (token.type === "object_start" && token.path.length === 1 && token.path[0] === "payload") payloadObjectCount += 1;
    if (token.type === "string_start" && field) active = { field, length: 0, overflow: false, parts: [] };
    else if (token.type === "string_chunk" && active?.field === field) {
      active.length += token.value.length;
      if (active.length > DISCOVERY_FIELD_LIMITS[field]) active.overflow = true;
      else active.parts.push(token.value);
    } else if (token.type === "string_end" && active?.field === field) {
      values.get(field).push(active.overflow ? null : active.parts.join(""));
      active = null;
    }
    if (token.type === "number" && field) values.get(field).push(token.value);
    if (token.type === "record_end") break;
  }
  const single = (field) => keyCounts.get(field) === 1 && values.get(field).length === 1 ? values.get(field)[0] : null;
  const type = single("type");
  if (!["session_meta", "turn_context"].includes(type) || payloadKeyCount !== 1 || payloadObjectCount !== 1) return null;
  return {
    type,
    cwd: single("payload.cwd") || "",
    id: single("payload.id") || "",
    sessionId: single("payload.session_id") || "",
    timestamp: single("payload.timestamp") || "",
    source: single("payload.source") || "",
    threadSource: single("payload.thread_source") || "",
    parentThreadId: single("payload.parent_thread_id") || "",
    forkedFromId: single("payload.forked_from_id") || "",
    historyMode: single("payload.history_mode") || "",
    historyBase: single("payload.history_base.thread_id") ? {
      thread_id: single("payload.history_base.thread_id"),
      end_ordinal_exclusive: single("payload.history_base.end_ordinal_exclusive"),
      end_byte_offset: single("payload.history_base.end_byte_offset"),
    } : null,
  };
}

function discoveryFieldForPath(tokenPath) {
  if (tokenPath.length === 1 && tokenPath[0] === "type") return "type";
  if ((tokenPath.length !== 2 && tokenPath.length !== 3) || tokenPath[0] !== "payload") return "";
  const field = tokenPath.length === 2 ? `payload.${tokenPath[1]}` : `payload.${tokenPath[1]}.${tokenPath[2]}`;
  return Object.hasOwn(DISCOVERY_FIELD_LIMITS, field) ? field : "";
}

function matchesDiscoveryStat(stat, snapshot) {
  return Boolean(stat?.isFile() && reliableFileIdentity(stat) === snapshot.identity
    && String(stat.size) === String(snapshot.sizeBytes) && String(stat.mtimeNs) === snapshot.mtimeNs
    && String(stat.ctimeNs) === snapshot.ctimeNs);
}

async function assertDiscoveryMetadataUnchanged(meta, abortSignal) {
  const expected = meta.discoverySnapshot;
  if (!expected) return;
  const current = await readSessionDiscoveryMeta(meta.file, { abortSignal });
  const actual = current.discoverySnapshot;
  if (actual.identity !== expected.identity || actual.sizeBytes !== expected.sizeBytes || actual.mtimeNs !== expected.mtimeNs || actual.ctimeNs !== expected.ctimeNs || actual.firstRecordSha256 !== expected.firstRecordSha256) {
    throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "Selected session metadata changed after discovery; select the project again");
  }
}

function ownField(object, key) {
  return object != null && typeof object === "object" && Object.hasOwn(object, key) ? object[key] : undefined;
}

// Only the selected rollout identifies the session; a predecessor may have a different origin.
function observeGuardianOrigin(evidence, item, sourceRecordNumber) {
  const payload = ownField(item, "payload");
  const ordinal = ownField(item, "ordinal");
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    evidence.identityConflict = true;
    return;
  }
  const id = ownField(payload, "id");
  const secondaryId = ownField(payload, "session_id");
  const parentId = ownField(payload, "parent_thread_id");
  const { sessionId } = evidence;
  const source = ownField(payload, "source");
  const subagent = ownField(source, "subagent");
  const spawnParent = ownField(ownField(subagent, "thread_spawn"), "parent_thread_id");
  const startOrdinal = ownField(payload, "subagent_history_start_ordinal");
  // A spawned rollout can physically embed its parent's metadata in its inherited prefix.
  if (sourceRecordNumber === 1 && ordinal === 0 && id === sessionId && ownField(payload, "history_mode") === "paginated"
    && usableMetadataIdentifier(parentId) && parentId === spawnParent && parentId === ownField(payload, "forked_from_id")
    && Number.isSafeInteger(startOrdinal)) {
    evidence.inheritedUntil = startOrdinal;
  } else if (sourceRecordNumber > 1 && ordinal === sourceRecordNumber - 1 && ordinal < evidence.inheritedUntil
    && id === evidence.parentId && usableMetadataIdentifier(secondaryId) && secondaryId === evidence.secondaryId) {
    return;
  }
  for (const parent of [parentId, spawnParent]) {
    if (parent == null || parent === "") continue;
    if (!usableMetadataIdentifier(parent) || parent === sessionId || (evidence.parentId && evidence.parentId !== parent)) {
      evidence.identityConflict = true;
      return;
    }
    evidence.parentId = parent;
  }
  if (id === sessionId) evidence.hasPrimaryId = true;
  if (id != null && id !== sessionId) evidence.identityConflict = true;
  if (secondaryId != null) {
    if (!usableMetadataIdentifier(secondaryId) || (evidence.secondaryId && evidence.secondaryId !== secondaryId)
      || (secondaryId !== sessionId && (id !== sessionId || !usableMetadataIdentifier(parentId)))) {
      evidence.identityConflict = true;
      return;
    }
    evidence.secondaryId = secondaryId;
  }
  const thread = ownField(payload, "thread_source");
  if (thread === "guardian_review") evidence.confirmed = true;
  else if (thread != null && thread !== "subagent") evidence.conflicting = true;
  if (source == null) return;
  if (typeof source === "string" && ["vscode", "cli", "exec"].includes(source)) {
    evidence.clientSource = true;
    return;
  }
  if (ownField(subagent, "other") === "guardian" && Object.keys(source).length === 1 && Object.keys(subagent).length === 1) {
    evidence.guardianSubagent = true;
  } else {
    evidence.conflicting = true;
  }
}

// A nested rollout can name the root in session_id and its immediate parent in
// parent_thread_id. Corroborate that chain using only selected rollouts' own metadata.
// An incomplete chain returns undefined; conflicting evidence or a cycle returns null.
function verifiedThreadRoot(id, origins, roots) {
  const path = new Set();
  let root = null;
  while (!path.has(id)) {
    if (roots.has(id)) {
      root = roots.get(id);
      break;
    }
    const node = origins.get(id);
    if (node === null || node?.identityConflict) break;
    if (!node?.hasPrimaryId) {
      root = undefined;
      break;
    }
    path.add(id);
    if (!node.parentId) {
      root = id;
      break;
    }
    id = node.parentId;
  }
  for (const childId of Array.from(path).reverse()) {
    const { parentId, secondaryId } = origins.get(childId);
    if (root && secondaryId && secondaryId !== childId && secondaryId !== parentId && secondaryId !== root) root = null;
    roots.set(childId, root);
  }
  return root;
}

function isConfirmedGuardian(origin, origins, roots) {
  if (origins.get(origin.sessionId) !== origin || origin.identityConflict || origin.conflicting
    || !(origin.confirmed || origin.guardianSubagent) || (origin.clientSource && origin.guardianSubagent)) return false;
  const { secondaryId, sessionId, parentId } = origin;
  const root = parentId ? verifiedThreadRoot(sessionId, origins, roots) : undefined;
  return root !== null && (!secondaryId || secondaryId === sessionId || secondaryId === parentId || secondaryId === root);
}

async function collectSessionAssets(file, sessionId, assetStore, exportProfile, includeTools, readerImplementation, readerOptions = {}, abortSignal = undefined, historyPlan = null, coverageOptions = {}) {
  const summary = createSessionReaderSummary();
  const classifier = createSessionEventClassifier();
  const guardianOrigin = { sessionId, parentId: "", secondaryId: "", inheritedUntil: 0, hasPrimaryId: false, identityConflict: false,
    confirmed: false, conflicting: false, clientSource: false, guardianSubagent: false };
  const readingSelection = new ReadingAssetSelection({
    includeReplacementHistory: exportProfile !== EXPORT_PROFILE.READABLE,
    includeTools,
  });
  const readingProjection = new ReadingProjection({
    includeReplacementHistory: exportProfile !== EXPORT_PROFILE.READABLE,
    includeTools,
    readingViewEnabled: coverageOptions.readingViewEnabled,
    normalizeMessageText: exportProfile === EXPORT_PROFILE.READABLE
      ? (text, role) => normalizeReadableMessageText(text, { role: role.toUpperCase() })
      : (text) => text,
  });
  const coverage = new CoverageLedger({ readingViewEnabled: coverageOptions.readingViewEnabled });
  const reportProjectionLifecycle = (phase, details = {}) => {
    try {
      coverageOptions.onProjectionLifecycle?.(Object.freeze({ phase, sessionId, ...details }));
    } catch {}
  };
  reportProjectionLifecycle("created", { readingViewEnabled: Boolean(coverageOptions.readingViewEnabled) });
  for await (const _record of streamLogicalSessionRecords({ ...coverageOptions.sourceMeta, file, historyPlan }, {
    ...readerOptions,
    calculateSha256: true,
    implementation: readerImplementation,
    invalidRecordPolicy: "error",
    summary,
    abortSignal,
    onPhysicalRecord: (record, source) => {
      const projectedRecord = readingProjection.observePhysicalRecord(record.item, source);
      coverage.observePhysicalRecord(record, source, projectedRecord);
    },
    onAttachmentStart: (info) => assetStore.beginAttachment(info),
    onRecordAbort: (recordNumber) => assetStore.abortRecord(recordNumber),
    beforeRecordCommit: (record, recordNumber) => {
      if (record.sourceIsChild && ownField(record.item, "type") === "session_meta") observeGuardianOrigin(guardianOrigin, record.item, record.sourceRecordNumber);
      classifier.observe(record.item, recordNumber, record.sourceSessionKind);
      const selection = readingSelection.observe(record.item, recordNumber, readingProjection.record(recordNumber));
      readingProjection.compactStableRecord(recordNumber);
      return assetStore.commitRecord(sessionId, recordNumber, record.attachments, selection);
    },
  })) {}
  if (!summary.stable) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A session source changed while its assets were collected");
  const eventAnalysis = classifier.finish();
  readingSelection.finish(eventAnalysis);
  readingProjection.finalize({ eventAnalysis, readingSelection });
  const coverageSnapshot = coverage.finish();
  assetStore.applyReadingAnnotations(sessionId, readingSelection.manifestAnnotations());
  if (!coverageOptions.readingViewEnabled) {
    const before = Object.freeze({
      projection: readingProjection.retainedCounts(),
      selection: readingSelection.retainedCounts(),
    });
    readingProjection.release();
    readingSelection.release();
    reportProjectionLifecycle("released", {
      before,
      after: Object.freeze({
        projection: readingProjection.retainedCounts(),
        selection: readingSelection.retainedCounts(),
      }),
    });
    return Object.freeze({ coverage: coverageSnapshot, guardianOrigin, eventAnalysis: null, readingProjection: null, readingSelection: null, sha256: summary.fileSha256, sizeBytes: summary.afterSizeBytes });
  }
  reportProjectionLifecycle("retained", {
    projection: readingProjection.retainedCounts(),
    selection: readingSelection.retainedCounts(),
  });
  return Object.freeze({ coverage: coverageSnapshot, guardianOrigin, eventAnalysis, readingProjection, readingSelection, sha256: summary.fileSha256, sizeBytes: summary.afterSizeBytes });
}

async function processExportTask(task, titleIndex, profiler, context, sourceProtection, generation, assetStore) {
  const { exportFormats, copyRaw, outputDir, redactMarkdown, pathStyle, markdownDirName } = context;
  const { meta, projectDir, projectName, sessionCode, sourceOriginalFilename, rawExportName, rawRel, snapshot, assetSnapshot, parsedSnapshotMeta, metadataAlreadyParsed, historyReference } = task;
  let renderMeta = meta;
  let stats = {
    readingView: null,
    userMessages: 0,
    assistantMessages: 0,
    subagentInputs: 0,
    runtimeContexts: 0,
    unclassifiedUserRoleRecords: 0,
    toolEvents: 0,
    coverage: assetSnapshot?.coverage || null,
    models: normalizeModelHistory(meta.modelHistory),
    modelHistoryStatus: meta.modelHistoryStatus || MODEL_HISTORY_STATUS.NOT_OBSERVED,
    updatedAt: meta.updatedAt || meta.timestamp || "",
  };
  let markdownRel = "";
  let docxRel = "";
  let pdfRel = "";
  const documentViewEnabled = exportFormats.markdown || exportFormats.docx || exportFormats.pdf;

  if (documentViewEnabled) {
    const parsePath = copyRaw ? path.join(outputDir, rawRel) : meta.file;
    let parsedMeta = meta.historyPlan?.inherited ? meta : (parsedSnapshotMeta || meta);
    if (meta.historyPlan?.inherited || (!metadataAlreadyParsed && !parsedSnapshotMeta)) {
      const parseStart = performance.now();
      parsedMeta = await readSessionMeta(parsePath, {
        fallbackSessionId: meta.idSource === "metadata_fallback" ? "" : meta.id,
        fallbackTimestamp: meta.timestamp,
        collectAttachmentMetrics: Boolean(profiler),
        calculateSha256: true,
        readerImplementation: context.readerImplementation,
        readerOptions: context.readerOptions,
        abortSignal: context.abortSignal,
        historyPlan: historyPlanForPrimaryFile(meta.historyPlan, parsePath),
      });
      if (!parsedMeta.fileReadStable || parsedMeta.fileSha256 !== assetSnapshot?.sha256) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "Session content changed between asset collection and metadata classification");
      const parseMs = performance.now() - parseStart;
      profiler?.addPhase("parse_and_classify", parseMs, parsedMeta.fileSize, 0);
      profiler?.recordSession(meta, copyRaw ? "snapshot_parse_ms" : "selected_parse_ms", parseMs, parsedMeta.fileSize, 0);
    }
    if (meta.idSource !== "metadata_fallback" && meta.id && parsedMeta.id && meta.id !== parsedMeta.id) throw new ExportError("SOURCE_SNAPSHOT_MISMATCH", `Parsed session ID differs from scanned source: ${sourceOriginalFilename}`);
    const indexed = parsedMeta.id ? (titleIndex.get(parsedMeta.id) || {}) : {};
    const titleResolution = resolveDisplayTitle(parsedMeta, indexed.threadName);
    const readableTitle = context.exportProfile === EXPORT_PROFILE.READABLE
      ? normalizeReadableMessageText(titleResolution.displayTitle, { role: "USER" })
      : titleResolution.displayTitle;
    const displayTitle = redactMarkdown ? redactSecrets(readableTitle) : readableTitle;
    renderMeta = {
      ...parsedMeta,
      displayTitle,
      file: parsePath,
      indexedTitleStatus: titleResolution.indexedTitleStatus,
      sourceRootPath: meta.sourceRootPath,
      sourceOriginalPath: meta.file,
      storage: meta.storage,
      title: displayTitle,
      titleSource: titleResolution.source,
      updatedAt: indexed.updatedAt || meta.updatedAt || "",
      eventAnalysis: assetSnapshot?.eventAnalysis || parsedMeta.eventAnalysis,
      historyPlan: historyPlanForPrimaryFile(meta.historyPlan, parsePath),
    };
    const sessionSlug = slug(renderMeta.displayTitle || renderMeta.title || renderMeta.id || sourceOriginalFilename).slice(0, 80);
    const start = renderMeta.timestamp ? stampForName(new Date(renderMeta.timestamp)) : stampForName(new Date());
    const baseName = pathStyle === "readable" ? `${start}-${sessionSlug || "codex-session"}-${sessionCode}` : sessionCode;
    if (exportFormats.markdown) {
      markdownRel = path.join(markdownDirName, projectDir, `${baseName}.md`);
      await ensureSeparatedOutputDirectory(path.join(outputDir, markdownDirName, projectDir), sourceProtection);
    }
    if (exportFormats.docx) {
      docxRel = path.join("docx", projectDir, `${baseName}.docx`);
      await ensureSeparatedOutputDirectory(path.join(outputDir, "docx", projectDir), sourceProtection);
    }
    if (exportFormats.pdf) {
      pdfRel = path.join("pdf", projectDir, `${baseName}.pdf`);
      await ensureSeparatedOutputDirectory(path.join(outputDir, "pdf", projectDir), sourceProtection);
    }
    profiler?.recordAttachments(renderMeta.attachmentMetrics);
    stats = await writeSessionDocuments(renderMeta, {
      markdownPath: markdownRel ? path.join(outputDir, markdownRel) : "",
      docxPath: docxRel ? path.join(outputDir, docxRel) : "",
      pdfPath: pdfRel ? path.join(outputDir, pdfRel) : "",
      rawRel: copyRaw ? rawRel : "",
    }, profiler, meta, context, sourceProtection, generation, assetStore, assetSnapshot);
  } else {
    const title = neutralSessionTitle(meta);
    renderMeta = { ...meta, title, displayTitle: title, titleSource: "neutral_unclassified_snapshot", indexedTitleStatus: "NOT_EVALUATED", sessionKind: SESSION_KIND.UNKNOWN };
    stats.coverage = assetSnapshot?.coverage || null;
  }

  const sourceRoot = meta.storage === "archived" ? "archived_sessions" : "sessions";
  const sourceRelativePath = validatedSourceRelativePath(meta.file, meta.sourceRootPath);
  const row = {
    history_reference: historyReference,
    project: renderMeta.cwd || "",
    project_name: projectName || (renderMeta.cwd ? portableBasename(renderMeta.cwd) : ""),
    title: renderMeta.displayTitle || renderMeta.title || "",
    display_title: renderMeta.displayTitle || renderMeta.title || "",
    title_source: renderMeta.titleSource || "",
    indexed_title_status: renderMeta.indexedTitleStatus || "NOT_PRESENT",
    storage: meta.storage || "active",
    session_id: renderMeta.id || "",
    session_kind: renderMeta.sessionKind || SESSION_KIND.UNKNOWN,
    started_at: renderMeta.timestamp || "",
    updated_at: stats.updatedAt || renderMeta.updatedAt || "",
    model: stats.models.at(-1) || renderMeta.model || "",
    model_history: [...stats.models],
    model_history_status: stats.modelHistoryStatus,
    user_messages: documentViewEnabled ? stats.userMessages : null,
    assistant_messages: documentViewEnabled ? stats.assistantMessages : null,
    subagent_inputs: documentViewEnabled ? stats.subagentInputs : null,
    automatic_runtime_contexts: documentViewEnabled ? stats.runtimeContexts : null,
    unclassified_user_role_records: documentViewEnabled ? stats.unclassifiedUserRoleRecords : null,
    tool_events: documentViewEnabled ? stats.toolEvents : null,
    source_jsonl: meta.file,
    source_original_filename: sourceOriginalFilename,
    source_root: sourceRoot,
    source_relative_path: sourceRelativePath,
    markdown_file: markdownRel,
    ...(exportFormats.docx ? { docx_file: docxRel } : {}),
    ...(exportFormats.pdf ? { pdf_file: pdfRel } : {}),
    raw_export_file: copyRaw ? rawRel : "",
    raw_export_name: copyRaw ? rawExportName : "",
    ...(meta.compressedProof ? {
      source_representation: "jsonl_zstd",
      logical_jsonl_size_bytes: meta.compressedProof.logicalSize,
      logical_jsonl_sha256: meta.compressedProof.logicalSha256,
    } : {}),
    raw_sha256: snapshot?.sha256 || "",
    raw_size_bytes: snapshot?.sizeBytes ?? null,
    snapshot_status: copyRaw ? "STABLE" : "NOT_INCLUDED",
    raw_copy_status: copyRaw ? snapshot?.copyStatus || "" : RAW_COPY_STATUS.NOT_INCLUDED,
    raw_verified_at: copyRaw ? snapshot?.verifiedAt || null : null,
    source_snapshot_before_size_bytes: snapshot?.sourceBeforeSizeBytes ?? null,
    source_snapshot_before_mtime_ms: snapshot?.sourceBeforeMtimeMs ?? null,
    source_snapshot_after_size_bytes: snapshot?.sourceAfterSizeBytes ?? null,
    source_snapshot_after_mtime_ms: snapshot?.sourceAfterMtimeMs ?? null,
    jsonl_line_count: documentViewEnabled ? renderMeta.jsonlLineCount : null,
    parsed_event_count: documentViewEnabled ? renderMeta.parsedEventCount : null,
    invalid_jsonl_line_count: documentViewEnabled ? renderMeta.invalidJsonLines : null,
    coverage: createSessionCoverage(task, stats.coverage, context),
  };
  return { row, readingView: stats.readingView };
}

function physicalGroupMember(source, file) {
  return source?.physicalSourceGroup?.members?.find((member) => normalizePathForCompare(member.file) === normalizePathForCompare(file)) || null;
}

function byteIdenticalPhysicalMembers(source, file) {
  const canonical = physicalGroupMember(source, file);
  if (!canonical?.proof) return canonical ? [canonical] : [];
  return source.physicalSourceGroup.members.filter((member) => member.proof
    && member.proof.sizeBytes === canonical.proof.sizeBytes
    && member.proof.sha256 === canonical.proof.sha256);
}

function sourceCoverageClaim(source, file, overrides = {}) {
  const member = physicalGroupMember(source, file);
  const storage = overrides.storage || member?.storage || source.storage || "active";
  const sourceRootPath = overrides.sourceRootPath || member?.sourceRootPath || source.sourceRootPath;
  const proof = overrides.proof || member?.proof || null;
  return {
    _path: file,
    canonical_path: overrides.canonicalPath || "",
    full_file_record_count: overrides.fullFileRecordCount ?? null,
    full_sha256: proof?.sha256 || overrides.fullSha256 || (source.file === file ? source.compressedProof?.physicalSha256 : null) || null,
    full_size_bytes: proof?.sizeBytes || overrides.fullSizeBytes || source.sourceVersion?.size || (Number.isSafeInteger(source.fileSize) ? String(source.fileSize) : null),
    identity_evidence: overrides.identityEvidence || null,
    read_ranges: overrides.readRanges || [],
    relation_status: overrides.relationStatus || "CANONICAL_SOURCE",
    rollout_id: overrides.rolloutId || source.rolloutId || extractRolloutIdFromFilename(file) || "",
    source_relative_path: validatedSourceRelativePath(file, sourceRootPath),
    source_representation: isCompressedRolloutPath(file) ? "jsonl_zstd" : "jsonl",
    source_root: storage === "archived" ? "archived_sessions" : "sessions",
    storage,
    thread_id: overrides.threadId || source.id || source.session_id || "",
  };
}

function createSessionCoverage(task, snapshot, context) {
  if (!snapshot) throw new ExportError("COVERAGE_INVARIANT_FAILED", "Session coverage was not collected");
  const claims = new Map();
  const sourceByPath = new Map();
  const registerSource = (source) => {
    if (source?.file) sourceByPath.set(normalizePathForCompare(source.file), source);
    for (const alias of source?.prefixAliases || []) sourceByPath.set(normalizePathForCompare(alias.file), alias);
  };
  registerSource(task.meta);
  registerSource(task.meta.historyPlan?.child);
  for (const segment of task.meta.historyPlan?.segments || []) registerSource(segment);

  const addClaim = (claim) => {
    const key = normalizePathForCompare(claim._path);
    const existing = claims.get(key);
    if (!existing) {
      claims.set(key, claim);
      return claim;
    }
    const basisPriority = new Map([
      ["INFERRED_FROM_FULL_BYTE_IDENTITY", 1],
      ["PARSED_READ_RANGE", 2],
      ["PARSED_AND_HASH_VERIFIED_PREFIX", 3],
    ]);
    for (const range of claim.read_ranges) {
      const duplicate = existing.read_ranges.find((current) => current.kind === range.kind
        && current.start_byte_offset === range.start_byte_offset
        && current.end_byte_offset === range.end_byte_offset);
      if (!duplicate) {
        existing.read_ranges.push(range);
        continue;
      }
      if (duplicate.record_count !== range.record_count
        || duplicate.outer_records?.total !== range.outer_records?.total
        || JSON.stringify(duplicate.outer_records?.classifications) !== JSON.stringify(range.outer_records?.classifications)) {
        throw new ExportError("COVERAGE_INVARIANT_FAILED", "Duplicate physical read-range evidence disagrees");
      }
      if ((basisPriority.get(range.record_count_basis) || 0) > (basisPriority.get(duplicate.record_count_basis) || 0)) {
        duplicate.record_count_basis = range.record_count_basis;
        duplicate.outer_records.classification_basis = range.outer_records.classification_basis;
      }
    }
    if (existing.full_file_record_count === null && claim.full_file_record_count !== null) existing.full_file_record_count = claim.full_file_record_count;
    if (!existing.full_sha256 && claim.full_sha256) existing.full_sha256 = claim.full_sha256;
    if (!existing.full_size_bytes && claim.full_size_bytes) existing.full_size_bytes = claim.full_size_bytes;
    return existing;
  };

  for (const observed of snapshot.physical_read_ranges) {
    const file = observed.file;
    const source = sourceByPath.get(normalizePathForCompare(file)) || observed;
    const prefix = source.boundary || observed.boundary;
    const fullRange = !prefix;
    const fullSha256 = fullRange && normalizePathForCompare(file) === normalizePathForCompare(task.meta.file)
      ? (task.meta.compressedProof?.physicalSha256 || task.snapshot?.sha256 || (!task.meta.historyPlan?.inherited ? task.assetSnapshot?.sha256 : "") || "")
      : "";
    const claim = sourceCoverageClaim(source, file, {
      fullFileRecordCount: fullRange ? observed.recordCount : null,
      fullSha256,
      identityEvidence: prefix ? { scope: "REFERENCED_PREFIX", size_bytes: String(prefix.endByteOffset), sha256: source.prefixSha256 || null } : null,
      readRanges: [{
        kind: prefix ? "REFERENCED_PREFIX" : "FULL_FILE",
        start_byte_offset: "0",
        end_byte_offset: prefix ? String(prefix.endByteOffset) : (source.compressedProof?.logicalSize || source.sourceVersion?.size || (Number.isSafeInteger(source.fileSize) ? String(source.fileSize) : null)),
        record_count: observed.recordCount,
        record_count_basis: "PARSED_READ_RANGE",
        outer_records: { total: observed.recordCount, classifications: { ...observed.outerClassifications }, classification_basis: "PARSED_READ_RANGE" },
      }],
      relationStatus: normalizePathForCompare(file) === normalizePathForCompare(task.meta.file) ? "CANONICAL_SOURCE" : "REFERENCED_SOURCE",
    });
    addClaim(claim);

    const equivalentMembers = byteIdenticalPhysicalMembers(source, file);
    if (equivalentMembers.length > 1) {
      for (const alias of equivalentMembers) {
        if (normalizePathForCompare(alias.file) === normalizePathForCompare(file)) continue;
        addClaim(sourceCoverageClaim(source, alias.file, {
          canonicalPath: file,
          fullFileRecordCount: fullRange ? observed.recordCount : null,
          identityEvidence: { scope: "FULL_FILE", size_bytes: alias.proof.sizeBytes, sha256: alias.proof.sha256 },
          proof: alias.proof,
          readRanges: [{
            kind: prefix ? "REFERENCED_PREFIX" : "FULL_FILE",
            start_byte_offset: "0",
            end_byte_offset: prefix ? String(prefix.endByteOffset) : (source.compressedProof?.logicalSize || alias.proof.sizeBytes),
            record_count: observed.recordCount,
            record_count_basis: "INFERRED_FROM_FULL_BYTE_IDENTITY",
            outer_records: { total: observed.recordCount, classifications: { ...observed.outerClassifications }, classification_basis: "INFERRED_FROM_FULL_BYTE_IDENTITY" },
          }],
          relationStatus: "IDENTICAL_DUPLICATE_SOURCE",
          rolloutId: alias.rolloutId,
          sourceRootPath: alias.sourceRootPath,
          storage: alias.storage,
        }));
      }
    }
  }

  for (const segment of task.meta.historyPlan?.segments || []) {
    for (const alias of segment.prefixAliases || []) {
      const canonical = claims.get(normalizePathForCompare(segment.file));
      const canonicalOuter = canonical?.read_ranges?.find((range) => range.kind === "REFERENCED_PREFIX")?.outer_records;
      addClaim(sourceCoverageClaim(alias, alias.file, {
        canonicalPath: segment.file,
        fullFileRecordCount: null,
        identityEvidence: { scope: "REFERENCED_PREFIX", size_bytes: String(segment.boundary.endByteOffset), sha256: alias.prefixSha256 },
        readRanges: [{
          kind: "REFERENCED_PREFIX",
          start_byte_offset: "0",
          end_byte_offset: String(segment.boundary.endByteOffset),
          record_count: alias.prefixRecordCount,
          record_count_basis: "PARSED_AND_HASH_VERIFIED_PREFIX",
          outer_records: canonicalOuter ? { total: canonicalOuter.total, classifications: { ...canonicalOuter.classifications }, classification_basis: "INFERRED_FROM_IDENTICAL_VERIFIED_PREFIX" } : null,
        }],
        relationStatus: "IDENTICAL_DUPLICATE_SOURCE",
      }));
    }
  }

  const coveredGroups = new Set();
  for (const source of [task.meta, task.meta.historyPlan?.child, ...(task.meta.historyPlan?.segments || [])]) {
    const group = source?.physicalSourceGroup;
    if (!group || coveredGroups.has(group)) continue;
    coveredGroups.add(group);
    for (const member of group.members || []) {
      for (const shadowed of member.shadowedSources || []) {
        addClaim(sourceCoverageClaim(source, shadowed.file, {
          canonicalPath: member.file,
          fullFileRecordCount: null,
          fullSha256: null,
          fullSizeBytes: shadowed.sizeBytes,
          identityEvidence: null,
          readRanges: [],
          relationStatus: "SHADOWED_BY_UNCOMPRESSED",
          rolloutId: extractRolloutIdFromFilename(shadowed.file) || member.rolloutId,
          sourceRootPath: shadowed.sourceRootPath,
          storage: shadowed.storage,
          threadId: source.id || source.session_id || "",
        }));
      }
    }
  }

  const reconstructionStatus = task.meta.historyPlan?.inherited ? "CHAIN_VALID" : "SINGLE_SOURCE";
  const physicalOuterCounts = { KNOWN_CONTENT_RECORD: 0, KNOWN_CONTROL_RECORD: 0, UNKNOWN_RECORD_TYPE: 0, SCHEMA_INVALID_RECORD: 0 };
  let physicalOuterTotal = 0;
  for (const claim of claims.values()) {
    for (const range of claim.read_ranges) {
      if (!range.outer_records) continue;
      physicalOuterTotal += range.outer_records.total;
      for (const [name, count] of Object.entries(range.outer_records.classifications)) physicalOuterCounts[name] += count;
    }
  }
  return {
    _physical_sources: [...claims.values()],
    anomalies: snapshot.anomalies,
    inner_units: snapshot.inner_units,
    ...(snapshot.semantic_gaps?.length ? { semantic_gaps: snapshot.semantic_gaps } : {}),
    outer_records: { total: physicalOuterTotal, classifications: physicalOuterCounts },
    reading_view: {
      profile: context.exportProfile,
      status: snapshot.reading_view_status,
      proves: "Every counted inner unit has exactly one disposition in the shared reading model for this profile.",
      does_not_prove: "Unknown or schema-invalid units contain no conversation content; format rendering is byte-identical to Raw.",
    },
    reconstruction: {
      status: reconstructionStatus,
      proves: reconstructionStatus === "CHAIN_VALID" ? "All used history_base references resolved to validated byte prefixes in one acyclic chain." : "The logical view uses one inventoried physical source and no history_base chain was claimed.",
      does_not_prove: "A physically absent file that no present source references can be detected from the local inventory.",
    },
    session_id: task.meta.id || task.meta.session_id || "",
    tool_output_linkage: snapshot.tool_output_linkage,
  };
}

function formatCoverageStatus(context) {
  const readingStatus = (enabled) => enabled ? "VERIFIED_AT_EXPORT" : "NOT_GENERATED";
  return {
    raw_jsonl: { role: "CANONICAL_SOURCE_SNAPSHOT", status: context.copyRaw ? "HASH_VERIFIED_AT_EXPORT" : "NOT_INCLUDED" },
    manifest_json: { role: "STRUCTURED_SOURCE_AND_COVERAGE_METADATA", status: "VERIFIED_AT_EXPORT" },
    html: { role: "METADATA_INDEX", status: readingStatus(context.exportFormats.html) },
    markdown: { role: "DERIVED_READING_VIEW", status: readingStatus(context.exportFormats.markdown) },
    docx: { role: "DERIVED_READING_VIEW", status: readingStatus(context.exportFormats.docx) },
    pdf: { role: "DERIVED_READING_VIEW", status: readingStatus(context.exportFormats.pdf) },
  };
}

function createArchiveCoverage(rows, context) {
  const sourceMap = new Map();
  for (const row of rows) {
    for (const claim of row.coverage._physical_sources) {
      const key = normalizePathForCompare(claim._path);
      let source = sourceMap.get(key);
      if (!source) {
        source = { ...claim, usages: [] };
        delete source._path;
        delete source.canonical_path;
        delete source.identity_evidence;
        delete source.read_ranges;
        delete source.relation_status;
        sourceMap.set(key, source);
      } else {
        if (source.full_file_record_count === null && claim.full_file_record_count !== null) source.full_file_record_count = claim.full_file_record_count;
        if (!source.full_sha256 && claim.full_sha256) source.full_sha256 = claim.full_sha256;
        if (!source.full_size_bytes && claim.full_size_bytes) source.full_size_bytes = claim.full_size_bytes;
      }
      source.usages.push({
        _canonical_path: claim.canonical_path,
        identity_evidence: claim.identity_evidence,
        logical_thread_id: row.coverage.session_id,
        read_ranges: claim.read_ranges,
        relation_status: claim.relation_status,
      });
    }
  }
  const entries = [...sourceMap.entries()].sort(([left], [right]) => left.localeCompare(right));
  const idByPath = new Map(entries.map(([key], index) => [key, `source-${String(index + 1).padStart(4, "0")}`]));
  const physicalSources = entries.map(([key, source]) => ({
    source_id: idByPath.get(key),
    thread_id: source.thread_id,
    rollout_id: source.rollout_id,
    storage: source.storage,
    source_root: source.source_root,
    source_relative_path: source.source_relative_path,
    source_representation: source.source_representation,
    full_size_bytes: source.full_size_bytes,
    full_sha256: source.full_sha256,
    full_file_record_count: source.full_file_record_count,
    usages: source.usages.map((usage) => ({
      logical_thread_id: usage.logical_thread_id,
      relation_status: usage.relation_status,
      canonical_source_id: usage._canonical_path ? idByPath.get(normalizePathForCompare(usage._canonical_path)) || null : null,
      identity_evidence: usage.identity_evidence,
      read_ranges: usage.read_ranges,
    })),
  }));
  const logicalThreads = rows.map((row) => {
    const coverage = row.coverage;
    const ids = coverage._physical_sources.map((claim) => idByPath.get(normalizePathForCompare(claim._path))).filter(Boolean);
    return {
      session_id: coverage.session_id,
      physical_source_ids: [...new Set(ids)].sort(),
      reconstruction: coverage.reconstruction,
      outer_records: coverage.outer_records,
      inner_units: coverage.inner_units,
      anomalies: coverage.anomalies,
      tool_output_linkage: coverage.tool_output_linkage,
      reading_view: coverage.reading_view,
      ...(coverage.semantic_gaps?.length ? { semantic_gaps: coverage.semantic_gaps } : {}),
    };
  });
  const result = {
    scope: "REQUESTED_GENERATION",
    status_axes: {
      source_integrity: {
        status: "VERIFIED_READ_RANGES",
        proves: "Every byte range used by this generation was read from a stable regular file; declared prefix or full-file hashes apply only at export time.",
        does_not_prove: "Unread suffixes, future file state, or the existence of unreferenced missing files.",
      },
      logical_reconstruction: {
        status: "VERIFIED_PER_LOGICAL_THREAD",
        proves: "Each logical thread reports SINGLE_SOURCE or CHAIN_VALID from explicit local evidence.",
        does_not_prove: "That no additional unreferenced physical segment exists outside the inventoried local sources.",
      },
      reading_view_coverage: {
        status: logicalThreads.some((thread) => thread.reading_view.status === "INDETERMINATE") ? "INDETERMINATE" : logicalThreads.some((thread) => thread.reading_view.status === "PARTIAL") ? "PARTIAL" : logicalThreads.every((thread) => thread.reading_view.status === "NOT_GENERATED") ? "NOT_GENERATED" : "ACCOUNTED_FOR",
        proves: "Outer records and inner units are counted on separate levels with disjoint classifications and dispositions.",
        does_not_prove: "That unknown valid types contain no omitted conversation content.",
      },
    },
    formats: formatCoverageStatus(context),
    physical_sources: physicalSources,
    logical_threads: logicalThreads,
  };
  assertCoverageInvariants(result);
  return result;
}

async function readAndEnrichSession(entry, titleIndex, profiler, profilePhaseName, context) {
  const { redactMarkdown } = context;
  const parseStart = performance.now();
  const meta = await readSessionMeta(entry.file, {
    collectAttachmentMetrics: Boolean(profiler),
    calculateSha256: true,
    readerImplementation: context.readerImplementation,
    readerOptions: context.readerOptions,
    abortSignal: context.abortSignal,
  });
  const parseMs = performance.now() - parseStart;
  profiler?.addPhase("parse_and_classify", parseMs, meta.fileSize, 0);
  profiler?.recordSession(meta, profilePhaseName, parseMs, meta.fileSize, 0);
  const indexed = meta.id ? (titleIndex.get(meta.id) || {}) : {};
  const titleResolution = resolveDisplayTitle(meta, indexed.threadName);
  const readableTitle = context.exportProfile === EXPORT_PROFILE.READABLE
    ? normalizeReadableMessageText(titleResolution.displayTitle, { role: "USER" })
    : titleResolution.displayTitle;
  const title = redactMarkdown ? redactSecrets(readableTitle) : readableTitle;
  return {
    ...meta,
    title,
    displayTitle: title,
    titleSource: titleResolution.source,
    indexedTitleStatus: titleResolution.indexedTitleStatus,
    updatedAt: indexed.updatedAt || "",
    file: entry.file,
    sourceRootPath: entry.sourceRootPath,
    storage: entry.storage,
  };
}

async function readSessionRoutingMeta(file, {
  implementation = SESSION_READER_IMPLEMENTATION.STREAMING,
  readerOptions = {},
  abortSignal = undefined,
} = {}) {
  const filenameId = extractSessionIdFromFilename(file);
  const rolloutId = extractRolloutIdFromFilename(file) || filenameId;
  const stat = await fsp.stat(file).catch(() => null);
  const readerSummary = createSessionReaderSummary();
  const meta = {
    file,
    id: filenameId,
    session_id: filenameId,
    idSource: filenameId ? "filename" : "",
    rolloutId,
    compressed: isCompressedRolloutPath(file),
    metadataId: "",
    metadataIdMismatch: false,
    cwd: "",
    timestamp: "",
    source: "",
    threadSource: "",
    parentThreadId: "",
    hasSessionMeta: false,
    fileSize: stat?.size || 0,
  };
  for await (const { item } of streamSessionRecords(file, {
    ...readerOptions,
    calculateSha256: true,
    implementation,
    summary: readerSummary,
    abortSignal,
  })) {
    const type = item?.type || "";
    observeRecordedTimestamp(meta, item.timestamp);
    if (type !== "session_meta" && type !== "turn_context") continue;
    if (type === "session_meta" && item.payload) {
      const payloadId = item.payload.id || item.payload.session_id || "";
      if (!meta.hasSessionMeta) {
        meta.hasSessionMeta = true;
        meta.metadataId = payloadId;
        if (!meta.id && payloadId) {
          meta.id = payloadId;
          meta.session_id = item.payload.session_id || payloadId;
          meta.idSource = "session_meta";
        } else if (payloadId && meta.id && payloadId !== meta.id) {
          meta.metadataIdMismatch = true;
        }
        meta.cwd = item.payload.cwd || meta.cwd;
        meta.timestamp = item.payload.timestamp || item.timestamp || meta.timestamp;
        meta.source = item.payload.source || meta.source;
        meta.threadSource = item.payload.thread_source || meta.threadSource;
        meta.parentThreadId = item.payload.parent_thread_id || meta.parentThreadId;
      } else {
        meta.cwd = meta.cwd || item.payload.cwd || "";
        meta.timestamp = meta.timestamp || item.payload.timestamp || item.timestamp || "";
      }
    }
    if (type === "turn_context" && item.payload) meta.cwd = item.payload.cwd || meta.cwd;
  }
  if (!meta.timestamp && stat) meta.timestamp = stat.mtime.toISOString();
  meta.routingSnapshot = {
    sha256: readerSummary.fileSha256,
    beforeSizeBytes: readerSummary.beforeSizeBytes,
    beforeMtimeMs: readerSummary.beforeMtimeMs,
    afterSizeBytes: readerSummary.afterSizeBytes,
    afterMtimeMs: readerSummary.afterMtimeMs,
    stable: readerSummary.stable,
  };
  return meta;
}

function readTopLevelJsonEventType(line) {
  const text = String(line || "");
  let index = skipJsonWhitespace(text, 0);
  if (text[index] !== "{") return { status: "UNCERTAIN", value: "" };
  index += 1;
  let foundType = "";
  let foundTypeCount = 0;
  while (index < text.length) {
    index = skipJsonWhitespace(text, index);
    if (text[index] === "}") return finishTopLevelTypeScan(text, index + 1, foundType, foundTypeCount);
    const key = readJsonStringToken(text, index);
    if (!key) return { status: "UNCERTAIN", value: "" };
    index = skipJsonWhitespace(text, key.end);
    if (text[index] !== ":") return { status: "UNCERTAIN", value: "" };
    index = skipJsonWhitespace(text, index + 1);
    if (key.value === "type") {
      const value = readJsonStringToken(text, index);
      if (!value) return { status: "UNCERTAIN", value: "" };
      foundType = value.value;
      foundTypeCount += 1;
      index = value.end;
    } else {
      const valueEnd = skipJsonValue(text, index);
      if (valueEnd === null) return { status: "UNCERTAIN", value: "" };
      index = valueEnd;
    }
    index = skipJsonWhitespace(text, index);
    if (text[index] === ",") {
      index += 1;
      continue;
    }
    if (text[index] === "}") return finishTopLevelTypeScan(text, index + 1, foundType, foundTypeCount);
    return { status: "UNCERTAIN", value: "" };
  }
  return { status: "UNCERTAIN", value: "" };
}

function finishTopLevelTypeScan(text, end, foundType, foundTypeCount) {
  if (skipJsonWhitespace(text, end) !== text.length || foundTypeCount > 1) return { status: "UNCERTAIN", value: "" };
  return foundTypeCount === 1 ? { status: "FOUND", value: foundType } : { status: "NOT_FOUND", value: "" };
}

function skipJsonWhitespace(text, start) {
  let index = start;
  while (index < text.length && (text[index] === " " || text[index] === "\t" || text[index] === "\r" || text[index] === "\n")) index += 1;
  return index;
}

function skipJsonValue(text, start) {
  if (text[start] === "\"") return skipJsonString(text, start);
  if (text[start] === "{" || text[start] === "[") {
    const stack = [text[start] === "{" ? "}" : "]"];
    let index = start + 1;
    while (index < text.length) {
      if (text[index] === "\"") {
        const end = skipJsonString(text, index);
        if (end === null) return null;
        index = end;
        continue;
      }
      if (text[index] === "{" || text[index] === "[") stack.push(text[index] === "{" ? "}" : "]");
      else if (text[index] === "}" || text[index] === "]") {
        if (stack.pop() !== text[index]) return null;
        if (!stack.length) return index + 1;
      }
      index += 1;
    }
    return null;
  }
  let index = start;
  while (index < text.length && text[index] !== "," && text[index] !== "}" && text[index] !== "]" && ![" ", "\t", "\r", "\n"].includes(text[index])) index += 1;
  if (index === start) return null;
  try {
    JSON.parse(text.slice(start, index));
    return index;
  } catch {
    return null;
  }
}

function skipJsonString(text, start) {
  if (text[start] !== "\"") return null;
  let searchFrom = start + 1;
  while (searchFrom < text.length) {
    const quote = text.indexOf("\"", searchFrom);
    if (quote === -1) return null;
    let slashCount = 0;
    for (let index = quote - 1; index > start && text[index] === "\\"; index -= 1) slashCount += 1;
    if (slashCount % 2 === 0) return quote + 1;
    searchFrom = quote + 1;
  }
  return null;
}

function readJsonStringToken(text, start) {
  if (text[start] !== "\"") return null;
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === "\"") {
      try {
        return { value: JSON.parse(text.slice(start, index + 1)), end: index + 1 };
      } catch {
        return null;
      }
    }
  }
  return null;
}

function preferredPhysicalSource(values) {
  return [...values].sort((left, right) => {
    if (left.storage !== right.storage) return left.storage === "active" ? -1 : 1;
    return `${right.timestamp || ""}\0${right.file || ""}`.localeCompare(`${left.timestamp || ""}\0${left.file || ""}`);
  })[0];
}

async function stablePhysicalSourceDigest(meta, abortSignal) {
  throwIfExportAborted(abortSignal);
  const before = await fsp.stat(meta.file, { bigint: true });
  const identity = reliableFileIdentity(before);
  if (!before.isFile() || !identity) throw new ExportError("UNSAFE_SESSION_SOURCE", "Physical source inventory requires a stable regular file");
  const sha256 = await sha256File(meta.file, abortSignal);
  const after = await fsp.stat(meta.file, { bigint: true });
  if (reliableFileIdentity(after) !== identity || before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
    throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A physical session source changed while its identity was verified");
  }
  return Object.freeze({ identity, sizeBytes: before.size.toString(), sha256 });
}

function internalSourceGraph(members) {
  const byRollout = new Map();
  for (const member of members) {
    for (const physical of member.members) {
      const rolloutId = String(physical.meta.rolloutId || "").toLowerCase();
      if (!rolloutId) continue;
      const values = byRollout.get(rolloutId) || new Set();
      values.add(member);
      byRollout.set(rolloutId, values);
    }
  }
  const edges = new Map(members.map((member) => [member, null]));
  let conflicting = false;
  for (const member of members) {
    const referenced = String(member.meta.historyBase?.thread_id || "").toLowerCase();
    if (!referenced) continue;
    const candidates = [...(byRollout.get(referenced) || [])];
    if (candidates.length > 1) conflicting = true;
    else if (candidates.length === 1) edges.set(member, candidates[0]);
  }
  if (conflicting) return { status: "CONFLICTING_REFERENCE", terminal: null };
  const visiting = new Set();
  const visited = new Set();
  const visit = (member) => {
    if (visiting.has(member)) return true;
    if (visited.has(member)) return false;
    visiting.add(member);
    const parent = edges.get(member);
    if (parent && visit(parent)) return true;
    visiting.delete(member);
    visited.add(member);
    return false;
  };
  if (members.some(visit)) return { status: "REFERENCE_CYCLE", terminal: null };
  const internalEdges = [...edges.entries()].filter(([, parent]) => parent);
  if (!internalEdges.length) return { status: "PRESENT_BUT_UNLINKED", terminal: null };
  const undirected = new Map(members.map((member) => [member, new Set()]));
  const referencedParents = new Set();
  for (const [child, parent] of internalEdges) {
    undirected.get(child).add(parent);
    undirected.get(parent).add(child);
    referencedParents.add(parent);
  }
  const reachable = new Set();
  const pending = [members[0]];
  while (pending.length) {
    const current = pending.pop();
    if (reachable.has(current)) continue;
    reachable.add(current);
    pending.push(...undirected.get(current));
  }
  const terminals = members.filter((member) => !referencedParents.has(member));
  if (reachable.size !== members.length || terminals.length !== 1 || internalEdges.length !== members.length - 1) {
    return { status: "AMBIGUOUS_ORDER", terminal: null };
  }
  return { status: "CHAIN_VALID", terminal: terminals[0] };
}

async function analyzePhysicalSourceInventory(entries, abortSignal, shadowedEntries = []) {
  const shadowedByPlain = new Map();
  for (const entry of shadowedEntries) {
    const key = normalizePathForCompare(entry.shadowedBy);
    const values = shadowedByPlain.get(key) || [];
    values.push(Object.freeze({ file: entry.file, storage: entry.storage, sourceRootPath: entry.sourceRootPath, sizeBytes: entry.sizeBytes }));
    shadowedByPlain.set(key, values);
  }
  const memberDescription = (member) => Object.freeze({
    file: member.meta.file,
    storage: member.meta.storage,
    sourceRootPath: member.meta.sourceRootPath,
    rolloutId: member.meta.rolloutId || "",
    proof: member.proof,
    shadowedSources: Object.freeze(shadowedByPlain.get(normalizePathForCompare(member.meta.file)) || []),
  });
  const grouped = new Map();
  for (const meta of entries) {
    const key = meta.id ? `thread:${String(meta.id).toLowerCase()}` : `path:${normalizePathForCompare(meta.file)}`;
    const values = grouped.get(key) || [];
    values.push(meta);
    grouped.set(key, values);
  }
  const metas = [];
  const registryEntries = [];
  for (const [key, values] of grouped) {
    throwIfExportAborted(abortSignal);
    if (values.length === 1) {
      const group = Object.freeze({ key, status: "SINGLE_SOURCE", canonicalPath: values[0].file, members: Object.freeze([memberDescription({ meta: values[0], proof: null })]) });
      const attached = { ...values[0], physicalSourceGroup: group };
      metas.push(attached);
      registryEntries.push(attached);
      continue;
    }
    const members = [];
    for (const meta of values) members.push({ meta, proof: await stablePhysicalSourceDigest(meta, abortSignal) });
    const bySignature = new Map();
    for (const member of members) {
      const signature = `${member.proof.sizeBytes}:${member.proof.sha256}`;
      const equivalent = bySignature.get(signature) || [];
      equivalent.push(member);
      bySignature.set(signature, equivalent);
    }
    if (bySignature.size === 1) {
      const canonical = preferredPhysicalSource(values);
      const group = Object.freeze({
        key,
        status: "IDENTICAL_DUPLICATE_SOURCE",
        canonicalPath: canonical.file,
        selectionRule: "ACTIVE_THEN_TIMESTAMP_THEN_PATH_AFTER_FULL_BYTE_IDENTITY",
        members: Object.freeze(members.map(memberDescription)),
      });
      const attachedMembers = values.map((meta) => ({ ...meta, physicalSourceGroup: group }));
      const attached = attachedMembers.find((meta) => normalizePathForCompare(meta.file) === normalizePathForCompare(canonical.file));
      metas.push(attached);
      registryEntries.push(...attachedMembers);
      continue;
    }
    const equivalenceClasses = [...bySignature.values()].map((equivalent) => Object.freeze({
      members: Object.freeze(equivalent),
      meta: preferredPhysicalSource(equivalent.map((member) => member.meta)),
    }));
    const graph = internalSourceGraph(equivalenceClasses);
    const canonical = graph.terminal?.meta || null;
    const group = Object.freeze({
      key,
      status: graph.status,
      canonicalPath: canonical?.file || "",
      selectionRule: canonical ? "UNIQUE_TERMINAL_SOURCE_FROM_EXPLICIT_HISTORY_BASE_CHAIN" : "NONE",
      members: Object.freeze(members.map(memberDescription)),
    });
    const attachedMembers = values.map((meta) => ({ ...meta, physicalSourceGroup: group }));
    registryEntries.push(...attachedMembers);
    if (canonical) metas.push(attachedMembers.find((meta) => normalizePathForCompare(meta.file) === normalizePathForCompare(canonical.file)));
    else metas.push(...attachedMembers);
  }
  return Object.freeze({
    metas: Object.freeze([...metas].sort((left, right) => (left.timestamp || "").localeCompare(right.timestamp || ""))),
    registryEntries: Object.freeze(registryEntries),
  });
}

function assertSelectedSourceRelations(selected) {
  const failed = selected.find((meta) => ["PRESENT_BUT_UNLINKED", "AMBIGUOUS_ORDER", "CONFLICTING_REFERENCE", "REFERENCE_CYCLE"].includes(meta.physicalSourceGroup?.status));
  if (!failed) return;
  const status = failed.physicalSourceGroup.status;
  throw new ExportError("PHYSICAL_SOURCE_RELATION_UNRESOLVED", `Physical sources for session ${failed.id || path.basename(failed.file)} cannot be reconstructed safely: ${status}`, { relationStatus: status });
}

function createSessionEventClassifier() {
  const sessionKindEvidence = createSessionKindEvidence();
  let previousParsed = null;
  let firstPairedInputText = "";
  const userRecords = [];
  const mirrorPairs = new Map();

  function observe(item, recordNumber, sourceSessionKind = "") {
    if (item.type === "session_meta" && item.payload) {
      observeSessionKindEvidence(sessionKindEvidence, item.payload);
    }

    const current = { item: null, recordNumber, userRecord: null };
    const projectedMessage = inspectProjectedMessage(item);
    if (projectedMessage?.role === "user") {
      const text = projectedMessage.text;
      const userRecord = {
        recordNumber,
        timestamp: item.timestamp || "",
        turnId: item.payload.internal_chat_message_metadata_passthrough?.turn_id || "",
        mirrorRejected: false,
        paired: false,
        titleCandidate: deriveUserDisplayTitle(text, 120),
        runtimeContextTypes: classifyRuntimeContextTypes(text),
        fullText: text,
        sourceSessionKind,
      };
      userRecords.push(userRecord);
      current.userRecord = userRecord;
      current.item = item;
    }

    if (item.type === "event_msg" && item.payload?.type === "user_message" && previousParsed?.userRecord) {
      if (isMirroredUserEvent(previousParsed.item, item)) {
        previousParsed.userRecord.paired = true;
        mirrorPairs.set(recordNumber, previousParsed.recordNumber);
        if (!firstPairedInputText) firstPairedInputText = previousParsed.userRecord.fullText;
      } else {
        previousParsed.userRecord.mirrorRejected = true;
      }
    }

    if (previousParsed?.userRecord) delete previousParsed.userRecord.fullText;
    previousParsed = current;
  }

  function finish() {
    if (previousParsed?.userRecord) delete previousParsed.userRecord.fullText;
    const sessionKind = resolveSessionKindEvidence(sessionKindEvidence);
    const recordsByTurn = new Map();
    for (const record of userRecords) {
      if (!recordsByTurn.has(record.turnId)) recordsByTurn.set(record.turnId, []);
      recordsByTurn.get(record.turnId).push(record);
    }

    const classifications = new Map();
    let directUserMessages = 0;
    let subagentInputs = 0;
    let runtimeContexts = 0;
    let unclassifiedUserRoleRecords = 0;
    const nonDirectTitleCandidates = [];

    for (const record of userRecords) {
      let kind;
      const effectiveSessionKind = record.sourceSessionKind || sessionKind;
      if (record.paired) {
        if (effectiveSessionKind === SESSION_KIND.DIRECT_USER) {
          kind = USER_RECORD_KIND.DIRECT_USER_TURN;
          directUserMessages += 1;
        } else if (effectiveSessionKind === SESSION_KIND.SUBAGENT) {
          kind = USER_RECORD_KIND.SUBAGENT_INPUT;
          subagentInputs += 1;
        } else {
          kind = USER_RECORD_KIND.UNCLASSIFIED_USER_ROLE_RECORD;
          unclassifiedUserRoleRecords += 1;
        }
      } else if (record.mirrorRejected) {
        kind = USER_RECORD_KIND.UNCLASSIFIED_USER_ROLE_RECORD;
        unclassifiedUserRoleRecords += 1;
      } else {
        const sameTurn = recordsByTurn.get(record.turnId) || [];
        if (record.turnId && sameTurn.some((candidate) => candidate.paired)) {
          kind = USER_RECORD_KIND.AUTOMATIC_RUNTIME_CONTEXT;
          runtimeContexts += 1;
        } else {
          kind = USER_RECORD_KIND.UNCLASSIFIED_USER_ROLE_RECORD;
          unclassifiedUserRoleRecords += 1;
        }
      }
      const classification = {
        kind,
        mirrorRejected: record.mirrorRejected,
        runtimeContextTypes: [...record.runtimeContextTypes],
        pairedResponseRecord: record.paired,
      };
      classifications.set(record.recordNumber, classification);
      if (kind !== USER_RECORD_KIND.DIRECT_USER_TURN && record.titleCandidate) nonDirectTitleCandidates.push(record.titleCandidate);
    }

    return {
      classifications,
      directUserMessages,
      firstDirectUserText: sessionKind === SESSION_KIND.DIRECT_USER ? firstPairedInputText : "",
      mirrorPairs,
      nonDirectTitleCandidates,
      runtimeContexts,
      sessionKind,
      subagentInputs,
      unclassifiedUserRoleRecords,
    };
  }

  return { finish, observe };
}

function classifySessionKind(payload = {}) {
  const evidence = createSessionKindEvidence();
  observeSessionKindEvidence(evidence, payload);
  return resolveSessionKindEvidence(evidence);
}

function createSessionKindEvidence() {
  return {
    hasParent: false,
    hasFork: false,
    threadSources: new Set(),
    sourceDirect: false,
    sourceSubagent: false,
  };
}

function observeSessionKindEvidence(evidence, payload = {}) {
  if (usableMetadataIdentifier(payload.parent_thread_id)) evidence.hasParent = true;
  if (usableMetadataIdentifier(payload.forked_from_id)) evidence.hasFork = true;
  if (typeof payload.thread_source === "string") {
    const threadSource = payload.thread_source.trim().toLowerCase();
    if (threadSource === "user" || threadSource === "subagent") evidence.threadSources.add(threadSource);
  }
  if (payload.source?.subagent) evidence.sourceSubagent = true;
  if (typeof payload.source === "string" && ["cli", "exec", "vscode"].includes(payload.source.trim().toLowerCase())) evidence.sourceDirect = true;
}

function resolveSessionKindEvidence(evidence) {
  if (evidence.hasParent) return SESSION_KIND.SUBAGENT;
  if (evidence.hasFork) return SESSION_KIND.FORK;
  const saysUser = evidence.threadSources.has("user");
  const saysSubagent = evidence.threadSources.has("subagent");
  if ((saysUser && saysSubagent) || (saysUser && evidence.sourceSubagent)) return SESSION_KIND.UNKNOWN;
  if (saysSubagent) return SESSION_KIND.SUBAGENT;
  if (saysUser) return SESSION_KIND.DIRECT_USER;
  if (evidence.sourceSubagent && evidence.sourceDirect) return SESSION_KIND.UNKNOWN;
  if (evidence.sourceSubagent) return SESSION_KIND.SUBAGENT;
  if (evidence.sourceDirect) return SESSION_KIND.DIRECT_USER;
  return SESSION_KIND.UNKNOWN;
}

function usableMetadataIdentifier(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isMirroredUserEvent(responseItem, eventMessage) {
  const projectedMessage = inspectProjectedMessage(responseItem);
  if (projectedMessage?.role !== "user") return false;
  if (eventMessage?.type !== "event_msg" || eventMessage.payload?.type !== "user_message") return false;
  const responseTime = Date.parse(responseItem.timestamp || "");
  const eventTime = Date.parse(eventMessage.timestamp || "");
  const delay = eventTime - responseTime;
  if (!Number.isFinite(delay) || delay < 0 || delay > MIRRORED_USER_EVENT_MAX_DELAY_MS) return false;
  const eventText = typeof eventMessage.payload.message === "string" ? eventMessage.payload.message : "";
  return eventText.length > 0
    && canonicalResponseUserMessage(projectedMessage) === eventText
    && mirroredUserAttachmentsMatch(projectedMessage, eventMessage.payload);
}

function canonicalResponseUserMessage(projectedMessage) {
  const byIndex = new Map(projectedMessage.parts.map((part) => [part.contentIndex, part]));
  return projectedMessage.parts.map((part) => {
    if (part.kind !== "TEXT") return "";
    const trimmed = part.text.trim();
    const imageOpeningWrapper = trimmed.startsWith("<image") && byIndex.get(part.contentIndex + 1)?.contentType === "input_image";
    const imageClosingWrapper = trimmed === "</image>" && byIndex.get(part.contentIndex - 1)?.contentType === "input_image";
    return imageOpeningWrapper || imageClosingWrapper ? "" : part.text;
  }).join("");
}

function mirroredUserAttachmentsMatch(projectedMessage, eventPayload) {
  const responseImages = projectedMessage.parts.filter((part) => part.kind === "ATTACHMENT" && part.contentType === "input_image").flatMap((part) => part.descriptors);
  const eventImages = Array.isArray(eventPayload?.images) ? eventPayload.images : [];
  const eventLocalImages = Array.isArray(eventPayload?.local_images) ? eventPayload.local_images : [];
  const eventAttachments = [...eventImages, ...eventLocalImages];
  return responseImages.length === eventAttachments.length
    && responseImages.every((image, index) => attachmentIdentity(image) === attachmentIdentity(eventAttachments[index]));
}

function classifyRuntimeContextTypes(text) {
  const value = String(text || "");
  const trimmed = value.trimStart();
  const lines = value.split(/\r?\n/).map((line) => line.trim());
  const types = [];
  if (lines.includes("# AGENTS.md instructions")) types.push("AGENTS");
  if (trimmed.startsWith("<recommended_plugins>") || trimmed.startsWith("<plugins_instructions>") || value.includes("\n<recommended_plugins>") || value.includes("\n<plugins_instructions>")) types.push("PLUGIN");
  if (trimmed.startsWith("<environment_context>") || trimmed.startsWith("<app-context") || value.includes("\n<environment_context>") || value.includes("\n<app-context")) types.push("ENVIRONMENT");
  return types;
}

function deriveUserDisplayTitle(text, maxLength = 96) {
  const lines = String(text || "").split(/\r?\n/);
  const requestMarker = lines.findIndex((line) => line.trim() === "## My request for Codex:");
  if (requestMarker >= 0) return deriveTitle(lines.slice(requestMarker + 1).join("\n"), maxLength);
  return deriveTitle(text, maxLength);
}

function parsedRolloutFilename(file) {
  const name = path.basename(String(file || "")).replace(/\.zst$/i, "");
  const match = /^(?:s\d{4}-)?rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?\.jsonl$/i.exec(name);
  if (match) return { threadId: match[1], rolloutId: match[2] || match[1] };
  const legacyUuid = name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  if (legacyUuid) return { threadId: legacyUuid[1], rolloutId: legacyUuid[1] };
  const thread = name.match(/(thr_[A-Za-z0-9_-]+)(?:_(thr_[A-Za-z0-9_-]+))?\.jsonl$/);
  return thread ? { threadId: thread[1], rolloutId: thread[2] || thread[1] } : null;
}

function extractSessionIdFromFilename(file) {
  return parsedRolloutFilename(file)?.threadId || "";
}

function extractRolloutIdFromFilename(file) {
  return parsedRolloutFilename(file)?.rolloutId || "";
}

function extractCwdFromText(text) {
  const value = String(text || "");
  const xml = value.match(/<cwd>([^<]+)<\/cwd>/i);
  if (xml) return xml[1].trim();
  const line = value.match(/(?:current working directory|working directory|cwd)\s*[:=]\s*([^\r\n]+)/i);
  return line ? line[1].trim() : "";
}

async function copyStableRawSnapshot(sourcePath, destinationPath, options = {}) {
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

function sameFileVersion(left, right) {
  return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function parseCliInvocation(argv) {
  try {
    return { args: parseArgs(argv), error: null };
  } catch (error) {
    return { args: {}, error };
  }
}

async function acquireExportLock(outputRoot, sourceProtection) {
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

async function releaseExportLock(lock) {
  await removeOwnedTemporary(lock, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
}

async function createSourceProtection(files, locations, protectedInputPaths = [], abortSignal = undefined) {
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
  const sourceRoots = [context.sessionsDir, context.archivedSessionsDir];
  const before = await inspectSeparatedPath(base, { allowMissing: true, rejectAliases: true });
  assertSeparatedFromSources(before, sourceProtection, { rejectSourceDescendants: false });
  if (isPathInside(before.canonicalPath, context.sessionIndexPath) || sourceRoots.some(root => isPathInside(before.canonicalPath, root))) {
    throw new ExportError("OUTPUT_OVERLAPS_SOURCE", "The export base folder is inside a session source");
  }
  if (before.exists && !before.stat.isDirectory()) throw new ExportError("EXPORT_BASE_UNAVAILABLE", "The selected export base is a file");
  return before;
}

// The adapter rechecks its previous source binding before calling exportArchive.
// Validate the retry destination before that check opens any session stream.
async function preflightRetryBase(options) {
  const context = createExportContext(argsFromExportOptions(options), options.cwd || process.cwd(), { abortSignal: options.abortSignal });
  if (isPathInside(context.outputDir, toolRoot)) throw new ExportError("OUTPUT_IN_TOOL_DIR", "Select an export base outside the exporter folder.");
  const locations = [context.sessionsDir, context.archivedSessionsDir].filter(root => fs.existsSync(root)).map(root => ({ root }));
  const protection = await createSourceProtection([], locations, [context.sessionIndexPath], options.abortSignal);
  await probeExportBase(context.outputDir, protection, context);
}

async function probeExportBase(base, sourceProtection, context) {
  let candidate = await inspectExportBase(base, sourceProtection, context);
  // Probe the destination volume without creating the chosen base or claiming a child.
  while (!candidate.exists) {
    candidate = await inspectSeparatedPath(path.dirname(candidate.absolutePath), { allowMissing: true, rejectAliases: true });
  }
  await probeHardLinkSupport(candidate.canonicalPath, { io: context.assetStoreOptions.basePreflightIo, abortSignal: context.abortSignal });
}

async function reserveExportSubdirectory(base, sourceProtection, context) {
  const { abortSignal, sessionsDir, archivedSessionsDir } = context;
  const sourceRoots = [sessionsDir, archivedSessionsDir];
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

async function ensureSeparatedOutputDirectory(directoryPath, sourceProtection, options = {}) {
  const candidate = await inspectSeparatedPath(directoryPath, { allowMissing: true, rejectAliases: true });
  assertSeparatedFromSources(candidate, sourceProtection, options);
  await fsp.mkdir(directoryPath, { recursive: true });
  const created = await inspectSeparatedPath(directoryPath, { rejectAliases: true, requireDirectory: true });
  assertSeparatedFromSources(created, sourceProtection, options);
  return created;
}

async function assertSeparatedOutputPath(candidatePath, sourceProtection, options = {}) {
  const parent = await inspectSeparatedPath(path.dirname(candidatePath), { rejectAliases: true, requireDirectory: true });
  assertSeparatedFromSources(parent, sourceProtection, { rejectSourceDescendants: false });
  const candidate = await inspectSeparatedPath(candidatePath, { allowMissing: options.allowMissing === true, rejectAliases: true, requireRegularFile: options.requireRegularFile === true, requireReliableIdentity: options.requireReliableIdentity === true });
  assertSeparatedFromSources(candidate, sourceProtection);
  return candidate;
}

function assertSeparatedFromSources(candidate, sourceProtection, options = {}) {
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

function createFileHandleWritable(handle) {
  return new Writable({
    write(chunk, encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      writeCompleteBuffer(handle, bytes).then(() => callback(), callback);
    },
  });
}

function readTopLevelJsonEventTypePrefix(line) {
  const text = String(line || "");
  let index = skipJsonWhitespace(text, 0);
  if (text[index] !== "{") return { status: "UNCERTAIN", value: "" };
  index += 1;
  while (index < text.length) {
    index = skipJsonWhitespace(text, index);
    if (text[index] === "}") return { status: "NOT_FOUND", value: "" };
    const key = readJsonStringToken(text, index);
    if (!key) return { status: "UNCERTAIN", value: "" };
    index = skipJsonWhitespace(text, key.end);
    if (text[index] !== ":") return { status: "UNCERTAIN", value: "" };
    index = skipJsonWhitespace(text, index + 1);
    if (key.value === "type") {
      const value = readJsonStringToken(text, index);
      return value ? { status: "FOUND", value: value.value } : { status: "UNCERTAIN", value: "" };
    }
    const valueEnd = skipJsonValue(text, index);
    if (valueEnd === null) return { status: "UNCERTAIN", value: "" };
    index = skipJsonWhitespace(text, valueEnd);
    if (text[index] !== ",") return text[index] === "}" ? { status: "NOT_FOUND", value: "" } : { status: "UNCERTAIN", value: "" };
    index += 1;
  }
  return { status: "UNCERTAIN", value: "" };
}

async function writeCompleteBuffer(handle, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null);
    if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0) throw new ExportError("EXPORT_WRITE_FAILED", "PDF stream made no progress while writing its temporary file");
    offset += bytesWritten;
  }
}

async function writeSeparatedOutputFile(destinationPath, sourceProtection, writer, generation = null) {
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

async function moveExistingOutputAside(destinationPath, destination, sourceProtection) {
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

async function assertPerformanceProfileSeparated(profilePath, outputRoot, sourceProtection) {
  const profile = await inspectSeparatedPath(profilePath, { allowMissing: true, rejectAliases: true });
  assertSeparatedFromSources(profile, sourceProtection);
  const output = await inspectSeparatedPath(outputRoot, { allowMissing: true, rejectAliases: true });
  if (pathsOverlap(profile.canonicalPath, output.canonicalPath)) throw new ExportError("UNSAFE_EXPORT_PATH", "The performance profile must be stored outside the export output folder");
}

async function assertSeparatedExportRoot(candidateOutputRoot, sourceRoots) {
  const output = await inspectSeparatedPath(candidateOutputRoot, { allowMissing: true, rejectAliases: true });
  for (const sourceRoot of sourceRoots) {
    const source = await inspectSeparatedPath(sourceRoot, { requireDirectory: true });
    if (pathsOverlap(output.canonicalPath, source.canonicalPath)) {
      throw new ExportError("OUTPUT_OVERLAPS_SOURCE", `Refusing to export into or above a Codex session source folder: ${path.basename(candidateOutputRoot)}`);
    }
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

async function moveExistingDestinationAside(sourceIdentity, destinationPath, io) {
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

async function rollbackPublishedDestination(destinationPath, publishedIdentity, previousDestination, io) {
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

async function restorePreviousDestination(destinationPath, previousDestination, io) {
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

async function removeOwnedTemporary(owned, io) {
  if (!owned) return;
  const current = await inspectSeparatedPath(owned.path, { io, rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
  if (!sameReliableFileIdentity(owned.identity, current)) throw new ExportError("UNSAFE_EXPORT_PATH", `Refusing to remove a temporary file whose identity changed: ${path.basename(owned.path)}`);
  await io.rm(owned.path);
}

async function inspectSeparatedPath(candidatePath, options = {}) {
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

function reliableFileIdentity(stat) {
  if (typeof stat?.dev === "bigint" && typeof stat?.ino === "bigint") {
    if (stat.dev < 0n || stat.ino <= 0n) return null;
    return `${stat.dev}:${stat.ino}`;
  }
  if (!Number.isSafeInteger(stat?.dev) || !Number.isSafeInteger(stat?.ino) || stat.dev < 0 || stat.ino <= 0) return null;
  return `${stat.dev}:${stat.ino}`;
}

async function filesHaveIdenticalVerifiedBytes(leftPath, leftIdentity, rightPath, rightIdentity, sourceProtection) {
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

async function beginExportGeneration(outputRoot, sourceProtection, options = {}) {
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
      "Codex Project Chat Export",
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

function isValidHistoryClosureSegment(segment) {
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

function validatedGenerationRelativePath(value, kind = "any") {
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

function generationPathKey(value) {
  const normalized = toPosixPath(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function generationAbsolutePath(outputRoot, relativePath) {
  const validated = validatedGenerationRelativePath(relativePath);
  const absolutePath = path.resolve(outputRoot, ...validated.split("/"));
  if (!isPathInside(absolutePath, outputRoot) || sameCanonicalPath(absolutePath, outputRoot)) throw new ExportError("INVALID_PREVIOUS_MANIFEST", `Export path escapes the output folder: ${validated}`);
  return absolutePath;
}

async function assertGenerationDestinationWritable(candidatePath, generation) {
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

function previousRawSession(generation, destinationPath) {
  if (!generation?.previousRawSessions) return null;
  const relativePath = validatedGenerationRelativePath(path.relative(generation.root, destinationPath), "raw");
  return generation.previousRawSessions.get(generationPathKey(relativePath)) || null;
}

async function completeExportGeneration(generation) {
  if (!generation?.marker) throw new ExportError("EXPORT_VERIFICATION_FAILED", "The export generation has no verified incomplete marker");
  throwIfExportAborted(generation.abortSignal);
  await removeOwnedTemporary(generation.marker, { lstat: fsp.lstat, realpath: fsp.realpath, rm: fsp.rm, stat: fsp.stat });
  generation.marker = null;
}

function sameReliableFileIdentity(left, right) {
  return Boolean(left?.identity && right?.identity && left.identity === right.identity);
}

function assertDistinctPathIdentity(left, right, message) {
  if (sameCanonicalPath(left.canonicalPath, right.canonicalPath) || sameReliableFileIdentity(left, right)) throw new ExportError("OUTPUT_OVERLAPS_SOURCE", message);
  if (left.exists && right.exists && (!left.identity || !right.identity)) throw new ExportError("UNSAFE_EXPORT_PATH", "Reliable file identity is required to prove source and destination separation");
}

function sameCanonicalPath(left, right) {
  return normalizePathForCompare(left) === normalizePathForCompare(right);
}

function pathsOverlap(left, right) {
  return isPathInside(left, right) || isPathInside(right, left);
}

function isCanonicalIsoTimestamp(value) {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

async function sha256File(file, abortSignal = undefined) {
  const hash = createHash("sha256");
  const input = fs.createReadStream(file);
  for await (const chunk of input) {
    throwIfExportAborted(abortSignal);
    hash.update(chunk);
  }
  throwIfExportAborted(abortSignal);
  return hash.digest("hex");
}

function validatedSourceRelativePath(sourcePath, sourceRootPath) {
  const relative = path.relative(path.resolve(sourceRootPath), path.resolve(sourcePath));
  if (!relative || !isPathInside(sourcePath, sourceRootPath)) throw new ExportError("INVALID_SOURCE_RELATIVE_PATH", `Source file is outside its declared ${path.basename(sourceRootPath)} root: ${path.basename(sourcePath)}`);
  return toPosixPath(relative);
}

function normalizePathForCompare(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function historyProjectIdentity(cwd) {
  // Exported histories can originate on another OS. Keep the two namespaces distinct.
  for (const platform of (process.platform === "win32" ? ["win32", "posix"] : ["posix", "win32"])) {
    const identity = recordedPathIdentity(cwd, platform);
    if (identity) return platform + "\0" + identity;
  }
  return "";
}

function recordedPathIdentity(value, platform = process.platform) {
  if (typeof value !== "string" || !value) return "";
  if (platform !== "win32") return path.posix.isAbsolute(value) ? trimNonRootTrailingSeparators(path.posix.normalize(value), path.posix) : "";
  let candidate = value.replaceAll("/", "\\");
  const lowerCandidate = candidate.toLowerCase();
  if (lowerCandidate.startsWith("\\\\.\\")) return "";
  if (lowerCandidate.startsWith("\\\\?\\unc\\")) {
    candidate = `\\\\${candidate.slice(8)}`;
  } else if (candidate.startsWith("\\\\?\\") && candidate.length >= 7 && candidate[5] === ":" && candidate[6] === "\\" && isAsciiLetter(candidate[4])) {
    candidate = candidate.slice(4);
  }
  if (!path.win32.isAbsolute(candidate) || !isFullyQualifiedWindowsPath(candidate)) return "";
  return trimNonRootTrailingSeparators(path.win32.normalize(candidate), path.win32).toLowerCase();
}

function isFullyQualifiedWindowsPath(value) {
  const root = path.win32.parse(value).root;
  const driveRoot = root.length === 3 && isAsciiLetter(root[0]) && root[1] === ":" && root[2] === "\\";
  if (driveRoot) return true;
  if (!root.startsWith("\\\\") || root.startsWith("\\\\.\\")) return false;
  const withoutPrefix = root.slice(2).replaceAll("/", "\\");
  const segments = withoutPrefix.split("\\").filter(Boolean);
  return segments.length >= 2;
}

function trimNonRootTrailingSeparators(value, pathApi) {
  const root = pathApi.parse(value).root;
  let end = value.length;
  while (end > root.length && value[end - 1] === pathApi.sep) end -= 1;
  return value.slice(0, end);
}

function isAsciiLetter(value) {
  if (typeof value !== "string" || value.length !== 1) return false;
  const code = value.charCodeAt(0) | 32;
  return code >= 97 && code <= 122;
}

function sameRecordedPathIdentity(left, right, platform = process.platform) {
  const leftIdentity = recordedPathIdentity(left, platform);
  return Boolean(leftIdentity && leftIdentity === recordedPathIdentity(right, platform));
}

function isPathInside(candidate, root) {
  const normalizedCandidate = normalizePathForCompare(candidate);
  const normalizedRoot = normalizePathForCompare(root);
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}
function matchesProject(cwd, filter) {
  if (!filter) return true;
  if (!cwd) return false;
  if (usesPosixProjectPath(cwd) && path.posix.isAbsolute(filter)) {
    const relative = path.posix.relative(filter, cwd);
    return relative !== ".." && !relative.startsWith("../");
  }
  const cleanFilter = normalizeLoose(filter);
  const cleanCwd = normalizeLoose(cwd);
  const cwdLeaf = normalizeLoose(portableBasename(cwd));
  if (cleanCwd === cleanFilter || cwdLeaf === cleanFilter) return true;
  if (cleanCwd.startsWith(`${cleanFilter}/`) || cleanCwd.includes(`/${cleanFilter}/`)) return true;
  return cwdLeaf.includes(cleanFilter);
}

function normalizeLoose(value) {
  return String(value || "").replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase();
}

function usesPosixProjectPath(value) {
  return typeof value === "string" && path.posix.isAbsolute(value)
    && (process.platform !== "win32" || !recordedPathIdentity(value, "win32"));
}

function portableBasename(value) {
  if (usesPosixProjectPath(value)) return path.posix.basename(value);
  const normalized = String(value || "").replace(/\\/g, "/").replace(/\/+$/g, "");
  return path.posix.basename(normalized);
}

function deriveTitle(text, maxLength = 96) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const candidate = lines.find((line) => !/^<[^>]+>$/.test(line) && !/^\[.*\]$/.test(line)) || lines[0] || "";
  const compact = candidate.replace(/\s+/g, " ");
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function resolveDisplayTitle(meta, indexedThreadName) {
  const indexedTitle = deriveTitle(indexedThreadName, 120);
  const firstDirectTitle = deriveUserDisplayTitle(meta.firstUserText, 120);
  const indexedTitleStatus = validateIndexedTitle(indexedTitle, firstDirectTitle, meta.eventAnalysis?.nonDirectTitleCandidates || []);
  if (indexedTitle && indexedTitleStatus === "ACCEPTED") return { displayTitle: indexedTitle, indexedTitleStatus, source: "session_index" };
  if (firstDirectTitle) return { displayTitle: firstDirectTitle, indexedTitleStatus, source: "direct_user_message" };
  return { displayTitle: neutralSessionTitle(meta), indexedTitleStatus, source: meta.sessionKind === SESSION_KIND.SUBAGENT ? "neutral_subagent" : "neutral_no_user" };
}

function validateIndexedTitle(indexedTitle, firstDirectTitle, nonDirectTitleCandidates = []) {
  if (!indexedTitle) return "NOT_PRESENT";
  const normalizedIndexed = normalizeTitleForCompare(indexedTitle);
  if (firstDirectTitle && normalizedIndexed === normalizeTitleForCompare(firstDirectTitle)) return "ACCEPTED";
  if (nonDirectTitleCandidates.some((candidate) => normalizeTitleForCompare(candidate) === normalizedIndexed)) return "REJECTED_TECHNICAL_CONTEXT_MATCH";
  if (["agents.md instructions", "environment context", "plugin instructions", "recommended plugins"].includes(normalizedIndexed)) return "REJECTED_TECHNICAL_CONTEXT_TITLE";
  return "ACCEPTED";
}

function normalizeTitleForCompare(value) {
  return String(value || "").trim().replace(/^#+\s*/, "").replace(/[<>_]+/g, " ").replace(/\s+/g, " ").toLowerCase();
}

function neutralSessionTitle(meta) {
  const id = String(meta.id || meta.session_id || path.basename(meta.file || "", ".jsonl") || "unknown");
  const shortId = id.length > 12 ? `${id.slice(0, 8)}…` : id;
  return `${meta.sessionKind === SESSION_KIND.SUBAGENT ? "Subagent session" : "Codex session"} ${shortId}`;
}

function logicalProjectIdentity(meta, platform = process.platform) {
  const recordedIdentity = recordedPathIdentity(meta?.cwd, platform);
  if (recordedIdentity) return `recorded\0${recordedIdentity}`;
  if (typeof meta?.cwd === "string" && meta.cwd) return `literal\0${meta.cwd}`;
  const sessionIdentity = meta?.id || meta?.session_id || path.resolve(meta?.file || "unknown");
  return `session\0${sessionIdentity}`;
}

function logicalProjectGroups(metas, platform = process.platform) {
  const groups = new Map();
  for (const meta of metas) {
    const identity = logicalProjectIdentity(meta, platform);
    let group = groups.get(identity);
    if (!group) {
      group = { identity, recordedPaths: new Set(), sessionCount: 0 };
      groups.set(identity, group);
    }
    if (typeof meta?.cwd === "string" && meta.cwd) group.recordedPaths.add(meta.cwd);
    group.sessionCount += 1;
  }
  for (const [identity, group] of groups) {
    const recordedPaths = [...group.recordedPaths].sort((left, right) => left.localeCompare(right));
    const displayPath = recordedPaths[0] || "unknown";
    groups.set(identity, Object.freeze({
      identity,
      recordedPaths: Object.freeze(recordedPaths),
      sessionCount: group.sessionCount,
      displayPath,
      projectName: displayPath === "unknown" ? "" : portableBasename(displayPath),
    }));
  }
  return groups;
}

function shortProjectDir(projectDirs, key, displayPath) {
  if (!projectDirs.has(key)) {
    const number = String(projectDirs.size + 1).padStart(3, "0");
    const leaf = slug(portableBasename(displayPath)).slice(0, 24);
    projectDirs.set(key, `p${number}${leaf ? `-${leaf}` : ""}`);
  }
  return projectDirs.get(key);
}

function readableProjectDir(projectDirs, key, displayPath) {
  if (!projectDirs.has(key)) {
    const used = new Set(projectDirs.values());
    const base = slug(portableBasename(displayPath));
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    projectDirs.set(key, candidate);
  }
  return projectDirs.get(key);
}

async function writeSessionDocuments(meta, paths, profiler = null, profileSession = meta, context, sourceProtection, generation, assetStore, assetSnapshot) {
  const { redactMarkdown, includeTools, exportProfile } = context;
  const { markdownPath, docxPath, pdfPath, rawRel } = paths;
  const renderStart = performance.now();
  const stats = {
    userMessages: 0,
    assistantMessages: 0,
    subagentInputs: 0,
    runtimeContexts: 0,
    unclassifiedUserRoleRecords: 0,
    toolEvents: 0,
    coverage: assetSnapshot?.coverage || null,
    models: normalizeModelHistory(meta.modelHistory),
    modelHistoryStatus: meta.modelHistoryStatus || MODEL_HISTORY_STATUS.NOT_OBSERVED,
    updatedAt: meta.latestTimestamp || meta.updatedAt || meta.timestamp || "",
  };
  const modelSummary = formatModelHistory(stats.models);
  const readerSummary = createSessionReaderSummary();
  const documentMessages = [];
  const additionalStoredContext = [];
  const readingProjection = assetSnapshot?.readingProjection;
  const readingSelection = assetSnapshot?.readingSelection;
  let hasReadingContent = false;
  const renderedImageChecks = new Map();
  const readingMessageText = async (projectedMessage, recordNumber) => {
    const textParts = projectedMessage.parts.filter((part) => part.kind === "TEXT");
    if (!textParts.some((part) => part.contentType === "input_text" && part.text.startsWith("<image"))) return textParts.map((part) => part.text).filter(Boolean).join("\n\n");
    const content = Array(projectedMessage.contentCount).fill(null);
    const attachmentsByPart = new Map();
    for (const part of projectedMessage.parts) {
      if (part.kind === "TEXT") content[part.contentIndex] = part.contentType ? { type: part.contentType, text: part.text } : part.text;
      else if (part.kind === "ATTACHMENT") {
        const projectedPart = { type: part.contentType || "attachment" };
        content[part.contentIndex] = projectedPart;
        attachmentsByPart.set(projectedPart, part.attachments);
      }
    }
    const candidates = new Set();
    extractReadingText(content, part => { candidates.add(part); return false; });
    const accepted = new Set();
    for (const part of candidates) {
      const descriptors = attachmentsByPart.get(part) || [];
      if (descriptors.length !== 1) continue;
      const descriptor = descriptors[0];
      const entry = assetStore.assetForDescriptor(descriptor);
      if (!entry?.renderable || !["png", "jpg"].includes(entry.extension)) continue;
      if (!renderedImageChecks.has(entry.sha256)) {
        const asset = await resolveVerifiedAsset(assetStore, context.outputDir, { ...descriptor, origin: { recordOrdinal: recordNumber } }, { dimensionsOnly: true });
        renderedImageChecks.set(entry.sha256, Boolean(asset.dimensions));
      }
      if (renderedImageChecks.get(entry.sha256)) accepted.add(part);
    }
    return extractReadingText(content, part => accepted.has(part));
  };

  const addDocumentMessage = async (role, label, text, attachments, timestamp, recordNumber) => {
    hasReadingContent = true;
    if (!docxPath && !pdfPath) return;
    throwIfExportAborted(context.abortSignal);
    await new Promise((resolve) => setImmediate(resolve));
    throwIfExportAborted(context.abortSignal);
    documentMessages.push(createDocumentMessage({
      sessionId: meta.id,
      recordOrdinal: recordNumber,
      role,
      label,
      text,
      attachments,
      timestamp: formatDerivedTimestamp(timestamp),
      abortSignal: context.abortSignal,
    }));
    throwIfExportAborted(context.abortSignal);
  };

  const processRecords = async (out) => {
    if (out) {
      writeLine(out, `# ${markdownMetadata(meta.displayTitle || meta.title || "Codex Project Chat Export")}`);
      writeLine(out, "");
      writeLine(out, `- Project: ${markdownMetadata(meta.cwd || "")}`);
      writeLine(out, `- Storage: ${markdownMetadata(meta.storage || "active")}`);
      writeLine(out, `- Session ID: ${markdownMetadata(meta.id || "")}`);
      writeLine(out, `- Started: ${formatDerivedTimestamp(meta.timestamp)}`);
      writeLine(out, `- Updated: ${formatDerivedTimestamp(stats.updatedAt)}`);
      if (modelSummary.value) writeLine(out, `- ${modelSummary.label}: ${markdownMetadata(modelSummary.value)}`);
      if (rawRel) writeLine(out, `- Raw JSONL: ${markdownMetadata(toPosixPath(rawRel))}`);
      writeLine(out, "");
      writeLine(out, rawRel ? "> Markdown is a classified, derived reading view. The raw JSONL file is the canonical lossless session snapshot." : "> Markdown is a classified, derived reading view.");
      if (redactMarkdown) writeLine(out, rawRel ? "> Known token-shaped secrets are masked when detected in this reading view; the raw snapshot remains unchanged." : "> Known token-shaped secrets are masked when detected in this reading view.");
      writeLine(out, "");
    }

    for await (const { item, recordNumber } of streamLogicalSessionRecords({ file: meta.file, historyPlan: meta.historyPlan }, {
      ...context.readerOptions,
      calculateSha256: true,
      implementation: context.readerImplementation,
      summary: readerSummary,
      abortSignal: context.abortSignal,
    })) {
      if (!readingProjection.record(recordNumber)) {
        const renderingLabel = markdownPath ? "Markdown rendering" : (docxPath ? "DOCX rendering" : "PDF rendering");
        throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", `Session content changed between asset collection and ${renderingLabel}`);
      }
      const projected = readingProjection.materializeRecord(item, recordNumber, readingSelection);
      if (projected.timestamp && (!stats.updatedAt || projected.timestamp > stats.updatedAt)) stats.updatedAt = projected.timestamp;
      if (projected.kind === "HISTORY") {
        if (projected.attachments.length) additionalStoredContext.push({ attachments: projected.attachments, recordNumber, timestamp: projected.timestamp });
        continue;
      }
      if (projected.kind === "MESSAGE" && projected.role === "user") {
        const sourceText = await readingMessageText(projected, recordNumber);
        const attachments = projected.attachments;
        const classification = meta.eventAnalysis?.classifications?.get(recordNumber) || { kind: USER_RECORD_KIND.UNCLASSIFIED_USER_ROLE_RECORD, runtimeContextTypes: [] };
        const text = exportProfile === EXPORT_PROFILE.READABLE && classification.kind === USER_RECORD_KIND.DIRECT_USER_TURN
          ? normalizeReadableMessageText(sourceText, { role: "USER" })
          : sourceText;
        const renderedText = redactMarkdown ? redactSecrets(text) : text;
        if (!text.trim() && !attachments.length) continue;
        if (classification.kind === USER_RECORD_KIND.DIRECT_USER_TURN) {
          stats.userMessages += 1;
          if (out) {
            writeLine(out, `## User${formatDerivedTimestampSuffix(projected.timestamp)}`);
            writeLine(out, "");
            if (text.trim()) { writeLine(out, renderedText); writeLine(out, ""); }
            writeAssetReferences(out, attachments, assetStore, markdownPath);
          }
          await addDocumentMessage(DOCUMENT_ROLE.USER, "User", renderedText, attachments, projected.timestamp, recordNumber);
        } else if (classification.kind === USER_RECORD_KIND.SUBAGENT_INPUT) {
          stats.subagentInputs += 1;
          if (out) {
            if (text.trim()) writeClassifiedContext(out, "Subagent input / parent-agent handoff", text, projected.timestamp, redactMarkdown);
            writeAssetReferences(out, attachments, assetStore, markdownPath);
          }
          await addDocumentMessage(DOCUMENT_ROLE.SUBAGENT, "Subagent input / parent-agent handoff", renderedText, attachments, projected.timestamp, recordNumber);
        } else if (classification.kind === USER_RECORD_KIND.AUTOMATIC_RUNTIME_CONTEXT) {
          stats.runtimeContexts += 1;
          const suffix = classification.runtimeContextTypes.length ? ` – ${classification.runtimeContextTypes.join(" / ")}` : "";
          const label = `Automatic runtime context${suffix}`;
          if (out) {
            if (text.trim()) writeClassifiedContext(out, label, text, projected.timestamp, redactMarkdown);
            writeAssetReferences(out, attachments, assetStore, markdownPath);
          }
          await addDocumentMessage(DOCUMENT_ROLE.RUNTIME_CONTEXT, label, renderedText, attachments, projected.timestamp, recordNumber);
        } else {
          stats.unclassifiedUserRoleRecords += 1;
          if (out) {
            if (text.trim()) writeClassifiedContext(out, "Unclassified user-role record", text, projected.timestamp, redactMarkdown);
            writeAssetReferences(out, attachments, assetStore, markdownPath);
          }
          await addDocumentMessage(DOCUMENT_ROLE.UNCLASSIFIED, "Unclassified user-role record", renderedText, attachments, projected.timestamp, recordNumber);
        }
        continue;
      }
      if (projected.kind === "MESSAGE" && projected.role === "assistant") {
        const sourceText = await readingMessageText(projected, recordNumber);
        const text = exportProfile === EXPORT_PROFILE.READABLE
          ? normalizeReadableMessageText(sourceText, { role: "ASSISTANT" })
          : sourceText;
        const renderedText = redactMarkdown ? redactSecrets(text) : text;
        const attachments = projected.attachments;
        if (!text.trim() && !attachments.length) continue;
        stats.assistantMessages += 1;
        if (out) {
          writeLine(out, `## Assistant${formatDerivedTimestampSuffix(projected.timestamp)}`);
          writeLine(out, "");
          if (text.trim()) { writeLine(out, renderedText); writeLine(out, ""); }
          writeAssetReferences(out, attachments, assetStore, markdownPath);
        }
        await addDocumentMessage(DOCUMENT_ROLE.ASSISTANT, "Assistant", renderedText, attachments, projected.timestamp, recordNumber);
        continue;
      }
      if (projected.kind === "TOOL") {
        stats.toolEvents += 1;
        if (projected.rendered) {
          const toolText = projected.text;
          const renderedToolText = redactMarkdown ? redactSecrets(toolText) : toolText;
          const attachments = projected.attachments;
          const label = `Tool ${projected.toolType}${projected.toolName ? ` – ${projected.toolName}` : ""}`;
          const fence = markdownFence(renderedToolText);
          if (out) {
            writeLine(out, `## ${markdownMetadata(label)}${formatDerivedTimestampSuffix(projected.timestamp)}`);
            writeLine(out, "");
            writeLine(out, `${fence}text`);
            writeLine(out, renderedToolText);
            writeLine(out, fence);
            writeLine(out, "");
            writeAssetReferences(out, attachments, assetStore, markdownPath);
          }
          await addDocumentMessage(DOCUMENT_ROLE.TOOL, label, `${fence}text\n${renderedToolText}\n${fence}`, attachments, projected.timestamp, recordNumber);
        }
      }
    }

    if (additionalStoredContext.length) {
      if (out) {
        writeLine(out, "## Additional stored context");
        writeLine(out, "");
        writeLine(out, "> Attachments retained in session replacement history without a matching visible original occurrence.");
        writeLine(out, "");
        for (const entry of additionalStoredContext) writeAssetReferences(out, entry.attachments, assetStore, markdownPath);
      }
      for (let index = 0; index < additionalStoredContext.length; index += 1) {
        const entry = additionalStoredContext[index];
        await addDocumentMessage(
          DOCUMENT_ROLE.UNCLASSIFIED,
          index === 0 ? "Additional stored context" : "Additional stored context (continued)",
          index === 0 ? "Attachments retained in session replacement history without a matching visible original occurrence." : "",
          entry.attachments,
          entry.timestamp,
          entry.recordNumber,
        );
      }
    }

    stats.readingView = readingProjection.summarizeReadingView(hasReadingContent, assetSnapshot.coverage);
    if (out && stats.readingView.notice) writeLine(out, stats.readingView.notice);
  };

  if (markdownPath) {
    const writeStart = performance.now();
    await writeSeparatedOutputFile(markdownPath, sourceProtection, async (handle) => {
      const out = fs.createWriteStream(markdownPath, { fd: handle.fd, encoding: "utf8", autoClose: false });
      try {
        await processRecords(out);
        out.end();
        await finished(out);
      } catch (error) {
        out.destroy();
        await finished(out).catch(() => {});
        throw error;
      }
    }, generation);
    const writeMs = performance.now() - writeStart;
    const outputSize = (await fsp.stat(markdownPath)).size;
    profiler?.addPhase("markdown_writing", writeMs, 0, outputSize);
    profiler?.recordSession(profileSession, "markdown_write_ms", writeMs, 0, outputSize);
  } else {
    await processRecords(null);
  }

  if (!readerSummary.stable || readerSummary.fileSha256 !== assetSnapshot?.sha256) {
    const renderingLabel = markdownPath ? "Markdown rendering" : (docxPath ? "DOCX rendering" : "PDF rendering");
    throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", `Session content changed between asset collection and ${renderingLabel}`);
  }
  const renderMs = performance.now() - renderStart;
  if (markdownPath) {
    profiler?.addPhase("markdown_rendering", renderMs, meta.fileSize || 0, 0);
    profiler?.recordSession(profileSession, "markdown_render_ms", renderMs, meta.fileSize || 0, 0);
  }

  if (docxPath) {
    throwIfExportAborted(context.abortSignal);
    const docxStart = performance.now();
    const header = createSessionDocumentHeader({
      ...meta,
      latestTimestamp: stats.updatedAt,
      models: stats.models,
      readingNotice: stats.readingView.notice,
      rawReference: rawRel ? toPosixPath(rawRel) : "",
      abortSignal: context.abortSignal,
    });
    const resolveAsset = context.docxOptions.resolveAsset || ((attachment) => resolveVerifiedAsset(assetStore, context.outputDir, attachment));
    const buffer = await buildDeterministicDocx({ header, messages: documentMessages, resolveAsset, packer: context.docxOptions.packer, abortSignal: context.abortSignal });
    const writeBuffer = context.docxOptions.writeBuffer || ((handle, value) => handle.writeFile(value));
    await writeSeparatedOutputFile(docxPath, sourceProtection, (handle) => writeBuffer(handle, buffer), generation);
    const docxMs = performance.now() - docxStart;
    const outputSize = (await fsp.stat(docxPath)).size;
    profiler?.addPhase("docx_rendering", docxMs, meta.fileSize || 0, outputSize);
    profiler?.recordSession(profileSession, "docx_render_ms", docxMs, meta.fileSize || 0, outputSize);
    throwIfExportAborted(context.abortSignal);
  }
  if (pdfPath) {
    throwIfExportAborted(context.abortSignal);
    const pdfStart = performance.now();
    const header = createSessionDocumentHeader({
      ...meta,
      latestTimestamp: stats.updatedAt,
      models: stats.models,
      readingNotice: stats.readingView.notice,
      rawReference: rawRel ? toPosixPath(rawRel) : "",
      abortSignal: context.abortSignal,
    });
    const resolveAsset = context.pdfOptions.resolveAsset || ((attachment) => resolveVerifiedPdfAsset(assetStore, context.outputDir, attachment));
    if (context.pdfOptions.writeBuffer) {
      const buffer = await buildDeterministicPdf({ header, messages: documentMessages, resolveAsset, fontRoot: context.pdfOptions.fontRoot, abortSignal: context.abortSignal });
      await writeSeparatedOutputFile(pdfPath, sourceProtection, (handle) => context.pdfOptions.writeBuffer(handle, buffer), generation);
    } else {
      await writeSeparatedOutputFile(pdfPath, sourceProtection, async (handle, temporaryPath) => {
        const outputStream = createFileHandleWritable(handle);
        await buildDeterministicPdf({ header, messages: documentMessages, resolveAsset, fontRoot: context.pdfOptions.fontRoot, outputStream, abortSignal: context.abortSignal });
        await handle.sync();
        await validateCanonicalPdfFile(temporaryPath, { abortSignal: context.abortSignal });
      }, generation);
    }
    const pdfMs = performance.now() - pdfStart;
    const outputSize = (await fsp.stat(pdfPath)).size;
    profiler?.addPhase("pdf_rendering", pdfMs, meta.fileSize || 0, outputSize);
    profiler?.recordSession(profileSession, "pdf_render_ms", pdfMs, meta.fileSize || 0, outputSize);
    throwIfExportAborted(context.abortSignal);
  }
  return stats;
}

function writeClassifiedContext(stream, label, text, timestamp, redactMarkdown) {
  const rendered = redactMarkdown ? redactSecrets(text) : text;
  const fence = markdownFence(rendered);
  writeLine(stream, "<details>");
  writeLine(stream, `<summary>${label}${formatDerivedTimestampSuffix(timestamp)}</summary>`);
  writeLine(stream, "");
  writeLine(stream, `${fence}text`);
  writeLine(stream, rendered);
  writeLine(stream, fence);
  writeLine(stream, "");
  writeLine(stream, "</details>");
  writeLine(stream, "");
}

function markdownFence(text) {
  const runs = String(text || "").match(/`+/g) || [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

const REDACTION_PATTERNS = [
  [/sk-(proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, "sk-<REDACTED>"],
  [/AIza[0-9A-Za-z_-]{25,}/g, "AIza<REDACTED>"],
  [/gh[pousr]_[A-Za-z0-9_]{30,}/g, "gh<REDACTED>"],
  [/AKIA[0-9A-Z]{16}/g, "AKIA<REDACTED>"],
  [/xox[baprs]-[A-Za-z0-9-]{20,}/g, "xox<REDACTED>"],
  [/npm_[A-Za-z0-9]{30,}/g, "npm_<REDACTED>"],
  [/glpat-[A-Za-z0-9_-]{20,}/g, "glpat-<REDACTED>"],
  [/sk_(live|test)_[A-Za-z0-9]{16,}/g, "sk_$1_<REDACTED>"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{20,}/gi, "Bearer <REDACTED>"],
  [/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{48,}={0,2}(?![A-Za-z0-9+/])/g, (match) => /[+/=]/.test(match) ? "<POSSIBLE_BASE64_SECRET_REDACTED>" : match],
];

function redactSecrets(text) {
  let result = String(text);
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

async function writeIndexFiles(dir, rows, profiler = null, context, sourceProtection, generation, assetSummary, assetStore, guardianViews) {
  const { diagnosticReporter, exportFormats, exportProfile, copyRaw, codexHome, sessionsDir, includeArchived, archivedSessionsDir, sessionIndexPath, pathStyle, includeTools } = context;
  const generatedAt = generation?.generatedAt || new Date().toISOString();
  throwIfExportAborted(context.abortSignal);
  const indexRows = [...rows].sort((a, b) => (b.updated_at || b.started_at || "").localeCompare(a.updated_at || a.started_at || ""));
  const includeRawColumn = indexRows.some((row) => Boolean(row.raw_export_file));
  const includeDocxColumn = indexRows.some((row) => Boolean(row.docx_file));
  const includePdfColumn = indexRows.some((row) => Boolean(row.pdf_file));
  const indexStart = performance.now();
  diagnosticReporter("index_start", { rows: indexRows.length, html: Boolean(exportFormats.html), markdown: Boolean(exportFormats.markdown) });
  let indexBytes = 0;
  if (exportFormats.markdown) {
    const md = ["# Codex Project Chat Export Index", "", `Generated: ${generatedAt}`, ""];
    if (includeDocxColumn) {
      md.push(includeRawColumn ? "| Project | Title | Storage | Started | Markdown | DOCX | Raw |" : "| Project | Title | Storage | Started | Markdown | DOCX |", includeRawColumn ? "| --- | --- | --- | --- | --- | --- | --- |" : "| --- | --- | --- | --- | --- | --- |");
      for (const row of indexRows) md.push(includeRawColumn ? `| ${mdCell(row.project_name || row.project)} | ${mdCell(row.title || row.session_id)} | ${mdCell(row.storage)} | ${formatDerivedTimestamp(row.started_at)} | ${mdLink(row.markdown_file)} | ${mdLink(row.docx_file)} | ${row.raw_export_file ? mdLink(row.raw_export_file) : ""} |` : `| ${mdCell(row.project_name || row.project)} | ${mdCell(row.title || row.session_id)} | ${mdCell(row.storage)} | ${formatDerivedTimestamp(row.started_at)} | ${mdLink(row.markdown_file)} | ${mdLink(row.docx_file)} |`);
    } else if (includePdfColumn) {
      md.push(includeRawColumn ? "| Project | Title | Storage | Started | Markdown | PDF | Raw |" : "| Project | Title | Storage | Started | Markdown | PDF |", includeRawColumn ? "| --- | --- | --- | --- | --- | --- | --- |" : "| --- | --- | --- | --- | --- | --- |");
      for (const row of indexRows) md.push(includeRawColumn ? `| ${mdCell(row.project_name || row.project)} | ${mdCell(row.title || row.session_id)} | ${mdCell(row.storage)} | ${formatDerivedTimestamp(row.started_at)} | ${mdLink(row.markdown_file)} | ${mdLink(row.pdf_file)} | ${row.raw_export_file ? mdLink(row.raw_export_file) : ""} |` : `| ${mdCell(row.project_name || row.project)} | ${mdCell(row.title || row.session_id)} | ${mdCell(row.storage)} | ${formatDerivedTimestamp(row.started_at)} | ${mdLink(row.markdown_file)} | ${mdLink(row.pdf_file)} |`);
    } else {
      md.push(includeRawColumn ? "| Project | Title | Storage | Started | Markdown | Raw |" : "| Project | Title | Storage | Started | Markdown |", includeRawColumn ? "| --- | --- | --- | --- | --- | --- |" : "| --- | --- | --- | --- | --- |");
      for (const row of indexRows) md.push(includeRawColumn ? `| ${mdCell(row.project_name || row.project)} | ${mdCell(row.title || row.session_id)} | ${mdCell(row.storage)} | ${formatDerivedTimestamp(row.started_at)} | ${mdLink(row.markdown_file)} | ${row.raw_export_file ? mdLink(row.raw_export_file) : ""} |` : `| ${mdCell(row.project_name || row.project)} | ${mdCell(row.title || row.session_id)} | ${mdCell(row.storage)} | ${formatDerivedTimestamp(row.started_at)} | ${mdLink(row.markdown_file)} |`);
    }
    md.push("");
    const markdownIndex = `${md.join("\n")}\n`;
    await writeSeparatedOutputFile(path.join(dir, "index.md"), sourceProtection, (handle) => handle.writeFile(markdownIndex, "utf8"), generation);
    indexBytes += Buffer.byteLength(markdownIndex);
  }
  if (exportFormats.html) {
    const htmlIndex = renderHtmlIndex(indexRows, generatedAt, { assetStore, guardianViews, reducedMetadata: exportProfile === EXPORT_PROFILE.SOURCE_SNAPSHOTS && !exportFormats.docx && !exportFormats.pdf });
    await writeSeparatedOutputFile(path.join(dir, "index.html"), sourceProtection, (handle) => handle.writeFile(htmlIndex, "utf8"), generation);
    indexBytes += Buffer.byteLength(htmlIndex);
  }
  profiler?.addPhase("indexes", performance.now() - indexStart, 0, indexBytes);
  diagnosticReporter("index_end", { duration_ms: roundMs(performance.now() - indexStart), bytes_written: indexBytes });
  const sessionModelHistories = rows.map((row) => ({
    session_id: row.session_id,
    models: [...normalizeModelHistory(row.model_history)],
    status: row.model_history_status || MODEL_HISTORY_STATUS.NOT_OBSERVED,
  }));
  const historyReferenceClosure = rows.map((row) => row.history_reference).filter(Boolean);
  const coverage = createArchiveCoverage(rows, context);
  const manifestSessions = rows.map(({ history_reference: _historyReference, model_history: _modelHistory, model_history_status: _modelHistoryStatus, coverage: _coverage, ...row }) => row);
  const manifest = `${JSON.stringify({ archive_format_version: ARCHIVE_FORMAT_VERSION, coverage_schema_version: 1, coverage, canonical_representation: "raw_jsonl", canonical_representation_included: copyRaw, export_profile: exportProfile, formats: exportFormats, include_tools: Boolean(includeTools), replacement_history_in_reading_views: exportProfile !== EXPORT_PROFILE.READABLE, replacement_history_source_unchanged: true, session_model_histories: sessionModelHistories, ...(historyReferenceClosure.length ? { history_reference_closure: historyReferenceClosure } : {}), generated_at: generatedAt, codex_home: codexHome, sessions_dir: sessionsDir, archived_sessions_dir: includeArchived ? archivedSessionsDir : "", session_index: sessionIndexPath, path_style: pathStyle, assets_manifest: ASSET_MANIFEST_PATH, asset_occurrences: assetSummary.assetOccurrences, unique_assets: assetSummary.uniqueAssets, unique_asset_bytes: assetSummary.uniqueAssetBytes, deduplicated_asset_bytes_saved: assetSummary.deduplicatedBytesSaved, sessions: manifestSessions }, null, 2)}\n`;
  return manifest;
}

function createAttachmentMetrics() {
  const metrics = {
    embeddedCount: 0,
    embeddedBytes: 0,
    dataUrlCount: 0,
    dataUrlBytes: 0,
    unprefixedEmbeddedCount: 0,
    unprefixedEmbeddedBytes: 0,
    localReferenceCount: 0,
    remoteReferenceCount: 0,
    unknownCount: 0,
    referencedCount: 0,
    referencedKnownBytes: 0,
    referencedUnknownSizeCount: 0,
    embeddedHashes: new Set(),
    embeddedSequenceSha256: "",
    maxDecodedBlockBytes: 0,
  };
  attachmentSequenceHashes.set(metrics, createHash("sha256"));
  return metrics;
}

function writeAssetReferences(stream, descriptors, assetStore, outputPath) {
  let ordinal = 0;
  for (const descriptor of descriptors) {
    ordinal += 1;
    const asset = assetStore?.assetForDescriptor(descriptor);
    if (!asset) throw new ExportError("ASSET_REFERENCE_MISSING", "A rendered attachment has no published local asset");
    const absoluteAsset = path.join(assetStore.exportRoot, ...asset.path.split("/"));
    const relativeAsset = toPosixPath(path.relative(path.dirname(outputPath), absoluteAsset));
    const target = encodeURI(relativeAsset);
    writeLine(stream, asset.renderable ? `![Attachment ${ordinal}](${target})` : `[Attachment ${ordinal} (file)](${target})`);
    writeLine(stream, "");
  }
}

function observeAttachmentMetrics(item, metrics) {
  const seen = new Set();
  visit(item, false);

  function visit(value, attachmentContext) {
    if (value === null || value === undefined) return;
    if (isAttachmentDescriptor(value)) {
      if (attachmentContext) recordAttachmentValue(value, null, metrics);
      return;
    }
    if (typeof value === "string") {
      if (attachmentContext) recordAttachmentValue(value, null, metrics);
      return;
    }
    if (typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, attachmentContext);
      return;
    }

    const type = String(value.type || "").toLowerCase();
    const attachmentLike = ["attachment", "file", "image", "image_url", "input_file", "input_image", "local_image"].includes(type);
    if (attachmentLike) {
      const candidate = value.image_url?.url || value.image_url || value.url || value.file_path || value.image_path || value.path || value.data || "";
      const knownBytes = firstFiniteNumber(value.size_bytes, value.sizeBytes, value.byte_length, value.byteLength, value.size);
      recordAttachmentValue(candidate, knownBytes, metrics);
    }

    for (const [key, child] of Object.entries(value)) {
      const childContext = ["attachments", "files", "images"].includes(key.toLowerCase());
      visit(child, childContext);
    }
  }
}

function recordAttachmentValue(value, knownBytes, metrics) {
  if (isAttachmentDescriptor(value)) {
    metrics.embeddedCount += 1;
    metrics.embeddedBytes += value.decodedBytes;
    metrics.embeddedHashes.add(value.sha256);
    attachmentSequenceHashes.get(metrics)?.update(value.sha256, "ascii");
    metrics.maxDecodedBlockBytes = Math.max(metrics.maxDecodedBlockBytes, value.maxDecodedBlockBytes || 0);
    if (value.sourceKind === "data_url") {
      metrics.dataUrlCount += 1;
      metrics.dataUrlBytes += value.decodedBytes;
    } else {
      metrics.unprefixedEmbeddedCount += 1;
      metrics.unprefixedEmbeddedBytes += value.decodedBytes;
    }
    return;
  }
  const text = typeof value === "string" ? value : "";
  if (text.startsWith("data:") && text.includes(",")) {
    const payloadStart = text.indexOf(",") + 1;
    const encoded = text.slice(0, payloadStart).toLowerCase().includes(";base64,");
    metrics.embeddedCount += 1;
    const byteLength = encoded ? estimateBase64Bytes(text, payloadStart) : estimatePercentEncodedBytes(text.slice(payloadStart));
    metrics.embeddedBytes += byteLength;
    metrics.dataUrlCount += 1;
    metrics.dataUrlBytes += byteLength;
    return;
  }
  const unprefixed = inspectUnprefixedEmbeddedImage(text);
  if (unprefixed) {
    metrics.embeddedCount += 1;
    metrics.embeddedBytes += unprefixed.bytes;
    metrics.unprefixedEmbeddedCount += 1;
    metrics.unprefixedEmbeddedBytes += unprefixed.bytes;
    return;
  }
  const referenceKind = classifyAttachmentReference(text);
  if (referenceKind === "local") metrics.localReferenceCount += 1;
  else if (referenceKind === "remote") metrics.remoteReferenceCount += 1;
  else metrics.unknownCount += 1;
  if (referenceKind !== "unknown") {
    metrics.referencedCount += 1;
    if (Number.isFinite(knownBytes) && knownBytes >= 0) metrics.referencedKnownBytes += knownBytes;
    else metrics.referencedUnknownSizeCount += 1;
  }
}

function finishAttachmentMetrics(metrics) {
  const hash = attachmentSequenceHashes.get(metrics);
  if (!hash) return;
  metrics.embeddedSequenceSha256 = hash.digest("hex");
  attachmentSequenceHashes.delete(metrics);
}

function classifyAttachmentReference(value) {
  const text = String(value || "").trim();
  if (!text) return "unknown";
  if (path.win32.isAbsolute(text) || path.posix.isAbsolute(text) || text.toLowerCase().startsWith("file:")) return "local";
  try {
    const url = new URL(text);
    if (url.protocol === "http:" || url.protocol === "https:") return "remote";
  } catch {}
  return "unknown";
}

function inspectUnprefixedEmbeddedImage(value) {
  const text = String(value || "");
  if (text.length < 12) return null;
  let encodedLength = 0;
  let padding = 0;
  let sawPadding = false;
  let prefix = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === " " || character === "\t" || character === "\r" || character === "\n") continue;
    if (character === "=") {
      sawPadding = true;
      padding += 1;
      if (padding > 2) return null;
    } else {
      const code = character.charCodeAt(0);
      const alphabetic = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
      const numeric = code >= 48 && code <= 57;
      if (!alphabetic && !numeric && character !== "+" && character !== "/") return null;
      if (sawPadding) return null;
    }
    encodedLength += 1;
    if (prefix.length < 24) prefix += character;
  }
  if (!encodedLength || encodedLength % 4 === 1 || (padding > 0 && encodedLength % 4 !== 0)) return null;
  let signature;
  try { signature = Buffer.from(prefix, "base64"); } catch { return null; }
  const png = signature.length >= 8 && signature[0] === 0x89 && signature[1] === 0x50 && signature[2] === 0x4e && signature[3] === 0x47 && signature[4] === 0x0d && signature[5] === 0x0a && signature[6] === 0x1a && signature[7] === 0x0a;
  const jpeg = signature.length >= 3 && signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff;
  if (!png && !jpeg) return null;
  return { bytes: Math.max(0, Math.floor((encodedLength * 3) / 4) - padding), mediaType: png ? "image/png" : "image/jpeg" };
}

function estimateBase64Bytes(value, start = 0) {
  const text = String(value || "");
  let encodedLength = 0;
  for (let index = start; index < text.length; index += 1) {
    if (![" ", "\t", "\r", "\n"].includes(text[index])) encodedLength += 1;
  }
  if (!encodedLength) return 0;
  let padding = 0;
  for (let index = text.length - 1; index >= start && padding < 2; index -= 1) {
    if ([" ", "\t", "\r", "\n"].includes(text[index])) continue;
    if (text[index] === "=") padding += 1;
    else break;
  }
  return Math.max(0, Math.floor((encodedLength * 3) / 4) - padding);
}

function estimatePercentEncodedBytes(value) {
  try {
    return Buffer.byteLength(decodeURIComponent(String(value || "")));
  } catch {
    return Buffer.byteLength(String(value || ""));
  }
}

function firstFiniteNumber(...values) {
  return values.find((value) => Number.isFinite(value));
}

function createPerformanceProfiler({ rawEnabled, scope, profile }) {
  const phaseNames = [
    "session_discovery_and_metadata",
    "routing",
    "parse_and_classify",
    "raw_snapshot_copy",
    "snapshot_stability_checks",
    "assets",
    "source_hashing",
    "export_hashing",
    "markdown_rendering",
    "markdown_writing",
    "indexes",
    "manifest",
    "other",
  ];
  const startedAt = performance.now();
  const phases = Object.fromEntries(phaseNames.map((name) => [name, { durationMs: 0, bytesRead: 0, bytesWritten: 0 }]));
  const sessions = new Map();
  const attachments = createAttachmentMetrics();
  const counts = { scannedSessions: 0, exportedSessions: 0 };
  const memorySamples = [];
  let snapshotRetries = 0;
  sampleMemory();

  function addPhase(name, durationMs = 0, bytesRead = 0, bytesWritten = 0) {
    const phase = phases[name] || phases.other;
    phase.durationMs += Math.max(0, durationMs || 0);
    phase.bytesRead += Math.max(0, bytesRead || 0);
    phase.bytesWritten += Math.max(0, bytesWritten || 0);
    sampleMemory();
  }

  function recordSession(meta, phaseName, durationMs, bytesRead = 0, bytesWritten = 0) {
    const key = meta?.sourceOriginalPath || meta?.file || meta?.id || `unknown-${sessions.size}`;
    if (!sessions.has(key)) {
      const rawId = String(meta?.id || meta?.session_id || "");
      const shortId = rawId ? shortenSessionId(rawId) : `file-${createHash("sha256").update(String(key)).digest("hex").slice(0, 8)}`;
      sessions.set(key, { shortId, sizeBytes: Math.max(0, meta?.fileSize || 0), phases: {} });
    }
    const session = sessions.get(key);
    session.sizeBytes = Math.max(session.sizeBytes, meta?.fileSize || 0);
    session.phases[phaseName] = roundMs((session.phases[phaseName] || 0) + Math.max(0, durationMs || 0));
    session.bytesRead = (session.bytesRead || 0) + Math.max(0, bytesRead || 0);
    session.bytesWritten = (session.bytesWritten || 0) + Math.max(0, bytesWritten || 0);
  }

  function recordAttachments(value) {
    if (!value) return;
    attachments.embeddedCount += value.embeddedCount || 0;
    attachments.embeddedBytes += value.embeddedBytes || 0;
    attachments.referencedCount += value.referencedCount || 0;
    attachments.referencedKnownBytes += value.referencedKnownBytes || 0;
    attachments.referencedUnknownSizeCount += value.referencedUnknownSizeCount || 0;
    attachments.dataUrlCount += value.dataUrlCount || 0;
    attachments.dataUrlBytes += value.dataUrlBytes || 0;
    attachments.unprefixedEmbeddedCount += value.unprefixedEmbeddedCount || 0;
    attachments.unprefixedEmbeddedBytes += value.unprefixedEmbeddedBytes || 0;
    attachments.localReferenceCount += value.localReferenceCount || 0;
    attachments.remoteReferenceCount += value.remoteReferenceCount || 0;
    attachments.unknownCount += value.unknownCount || 0;
  }

  function sampleMemory() {
    memorySamples.push(process.memoryUsage().rss);
  }

  function finish({ status, errorCode }) {
    sampleMemory();
    const totalDurationMs = performance.now() - startedAt;
    const measuredWithoutOther = phaseNames.filter((name) => name !== "other").reduce((sum, name) => sum + phases[name].durationMs, 0);
    phases.other.durationMs += Math.max(0, totalDurationMs - measuredWithoutOther - phases.other.durationMs);
    const slowestSessions = [...sessions.values()].map((session) => ({
      short_id: session.shortId,
      size_bytes: session.sizeBytes,
      total_phase_ms: roundMs(Object.values(session.phases).reduce((sum, value) => sum + value, 0)),
      phase_ms: session.phases,
      snapshot_attempts: session.snapshotAttempts || 0,
      bytes_read: session.bytesRead || 0,
      bytes_written: session.bytesWritten || 0,
    })).sort((left, right) => right.total_phase_ms - left.total_phase_ms).slice(0, 10);
    const roundedPhases = Object.fromEntries(phaseNames.map((name) => [name, {
      duration_ms: roundMs(phases[name].durationMs),
      bytes_read: phases[name].bytesRead,
      bytes_written: phases[name].bytesWritten,
    }]));
    return {
      performance_profile_version: 1,
      privacy: "No message text, full source paths, output paths or attachment payloads are included.",
      measurement_notes: [
        "Memory values are sampled RSS, not continuous process maxima.",
        "Markdown rendering covers streaming parse, classification lookup, transformation and write enqueue time; Markdown writing covers final stream completion wait.",
        "Attachment counts are structured event occurrences; repeated payloads or references are not deduplicated without stable attachment identity.",
        "Unprefixed embedded images are recognized only when valid Base64 has a PNG or JPEG byte signature.",
        "Referenced attachment bytes include only explicit structured size metadata; unknown forms and unknown-size references are counted separately.",
      ],
      status,
      error_code: errorCode,
      node_version: process.version,
      platform: process.platform,
      scope,
      export_profile: profile,
      raw_enabled: rawEnabled,
      total_duration_ms: roundMs(totalDurationMs),
      counts: { scanned_sessions: counts.scannedSessions, exported_sessions: counts.exportedSessions },
      phases: roundedPhases,
      io_totals: {
        bytes_read: Object.values(phases).reduce((sum, phase) => sum + phase.bytesRead, 0),
        bytes_written: Object.values(phases).reduce((sum, phase) => sum + phase.bytesWritten, 0),
      },
      attachments: {
        embedded_count: attachments.embeddedCount,
        embedded_bytes: attachments.embeddedBytes,
        data_url_count: attachments.dataUrlCount,
        data_url_bytes: attachments.dataUrlBytes,
        unprefixed_embedded_count: attachments.unprefixedEmbeddedCount,
        unprefixed_embedded_bytes: attachments.unprefixedEmbeddedBytes,
        local_reference_count: attachments.localReferenceCount,
        remote_reference_count: attachments.remoteReferenceCount,
        unknown_count: attachments.unknownCount,
        referenced_count: attachments.referencedCount,
        referenced_known_bytes: attachments.referencedKnownBytes,
        referenced_unknown_size_count: attachments.referencedUnknownSizeCount,
      },
      snapshot_retries: snapshotRetries,
      memory: {
        sample_count: memorySamples.length,
        average_rss_bytes: Math.round(memorySamples.reduce((sum, value) => sum + value, 0) / memorySamples.length),
        peak_sampled_rss_bytes: Math.max(...memorySamples),
      },
      slowest_sessions: slowestSessions,
    };
  }

  return {
    addPhase,
    finish,
    recordAttachments,
    recordSession,
    recordSnapshotAttempt(meta) {
      recordSession(meta, "snapshot_stability_check_ms", 0);
      const key = meta?.sourceOriginalPath || meta?.file || meta?.id || `unknown-${sessions.size}`;
      sessions.get(key).snapshotAttempts = (sessions.get(key).snapshotAttempts || 0) + 1;
    },
    recordSnapshotRetryCount(count) { snapshotRetries += Math.max(0, count || 0); },
    setCounts(next) { Object.assign(counts, next); },
  };
}

function shortenSessionId(value) {
  const text = String(value || "");
  return text.length <= 13 ? text : `${text.slice(0, 8)}…${text.slice(-4)}`;
}

function roundMs(value) {
  return Math.round(Number(value || 0) * 1000) / 1000;
}

async function writeSummary(dir, rows, context, sourceProtection, generation, assetSummary, logicalProjects) {
  const { codexHome, sessionsDir, includeArchived, archivedSessionsDir, exportProfile, pathStyle, exportFormats, markdownDirName, copyRaw } = context;
  throwIfExportAborted(context.abortSignal);
  const projects = [...logicalProjects.values()].map((project) => [project.displayPath, project.sessionCount]);
  const activeCount = rows.filter((row) => row.storage === "active").length;
  const archivedCount = rows.filter((row) => row.storage === "archived").length;
  const lines = ["Codex Project Chat Export", "=========================", "", `Generated: ${generation?.generatedAt || new Date().toISOString()}`, `Codex home: ${codexHome}`, `Sessions dir: ${sessionsDir}`, `Archived sessions dir: ${includeArchived ? archivedSessionsDir : "disabled"}`, `Export profile: ${exportProfile}`, `Path style: ${pathStyle}`, `Sessions exported: ${rows.length}`, `Active sessions: ${activeCount}`, `Archived sessions: ${archivedCount}`, `Attachment occurrences: ${assetSummary.assetOccurrences}`, `Unique assets: ${assetSummary.uniqueAssets}`, `Unique asset bytes: ${assetSummary.uniqueAssetBytes}`, `Deduplicated asset bytes saved: ${assetSummary.deduplicatedBytesSaved}`, "", "Projects:", ...projects.map(([project, count]) => `- ${project}: ${count}`), "", "Notes:"];
  if (exportFormats.markdown) lines.push(`- ${markdownDirName}/ contains classified, derived reading views.`);
  else if (!exportFormats.docx && !exportFormats.pdf) lines.push("- This profile intentionally does not create human-readable session transcripts; attachment provenance still follows the shared streamed reading selection.");
  if (exportFormats.docx) lines.push("- docx/ contains one deterministic, classified DOCX reading view per exported session.");
  if (exportFormats.pdf) lines.push("- pdf/ contains one deterministic, classified PDF reading view per exported session.");
  if (exportProfile === EXPORT_PROFILE.READABLE) lines.push(
    "- replacement_history records and history-only assets are omitted from derived reading views; source session bytes remain unchanged.",
    "- Natural direct-user and assistant prose is typographically normalized; structurally complete standalone internal memory-citation metadata is hidden. Code, technical examples, Complete/Source-snapshots views and source bytes remain unchanged.",
  );
  else lines.push("- Unmatched replacement_history assets appear once under Additional stored context; source and Raw session bytes remain unchanged.");
  if (copyRaw) lines.push("- raw/ contains canonical byte-preserving session JSONL snapshots.");
  else lines.push("- This profile does not include canonical raw JSONL snapshots.");
  lines.push("- assets/ contains content-addressed decoded attachments selected for reading views; assets/manifest.json records validated types, provenance, visibility and verified mirrors.");
  lines.push("- manifest.json coverage schema 1 separates physical source integrity, logical reconstruction and derived reading-view coverage; unknown valid semantics remain Raw-only and explicit.");
  lines.push("- Raw export file names may be collision-safe archive names; manifest.json preserves the original name and portable restore path.", "- raw_copy_status=VERIFIED_AT_EXPORT means the export-time hash check completed at raw_verified_at and the bytes read from the published Raw path matched raw_sha256 during that check; Raw files remain mutable afterward.", "- A future importer must hash the current Raw file again and reject any mismatch; no Codex import path is implemented or validated.", "- Event order is the physical line order inside each canonical raw JSONL file; the manifest does not duplicate that sequence.");
  if (exportFormats.html && exportProfile === EXPORT_PROFILE.SOURCE_SNAPSHOTS) lines.push("- index.html uses only project, storage, start time, session ID and Raw links because this profile intentionally skips complete readable metadata.");
  else if (exportFormats.html) lines.push("- index.html can be filtered by project, title, date, model or storage location.");
  lines.push("- Absolute source paths are local metadata and must be omitted from any share-safe derivative.");
  await writeSeparatedOutputFile(path.join(dir, "README.txt"), sourceProtection, (handle) => handle.writeFile(`${lines.join("\n")}\n`, "utf8"), generation);
}

async function verifyPublishedHistoryClosure(dir, rows, abortSignal) {
  const verified = new Map();
  const selectedRawPaths = new Set(rows.map((row) => row.raw_export_file).filter(Boolean).map((value) => validatedGenerationRelativePath(value, "raw")));
  for (const row of rows) {
    for (const segment of row.history_reference?.segments || []) {
      throwIfExportAborted(abortSignal);
      if (!isValidHistoryClosureSegment(segment)) throw new ExportError("EXPORT_VERIFICATION_FAILED", "Generated paginated history closure metadata is invalid");
      if (segment.snapshot_kind === "NOT_INCLUDED") continue;
      const relativePath = validatedGenerationRelativePath(segment.snapshot_file, "raw");
      if (segment.snapshot_kind === "SELECTED_FULL_SOURCE" && !selectedRawPaths.has(relativePath)) {
        throw new ExportError("EXPORT_VERIFICATION_FAILED", "A paginated history closure does not reference a selected Raw snapshot");
      }
      const signature = `${segment.prefix_size_bytes}\0${segment.prefix_sha256}`;
      const key = JSON.stringify([generationPathKey(relativePath), segment.end_byte_offset]);
      const previous = verified.get(key);
      if (previous) {
        if (previous !== signature) throw new ExportError("EXPORT_VERIFICATION_FAILED", "A published history snapshot has conflicting prefix claims");
        continue;
      }
      const file = generationAbsolutePath(dir, relativePath);
      const stat = await fsp.stat(file).catch(() => null);
      if (!stat?.isFile() || (segment.snapshot_kind === "DERIVED_EXACT_PREFIX" && stat.size !== segment.prefix_size_bytes)) {
        throw new ExportError("EXPORT_VERIFICATION_FAILED", "A published history snapshot has an invalid size");
      }
      const hash = createHash("sha256");
      let bytes = 0;
      const stream = createRolloutPrefixStream(file, segment.prefix_size_bytes, { signal: abortSignal });
      try {
        for await (const chunk of stream) {
          throwIfExportAborted(abortSignal);
          hash.update(chunk);
          bytes += chunk.length;
        }
      } finally {
        stream.destroy();
      }
      if (bytes !== segment.prefix_size_bytes || hash.digest("hex") !== segment.prefix_sha256) {
        throw new ExportError("EXPORT_VERIFICATION_FAILED", "A published history snapshot does not match its declared prefix hash");
      }
      verified.set(key, signature);
    }
  }
}

async function verifyExport(dir, rows, profiler = null, context, options = {}) {
  const { exportFormats } = context;
  throwIfExportAborted(context.abortSignal);
  const required = ["README.txt", ASSET_MANIFEST_PATH];
  if (options.includeManifest) required.push("manifest.json");
  if (exportFormats.html) required.push("index.html");
  if (exportFormats.markdown) required.push("index.md");
  for (const name of required) {
    throwIfExportAborted(context.abortSignal);
    const file = path.join(dir, name);
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat?.isFile() || stat.size === 0) throw new ExportError("EXPORT_VERIFICATION_FAILED", `Missing or empty output file: ${file}`);
  }
  for (const row of rows) {
    throwIfExportAborted(context.abortSignal);
    for (const rel of [row.markdown_file, row.docx_file, row.pdf_file, row.raw_export_file].filter(Boolean)) {
      const file = path.join(dir, rel);
      const stat = await fsp.stat(file).catch(() => null);
      if (!stat?.isFile() || stat.size === 0) throw new ExportError("EXPORT_VERIFICATION_FAILED", `Missing or empty session export: ${file}`);
    }
    if (row.docx_file) {
      const docxPath = path.join(dir, row.docx_file);
      const bytes = await fsp.readFile(docxPath);
      await validateCanonicalDocx(bytes, { abortSignal: context.abortSignal });
    }
    if (row.pdf_file) {
      const pdfPath = path.join(dir, row.pdf_file);
      await validateCanonicalPdfFile(pdfPath, { abortSignal: context.abortSignal });
    }
    if (row.raw_export_file) {
      if (row.raw_copy_status !== RAW_COPY_STATUS.VERIFIED_AT_EXPORT || !isCanonicalIsoTimestamp(row.raw_verified_at) || row.snapshot_status !== "STABLE" || !row.raw_sha256) throw new ExportError("EXPORT_VERIFICATION_FAILED", `Raw snapshot verification metadata is incomplete: ${row.raw_export_file}`);
      const rawPath = path.join(dir, row.raw_export_file);
      const rawStat = await fsp.stat(rawPath);
      if (options.includeManifest && isCompressedRolloutPath(rawPath) && await sha256File(rawPath, context.abortSignal) !== row.raw_sha256) {
        throw new ExportError("EXPORT_VERIFICATION_FAILED", "Published compressed Raw bytes differ from the verified source");
      }
      if (rawStat.size !== row.raw_size_bytes) throw new ExportError("EXPORT_VERIFICATION_FAILED", `Raw snapshot size mismatch: ${row.raw_export_file}`);
      if (!row.source_root || !row.source_relative_path || path.isAbsolute(row.source_relative_path) || row.source_relative_path.split("/").includes("..")) throw new ExportError("EXPORT_VERIFICATION_FAILED", `Portable restore metadata is invalid: ${row.raw_export_file}`);
      if (!row.source_original_filename || path.basename(row.source_relative_path) !== row.source_original_filename) throw new ExportError("EXPORT_VERIFICATION_FAILED", `Original source filename metadata is invalid: ${row.raw_export_file}`);
      if (row.source_snapshot_before_size_bytes !== row.source_snapshot_after_size_bytes || row.source_snapshot_before_mtime_ms !== row.source_snapshot_after_mtime_ms) throw new ExportError("EXPORT_VERIFICATION_FAILED", `Source changed while its raw snapshot was copied: ${row.raw_export_file}`);
    }
  }
  await verifyPublishedHistoryClosure(dir, rows, context.abortSignal);
  const publishedAssetManifest = await fsp.readFile(path.join(dir, ...ASSET_MANIFEST_PATH.split("/")), "utf8");
  if (!options.assetManifest || publishedAssetManifest !== options.assetManifest) throw new ExportError("EXPORT_VERIFICATION_FAILED", "Published asset manifest bytes differ from the verified in-memory generation");
  await options.assetStore?.verifyPublishedAssets();
  throwIfExportAborted(context.abortSignal);
  if (options.includeManifest) {
    const publishedManifest = await fsp.readFile(path.join(dir, "manifest.json"), "utf8");
    if (!options.expectedManifest || publishedManifest !== options.expectedManifest) throw new ExportError("EXPORT_VERIFICATION_FAILED", "Published manifest bytes differ from the verified in-memory generation");
  }
}

function printHelp() {
  console.log(`Codex Project Chat Exporter ${VERSION}

Usage:
  node ./bin/export-codex-project-chats.mjs --list
  node ./bin/export-codex-project-chats.mjs --list-sessions
  node ./bin/export-codex-project-chats.mjs --diagnose
  node ./bin/export-codex-project-chats.mjs --recorded-project <absolute-recorded-cwd> --out <dir>
  node ./bin/export-codex-project-chats.mjs --project <legacy-name-or-path-search> --out <dir>
  node ./bin/export-codex-project-chats.mjs --all

Options:
  --project <name-or-path>    Legacy fuzzy name/path search. It is not moved-project recovery.
  --history-project <cwd>     Permit referenced history from this additional recorded project (repeatable).
  --recorded-project <cwd>    Match one absolute recorded cwd by exact lexical path identity.
  --all                       Export all detected local Codex sessions.
  --list                      List recorded path identities, stored variants, counts, bytes and date range.
  --list-sessions             List every detected session with storage, title, project, date and ID.
  --diagnose                  Show scan paths, file counts, incomplete metadata and parser warnings.
  --out <dir>                 Write the export to a specific directory.
  --codex-home <dir>          Use a custom Codex home directory. Defaults to CODEX_HOME or ~/.codex.
  --sessions-dir <dir>        Use a custom active sessions directory instead of <codex-home>/sessions.
  --archived-dir <dir>        Use a custom archived sessions directory instead of <codex-home>/archived_sessions.
  --no-archived               Do not scan the archived sessions directory.
  --session-index <file>      Use a custom session_index.jsonl file.
  --include-tools             Include Tool, Browser and view_image records plus their selected assets in reading views.
  --profile <name>            Use complete, readable or source-snapshots. Explicit profile wins over --no-raw.
  --format <formats>          Add docx, pdf or docx,pdf per session. pdf,docx normalizes to docx,pdf.
  --report-format <text|json> Use human-readable text (default) or one machine-readable result object.
  --no-raw                    Legacy shorthand for the readable profile when --profile is omitted.
  --no-redact-markdown        Disable redaction in Markdown and derived display titles.
  --readable-paths            Use longer readable path and file-name presentation instead of short paths.
  --performance-profile <file> Write a message-free, path-redacted local JSON performance profile.
  --allow-output-in-tool-dir  Allow exporting into this tool/repository folder.
  --help, -h                  Show this help.
  --version, -v               Show the version.

Profiles:
  complete          Markdown, responsive HTML, manifests, assets and verified Raw JSONL.
  readable          Markdown, responsive HTML, manifests and assets without new Raw JSONL.
  source-snapshots  Reduced responsive HTML, manifests, assets and verified Raw JSONL without Markdown.

Sources and interfaces:
  Active and archived local stores are scanned unless --no-archived is used.
  --recorded-project compares stored cwd metadata only and never checks whether that path still exists.
  The .cmd launcher is interactive. This MJS entry point is the direct headless CLI.

Reports and exit codes:
  text is the default. json emits one final object on stdout or one error object on stderr.
  0 = success or information, 1 = operational failure, 2 = usage error, 130 = cleaned-up SIGINT.
  Parser codes include CLI_UNKNOWN_OPTION, CLI_MISSING_VALUE, CLI_UNEXPECTED_POSITIONAL,
  CLI_SELECTION_CONFLICT and CLI_UNSUPPORTED_VALUE. Core errors retain their stable codes.

Format parsing:
  docx,pdf and pdf,docx normalize to docx,pdf. A repeated --format option is last-wins.
  Empty values, unknown names, duplicates inside one list and more than two entries are invalid.

Cancellation:
  The first SIGINT requests controlled cleanup. A started multi-session or multi-format generation
  can retain EXPORT_INCOMPLETE.txt and must not be treated as a completed archive. Synchronous
  third-party packaging cannot be interrupted inside one call, so cancellation is checked around it.

By default, short paths such as md/p001-project/s0001.md and raw/p001-project/s0001.jsonl
make copied or unzipped archives safer on Windows. If node is not found, use
export-codex-project-chats.cmd or install Node.js 22+.`);
}

function printProjectList(metas, context) {
  const { sessionsDir, includeArchived, archivedSessionsDir } = context;
  const projects = recordedProjectInventory(metas);
  console.log(`Active sessions directory: ${sessionsDir}`);
  console.log(`Archived sessions directory: ${includeArchived ? archivedSessionsDir : "disabled"}`);
  console.log(`Detected sessions after duplicate-ID handling: ${metas.length}`);
  console.log("");
  console.log("Detected project/work folders from local session files:");
  for (const project of projects) {
    console.log(`- ${project.cwd} (${project.sessionCount}: ${project.activeSessionCount} active, ${project.archivedSessionCount} archived)`);
    if (project.recordedPaths.length > 1) console.log(`  Stored path variants: ${project.recordedPaths.join(" | ")}`);
  }
  const missing = metas.filter((meta) => !meta.cwd);
  if (missing.length) {
    const active = missing.filter((meta) => meta.storage !== "archived").length;
    console.log(`- (unknown) (${missing.length}: ${active} active, ${missing.length - active} archived)`);
  }
}

function printSessionList(metas, context) {
  const { sessionsDir, includeArchived, archivedSessionsDir } = context;
  console.log(`Active sessions directory: ${sessionsDir}`);
  console.log(`Archived sessions directory: ${includeArchived ? archivedSessionsDir : "disabled"}`);
  console.log(`Detected sessions after duplicate-ID handling: ${metas.length}`);
  console.log("");
  console.log("Detected sessions from local session files:");
  const rows = [...metas].sort((a, b) => {
    const projectCompare = String(a.cwd || "").localeCompare(String(b.cwd || ""));
    if (projectCompare !== 0) return projectCompare;
    return String(b.timestamp || "").localeCompare(String(a.timestamp || ""));
  });
  for (const meta of rows) {
    const storage = meta.storage || "active";
    const title = meta.title || "(untitled)";
    const project = meta.cwd || "(unknown project)";
    const started = meta.timestamp || "unknown date";
    const id = meta.id || path.basename(meta.file || "", ".jsonl") || "unknown id";
    console.log(`- [${storage}] ${title} | ${project} | ${started} | ${id} | ${path.basename(meta.file || "")}`);
  }
  console.log("");
  console.log("Note: byte-identical copies with the same session ID are shown once only after full size and SHA-256 proof; other multi-source relations remain explicit.");
}

function printDiagnostics(parsedEntries, metas, locations, context) {
  const { codexHome, sessionIndexPath, sessionsDir, archivedSessionsDir, includeArchived } = context;
  const byStorage = new Map();
  for (const location of locations) byStorage.set(location.storage, { root: location.root, files: 0, retained: 0 });
  for (const entry of parsedEntries) {
    const current = byStorage.get(entry.storage) || { root: "", files: 0, retained: 0 };
    current.files += 1;
    byStorage.set(entry.storage, current);
  }
  for (const meta of metas) {
    const current = byStorage.get(meta.storage) || { root: "", files: 0, retained: 0 };
    current.retained += 1;
    byStorage.set(meta.storage, current);
  }

  console.log(`Codex home: ${codexHome}`);
  console.log(`Session index: ${sessionIndexPath} (${fs.existsSync(sessionIndexPath) ? "found" : "missing"})`);
  console.log("");
  for (const storage of ["active", "archived"]) {
    const info = byStorage.get(storage);
    const configuredRoot = storage === "active" ? sessionsDir : archivedSessionsDir;
    const enabled = storage === "active" || includeArchived;
    console.log(`${storage === "active" ? "Active" : "Archived"} directory: ${enabled ? configuredRoot : "disabled"}`);
    console.log(`  Directory exists: ${enabled && fs.existsSync(configuredRoot) ? "yes" : "no"}`);
    console.log(`  JSONL files found: ${info?.files || 0}`);
    console.log(`  Sessions retained after duplicate-ID handling: ${info?.retained || 0}`);
  }
  console.log("");
  console.log(`Total JSONL files scanned: ${parsedEntries.length}`);
  console.log(`Unique sessions retained: ${metas.length}`);

  const warnings = parsedEntries.filter((entry) => !entry.hasSessionMeta || !entry.id || !entry.cwd || !entry.title || entry.invalidJsonLines || entry.metadataIdMismatch);
  console.log(`Files needing attention: ${warnings.length}`);
  if (!warnings.length) {
    console.log("No incomplete or contradictory session metadata was detected.");
    return;
  }

  console.log("");
  console.log("Files needing attention:");
  for (const entry of warnings) {
    const problems = [];
    if (!entry.hasSessionMeta) problems.push("no session_meta record found");
    if (!entry.id) problems.push("no session ID");
    if (!entry.cwd) problems.push("no stored cwd/project");
    if (!entry.title) problems.push("no title or first user message");
    if (entry.invalidJsonLines) problems.push(`${entry.invalidJsonLines} invalid JSON line(s)`);
    if (entry.metadataIdMismatch) problems.push(`filename ID differs from session_meta ID ${entry.metadataId || ""}`.trim());
    console.log(`- [${entry.storage}] ${path.basename(entry.file)}`);
    console.log(`  ${problems.join("; ")}`);
    console.log(`  ID used: ${entry.id || "(none)"}${entry.idSource ? ` (${entry.idSource})` : ""}`);
    console.log(`  Project: ${entry.cwd || "(unknown)"}`);
    console.log(`  File: ${entry.file}`);
  }
  console.log("");
  console.log("A file can still be listed and exported when its ID is recoverable from the filename, even if session_meta is missing.");
}

function writeLine(stream, text) { stream.write(`${text}\n`); }
const DERIVED_ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
function formatDerivedTimestamp(value) {
  if (!value) return "";
  const timestamp = String(value);
  return DERIVED_ISO_TIMESTAMP_PATTERN.test(timestamp) && Number.isFinite(Date.parse(timestamp)) ? timestamp : "invalid timestamp";
}
function formatDerivedTimestampSuffix(value) {
  const timestamp = formatDerivedTimestamp(value);
  return timestamp ? ` – ${timestamp}` : "";
}
function mdCell(value, linkLabel = false, heading = false) {
  const text = String(value ?? "").replaceAll("\r\n", " ").replaceAll("\r", " ").replaceAll("\n", " ");
  // Encode Markdown delimiters and GFM autolink punctuation as literal text.
  const delimiters = "&<>[]()!*/_~\\|`@:";
  const chars = Array.from(text);
  return chars.map((ch, index) => {
    const domainDot = !linkLabel && ch === "." && Boolean(chars[index + 1]?.trim());
    return delimiters.includes(ch) || domainDot || (heading && ch === "#") ? "&#" + ch.codePointAt(0) + ";" : ch;
  }).join("");
}
function markdownMetadata(value) {
  return mdCell(value, false, true);
}
function indexUrl(relPath) {
  return toPosixPath(relPath).split("/").map(segment => encodeURIComponent(segment).replaceAll("(", "%28").replaceAll(")", "%29")).join("/");
}
function mdLink(relPath) { const link = toPosixPath(relPath); return "[" + mdCell(path.posix.basename(link), true) + "](" + indexUrl(link) + ")"; }
function toPosixPath(value) { return String(value || "").split(path.sep).join("/"); }
function htmlEscape(value) { return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function htmlLink(relPath, label) { const link = toPosixPath(relPath); return link ? `<a href="${htmlEscape(indexUrl(link))}">${htmlEscape(label || path.posix.basename(link))}</a>` : ""; }
function renderHtmlAssetReferences(references) {
  if (!references.length) return "";
  let previewsRemaining = 2;
  function render(items, offset = 0) {
    const visible = [];
    const moreImages = [];
    for (const [index, reference] of items.entries()) {
      const target = htmlEscape(encodeURI(toPosixPath(reference.path)));
      const label = `Attachment ${offset + index + 1}`;
      if (!reference.renderable) {
        visible.push(`<a href="${target}">${label} (file)</a>`);
        continue;
      }
      const image = `<a href="${target}"><img src="${target}" alt="${label}" loading="lazy"></a>`;
      if (previewsRemaining > 0) {
        visible.push(image);
        previewsRemaining--;
      } else {
        moreImages.push(image);
      }
    }
    const previews = visible.length ? `<div class="assets">${visible.join("")}</div>` : "";
    if (!moreImages.length) return previews;
    const count = moreImages.length;
    return `${previews}<details class="more-images"><summary>+${count} more ${count === 1 ? "image" : "images"}</summary><div class="assets">${moreImages.join("")}</div></details>`;
  }
  const ordinary = references.filter(reference => reference.reading_disposition !== "ADDITIONAL_STORED_CONTEXT");
  const additional = references.filter(reference => reference.reading_disposition === "ADDITIONAL_STORED_CONTEXT");
  return `${ordinary.length ? render(ordinary) : ""}${additional.length ? `<details class="additional-context"><summary>Additional stored context</summary>${render(additional, ordinary.length)}</details>` : ""}`;
}
function renderHtmlIndex(rows, generatedAt, options = {}) {
  const reducedMetadata = Boolean(options.reducedMetadata);
  const assetStore = options.assetStore;
  const includeRawColumn = rows.some((row) => Boolean(row.raw_export_file));
  const includeMarkdownColumn = rows.some((row) => Boolean(row.markdown_file));
  const includeDocxColumn = rows.some((row) => Boolean(row.docx_file));
  const includePdfColumn = rows.some((row) => Boolean(row.pdf_file));
  const guardianSectionLabel = "Guardian reviews without readable content";
  const mainRows = [];
  const guardianRows = [];
  for (const row of rows) {
    const view = options.guardianViews.get(row);
    if (view?.hasContent === false) guardianRows.push(row);
    else mainRows.push(row);
  }
  function renderRow(row, groupLabel) {
    const startedAt = formatDerivedTimestamp(row.started_at);
    const updatedAt = formatDerivedTimestamp(row.updated_at);
    const modelSummary = formatModelHistory(row.model_history);
    const fields = reducedMetadata
      ? [row.project_name || row.project, row.storage, startedAt, row.session_id]
      : [row.project_name || row.project, row.title || row.session_id, row.storage, startedAt, updatedAt, modelSummary.value];
    if (options.guardianViews.has(row)) fields.push("Internal Guardian reviews");
    if (groupLabel) fields.push(groupLabel);
    const searchable = fields.join(" ").toLowerCase();
    const projectCell = `<td><span class="project-name">${htmlEscape(row.project_name || row.project)}</span></td>`;
    const storageCell = `<td><span class="storage-badge${!row.storage || row.storage === "active" ? " is-active" : ""}">${htmlEscape(row.storage || "active")}</span></td>`;
    const rawCell = includeRawColumn ? `<td class="file-link format-raw">${row.raw_export_file ? htmlLink(row.raw_export_file, path.posix.basename(toPosixPath(row.raw_export_file))) : ""}</td>` : "";
    const markdownCell = includeMarkdownColumn ? `<td class="file-link format-markdown">${row.markdown_file ? htmlLink(row.markdown_file, path.posix.basename(toPosixPath(row.markdown_file))) : ""}</td>` : "";
    const docxCell = includeDocxColumn ? `<td class="file-link format-word">${row.docx_file ? htmlLink(row.docx_file, path.posix.basename(toPosixPath(row.docx_file))) : ""}</td>` : "";
    const pdfCell = includePdfColumn ? `<td class="file-link format-pdf">${row.pdf_file ? htmlLink(row.pdf_file, path.posix.basename(toPosixPath(row.pdf_file))) : ""}</td>` : "";
    const assetsCell = `<td>${renderHtmlAssetReferences(assetStore?.readingReferencesForSession(row.session_id) || [])}</td>`;
    if (reducedMetadata) return `      <tr data-search="${htmlEscape(searchable)}">${projectCell}${storageCell}<td class="session-date">${htmlEscape(startedAt)}</td><td>${htmlEscape(row.session_id)}</td>${assetsCell}${docxCell}${pdfCell}${rawCell}</tr>`;
    return `      <tr data-search="${htmlEscape(searchable)}">${projectCell}<td class="session-title">${htmlEscape(row.title || row.session_id)}</td>${storageCell}<td class="session-date">${htmlEscape(startedAt)}</td><td class="session-model">${htmlEscape(modelSummary.value)}</td>${assetsCell}${markdownCell}${docxCell}${pdfCell}${rawCell}</tr>`;
  }
  const filterPlaceholder = reducedMetadata ? "Project, storage, date or session ID" : "Project, title, date, model, active or archived";
  const profileNote = reducedMetadata ? "\n  <p class=\"meta\">Source snapshots intentionally use a reduced index and do not inspect complete readable metadata.</p>" : "";
  const formatBadges = [
    includeMarkdownColumn && ["markdown", "Markdown"],
    includeDocxColumn && ["word", "Word"],
    includePdfColumn && ["pdf", "PDF"],
    includeRawColumn && ["raw", "Raw"],
  ].filter(Boolean).map(([format, label]) => `<span class="format-badge format-${format}">${label}</span>`).join("");
  const header = reducedMetadata
    ? `<th>Project</th><th>Storage</th><th>Started</th><th>Session ID</th><th>Assets</th>${includeDocxColumn ? "<th>DOCX</th>" : ""}${includePdfColumn ? "<th>PDF</th>" : ""}${includeRawColumn ? "<th>Raw</th>" : ""}`
    : `<th>Project</th><th>Title</th><th>Storage</th><th>Started</th><th>Model</th><th>Assets</th>${includeMarkdownColumn ? "<th>Markdown</th>" : ""}${includeDocxColumn ? "<th>DOCX</th>" : ""}${includePdfColumn ? "<th>PDF</th>" : ""}${includeRawColumn ? "<th>Raw</th>" : ""}`;
  function renderTable(group, groupLabel = "") {
    const columns = `<col class="col-project">${reducedMetadata ? "" : '<col class="col-title">'}<col class="col-storage"><col class="col-date">${reducedMetadata ? '<col class="col-session-id">' : '<col class="col-model">'}<col class="col-assets">${!reducedMetadata && includeMarkdownColumn ? '<col class="col-file">' : ""}${includeDocxColumn ? '<col class="col-file">' : ""}${includePdfColumn ? '<col class="col-file">' : ""}${includeRawColumn ? '<col class="col-file">' : ""}`;
    return `<div class="table-scroll" role="region" aria-label="${htmlEscape(groupLabel || "Main session list")}" tabindex="0"><table>
    <colgroup>${columns}</colgroup>
    <thead><tr>${header}</tr></thead>
    <tbody>
${group.map(row => renderRow(row, groupLabel)).join("\n")}
    </tbody>
  </table></div>`;
  }
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Codex Project Chat Export Index</title>
  <style>
    * { box-sizing: border-box; }
    :root { color-scheme: light; --ink: #202725; --muted: #726e65; --line: #e4ddd2; --accent: #8a590a; }
    body { font-family: system-ui, -apple-system, Segoe UI, sans-serif; margin: 0; padding: clamp(1.25rem, 3vw, 3rem); color: var(--ink); background: radial-gradient(ellipse at 2% 0%, #fff8df, transparent 35rem), linear-gradient(180deg, #f5f0ea, #fbfaf8 28rem); line-height: 1.5; }
    main { max-width: 1440px; margin: 0 auto; }
    .page-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 1.5rem; margin-bottom: 1.5rem; }
    .heading-group { display: flex; flex: 1 1 46rem; align-items: flex-start; gap: 1rem; min-width: 0; }
    .heading-copy { flex: 1; min-width: 0; }
    .brand-mark { display: grid; place-items: center; flex: 0 0 3.25rem; height: 3.25rem; border: 1px solid #ecd8a8; border-radius: 1rem; color: #b87900; background: linear-gradient(145deg, #fff, #fff9e8); box-shadow: 0 4px 14px #bd8b2114; }
    .brand-mark svg { width: 1.65rem; height: 1.65rem; }
    .eyebrow { margin: 0 0 0.4rem; color: var(--accent); font-size: 0.7rem; font-weight: 750; letter-spacing: 0.13em; text-transform: uppercase; }
    h1 { margin: 0 0 0.55rem; font-size: clamp(0.85rem, 3vw, 2.1rem); line-height: 1.17; letter-spacing: -0.035em; font-weight: 700; white-space: nowrap; }
    @supports (font-size: 1cqi) {
      .heading-copy { container-type: inline-size; }
      h1 { font-size: min(2.1rem, 5cqi); }
    }
    .meta { color: var(--muted); margin: 0; font-size: 0.8rem; overflow-wrap: anywhere; }
    .meta + .meta { margin-top: 0.4rem; }
    .format-list { flex: 0 0 auto; max-width: 100%; text-align: right; }
    .format-label { display: block; color: var(--muted); font-size: 0.7rem; margin-bottom: 0.5rem; }
    .format-badges { display: flex; gap: 0.35rem; flex-wrap: wrap; }
    .format-badge { border: 1px solid var(--format-border); border-radius: 0.4rem; padding: 0.25rem 0.55rem; background: var(--format-bg); color: var(--format-ink); font-size: 0.7rem; font-weight: 700; }
    .format-markdown { --format-ink: #8c5700; --format-bg: #fff6d8; --format-border: #efd17f; }
    .format-word { --format-ink: #006d8f; --format-bg: #e7faff; --format-border: #9fdce9; }
    .format-pdf { --format-ink: #b43d43; --format-bg: #fff0ef; --format-border: #efbdba; }
    .format-raw { --format-ink: #147252; --format-bg: #e8fbf2; --format-border: #a8dfc7; }
    .overview { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); margin: 0 0 1.35rem; border: 1px solid var(--line); border-radius: 0.9rem; background: #ffffffc9; }
    .overview > div { display: flex; flex-direction: column; padding: 1rem 1.4rem; }
    .overview > div + div { border-left: 1px solid var(--line); }
    .overview dt { color: var(--muted); font-size: 0.78rem; }
    .overview dd { order: -1; margin: 0 0 0.1rem; font-size: 1.7rem; line-height: 1.2; font-weight: 750; letter-spacing: -0.035em; font-variant-numeric: tabular-nums; }
    .overview > div:first-child dd { color: var(--accent); }
    .toolbar { position: sticky; top: 0.75rem; z-index: 2; display: flex; gap: 1rem 1.5rem; align-items: center; justify-content: space-between; margin-bottom: 1.4rem; padding: 1rem 1.15rem; border: 1px solid var(--line); border-radius: 0.9rem; background: #fff; box-shadow: 0 5px 20px #62553b09; }
    .search-field { flex: 1 1 28rem; max-width: 35rem; min-width: 0; }
    label { display: block; margin-bottom: 0.4rem; font-size: 0.77rem; font-weight: 700; }
    .input-shell { display: flex; align-items: center; gap: 0.6rem; padding-left: 0.8rem; border: 1px solid #d4c8b2; border-radius: 0.5rem; background: #fffdf8; }
    .input-shell svg { flex: 0 0 1rem; width: 1rem; height: 1rem; color: #938269; }
    .input-shell:focus-within { border-color: #b7831c; box-shadow: 0 0 0 3px #d9aa351f; }
    input { display: block; width: 100%; min-width: 0; padding: 0.65rem 0.75rem 0.65rem 0; border: 0; border-radius: 0.5rem; font: inherit; font-size: 0.85rem; background: transparent; color: var(--ink); }
    input::placeholder { color: #7b776f; }
    :focus-visible { outline: 2px solid #9a6a0a; outline-offset: 3px; }
    .count { flex: 1 1 20rem; max-width: 35rem; color: var(--muted); font-size: 0.78rem; text-align: right; }
    .section-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin: 0 0 0.65rem; }
    h2 { margin: 0; font-size: 0.9rem; font-weight: 700; }
    .section-heading p { margin: 0; color: var(--muted); font-size: 0.75rem; }
    .table-scroll { max-width: 100%; overflow-x: auto; border: 1px solid var(--line); border-radius: 0.85rem; background: #fff; box-shadow: 0 4px 18px #62553b05; }
    table { border-collapse: collapse; table-layout: fixed; width: 100%; min-width: 78rem; }
    .col-project { width: 8.5rem; }
    .col-storage { width: 5.75rem; }
    .col-date { width: 11.5rem; }
    .col-model { width: 8rem; }
    .col-assets { width: 9rem; }
    .col-file { width: 6.5rem; }
    th, td { border-bottom: 1px solid #eee9df; padding: 0.85rem 0.65rem; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
    th { background: #f8f5ef; color: #706653; font-weight: 700; font-size: 0.67rem; letter-spacing: 0.045em; text-transform: uppercase; }
    td { font-size: 0.85rem; }
    tbody tr:nth-child(even) { background: #fdfcf9; }
    tbody tr:hover { background: #fffaf0; }
    tbody tr:last-child td { border-bottom: 0; }
    .session-title { font-weight: 600; color: var(--ink); }
    .project-name { color: #72695c; font-size: 0.76rem; }
    .storage-badge { display: inline-block; padding: 0.25rem 0.5rem; border: 1px solid #ded9d1; border-radius: 0.35rem; background: #f6f4f0; color: #6f6b62; font-size: 0.7rem; white-space: nowrap; overflow-wrap: normal; }
    .storage-badge.is-active { color: #2b7154; background: #edf9f2; border-color: #cde8d9; }
    .session-date, .session-model { color: var(--muted); font-size: 0.76rem; }
    .session-date { font-variant-numeric: tabular-nums; }
    .file-link { font-size: 0.75rem; }
    .file-link a { display: inline-block; max-width: 100%; padding: 0.25rem 0.4rem; border: 1px solid var(--format-border); border-radius: 0.35rem; color: var(--format-ink); background: var(--format-bg); text-decoration: none; line-height: 1.4; }
    .file-link a:hover { color: var(--format-ink); background: var(--format-bg); border-color: var(--format-border); filter: brightness(0.97); }
    a { color: #006f8e; text-underline-offset: 0.2em; }
    a:hover { color: #005870; }
    .assets { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: flex-start; }
    .assets img { display: block; max-width: 3.5rem; max-height: 3.5rem; object-fit: contain; border: 1px solid var(--line); border-radius: 0.4rem; box-shadow: 0 2px 6px #62553b0a; }
    #guardian-reviews { margin-top: 1.5rem; }
    #guardian-reviews > summary { cursor: pointer; font-weight: 650; font-size: 0.85rem; padding: 1rem 1.1rem; border: 1px solid var(--line); border-radius: 0.75rem; background: #f4f1eb; color: #72644f; }
    #guardian-reviews > summary::marker { color: #a38a60; }
    .summary-count { display: inline-block; margin-left: 0.45rem; padding: 0.1rem 0.45rem; border: 1px solid #e1d8c8; border-radius: 0.35rem; background: #fff; font-size: 0.73rem; font-variant-numeric: tabular-nums; }
    #guardian-reviews[open] > summary { margin-bottom: 0.75rem; }
    .additional-context, .more-images { margin-top: 0.6rem; }
    .additional-context summary, .more-images summary { cursor: pointer; font-weight: 650; }
    .page-footer { margin-top: 1.5rem; color: var(--muted); font-size: 0.72rem; text-align: center; }
    @media (max-width: 40rem) {
      body { padding: 1.25rem 0.75rem; }
      .page-header { align-items: flex-start; flex-direction: column; gap: 0.85rem; }
      .brand-mark { flex-basis: 2.5rem; height: 2.5rem; border-radius: 0.7rem; }
      .heading-group { flex: none; width: 100%; gap: 0.7rem; }
      .format-list { text-align: left; padding-left: 3.2rem; }
      .format-label { display: none; }
      .overview > div { padding: 0.85rem 0.7rem; }
      .overview dd { font-size: 1.45rem; }
      .overview dt { font-size: 0.7rem; }
      .toolbar { position: static; flex-direction: column; align-items: stretch; gap: 0.7rem; padding: 0.85rem; }
      .search-field, .count { flex: auto; max-width: none; }
      .count { text-align: left; }
      .section-heading { align-items: flex-start; flex-direction: column; gap: 0.2rem; }
    }
    @media print {
      body { padding: 0; background: #fff; }
      .toolbar { position: static; box-shadow: none; }
      .table-scroll { overflow: visible; box-shadow: none; }
      table { min-width: 0; table-layout: auto; }
    }
  </style>
</head>
<body>
  <main>
  <header class="page-header">
    <div class="heading-group">
      <span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M5 4h14v11H9l-4 4V4Z"/><path d="M8 8h8M8 11h5"/></svg></span>
      <div class="heading-copy">
        <p class="eyebrow">Conversation archive</p>
        <h1>Codex Project Chat Export Index</h1>
        <p class="meta">Generated: ${htmlEscape(generatedAt)}</p>${profileNote}
      </div>
    </div>
    ${formatBadges ? `<div class="format-list"><span class="format-label">Available formats</span><div class="format-badges">${formatBadges}</div></div>` : ""}
  </header>
  <dl class="overview" aria-label="Export totals">
    <div><dt>Sessions exported</dt><dd>${rows.length}</dd></div>
    <div><dt>Main list</dt><dd>${mainRows.length}</dd></div>
    <div><dt>${guardianSectionLabel}</dt><dd>${guardianRows.length}</dd></div>
  </dl>
  <div class="toolbar">
    <div class="search-field">
      <label for="filter">Filter sessions</label>
      <div class="input-shell"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><input id="filter" type="search" placeholder="${filterPlaceholder}" autocomplete="off"></div>
    </div>
    <span class="count" id="count" role="status">Search covers ${rows.length} ${rows.length === 1 ? "session" : "sessions"}</span>
  </div>
  ${mainRows.length ? `<div class="section-heading"><h2>Session files</h2><p>Choose a format to open a conversation.</p></div>${renderTable(mainRows)}` : ""}
  ${guardianRows.length ? `<details id="guardian-reviews">
    <summary>${guardianSectionLabel} <span class="summary-count">${guardianRows.length}</span></summary>
    ${renderTable(guardianRows, guardianSectionLabel)}
  </details>` : ""}
  <footer class="page-footer">Codex Project Chat Exporter · Local conversation archive</footer>
  </main>
  <script>
    const input = document.getElementById("filter");
    const count = document.getElementById("count");
    const rows = Array.from(document.querySelectorAll("tbody tr"));
    const guardian = document.getElementById("guardian-reviews");
    const totalLabel = count.textContent;
    let searching = false;
    let previouslyOpen = false;
    function applyFilter() {
      const terms = input.value.toLowerCase().trim().split(/\\s+/).filter(Boolean);
      const active = terms.length > 0;
      if (guardian && active && !searching) previouslyOpen = guardian.open;
      let visible = 0;
      let internal = 0;
      for (const row of rows) {
        const haystack = row.dataset.search || "";
        const show = terms.every((term) => haystack.includes(term));
        row.hidden = !show;
        if (show) {
          visible += 1;
          if (guardian?.contains(row)) internal += 1;
        }
      }
      if (guardian) {
        guardian.hidden = active && !internal;
        if (active || searching) guardian.open = active ? internal > 0 : previouslyOpen;
      }
      searching = active;
      count.textContent = active
        ? visible + " of " + rows.length + (rows.length === 1 ? " session" : " sessions") + " · Main list (" + (visible - internal) + ") · ${guardianSectionLabel} (" + internal + ")"
        : totalLabel;
    }
    input.addEventListener("input", applyFilter);
  </script>
</body>
</html>
`;
}
function slug(value) { return String(value || "").normalize("NFKD").replace(/[^\w.\-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "unknown"; }
function stampForName(date) { const valid = Number.isNaN(date.getTime()) ? new Date() : date; const pad = (n) => String(n).padStart(2, "0"); return `${valid.getFullYear()}${pad(valid.getMonth() + 1)}${pad(valid.getDate())}-${pad(valid.getHours())}${pad(valid.getMinutes())}${pad(valid.getSeconds())}`; }
export {
  ARCHIVE_FORMAT_VERSION,
  INCOMPLETE_MARKER_NAME,
  EXPORT_PROFILE,
  EXPORT_PROFILES,
  ExportError,
  REDACTION_PATTERNS,
  SESSION_KIND,
  USER_RECORD_KIND,
  classifyRuntimeContextTypes,
  classifySessionKind,
  beginExportGeneration,
  completeExportGeneration,
  copyStableRawSnapshot,
  createProgressReporter,
  createSessionEventClassifier,
  deriveTitle,
  deriveUserDisplayTitle,
  exportArchive,
  extractCwdFromText,
  extractSessionIdFromFilename,
  formatErrorWithHints,
  isPathInside,
  markdownFence,
  matchesProject,
  parseArgs,
  portableBasename,
  redactSecrets,
  readSessionIndex,
  readSessionMeta,
  readSessionDiscoveryMeta,
  partitionRolloutSources,
  preflightRetryBase,
  summarizeRecordedSources,
  readSessionRoutingMeta,
  readTopLevelJsonEventType,
  recordedPathIdentity,
  sameRecordedPathIdentity,
  inspectUnprefixedEmbeddedImage,
  classifyAttachmentReference,
  resolveDocumentFormats,
  resolveExportProfile,
  resolveDisplayTitle,
  sha256File,
  slug,
  validateIndexedTitle,
  validatedSourceRelativePath,
};
