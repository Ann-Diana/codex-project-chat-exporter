// Read-only access to local Claude Code session transcripts.
//
// Claude Code stores one JSONL transcript per session under
// <claude home>/projects/<encoded working directory>/<session id>.jsonl.
// The entry format is internal to Claude Code and changes between versions,
// so every mapping below is limited to fields observed in recorded
// transcripts. Anything not mapped is counted and reported, never dropped
// silently. The Raw JSONL snapshot remains the canonical archive source.
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { throwIfExportAborted } from "./export-abort.mjs";
import { ExportError } from "./export-error.mjs";
import { inspectSeparatedPath, reliableFileIdentity, sameCanonicalPath } from "./path-safety.mjs";
import { createRolloutReadStream } from "./rollout-source.mjs";
import { redactSecrets } from "./secret-redaction.mjs";
import { recordedPathIdentity } from "./recorded-path-identity.mjs";
import { createSessionReaderSummary, isAttachmentDescriptor, streamSessionRecords } from "./session-record-reader.mjs";

export const CLAUDE_CODE_SOURCE = "claude-code";
export const CLAUDE_CODE_STORAGE = "claude-code-local";

const SESSION_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TITLE_LENGTH = 96;
const TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
// Text wrappers Claude Code adds around automatic, non-user content.
const RUNTIME_CONTEXT_TAGS = Object.freeze([
  "system-reminder",
  "task-notification",
  "local-command-stdout",
  "local-command-stderr",
  "local-command-caveat",
]);

// How a runtime-context entry was identified.
export const CONTEXT_PROVENANCE = Object.freeze({
  TAG_ONLY: "TAG_ONLY",
});
export const TAGGED_CONTEXT_LABEL = "Probable runtime context (identified by tag only)";

export const CLAUDE_READING_ROLE = Object.freeze({
  USER: "USER",
  ASSISTANT: "ASSISTANT",
  SUBAGENT: "SUBAGENT",
  RUNTIME_CONTEXT: "RUNTIME_CONTEXT",
  TOOL: "TOOL",
});

export function resolveClaudeHome(value, env = process.env) {
  const configured = value || env.CLAUDE_CONFIG_DIR;
  const candidate = configured || os.homedir();
  assertLocalHomeTarget(candidate);
  return configured ? path.resolve(candidate) : path.resolve(candidate, ".claude");
}

function unsafeHome() {
  return new ExportError("UNSAFE_EXPORT_PATH", "Claude Code home must resolve to a verifiable local directory. Check the home setting and its parent folders.");
}

function assertLocalHomeTarget(value) {
  const windows = value.replaceAll("/", "\\").toLowerCase();
  if (windows.startsWith("\\\\") || windows.startsWith("\\??\\") || windows.startsWith("\\device\\") || windows.startsWith("\\global??\\")) throw unsafeHome();
  if (process.platform !== "win32") return;
  const root = path.parse(value).root;
  const parts = windows.slice(root.length).split("\\");
  for (const part of parts) {
    const device = part.split(".")[0].trimEnd();
    if (part.includes(":") || ["con", "aux", "prn", "nul", "conin$", "conout$"].includes(device)
      || (device.length === 4 && ["com", "lpt"].includes(device.slice(0, 3)) && "123456789¹²³".includes(device[3]))) throw unsafeHome();
  }
}

// Inspect link text before following it, including links inside another link's
// target. Use the resulting directory for all subsequent discovery and reads.
async function verifiedClaudeHome(home, abortSignal) {
  let hops = 0;
  async function walk(value, parent) {
    assertLocalHomeTarget(value);
    const native = process.platform === "win32" ? value.replaceAll("/", "\\") : value;
    const root = path.parse(native).root;
    if (root && !path.isAbsolute(native)) throw unsafeHome();
    let current = parent;
    if (root) {
      const expected = path.resolve(parent, root);
      current = await fsp.realpath(expected);
      assertLocalHomeTarget(current);
      if (!sameCanonicalPath(current, expected)) throw unsafeHome();
    }
    for (const part of native.slice(root.length).split(path.sep)) {
      throwIfExportAborted(abortSignal);
      if (!part || part === ".") continue;
      if (part === "..") {
        current = path.dirname(current);
        continue;
      }
      const child = path.join(current, part);
      const stat = await fsp.lstat(child);
      if (stat.isSymbolicLink()) {
        if (++hops > 40) throw unsafeHome();
        current = await walk(await fsp.readlink(child), current);
      } else {
        if (!stat.isDirectory()) throw new ExportError("NO_SESSIONS", "No Claude Code projects folder found under: " + home);
        const canonical = await fsp.realpath(child);
        assertLocalHomeTarget(canonical);
        if (!sameCanonicalPath(canonical, child)) throw unsafeHome();
        current = canonical;
      }
    }
    return current;
  }
  try {
    assertLocalHomeTarget(home);
    const absolute = path.resolve(home);
    return await walk(absolute, path.parse(absolute).root);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw new ExportError("NO_SESSIONS", "No Claude Code projects folder found under: " + home);
    throw error;
  }
}

