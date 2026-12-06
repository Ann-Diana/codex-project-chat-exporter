#!/usr/bin/env node
// Pilot CLI: export local Claude Code sessions into a project-aware archive.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { exportClaudeCodeArchive, listClaudeCodeProjects } from "../lib/claude-code-export.mjs";

const VALUE_OPTIONS = new Set(["claude-home", "out", "project", "profile", "format"]);
const FLAG_OPTIONS = new Set(["all", "include-tools", "no-redact-markdown", "list", "json", "help"]);

export function parseClaudeCodeArgs(argv) {
  const args = { format: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw usageError(`Unexpected argument: ${token}`);
    const name = token.slice(2);
    if (FLAG_OPTIONS.has(name)) { args[name] = true; continue; }
    if (!VALUE_OPTIONS.has(name)) throw usageError(`Unknown option: ${token}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw usageError(`Missing value for ${token}`);
    index += 1;
    if (name === "format") args.format.push(...value.split(","));
    else args[name] = value;
  }
  if (args.all && args.project) throw usageError("Choose either --all or --project, not both.");
  return args;
}

// Recorded values, folder names, arguments and error messages can hold any
// text. Everything this CLI prints for people passes through displayField:
// control characters, terminal escapes, line or direction marks and unpaired
// surrogates become a visible \uXXXX escape, so no value adds lines, controls
// the terminal or loses information when the output is encoded as UTF-8.
// The form stays decodable: a run of backslashes directly before such an
// escape or before a literal "u" is doubled; all other backslashes, as in
// C:\Work\App or \\server\share, are shown as they are. A real line break
// thus shows as \u000A and the literal text \u000A as \\u000A. --json and
// the returned values keep the original text.
const DISPLAY_UNSAFE = /[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
// The same characters except the line breaks JSON.stringify uses for layout;
// inside strings it already escapes C0 controls.
const JSON_UNSAFE = /[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

function unicodeEscape(char) {
  return `\\u${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
}

// An unpaired UTF-16 surrogate has no UTF-8 form and would print as U+FFFD,
// like a real replacement character. It is escaped as well; valid pairs are
// one character here and stay as they are.
function isUnpairedSurrogate(char) {
  const code = char.charCodeAt(0);
  return char.length === 1 && code >= 0xd800 && code <= 0xdfff;
}

// extraEscape(char, index) marks further characters to show as escapes.
export function displayField(value, extraEscape = () => false) {
  let shown = "";
  let backslashes = "";
  let index = 0;
  for (const char of String(value)) {
    if (char === "\\") {
      backslashes += char;
    } else {
      const escaped = DISPLAY_UNSAFE.test(char) || isUnpairedSurrogate(char) || extraEscape(char, index);
      if (escaped || char === "u") shown += backslashes + backslashes + (escaped ? unicodeEscape(char) : char);
      else shown += backslashes + char;
      backslashes = "";
    }
    index += 1;
  }
  return shown + backslashes;
}

// JSON for terminals: parses to exactly the same values.
export function terminalJson(value) {
  return JSON.stringify(value, null, 2).replace(JSON_UNSAFE, unicodeEscape);
}

// One project per line: sessions, latest timestamp, then the working
// directory or, when none is recorded, "(unknown) " and the storage folder
// names joined by ", ". To keep these apart, a working directory that starts
// with "(" shows it as \u0028 and a comma in a folder name shows as \u002C.
export function formatProjectLine(project) {
  const where = project.cwd
    ? displayField(project.cwd, (char, index) => index === 0 && char === "(")
    : `(unknown) ${project.projectStorageDirs.map((name) => displayField(name, (char) => char === ",")).join(", ")}`;
  return `${project.sessions}\t${displayField(project.latestTimestamp)}\t${where}`;
}

// A --project value crosses the process boundary as an argument. On the way,
// an unpaired UTF-16 surrogate can be replaced with U+FFFD, so the value that
// arrives may name another recorded project. The CLI therefore refuses any
// --project value with U+FFFD or an unpaired surrogate before it reads a
// source or creates output; it does not guess, decode or fall back to another
// selection. The programmatic API still compares original values exactly.
export function assertExactProjectArgument(value) {
  if (value.isWellFormed() && !value.includes("\uFFFD")) return;
  const error = new Error("--project contains U+FFFD or an unpaired UTF-16 surrogate. Such a value can change on its way into this process and could name another project, so the CLI does not use it. Export this project with exportClaudeCodeArchive from lib/claude-code-export.mjs and its original cwd value.");
  error.code = "UNSUPPORTED_PROJECT_ARGUMENT";
  throw error;
}

function usageError(message) {
  const error = new Error(message);
  error.code = "USAGE";
  return error;
}

function printHelp() {
  console.log(`Export local Claude Code sessions (pilot)

Usage:
  node bin/export-claude-code-chats.mjs --list [--claude-home <dir>]
  node bin/export-claude-code-chats.mjs --all --out <dir> [options]
  node bin/export-claude-code-chats.mjs --project <recorded working directory> --out <dir> [options]

Options:
  --claude-home <dir>     Claude Code home. Default: CLAUDE_CONFIG_DIR or ~/.claude
  --out <dir>             Output folder (required for exports)
  --profile <name>        complete (default, includes Raw JSONL) or readable
  --format <docx|pdf>     Add Word and/or PDF reading views; repeat or comma-separate
  --include-tools         Show tool calls and tool results in reading views
  --no-redact-markdown    Do not mask token-shaped secrets in reading views
  --json                  Print one JSON result object
  --help                  Show this help

--list prints a masked display for reading. To choose a project for --project,
parse the output of --list --json and pass the chosen entry's cwd value unchanged.
--project refuses values with U+FFFD or an unpaired UTF-16 surrogate
(UNSUPPORTED_PROJECT_ARGUMENT); see docs/claude-code-source.md.

Source transcripts are opened read-only. The Raw JSONL snapshot is the canonical copy;
Markdown, HTML, DOCX and PDF are derived reading views.`);
}

export async function runClaudeCodeCli(argv) {
  const args = parseClaudeCodeArgs(argv);
  if (args.help) { printHelp(); return null; }
  if (args.list) {
    const result = await listClaudeCodeProjects({ claudeHome: args["claude-home"] });
    if (args.json) console.log(terminalJson(result));
    else {
      for (const project of result.projects) console.log(formatProjectLine(project));
      if (result.skipped.length) console.log(`Skipped source files: ${result.skipped.length}`);
    }
    return result;
  }
  if (!args.all && !args.project) throw usageError("Choose --all, --project <recorded working directory> or --list.");
  if (!args.out) throw usageError("Choose an output folder with --out <folder>.");
  if (args.project) assertExactProjectArgument(args.project);
  const result = await exportClaudeCodeArchive({
    claudeHome: args["claude-home"],
    outputDirectory: args.out,
    scope: args.all ? "all" : "project",
    project: args.project,
    exportProfile: args.profile || "complete",
    documentFormats: args.format,
    includeTools: Boolean(args["include-tools"]),
    redactMarkdown: !args["no-redact-markdown"],
  });
  if (args.json) {
    const { rows: _rows, ...summary } = result;
    console.log(terminalJson(summary));
  } else {
    console.log(`Exported ${result.exportedSessionCount} Claude Code session(s) from ${result.exportedProjectCount} project(s) to ${displayField(result.outputDirectory)}`);
    console.log(`Index: ${displayField(result.htmlIndexPath)}`);
    if (result.skippedSources) console.log(`Skipped source files: ${result.skippedSources} (see manifest.json)`);
  }
  return result;
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCli) {
  runClaudeCodeCli(process.argv.slice(2)).catch((error) => {
    // Only the printed text is masked; the error object and exit code stay as they are.
    console.error(displayField(`${error?.code ? `${error.code}: ` : ""}${error?.message ?? error}`));
    process.exitCode = error?.code === "USAGE" ? 2 : 1;
  });
}

export const CLI_PATH = fileURLToPath(import.meta.url);
