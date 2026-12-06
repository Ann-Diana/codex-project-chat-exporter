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

// Recorded values come from transcripts and folder names. In the text list
// every control character, terminal escape and line or direction mark is
// shown as a visible \uXXXX escape, so one project is always one line with
// three tab-separated columns. --json and the returned values keep the
// original text.
const DISPLAY_UNSAFE = /[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

export function displayField(value) {
  return String(value).replace(DISPLAY_UNSAFE, (char) => `\\u${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
}

export function formatProjectLine(project) {
  const where = project.cwd ? displayField(project.cwd) : `(unknown) ${project.projectStorageDirs.map(displayField).join(", ")}`;
  return `${project.sessions}\t${displayField(project.latestTimestamp)}\t${where}`;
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

Source transcripts are opened read-only. The Raw JSONL snapshot is the canonical copy;
Markdown, HTML, DOCX and PDF are derived reading views.`);
}

export async function runClaudeCodeCli(argv) {
  const args = parseClaudeCodeArgs(argv);
  if (args.help) { printHelp(); return null; }
  if (args.list) {
    const result = await listClaudeCodeProjects({ claudeHome: args["claude-home"] });
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const project of result.projects) console.log(formatProjectLine(project));
      if (result.skipped.length) console.log(`Skipped source files: ${result.skipped.length}`);
    }
    return result;
  }
  if (!args.all && !args.project) throw usageError("Choose --all, --project <recorded working directory> or --list.");
  if (!args.out) throw usageError("Choose an output folder with --out <folder>.");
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
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`Exported ${result.exportedSessionCount} Claude Code session(s) from ${result.exportedProjectCount} project(s) to ${result.outputDirectory}`);
    console.log(`Index: ${result.htmlIndexPath}`);
    if (result.skippedSources) console.log(`Skipped source files: ${result.skippedSources} (see manifest.json)`);
  }
  return result;
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCli) {
  runClaudeCodeCli(process.argv.slice(2)).catch((error) => {
    console.error(`${error.code ? `${error.code}: ` : ""}${error.message}`);
    process.exitCode = error.code === "USAGE" ? 2 : 1;
  });
}

export const CLI_PATH = fileURLToPath(import.meta.url);