// Upper bounds for what discovery keeps while it lists the projects folder.
// Every kept entry counts once against both limits: a project folder or
// project-level link, a transcript-like file (session or skipped source), a
// possible companion folder (named like a session ID) and a companion path
// that is not inspected. It costs DISCOVERY_BYTES_PER_ENTRY
// plus the UTF-8 length of its path. Other entries are listed one at a time
// and not kept; companion files are only counted. Beyond either limit the
// listing stops at once with DISCOVERY_LIMIT; nothing is shortened.
export const DISCOVERY_LIMITS = Object.freeze({
  maxEntries: 262144,
  maxBytes: 64 * 1024 * 1024,
});
export const DISCOVERY_BYTES_PER_ENTRY = 256;

export function resolveDiscoveryLimits(value = {}) {
  if (value === null || typeof value !== "object") throw new RangeError("Invalid discovery limits");
  const limits = { ...DISCOVERY_LIMITS };
  for (const key of Object.keys(DISCOVERY_LIMITS)) {
    if (value[key] === undefined) continue;
    if (!Number.isSafeInteger(value[key]) || value[key] < 1 || value[key] > DISCOVERY_LIMITS[key]) throw new RangeError(`Invalid discovery limit: ${key}`);
    limits[key] = value[key];
  }
  return limits;
}

export function discoveryEntryBytes(entryPath) {
  return DISCOVERY_BYTES_PER_ENTRY + Buffer.byteLength(entryPath, "utf8");
}

function createDiscoveryBudget(limits) {
  let entries = 0;
  let bytes = 0;
  return (entryPath) => {
    const cost = discoveryEntryBytes(entryPath);
    if (entries + 1 > limits.maxEntries || bytes + cost > limits.maxBytes) {
      throw new ExportError("DISCOVERY_LIMIT", `The Claude Code projects folder holds more relevant entries than one listing keeps (${limits.maxEntries} entries or ${limits.maxBytes} bytes of paths). Nothing was exported or shortened.`);
    }
    entries += 1;
    bytes += cost;
  };
}

// Lists main session transcripts. Other files are reported, not exported:
// set-aside transcripts (*.orphaned-*.jsonl, *.jsonl.superseded-*), links and
// anything that is not a regular file named <uuid>.jsonl. Folders are read
// one entry at a time and every kept entry is charged before it is kept, so
// a large folder is never collected first. The kept entries of one folder are
// then sorted, which keeps the order deterministic.
export async function discoverClaudeCodeSessions(claudeHome, { abortSignal, limits } = {}) {
  const charge = createDiscoveryBudget(resolveDiscoveryLimits(limits));
  const localHome = await verifiedClaudeHome(claudeHome, abortSignal);
  const projectsRoot = path.join(localHome, "projects");
  const root = await inspectProjectsRoot(projectsRoot);
  const projectDirs = [];
  for await (const entry of await fsp.opendir(projectsRoot)) {
    throwIfExportAborted(abortSignal);
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    charge(path.join(projectsRoot, entry.name));
    projectDirs.push({ name: entry.name, directory: entry.isDirectory() });
  }
  const after = await inspectProjectsRoot(projectsRoot);
  if (after.identity !== root.identity) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "The Claude Code projects folder changed while it was listed");
  const canonicalRoot = root.canonicalPath;
  const sessions = [];
  const skipped = [];
  for (const projectDir of projectDirs.sort((left, right) => compareText(left.name, right.name))) {
    throwIfExportAborted(abortSignal);
    if (!projectDir.directory) {
      skipped.push({ path: path.join(projectsRoot, projectDir.name), reason: "LINK" });
      continue;
    }
    const projectPath = path.join(projectsRoot, projectDir.name);
    const candidates = [];
    const companionNames = new Set();
    for await (const entry of await fsp.opendir(projectPath)) {
      throwIfExportAborted(abortSignal);
      const file = path.join(projectPath, entry.name);
      if (SESSION_ID_PATTERN.test(entry.name)) {
        // A possible companion folder (<session id>), kept by name only.
        charge(file);
        companionNames.add(entry.name);
        continue;
      }
      if (!entry.name.toLowerCase().includes(".jsonl")) continue;
      charge(file);
      candidates.push({ name: entry.name, file, regular: entry.isFile(), link: entry.isSymbolicLink() });
    }
    for (const entry of candidates.sort((left, right) => compareText(left.name, right.name))) {
      throwIfExportAborted(abortSignal);
      const { file } = entry;
      if (!SESSION_FILE_PATTERN.test(entry.name)) {
        skipped.push({ path: file, reason: "NOT_A_MAIN_SESSION_TRANSCRIPT" });
        continue;
      }
      if (!entry.regular) {
        skipped.push({ path: file, reason: entry.link ? "LINK" : "NOT_A_REGULAR_FILE" });
        continue;
      }
      const sessionFileId = entry.name.slice(0, -".jsonl".length);
      const companions = companionNames.has(sessionFileId)
        ? await inspectCompanions(canonicalRoot, projectDir.name, sessionFileId, { abortSignal, charge })
        : { subagentTranscripts: 0, spilledToolResults: 0, notInspected: [] };
      sessions.push({
        file,
        fileSessionId: sessionFileId,
        projectStorageDir: projectDir.name,
        projectsRoot,
        subagentTranscripts: companions.subagentTranscripts,
        spilledToolResults: companions.spilledToolResults,
        companionPathsNotInspected: companions.notInspected,
      });
    }
  }
  return { projectsRoot, sessions, skipped };
}

// Binds the projects folder to the Claude Code home before anything in it is
// listed, for --list, --list --json and every export. A projects folder that
// is a symbolic link or junction, or that resolves anywhere but to its own
// place inside the resolved home (an alias), is refused and not followed;
// the home itself may be reached through a link. The checks use the shared
// path inspection of the export's source protection. Changes made by another
// process between the check and the listing remain outside the documented
// protection boundary; the identity is checked again after the listing.
async function inspectProjectsRoot(projectsRoot) {
  let lstat;
  try {
    lstat = await fsp.lstat(projectsRoot);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw new ExportError("NO_SESSIONS", `No Claude Code projects folder found at: ${projectsRoot}`);
    throw error;
  }
  if (lstat.isSymbolicLink()) throw new ExportError("UNSAFE_EXPORT_PATH", `The Claude Code projects folder is a symbolic link or junction and is not followed: ${projectsRoot}`);
  const inspected = await inspectSeparatedPath(projectsRoot, { requireDirectory: true, requireReliableIdentity: true });
  if (!sameCanonicalPath(inspected.canonicalPath, projectsRoot)) throw new ExportError("UNSAFE_EXPORT_PATH", `The Claude Code projects folder resolves through an alias and is not followed: ${projectsRoot}`);
  return inspected;
}

// Counts the files in a session's companion folders (<session>/subagents and
// <session>/tool-results) without following links. Each folder must be a real
// directory at its own place inside the projects folder: a link, junction or
// alias is not listed, its count is null, and the folder is reported by its
// path inside the projects folder, never by its target. A folder whose
// identity changes while it is listed is reported the same way. Changes made
// by another process between the checks and the listing remain outside the
// documented protection boundary.
async function inspectCompanions(canonicalRoot, projectDirName, sessionFileId, { abortSignal, charge }) {
  const result = { subagentTranscripts: 0, spilledToolResults: 0, notInspected: [] };
  const relative = (...parts) => [projectDirName, sessionFileId, ...parts].join("/");
  const notInspected = (entry) => { charge(entry.path); result.notInspected.push(entry); };
  const root = await inspectCompanionDirectory(path.join(canonicalRoot, projectDirName, sessionFileId));
  if (root.status === "MISSING" || root.status === "NOT_A_DIRECTORY") return result;
  if (root.status !== "DIRECTORY") {
    result.subagentTranscripts = null;
    result.spilledToolResults = null;
    notInspected({ path: relative(), reason: root.status });
    return result;
  }
  for (const [folder, key, filter] of [["subagents", "subagentTranscripts", (name) => name.endsWith(".jsonl")], ["tool-results", "spilledToolResults", () => true]]) {
    const counted = await countCompanionFiles(path.join(canonicalRoot, projectDirName, sessionFileId, folder), filter, abortSignal);
    result[key] = counted.count;
    if (counted.count === null) notInspected({ path: relative(folder), reason: counted.status });
  }
  if (!(await sameDirectoryIdentity(root, path.join(canonicalRoot, projectDirName, sessionFileId)))) {
    result.subagentTranscripts = null;
    result.spilledToolResults = null;
    result.notInspected = [];
    notInspected({ path: relative(), reason: "CHANGED_WHILE_INSPECTED" });
  }
  return result;
}

// Counts the matching files one entry at a time; no entry is kept.
async function countCompanionFiles(directory, filter, abortSignal) {
  const inspected = await inspectCompanionDirectory(directory);
  if (inspected.status === "MISSING" || inspected.status === "NOT_A_DIRECTORY") return { count: 0 };
  if (inspected.status !== "DIRECTORY") return { count: null, status: inspected.status };
  let listing;
  try {
    listing = await fsp.opendir(directory);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { count: null, status: "CHANGED_WHILE_INSPECTED" };
    throw error;
  }
  let count = 0;
  for await (const entry of listing) {
    throwIfExportAborted(abortSignal);
    if (entry.isFile() && filter(entry.name)) count += 1;
  }
  if (!(await sameDirectoryIdentity(inspected, directory))) return { count: null, status: "CHANGED_WHILE_INSPECTED" };
  return { count };
}

// Classifies a companion path by lstat and realpath. Only a directory that is
// no link and resolves to its own path inside the canonical projects folder
// is inspected further.
async function inspectCompanionDirectory(directory) {
  let lstat;
  try {
    lstat = await fsp.lstat(directory, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { status: "MISSING" };
    throw error;
  }
  if (lstat.isSymbolicLink()) return { status: "LINK" };
  if (!lstat.isDirectory()) return { status: "NOT_A_DIRECTORY" };
  let canonical;
  try {
    canonical = await fsp.realpath(directory);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "CHANGED_WHILE_INSPECTED" };
    throw error;
  }
  if (!sameCanonicalPath(canonical, directory)) return { status: "ALIAS" };
  return { status: "DIRECTORY", identity: directoryIdentity(lstat) };
}

async function sameDirectoryIdentity(before, directory) {
  const after = await inspectCompanionDirectory(directory);
  return after.status === "DIRECTORY" && Boolean(before.identity) && after.identity === before.identity;
}

function directoryIdentity(stat) {
  return stat.ino > 0n ? `${stat.dev}:${stat.ino}` : "";
}

// Budget for the distinct metadata values one session may contribute to the
// inventory (session IDs, working directories, Claude Code versions and
// models). Recorded sessions carry one or two of each; the limits leave a wide
// margin while keeping the inventory of many sessions bounded. Every distinct
// value counts once, with its UTF-8 length; repeated values cost nothing.
export const SESSION_METADATA_LIMITS = Object.freeze({
  maxDistinctValues: 1024,
  maxBytes: 256 * 1024,
});

export function resolveMetadataLimits(value = {}) {
  const limits = { ...SESSION_METADATA_LIMITS };
  for (const key of Object.keys(SESSION_METADATA_LIMITS)) {
    if (value[key] === undefined) continue;
    if (!Number.isSafeInteger(value[key]) || value[key] < 1 || value[key] > SESSION_METADATA_LIMITS[key]) throw new RangeError(`Invalid session metadata limit: ${key}`);
    limits[key] = value[key];
  }
  return Object.freeze(limits);
}

// Collects distinct values of one kind within a session's shared budget.
class BudgetedValues {
  #budget;
  #values = new Set();

  constructor(budget) {
    this.#budget = budget;
  }

  add(value) {
    if (this.#values.has(value)) return;
    this.#budget.charge(value);
    this.#values.add(value);
  }

  toArray() {
    return [...this.#values];
  }
}

function createMetadataBudget(limits, file) {
  const budget = {
    values: 0,
    bytes: 0,
    charge(value) {
      budget.values += 1;
      budget.bytes += Buffer.byteLength(value, "utf8");
      if (budget.values > limits.maxDistinctValues || budget.bytes > limits.maxBytes) {
        throw new ExportError("SESSION_METADATA_LIMIT", `A Claude Code session records more distinct metadata values than supported (more than ${limits.maxDistinctValues} values or ${limits.maxBytes} bytes): ${path.basename(file)}. The export was stopped; the source is unchanged.`);
      }
    },
  };
  return budget;
}

// How much of a transcript the project routing reads at most to find the first
// recorded working directory. Claude Code records it on the first prompt, so
// the limit leaves room for a first prompt with a large embedded image.
export const ROUTE_READ_LIMIT_BYTES = 16 * 1024 * 1024;

// Reads a transcript only until its first recorded working directory, which
// decides the project of the session, and never more than maxReadBytes (plus
// one read chunk). The picker may retain bounded title hints from these same
// records. The file is not hashed; the full
// pass for a selected session repeats this decision. A transcript that
// records no working directory within that budget is returned with
// routeUnresolved: true; one that records none at all has routeUnresolved:
// false and an empty cwd.
export async function readClaudeCodeSessionRoute(discovered, { abortSignal, limits, maxReadBytes = ROUTE_READ_LIMIT_BYTES, pickerTitles = false } = {}) {
  if (!Number.isSafeInteger(maxReadBytes) || maxReadBytes < 1 || maxReadBytes > ROUTE_READ_LIMIT_BYTES) throw new RangeError("Invalid route read limit");
  const budget = createMetadataBudget(resolveMetadataLimits(limits), discovered.file);
  const title = {};
  let input;
  let closed;
  // Only the picker needs the unused physical byte allowance. Count read-ahead
  // after closing the very same stream used by the regular routing reader.
  const io = pickerTitles ? { createReadStream(file, options) {
    input = createRolloutReadStream(file, { ...options, signal: abortSignal });
    closed = new Promise(resolve => input.once("close", resolve));
    return input;
  } } : undefined;
  let cwd = "";
  let routeUnresolved = false;
  try {
    for await (const { item } of streamSessionRecords(discovered.file, { abortSignal, maxSourceBytes: maxReadBytes, io })) {
      throwIfExportAborted(abortSignal);
      if (!isPlainObject(item)) continue;
      if (pickerTitles) observeSessionTitle(title, item, true);
      if (typeof item.cwd === "string" && item.cwd) {
        budget.charge(item.cwd);
        cwd = item.cwd;
        break;
      }
    }
  } catch (error) {
    if (error?.code !== "SESSION_READ_LIMIT") throw error;
    routeUnresolved = true;
  } finally {
    if (closed) await closed;
  }
  const route = { ...discovered, cwd, routeUnresolved };
  if (pickerTitles && cwd) {
    route.pickerTitle = title;
    route.titleBytesLeft = Math.max(0, maxReadBytes - input.bytesRead);
  }
  return route;
}

export function transcriptVersion(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
}

// A rename is often appended to a long transcript. Inspect complete JSONL
// records at the start and end only, using the remaining routing allowance.
// Offsets in the omitted middle and partial lines never supply metadata.
export async function readClaudePickerTitle(route, canonicalProjects, abortSignal) {
  const title = { ...route.pickerTitle };
  const allowance = Math.min(128 * 1024, route.titleBytesLeft);
  if (allowance > 0) {
    const file = path.join(canonicalProjects, route.projectStorageDir, path.basename(route.file));
    const inspected = await inspectSeparatedPath(file, { rejectAliases: true, requireRegularFile: true, requireReliableIdentity: true });
    const handle = await fsp.open(inspected.canonicalPath, "r");
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || reliableFileIdentity(stat) !== inspected.identity || transcriptVersion(stat).join(":") !== route.pickerVersion || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A Claude Code transcript changed before its title could be read.");
      }
      const size = Number(stat.size);
      const head = size <= allowance ? size : Math.floor(allowance / 2);
      await readTitleWindow(handle, 0, head, size, title, abortSignal);
      if (head < size) {
        const tail = allowance - head;
        await readTitleWindow(handle, size - tail, tail, size, title, abortSignal);
      }
    } finally {
      await handle.close();
    }
  }
  return title.customTitle || title.aiTitle || title.firstPrompt || "";
}

async function readTitleWindow(handle, start, length, size, title, abortSignal) {
  const bytes = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    throwIfExportAborted(abortSignal);
    const { bytesRead } = await handle.read(bytes, read, length - read, start + read);
    if (!bytesRead) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", "A Claude Code transcript changed while reading its title.");
    read += bytesRead;
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let passedRoute = false;
  let offset = start === 0 ? 0 : bytes.indexOf(10) + 1;
  if (start > 0 && !offset) return;
  while (offset < length) {
    const newline = bytes.indexOf(10, offset);
    if (newline < 0 && start + length !== size) break;
    const end = newline < 0 ? length : newline;
    let item;
    const line = bytes.subarray(offset, end);
    offset = end + 1;
    try { item = JSON.parse(decoder.decode(line)); } catch { continue; }
    if (!isPlainObject(item)) continue;
    if (start === 0 && !passedRoute) {
      // The routing pass already observed these records, including the first cwd.
      passedRoute = typeof item.cwd === "string" && Boolean(item.cwd);
      continue;
    }
    if (start === 0 || item.type === "custom-title" || item.type === "ai-title") observeSessionTitle(title, item, true);
  }
}

// One streaming pass that collects routing metadata and the source hash.
export async function readClaudeCodeSessionMeta(discovered, { abortSignal, limits } = {}) {
  const summary = createSessionReaderSummary();
  const budget = createMetadataBudget(resolveMetadataLimits(limits), discovered.file);
  const sessionIds = new BudgetedValues(budget);
  const cwds = new BudgetedValues(budget);
  const versions = new BudgetedValues(budget);
  const models = new BudgetedValues(budget);
  const meta = {
    ...discovered,
    source: CLAUDE_CODE_SOURCE,
    storage: CLAUDE_CODE_STORAGE,
    id: "",
    cwd: "",
    timestamp: "",
    latestTimestamp: "",
    customTitle: "",
    firstPrompt: "",
    taggedPrompt: "",
  };
  for await (const { item } of streamSessionRecords(discovered.file, { calculateSha256: true, summary, abortSignal })) {
    throwIfExportAborted(abortSignal);
    if (!isPlainObject(item)) continue;
    const type = typeof item.type === "string" ? item.type : "";
    if (typeof item.sessionId === "string" && item.sessionId) sessionIds.add(item.sessionId);
    if (typeof item.cwd === "string" && item.cwd) {
      if (!meta.cwd) meta.cwd = item.cwd;
      cwds.add(item.cwd);
    }
    if (type === "relocated" && typeof item.relocatedCwd === "string" && item.relocatedCwd) cwds.add(item.relocatedCwd);
    if (typeof item.version === "string" && item.version) versions.add(item.version);
    if (isCanonicalTimestamp(item.timestamp)) {
      // Offsets and fractional digits vary, so compare instants, not strings.
      if (!meta.timestamp || compareTimestamps(item.timestamp, meta.timestamp) < 0) meta.timestamp = item.timestamp;
      if (!meta.latestTimestamp || compareTimestamps(item.timestamp, meta.latestTimestamp) > 0) meta.latestTimestamp = item.timestamp;
    }
    observeSessionTitle(meta, item);
    if (type === "assistant" && isPlainObject(item.message) && typeof item.message.model === "string" && item.message.model && !item.message.model.startsWith("<")) models.add(item.message.model);
  }
  if (!summary.stable) throw new ExportError("SOURCE_CHANGED_DURING_EXPORT", `A Claude Code session changed while it was inventoried: ${path.basename(discovered.file)}`);
  const ids = sessionIds.toArray();
  meta.id = ids.includes(discovered.fileSessionId) || !ids.length ? discovered.fileSessionId : ids[0];
  meta.sessionIdMismatch = ids.some((id) => id !== discovered.fileSessionId);
  meta.sessionIds = ids;
  meta.cwds = cwds.toArray();
  meta.versions = versions.toArray();
  meta.models = models.toArray();
  meta.metadataBytes = budget.bytes;
  // A prompt that only consists of runtime-context tags is used as a title
  // when nothing else is available: its origin is not recorded.
  meta.title = meta.customTitle || meta.firstPrompt || meta.taggedPrompt || `Claude Code session ${meta.id}`;
  delete meta.taggedPrompt;
  meta.fileSha256 = summary.fileSha256;
  meta.fileSize = summary.afterSizeBytes;
  return meta;
}

function observeSessionTitle(title, item, forPicker = false) {
  const display = text => deriveTitle(forPicker ? redactSecrets(text) : text);
  if (item.type === "custom-title" && typeof item.customTitle === "string" && item.customTitle.trim()) {
    title.customTitle = display(item.customTitle);
  }
  if (forPicker && item.type === "ai-title" && typeof item.aiTitle === "string" && item.aiTitle.trim()) {
    title.aiTitle = display(item.aiTitle);
  }
  if (!title.firstPrompt && item.type === "user" && !item.isMeta && !item.isSidechain && !item.isCompactSummary) {
    const prompt = userPromptText(item.message);
    if (prompt.text) title.firstPrompt = display(prompt.text);
    else if (!forPicker && !title.taggedPrompt && prompt.tagged) title.taggedPrompt = display(prompt.tagged);
  }
}

function userPromptText(message) {
  const result = { text: "", tagged: "" };
  if (!isPlainObject(message)) return result;
  const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content : [];
  for (const part of parts) {
    if (!isPlainObject(part) || part.type !== "text" || typeof part.text !== "string") continue;
    const { contexts, userText } = splitRuntimeContext(part.text);
    if (userText.trim()) return { ...result, text: userText.trim() };
    if (!result.tagged && contexts.length) result.tagged = contexts.map((context) => context.text).join(" ");
  }
  return result;
}

// Compares two canonical timestamps as instants. Date.parse keeps only
// milliseconds, so whole seconds (with the offset applied) and the fractional
// digits are compared separately and exactly, up to nanoseconds.
export function compareTimestamps(left, right) {
  const a = timestampInstant(left);
  const b = timestampInstant(right);
  if (a.seconds !== b.seconds) return a.seconds < b.seconds ? -1 : 1;
  return a.fraction < b.fraction ? -1 : a.fraction > b.fraction ? 1 : 0;
}

function timestampInstant(value) {
  const match = typeof value === "string" ? TIMESTAMP_PATTERN.exec(value) : null;
  const seconds = match ? Date.parse(`${match[1]}${match[3]}`) : NaN;
  if (!Number.isFinite(seconds)) throw new RangeError("Not a canonical timestamp");
  return { seconds, fraction: (match[2] || "").padEnd(9, "0") };
}

// Identity of a recorded working directory for project selection and
// grouping. It is lexical and the same on every operating system that runs
// the export: a path starting with "/" is a POSIX path and keeps its case and
// backslashes; any other absolute path uses the Windows rules (case,
// separators, trailing separators, \\?\ prefixes). The two namespaces never
// match each other, and the filesystem is never consulted.
export function claudeProjectIdentity(cwd) {
  if (typeof cwd !== "string" || !cwd) return "";
  const platform = cwd.startsWith("/") ? "posix" : "win32";
  const identity = recordedPathIdentity(cwd, platform);
  return identity ? `${platform}\0${identity}` : "";
}

function deriveTitle(text) {
  const compact = String(text || "").replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_TITLE_LENGTH) return compact;
  return `${compact.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}

// Splits leading wrappers in the form Claude Code uses for automatic context
// (for example <system-reminder>…</system-reminder>) from the rest of a text
// part. The tag form is the only evidence: a person can type the same text.
export function splitRuntimeContext(text) {
  const contexts = [];
  let rest = String(text ?? "");
  for (;;) {
    const trimmed = rest.replace(/^\s+/, "");
    const match = trimmed.match(/^<([a-z][a-z-]*)>/);
    if (!match || !RUNTIME_CONTEXT_TAGS.includes(match[1])) break;
    const close = `</${match[1]}>`;
    const end = trimmed.indexOf(close);
    if (end < 0) break;
    contexts.push({ tag: match[1], text: trimmed.slice(0, end + close.length) });
    rest = trimmed.slice(end + close.length);
  }
  return { contexts, userText: contexts.length ? rest.replace(/^\s+/, "") : rest };
}

// Projects one transcript record to reading entries. Returns the entries and
// the reasons for everything in the record that the reading view omits.
export function projectClaudeCodeRecord(item, { includeTools = false } = {}) {
  const entries = [];
  const omitted = [];
  if (!isPlainObject(item)) return { entries, omitted: ["invalid-record"] };
  const type = typeof item.type === "string" ? item.type : "";
  const timestamp = isCanonicalTimestamp(item.timestamp) ? item.timestamp : "";
  const base = { timestamp, uuid: typeof item.uuid === "string" ? item.uuid : "" };

  if (type === "user") {
    const sidechain = item.isSidechain === true;
    const message = isPlainObject(item.message) ? item.message : {};
    const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content : null;
    if (!parts) return { entries, omitted: ["user:unreadable-content"] };
    const fixedRole = item.isCompactSummary === true
      ? { role: CLAUDE_READING_ROLE.RUNTIME_CONTEXT, label: "Compaction summary" }
      : item.isMeta === true
        ? { role: CLAUDE_READING_ROLE.RUNTIME_CONTEXT, label: "Automatic runtime context" }
        : sidechain ? { role: CLAUDE_READING_ROLE.SUBAGENT, label: "Subagent input" } : null;
    let userText = [];
    let userAttachments = [];
    const flushUser = () => {
      if (!userText.length && !userAttachments.length) return;
      entries.push({ ...base, ...(fixedRole || { role: CLAUDE_READING_ROLE.USER, label: "User" }), text: userText.join("\n\n"), attachments: userAttachments });
      userText = [];
      userAttachments = [];
    };
    for (const part of parts) {
      if (!isPlainObject(part)) { omitted.push("user:unknown-part"); continue; }
      if (part.type === "text" && typeof part.text === "string") {
        if (fixedRole) { userText.push(part.text); continue; }
        const { contexts, userText: text } = splitRuntimeContext(part.text);
        if (contexts.length) flushUser();
        // Only isMeta and isCompactSummary prove automatic origin. A leading
        // tag is a heuristic and is labelled as one.
        for (const context of contexts) entries.push({ ...base, role: CLAUDE_READING_ROLE.RUNTIME_CONTEXT, label: `${TAGGED_CONTEXT_LABEL} – ${context.tag}`, provenance: CONTEXT_PROVENANCE.TAG_ONLY, text: context.text, attachments: [] });
        if (text.trim()) userText.push(text);
      } else if (part.type === "image") {
        const descriptor = embeddedDescriptor(part);
        if (descriptor) userAttachments.push(descriptor);
        else omitted.push("user:image-without-embedded-data");
      } else if (part.type === "tool_result") {
        flushUser();
        if (!includeTools) { omitted.push("tool-result"); continue; }
        entries.push({ ...base, ...toolResultEntry(part, sidechain) });
      } else {
        omitted.push(`user:part:${safeKey(part.type)}`);
      }
    }
    flushUser();
    return { entries, omitted };
  }

  if (type === "assistant") {
    const sidechain = item.isSidechain === true;
    const message = isPlainObject(item.message) ? item.message : {};
    const parts = Array.isArray(message.content) ? message.content : typeof message.content === "string" ? [{ type: "text", text: message.content }] : null;
    if (!parts) return { entries, omitted: ["assistant:unreadable-content"] };
    const messageId = typeof message.id === "string" ? message.id : "";
    const agentId = typeof item.agentId === "string" ? item.agentId : "";
    for (const part of parts) {
      if (!isPlainObject(part)) { omitted.push("assistant:unknown-part"); continue; }
      if (part.type === "text" && typeof part.text === "string") {
        // Whitespace-only parts are kept: inside a message split across
        // records they can be part of a code block or a multi-line string.
        entries.push({ ...base, messageId, agentId, continuable: true, role: sidechain ? CLAUDE_READING_ROLE.SUBAGENT : CLAUDE_READING_ROLE.ASSISTANT, label: sidechain ? "Subagent response" : "Assistant", text: part.text, attachments: [] });
      } else if (part.type === "thinking" || part.type === "redacted_thinking") {
        omitted.push("thinking");
      } else if (part.type === "tool_use") {
        if (!includeTools) { omitted.push("tool-call"); continue; }
        const name = typeof part.name === "string" && part.name ? part.name : "unknown";
        const input = JSON.stringify(part.input ?? null, null, 2);
        entries.push({ ...base, role: CLAUDE_READING_ROLE.TOOL, label: `Tool call – ${name}`, text: fenced(input, "json"), attachments: [] });
      } else {
        omitted.push(`assistant:part:${safeKey(part.type)}`);
      }
    }
    return { entries, omitted };
  }

  if (type === "system" && item.subtype === "compact_boundary") {
    entries.push({ ...base, role: CLAUDE_READING_ROLE.RUNTIME_CONTEXT, label: "Conversation compacted", text: typeof item.content === "string" && item.content.trim() ? item.content : "Earlier messages were summarized by Claude Code.", attachments: [] });
    return { entries, omitted };
  }
  if (type === "system") return { entries, omitted: [`system:${safeKey(item.subtype)}`] };
  if (type === "attachment") return { entries, omitted: [`attachment:${safeKey(item.attachment?.type)}`] };
  return { entries, omitted: [`record:${safeKey(type)}`] };
}

function toolResultEntry(part, sidechain) {
  const textParts = [];
  const attachments = [];
  if (typeof part.content === "string") textParts.push(part.content);
  else if (Array.isArray(part.content)) {
    for (const inner of part.content) {
      if (isPlainObject(inner) && inner.type === "text" && typeof inner.text === "string") textParts.push(inner.text);
      else if (isPlainObject(inner) && inner.type === "image") {
        const descriptor = embeddedDescriptor(inner);
        if (descriptor) attachments.push(descriptor);
        else textParts.push("[image without embedded data]");
      } else textParts.push(`[unsupported tool result part: ${safeKey(inner?.type)}]`);
    }
  }
  const text = textParts.join("\n\n");
  return {
    role: CLAUDE_READING_ROLE.TOOL,
    label: `${sidechain ? "Subagent tool result" : "Tool result"}${part.is_error === true ? " (error)" : ""}`,
    text: text ? fenced(text, "text") : "",
    attachments,
  };
}

function embeddedDescriptor(part) {
  const data = part?.source?.data;
  return isAttachmentDescriptor(data) ? data : null;
}

export function fenced(text, language) {
  const runs = String(text).match(/`+/g) || [];
  const fence = "`".repeat(Math.max(3, runs.reduce((max, run) => Math.max(max, run.length), 0) + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

function safeKey(value) {
  const text = typeof value === "string" && value ? value : "unknown";
  return text.replace(/[^\w.-]/g, "_").slice(0, 64);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCanonicalTimestamp(value) {
  const match = typeof value === "string" ? TIMESTAMP_PATTERN.exec(value) : null;
  return Boolean(match) && Number.isFinite(Date.parse(`${match[1]}${match[3]}`)) && Number.isFinite(Date.parse(value));
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
