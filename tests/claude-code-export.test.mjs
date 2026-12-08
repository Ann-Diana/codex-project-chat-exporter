import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import test, { mock } from "node:test";
import { promisify } from "node:util";

import {
  INVENTORY_BYTES_PER_SESSION,
  MAX_INVENTORY_METADATA_BYTES,
  MAX_MESSAGE_TEXT_BYTES,
  MAX_RECORDED_KEY_LENGTH,
  OMISSION_LIMITS,
  PROMPT_PARENT_LIMITS,
  archiveKeyBase,
  assignArchiveKeys,
  createOwnOutputDirectory,
  exportClaudeCodeArchive,
  guardStreamErrors,
  inventoryEntryBytes,
  listClaudeCodeProjects,
  listRoutableClaudeProjects,
  removeCreatedEmptyOutput,
  renderSessionMessages,
  scanSessionForReading,
  writeChunk,
} from "../lib/claude-code-export.mjs";
import { assertExactProjectArgument, displayField, formatProjectLine, runClaudeCodeCli } from "../bin/export-claude-code-chats.mjs";
import { DISCOVERY_BYTES_PER_ENTRY, DISCOVERY_LIMITS, ROUTE_READ_LIMIT_BYTES, SESSION_METADATA_LIMITS, claudeProjectIdentity, compareTimestamps, discoverClaudeCodeSessions, discoveryEntryBytes, projectClaudeCodeRecord, readClaudeCodeSessionMeta, readClaudeCodeSessionRoute, splitRuntimeContext } from "../lib/claude-code-source.mjs";
import { createSourceProtection } from "../lib/path-safety.mjs";
import { streamSessionRecords } from "../lib/session-record-reader.mjs";
import {
  ALPHA_CWD,
  BETA_CWD,
  CLAUDE_CODE_VERSION,
  FAKE_TOKEN,
  LINEAR_SESSION_ID,
  REWIND_SESSION_ID,
  TOOL_PNG_BASE64,
  USER_PNG_BASE64,
  linearSession,
  writeClaudeCodeFixture,
  writeJsonl,
} from "./fixtures/claude-code/sessions.mjs";

const execute = promisify(execFile);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function tempRoot(name) {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), name)));
}

// Markdown metadata and index cells encode delimiters as numeric entities.
function decodeEntities(text) {
  return text.replace(/&#(\d+);/g,(_, code) => String.fromCodePoint(Number(code)));
}

async function hashSources(files) {
  return Promise.all(files.map(async (file) => sha256(await fs.readFile(file))));
}

test("leading automatic wrappers are separated from user-authored text", () => {
  assert.deepEqual(splitRuntimeContext("<system-reminder>\nx\n</system-reminder>\n\nHello"), {
    contexts: [{ tag: "system-reminder", text: "<system-reminder>\nx\n</system-reminder>" }],
    userText: "Hello",
  });
  assert.deepEqual(splitRuntimeContext("Hello <system-reminder>x</system-reminder>").contexts, [], "only leading wrappers are split");
  assert.deepEqual(splitRuntimeContext("<system-reminder>unterminated").contexts, [], "an unterminated wrapper stays user text");
  assert.deepEqual(splitRuntimeContext("<custom-tag>x</custom-tag>").contexts, [], "unknown tags stay user text");
});

test("record projection maps roles and reports every omitted part", () => {
  const records = linearSession();
  const projected = records.map((record) => projectClaudeCodeRecord(record, { includeTools: false }));
  const roles = projected.flatMap((entry) => entry.entries.map((value) => `${value.role}:${value.label}`));
  assert.deepEqual(roles, [
    "RUNTIME_CONTEXT:Probable runtime context (identified by tag only) – system-reminder",
    "USER:User",
    "ASSISTANT:Assistant",
    "ASSISTANT:Assistant",
    "RUNTIME_CONTEXT:Conversation compacted",
    "RUNTIME_CONTEXT:Compaction summary",
    "RUNTIME_CONTEXT:Automatic runtime context",
    "USER:User",
    "ASSISTANT:Assistant",
  ]);
  assert.deepEqual(projected.flatMap((entry) => entry.omitted).sort(), [
    "attachment:date",
    "record:custom-title",
    "record:future-record-type",
    "record:queue-operation",
    "system:stop_hook_summary",
    "thinking",
    "tool-call",
    "tool-result",
    // Without the session reader, Base64 image data is a plain string, not a
    // published attachment, and is reported instead of rendered.
    "user:image-without-embedded-data",
  ]);
  const withTools = records.map((record) => projectClaudeCodeRecord(record, { includeTools: true })).flatMap((entry) => entry.entries.map((value) => value.label));
  assert.ok(withTools.includes("Tool call – Read"));
  assert.ok(withTools.includes("Tool result"));
  assert.deepEqual(projectClaudeCodeRecord({ type: "assistant", message: { content: [{ type: "server_tool_use" }] } }).omitted, ["assistant:part:server_tool_use"]);
  assert.deepEqual(projectClaudeCodeRecord(null).omitted, ["invalid-record"]);
  assert.deepEqual(projectClaudeCodeRecord({ type: "user", isSidechain: true, message: { content: "delegated" } }).entries.map((entry) => entry.role), ["SUBAGENT"]);
});

test("discovery lists main transcripts only and reports set-aside files", async () => {
  const root = await tempRoot("claude-discovery-");
  try {
    const fixture = await writeClaudeCodeFixture(path.join(root, "home"));
    const discovered = await discoverClaudeCodeSessions(path.join(root, "home"));
    assert.deepEqual(discovered.sessions.map((entry) => entry.file).sort(), [fixture.linear, fixture.rewind, fixture.copied].sort());
    assert.deepEqual(discovered.skipped, [{ path: fixture.orphaned, reason: "NOT_A_MAIN_SESSION_TRANSCRIPT" }]);
    const rewind = discovered.sessions.find((entry) => entry.fileSessionId === REWIND_SESSION_ID);
    assert.equal(rewind.subagentTranscripts, 1, "only subagent JSONL transcripts are counted");
    assert.equal(rewind.spilledToolResults, 1);
    await assert.rejects(discoverClaudeCodeSessions(path.join(root, "missing")), { code: "NO_SESSIONS" });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("complete export keeps Raw byte-identical, separates sources and renders all formats", async () => {
  const root = await tempRoot("claude-export-");
  try {
    const home = path.join(root, "home");
    const fixture = await writeClaudeCodeFixture(home);
    const sources = [fixture.linear, fixture.rewind, fixture.copied, fixture.orphaned];
    const before = await hashSources(sources);
    const out = path.join(root, "out");
    const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", documentFormats: ["docx", "pdf"] });
    assert.deepEqual(await hashSources(sources), before, "source transcripts stay unchanged");
    assert.equal(result.exportedSessionCount, 3);
    assert.equal(result.skippedSources, 1);
    await assert.rejects(fs.access(path.join(out, "EXPORT_INCOMPLETE.txt")), "a completed export removes the incomplete marker");

    const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
    assert.equal(manifest.archive_format_version, 1);
    assert.equal(manifest.session_source, "claude-code");
    assert.equal(manifest.canonical_representation_included, true);
    assert.deepEqual(manifest.sessions.map((row) => row.session_id), [`${LINEAR_SESSION_ID}~1`, REWIND_SESSION_ID, `${LINEAR_SESSION_ID}~2`], "a reused session ID stays distinguishable");
    assert.deepEqual(manifest.sessions.map((row) => row.source_session_id), [LINEAR_SESSION_ID, REWIND_SESSION_ID, LINEAR_SESSION_ID]);
    assert.equal(new Set(manifest.sessions.map((row) => row.project_dir)).size, 2);

    for (const row of manifest.sessions) {
      assert.equal(row.source, "claude-code");
      assert.deepEqual(row.claude_code_versions, [CLAUDE_CODE_VERSION]);
      const source = sources.find((file) => path.basename(file) === row.source_file_name && path.basename(path.dirname(file)) === row.project_storage_dir);
      const raw = await fs.readFile(path.join(out, row.raw_export_file));
      assert.deepEqual(raw, await fs.readFile(source), "Raw JSONL is byte-identical");
      assert.equal(row.raw_sha256, sha256(raw));
      for (const rel of [row.markdown_file, row.docx_file, row.pdf_file]) await fs.access(path.join(out, rel));
    }

    const linear = manifest.sessions[0];
    assert.equal(linear.title, "Parser review");
    assert.deepEqual(linear.reading_view_omissions, {
      "attachment:date": 1,
      "record:custom-title": 1,
      "record:future-record-type": 1,
      "record:queue-operation": 1,
      "system:stop_hook_summary": 1,
      thinking: 1,
      "tool-call": 1,
      "tool-result": 1,
    });
    const markdownSource = await fs.readFile(path.join(out, linear.markdown_file), "utf8");
    const markdown = decodeEntities(markdownSource);
    const headings = markdown.split("\n").filter((line) => line.startsWith("## ")).map((line) => line.replace(/ · .*$/, ""));
    assert.deepEqual(headings, [
      "## Probable runtime context (identified by tag only) – system-reminder",
      "## User",
      "## Assistant",
      "## Conversation compacted",
      "## Compaction summary",
      "## Automatic runtime context",
      "## User",
      "## Assistant",
    ]);
    assert.match(markdown, /First part of the answer\.\n\nSecond part of the answer\./, "split answer records are merged");
    assert.ok(!markdown.includes(FAKE_TOKEN) && markdown.includes("gh<REDACTED>"), "secrets are masked in the reading view");
    assert.ok((await fs.readFile(path.join(out, linear.raw_export_file), "utf8")).includes(FAKE_TOKEN), "the Raw snapshot is not masked");
    assert.ok(!markdown.includes("private reasoning"), "thinking is not rendered");
    assert.match(markdown, /Not shown in this reading view: 1 reasoning \(thinking\) blocks; 1 tool calls; 1 tool results; 5 metadata records or parts/);
    assert.match(markdown, /!\[Attachment 1\]\(\.\.\/\.\.\/assets\/[0-9a-f]{64}\.png\)/);

    const rewind = manifest.sessions[1];
    assert.equal(rewind.branch_points, 1);
    assert.equal(rewind.subagent_transcripts_not_included, 1);
    assert.equal(rewind.spilled_tool_results_not_included, 1);
    const rewindMarkdown = decodeEntities(await fs.readFile(path.join(out, rewind.markdown_file), "utf8"));
    assert.match(rewindMarkdown, /1 subagent transcript\(s\) stored next to this session are not included/);
    assert.match(rewindMarkdown, /1 branch point\(s\)/);
    assert.match(rewindMarkdown, /working directory changed during this session/);

    const assets = JSON.parse(await fs.readFile(path.join(out, "assets", "manifest.json"), "utf8"));
    assert.deepEqual(assets.assets.map((asset) => asset.sha256), [sha256(Buffer.from(USER_PNG_BASE64, "base64"))], "tool images are not stored without --include-tools");
    assert.equal(assets.assets[0].uses.length, 2, "the same image is deduplicated across sessions");

    const html = await fs.readFile(result.htmlIndexPath, "utf8");
    assert.ok(html.includes("Parser review"));
    assert.equal(html.split('title="Local Claude Code transcript">local</span>').length - 1, manifest.sessions.length);
    assert.ok(manifest.sessions.every(row => row.storage === "Claude Code (local)"));
    assert.ok(html.includes('id="filter" type="search"'));
    assert.ok(html.includes("<th>Markdown</th><th>DOCX</th><th>PDF</th><th>Raw</th>"));
    assert.ok(html.includes('<dt>Projects</dt><dd>2</dd>'));
    assert.ok(html.includes('<dt>Unique assets</dt><dd>1</dd>'));
    assert.ok(html.includes(`<img src="${assets.assets[0].path}"`));
    for (const row of manifest.sessions) {
      for (const rel of [row.markdown_file, row.docx_file, row.pdf_file, row.raw_export_file]) assert.ok(html.includes(`href="${rel}"`));
    }
    const mdIndex = await fs.readFile(result.markdownIndexPath, "utf8");
    assert.ok(mdIndex.includes("| Markdown | DOCX | PDF | Raw |"));

    // A second export into the same folder is verified against the first manifest.
    const again = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", documentFormats: ["docx", "pdf"] });
    assert.equal(await fs.readFile(path.join(out, linear.markdown_file), "utf8"), markdownSource);
    assert.equal(again.exportedSessionCount, 3);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tools, readable profile and project selection", async () => {
  const root = await tempRoot("claude-options-");
  try {
    const home = path.join(root, "home");
    await writeClaudeCodeFixture(home);
    const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "readable"), scope: "project", project: ALPHA_CWD, exportProfile: "readable", includeTools: true });
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
    const html = await fs.readFile(result.htmlIndexPath, "utf8");
    assert.ok(html.includes("<th>Markdown</th>"));
    for (const label of ["DOCX", "PDF", "Raw"]) assert.ok(!html.includes(`<th>${label}</th>`));
    assert.ok(html.includes("Raw JSONL snapshots are not included"));
    assert.equal(manifest.canonical_representation_included, false);
    assert.deepEqual(manifest.sessions.map((row) => row.session_id), [LINEAR_SESSION_ID, REWIND_SESSION_ID], "only the selected project is exported and needs no suffix");
    assert.ok(manifest.sessions.every((row) => row.raw_export_file === "" && row.raw_copy_status === "NOT_INCLUDED"));
    await assert.rejects(fs.access(path.join(root, "readable", "raw")));
    const markdown = decodeEntities(await fs.readFile(path.join(root, "readable", manifest.sessions[0].markdown_file), "utf8"));
    assert.match(markdown, /## Tool call – Read/);
    assert.match(markdown, /## Tool result/);
    assert.match(markdown, /Done – shipped\./, "readable prose normalization applies");
    assert.match(markdown, /only in the source transcript/);
    const assets = JSON.parse(await fs.readFile(path.join(root, "readable", "assets", "manifest.json"), "utf8"));
    assert.deepEqual(assets.assets.map((asset) => asset.sha256).sort(), [USER_PNG_BASE64, TOOL_PNG_BASE64].map((value) => sha256(Buffer.from(value, "base64"))).sort());

    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "none"), scope: "project", project: path.resolve("/work/unknown") }), { code: "NO_PROJECT_MATCH" });
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(home, "projects", "inside"), scope: "all" }), (error) => ["OUTPUT_OVERLAPS_SOURCE", "UNSAFE_EXPORT_PATH"].includes(error.code));
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "x"), scope: "all", documentFormats: ["odt"] }), { code: "INVALID_EXPORT_FORMAT" });

    const listed = await listClaudeCodeProjects({ claudeHome: home });
    assert.deepEqual(listed.projects.map((project) => project.sessions), [2, 1]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("titles cannot break the Markdown index or inject markup", async () => {
  const root = await tempRoot("claude-escape-");
  try {
    const home = path.join(root, "home");
    const title = String.raw`Pipe \| <b>bold</b> [link](https://example.test)`;
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${LINEAR_SESSION_ID}.jsonl`), [...linearSession(), { type: "custom-title", customTitle: title, sessionId: LINEAR_SESSION_ID }]);
    const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "out"), scope: "all" });
    const html = await fs.readFile(result.htmlIndexPath, "utf8");
    assert.ok(html.includes("&lt;b&gt;bold&lt;/b&gt;"));
    assert.ok(!html.includes("<b>bold</b>"));
    assert.equal(html.split("<script>").length - 1, 1, "only the built-in filter script is present");
    const index = await fs.readFile(path.join(root, "out", "index.md"), "utf8");
    const row = index.split("\n").find((line) => line.includes("Pipe"));
    assert.equal(row.split("|").length, 7, "five cells including Markdown and Raw; the title stays inside one cell");
    assert.ok(!/[\\<>[\]]/.test(row.split("|")[2]), "backslashes and markup delimiters are encoded");
    assert.equal(decodeEntities(row.split("|")[2].trim()), title);
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
    const heading = (await fs.readFile(path.join(root, "out", manifest.sessions[0].markdown_file), "utf8")).split("\n")[0];
    assert.ok(!heading.includes("<b>"));
    assert.equal(decodeEntities(heading), `# ${title}`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tag-only wrappers in typed user text are labelled as a heuristic", async () => {
  const literal = "<system-reminder>This is a literal example typed by the user.</system-reminder>";
  const typed = projectClaudeCodeRecord({ type: "user", isMeta: false, message: { content: literal } });
  assert.deepEqual(typed.entries.map((entry) => [entry.role, entry.label, entry.provenance, entry.text]), [
    ["RUNTIME_CONTEXT", "Probable runtime context (identified by tag only) – system-reminder", "TAG_ONLY", literal],
  ], "the text is kept and its origin is not claimed as proven");
  const control = projectClaudeCodeRecord({ type: "user", isMeta: false, message: { content: "Plain typed text." } });
  assert.deepEqual(control.entries.map((entry) => [entry.role, entry.label]), [["USER", "User"]]);
  const proven = projectClaudeCodeRecord({ type: "user", isMeta: true, message: { content: literal } });
  assert.deepEqual(proven.entries.map((entry) => [entry.role, entry.label, entry.provenance]), [["RUNTIME_CONTEXT", "Automatic runtime context", undefined]], "isMeta stays proven runtime context");

  const root = await tempRoot("claude-literal-");
  try {
    const home = path.join(root, "home");
    const id = "a3333333-3333-4333-8333-333333333333";
    const record = (uuid, parentUuid, second, content, extra = {}) => ({ type: "user", uuid, parentUuid, sessionId: id, cwd: ALPHA_CWD, timestamp: `2026-12-04T09:00:0${second}.000Z`, isSidechain: false, message: { role: "user", content }, ...extra });
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${id}.jsonl`), [
      record("p1", null, 1, literal),
      record("p2", "p1", 2, literal),
      record("p3", "p1", 3, "<system-reminder>A second literal example.</system-reminder>"),
    ]);
    const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "out"), scope: "all" });
    const row = result.rows[0];
    assert.equal(row.title, deriveExpectedTitle(literal), "a tag-only prompt still gives the title when nothing else does");
    assert.equal(row.branch_points, 1, "tag-only prompts count for branch points");
    assert.equal(row.runtime_context_identified_by_tag_only, 3);
    const markdown = decodeEntities(await fs.readFile(path.join(root, "out", row.markdown_file), "utf8"));
    assert.match(markdown, /3 text block\(s\) in user records start with a tag Claude Code uses for automatic context/);
    assert.ok(markdown.includes(literal), "the typed text is preserved");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

function deriveExpectedTitle(text) {
  return text.length <= 96 ? text : `${text.slice(0, 95).trimEnd()}…`;
}

test("start and end timestamps are compared as instants", async () => {
  const root = await tempRoot("claude-time-");
  try {
    const home = path.join(root, "home");
    const id = "a4444444-4444-4444-8444-444444444444";
    const record = (uuid, timestamp) => ({ type: "user", uuid, parentUuid: null, sessionId: id, cwd: ALPHA_CWD, timestamp, message: { role: "user", content: "x" } });
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${id}.jsonl`), [
      record("t1", "2026-12-04T09:00:00Z"),
      record("t2", "2026-12-04T10:00:00+02:00"),
      record("t3", "2026-12-04T09:30:00.5Z"),
      record("t4", "2026-12-04T09:30:00.123456Z"),
    ]);
    const [discovered] = (await discoverClaudeCodeSessions(home)).sessions;
    const meta = await readClaudeCodeSessionMeta(discovered);
    assert.equal(meta.timestamp, "2026-12-04T10:00:00+02:00", "08:00 UTC is earlier than 09:00 UTC");
    assert.equal(meta.latestTimestamp, "2026-12-04T09:30:00.5Z", "fractions are compared by value, not by digits");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("large sessions stream with bounded retention and honour write back-pressure", async () => {
  const root = await tempRoot("claude-large-");
  try {
    const home = path.join(root, "home");
    const id = "a5555555-5555-4555-8555-555555555555";
    const recordCount = 40;
    const block = "x".repeat(256 * 1024);
    const records = [];
    for (let index = 0; index < recordCount; index += 1) {
      records.push({ type: "assistant", uuid: `l${index}`, parentUuid: index ? `l${index - 1}` : null, sessionId: id, cwd: ALPHA_CWD, timestamp: "2026-12-04T09:00:00.000Z", message: { id: `msg_${index}`, role: "assistant", content: [{ type: "text", text: `${index}:${block}` }] } });
    }
    const file = path.join(home, "projects", "-work-alpha", `${id}.jsonl`);
    await writeJsonl(file, records);

    // Pass 1 keeps counts only, not the 10 MiB of text.
    const noAssets = { beginAttachment: async () => {}, abortRecord: async () => {}, commitRecord: async () => {} };
    const scan = await scanSessionForReading(file, id, { assetStore: noAssets, includeTools: false });
    assert.deepEqual(scan.entryCounts, { ASSISTANT: recordCount });
    assert.ok(JSON.stringify(scan).length < 1024, "the scan result holds no message text");

    // Pass 2 hands over one message at a time and waits for the consumer.
    let active = 0;
    let delivered = 0;
    await renderSessionMessages(file, { includeTools: false }, async (message) => {
      active += 1;
      assert.equal(active, 1, "messages are not delivered ahead of the consumer");
      assert.ok(message.text.startsWith(`${delivered}:`));
      await new Promise((resolve) => setImmediate(resolve));
      delivered += 1;
      active -= 1;
    });
    assert.equal(delivered, recordCount);

    // writeChunk waits for a slow stream to drain instead of queueing the session.
    let maxQueued = 0;
    const slow = new Writable({ highWaterMark: 1024, write(chunk, _encoding, callback) { setImmediate(callback); } });
    const chunk = "y".repeat(64 * 1024);
    for (let index = 0; index < 32; index += 1) {
      await writeChunk(slow, chunk);
      maxQueued = Math.max(maxQueued, slow.writableLength);
    }
    slow.end();
    await finished(slow);
    assert.ok(maxQueued <= chunk.length, `at most one chunk is queued (${maxQueued} bytes)`);

    // The complete export keeps all text without truncation.
    const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "out"), scope: "all" });
    const markdown = await fs.readFile(path.join(root, "out", result.rows[0].markdown_file), "utf8");
    assert.equal(markdown.split(block).length - 1, recordCount);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("fragments of one assistant message are normalized and masked as one message", async () => {
  const root = await tempRoot("claude-fragments-");
  try {
    const home = path.join(root, "home");
    const token = "Q".repeat(45);
    const codeStart = "Example:\n\n```python\nx = 1";
    const codeEnd = 'print("a — b")\n```';
    const record = (sessionId, uuid, type, messageId, text) => type === "user"
      ? { type, uuid, parentUuid: null, sessionId, cwd: ALPHA_CWD, timestamp: "2026-12-04T09:00:00.000Z", message: { role: "user", content: text } }
      : { type, uuid, parentUuid: null, sessionId, cwd: ALPHA_CWD, timestamp: "2026-12-04T09:00:01.000Z", message: { id: messageId, role: "assistant", content: [{ type: "text", text }] } };
    const split = "a6666666-6666-4666-8666-666666666666";
    const whole = "a7777777-7777-4777-8777-777777777777";
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${split}.jsonl`), [
      record(split, "s0", "user", "", "Show me."),
      record(split, "s1", "assistant", "msg_code", codeStart),
      record(split, "s2", "assistant", "msg_code", codeEnd),
      record(split, "s3", "assistant", "msg_auth", "Authorization: Bearer"),
      record(split, "s4", "assistant", "msg_auth", token),
      record(split, "s5", "assistant", "msg_next", "Separate answer."),
    ]);
    // Control: the same messages, each stored as one complete record.
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${whole}.jsonl`), [
      record(whole, "w0", "user", "", "Show me."),
      record(whole, "w1", "assistant", "msg_code", `${codeStart}\n\n${codeEnd}`),
      record(whole, "w3", "assistant", "msg_auth", `Authorization: Bearer\n\n${token}`),
      record(whole, "w5", "assistant", "msg_next", "Separate answer."),
    ]);
    for (const exportProfile of ["complete", "readable"]) {
      const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, exportProfile), scope: "all", exportProfile });
      const body = async (sessionId) => {
        const row = result.rows.find((candidate) => candidate.source_session_id === sessionId);
        const markdown = await fs.readFile(path.join(root, exportProfile, row.markdown_file), "utf8");
        return markdown.slice(markdown.indexOf("\n## "));
      };
      const splitBody = await body(split);
      assert.equal(splitBody, await body(whole), `${exportProfile}: split and complete messages render the same`);
      assert.ok(splitBody.includes('print("a — b")'), `${exportProfile}: code inside a split code block is not normalized`);
      assert.ok(splitBody.includes("Bearer <REDACTED>") && !splitBody.includes(token), `${exportProfile}: a secret split across fragments is masked`);
      assert.equal(splitBody.match(/^## Assistant/gm).length, 3, `${exportProfile}: a new message ID still starts a new message`);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a write error after a small write reaches the caller instead of crashing", async () => {
  const failingStream = () => new Writable({
    write(_chunk, _encoding, callback) {
      setImmediate(() => callback(Object.assign(new Error("synthetic disk full"), { code: "ENOSPC" })));
    },
  });
  // Counterexample: the small write is accepted, the error arrives while the
  // next record is still being read, and the next write reports it.
  const small = guardStreamErrors(failingStream());
  await writeChunk(small, "# Header\n");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(writeChunk(small, "## User\n"), { code: "ENOSPC" });
  await assert.rejects(finished(small), { code: "ENOSPC" });
  // Control: a write above the buffer limit waits for drain and gets the error.
  const large = guardStreamErrors(failingStream());
  await assert.rejects(writeChunk(large, "x".repeat(64 * 1024)), { code: "ENOSPC" });
});

function minimalSession(sessionId, cwd, text = "Synthetic prompt.") {
  return [
    { type: "user", uuid: `${sessionId}-u`, parentUuid: null, sessionId, cwd, timestamp: "2026-12-04T09:00:00.000Z", message: { role: "user", content: text } },
    { type: "assistant", uuid: `${sessionId}-a`, parentUuid: `${sessionId}-u`, sessionId, cwd, timestamp: "2026-12-04T09:00:01.000Z", message: { id: `msg_${sessionId}`, role: "assistant", content: [{ type: "text", text: "Synthetic answer." }] } },
  ];
}

test("recorded project paths are compared by their own path rules, not the host's", () => {
  // POSIX paths keep their case, also when the export runs on Windows.
  assert.notEqual(claudeProjectIdentity("/work/Case"), claudeProjectIdentity("/work/case"));
  assert.equal(claudeProjectIdentity("/work/Case/"), claudeProjectIdentity("/work/Case"));
  // Control: Windows paths keep their lexical equivalences on every host.
  for (const variant of ["c:\\work\\win", "C:/Work/Win/", "\\\\?\\C:\\Work\\Win"]) assert.equal(claudeProjectIdentity(variant), claudeProjectIdentity("C:\\Work\\Win"));
  assert.notEqual(claudeProjectIdentity("C:\\Work\\Win"), claudeProjectIdentity("C:\\Work\\Win-other"));
  assert.notEqual(claudeProjectIdentity("//server/share/x"), claudeProjectIdentity("\\\\server\\share\\x"), "the POSIX and Windows namespaces stay apart");
  assert.equal(claudeProjectIdentity("work/Case"), "", "a relative recorded path has no identity");
});

test("a project export selects one recorded project and carries no paths of others", async () => {
  const root = await tempRoot("claude-identity-");
  try {
    const home = path.join(root, "home");
    const projects = path.join(home, "projects");
    const ids = {
      upper: "b1111111-1111-4111-8111-111111111111",
      lower: "b2222222-2222-4222-8222-222222222222",
      sharedUpper: "b3333333-3333-4333-8333-333333333333",
      sharedLower: "b4444444-4444-4444-8444-444444444444",
      windows: "b5555555-5555-4555-8555-555555555555",
    };
    await writeJsonl(path.join(projects, "-work-Case", `${ids.upper}.jsonl`), minimalSession(ids.upper, "/work/Case"));
    await writeJsonl(path.join(projects, "-work-Case", `${ids.upper}.orphaned-1.jsonl`), minimalSession(ids.upper, "/work/Case"));
    await writeJsonl(path.join(projects, "-work-lower", `${ids.lower}.jsonl`), minimalSession(ids.lower, "/work/case", "Other project prompt."));
    await writeJsonl(path.join(projects, "-work-lower", `${ids.lower}.orphaned-1.jsonl`), minimalSession(ids.lower, "/work/case"));
    // A storage folder with sessions of both projects cannot attribute its skipped files.
    await writeJsonl(path.join(projects, "-work-shared", `${ids.sharedUpper}.jsonl`), minimalSession(ids.sharedUpper, "/work/Case"));
    await writeJsonl(path.join(projects, "-work-shared", `${ids.sharedLower}.jsonl`), minimalSession(ids.sharedLower, "/work/case", "Other project prompt."));
    await writeJsonl(path.join(projects, "-work-shared", `${ids.sharedLower}.orphaned-1.jsonl`), minimalSession(ids.sharedLower, "/work/case"));
    await writeJsonl(path.join(projects, "C--Work-Win", `${ids.windows}.jsonl`), minimalSession(ids.windows, "C:\\Work\\Win"));
    const sources = (await discoverClaudeCodeSessions(home)).sessions.map((entry) => entry.file);
    const before = await hashSources(sources);

    const out = path.join(root, "upper");
    const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "project", project: "/work/Case" });
    assert.deepEqual(await hashSources(sources), before, "source transcripts stay unchanged");
    const manifestText = await fs.readFile(result.manifestPath, "utf8");
    const manifest = JSON.parse(manifestText);
    assert.deepEqual(manifest.sessions.map((row) => row.source_session_id).sort(), [ids.upper, ids.sharedUpper].sort(), "only /work/Case is selected");
    assert.deepEqual(manifest.sessions.map((row) => row.project), ["/work/Case", "/work/Case"]);
    assert.equal(new Set(manifest.sessions.map((row) => row.project_dir)).size, 1, "one project folder for one identity");
    const rawFiles = await fs.readdir(path.join(out, "raw", manifest.sessions[0].project_dir));
    assert.equal(rawFiles.length, 2);
    for (const row of manifest.sessions) {
      const source = sources.find((file) => path.basename(file) === row.source_file_name && path.basename(path.dirname(file)) === row.project_storage_dir);
      assert.deepEqual(await fs.readFile(path.join(out, row.raw_export_file)), await fs.readFile(source), "each Raw file is the selected session");
    }
    assert.deepEqual(manifest.skipped_sources.map((entry) => path.relative(projects, entry.file)), [path.join("-work-Case", `${ids.upper}.orphaned-1.jsonl`)]);
    assert.equal(manifest.skipped_sources_outside_selection, 2);
    assert.equal(result.skippedSources, 1);
    assert.equal(result.skippedSourcesOutsideSelection, 2);
    const archiveText = [manifestText, decodeEntities(await fs.readFile(path.join(out, "index.md"), "utf8")), await fs.readFile(path.join(out, "index.html"), "utf8"), await fs.readFile(path.join(out, "README.txt"), "utf8")].join("\n");
    for (const foreign of ["/work/case", "-work-lower", ids.lower, ids.sharedLower, "Other project prompt", "C:\\\\Work", "C:\\Work"]) {
      assert.ok(!archiveText.includes(foreign), `the project archive does not name ${foreign}`);
    }
    assert.match(await fs.readFile(path.join(out, "README.txt"), "utf8"), /outside this project selection: 2/);

    // Control: a Windows recorded path matches its lexical variants on every host.
    const windows = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "windows"), scope: "project", project: "c:/WORK/win/" });
    assert.deepEqual(windows.rows.map((row) => row.source_session_id), [ids.windows]);
    assert.equal(windows.skippedSources, 0);
    assert.equal(windows.skippedSourcesOutsideSelection, 3);

    // Control: --all keeps its full coverage of skipped files.
    const all = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "all"), scope: "all" });
    assert.equal(all.exportedSessionCount, 5);
    assert.equal(all.exportedProjectCount, 3);
    const allManifest = JSON.parse(await fs.readFile(all.manifestPath, "utf8"));
    assert.equal(allManifest.skipped_sources.length, 3);
    assert.equal(allManifest.skipped_sources_outside_selection, 0);

    const listed = await listClaudeCodeProjects({ claudeHome: home });
    assert.deepEqual(listed.projects.map((project) => [project.cwd, project.sessions]).sort(), [["/work/Case", 2], ["/work/case", 2], ["C:\\Work\\Win", 1]].sort());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("split subagent responses and whitespace fragments are joined like assistant responses", async () => {
  const root = await tempRoot("claude-subagent-fragments-");
  try {
    const home = path.join(root, "home");
    const token = "R".repeat(45);
    const codeParts = ["```js\nconst a = 1;", "   \n", "const b = 2;\n```"];
    const stamp = (second) => `2026-12-04T09:00:${String(second).padStart(2, "0")}.000Z`;
    const user = (sessionId, uuid, second, content, extra = {}) => ({ type: "user", uuid, parentUuid: null, sessionId, cwd: ALPHA_CWD, timestamp: stamp(second), message: { role: "user", content }, ...extra });
    const answer = (sessionId, uuid, second, messageId, text, extra = {}) => ({ type: "assistant", uuid, parentUuid: null, sessionId, cwd: ALPHA_CWD, timestamp: stamp(second), message: { id: messageId, role: "assistant", content: [{ type: "text", text }] }, ...extra });
    const subagent = (agentId) => ({ isSidechain: true, agentId });
    const split = "c1111111-1111-4111-8111-111111111111";
    const whole = "c2222222-2222-4222-8222-222222222222";
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${split}.jsonl`), [
      user(split, "s0", 0, "<system-reminder>tag only</system-reminder>"),
      user(split, "s1", 1, "Automatic context.", { isMeta: true }),
      user(split, "s2", 2, "Show code."),
      answer(split, "s3", 3, "msg_code", codeParts[0]),
      answer(split, "s4", 4, "msg_code", codeParts[1]),
      answer(split, "s5", 5, "msg_code", codeParts[2]),
      answer(split, "s6", 6, "msg_blank", "  \n"),
      user(split, "s7", 7, "Delegated task.", subagent("agent-1")),
      answer(split, "s8", 8, "msg_sub", "Authorization: Bearer", subagent("agent-1")),
      answer(split, "s9", 9, "msg_sub", token, subagent("agent-1")),
      answer(split, "s10", 10, "msg_sub", "Other agent.", subagent("agent-2")),
      answer(split, "s11", 11, "msg_sub_next", "Next subagent message.", subagent("agent-1")),
      answer(split, "s12", 12, "msg_last", "Main answer."),
    ]);
    // Control: the same responses, each stored as one complete record.
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${whole}.jsonl`), [
      user(whole, "w0", 0, "<system-reminder>tag only</system-reminder>"),
      user(whole, "w1", 1, "Automatic context.", { isMeta: true }),
      user(whole, "w2", 2, "Show code."),
      answer(whole, "w3", 3, "msg_code", codeParts.join("\n\n")),
      answer(whole, "w6", 6, "msg_blank", "  \n"),
      user(whole, "w7", 7, "Delegated task.", subagent("agent-1")),
      answer(whole, "w8", 8, "msg_sub", `Authorization: Bearer\n\n${token}`, subagent("agent-1")),
      answer(whole, "w10", 10, "msg_sub", "Other agent.", subagent("agent-2")),
      answer(whole, "w11", 11, "msg_sub_next", "Next subagent message.", subagent("agent-1")),
      answer(whole, "w12", 12, "msg_last", "Main answer."),
    ]);
    for (const exportProfile of ["complete", "readable"]) {
      const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, exportProfile), scope: "all", exportProfile });
      const body = async (sessionId) => {
        const row = result.rows.find((candidate) => candidate.source_session_id === sessionId);
        const markdown = await fs.readFile(path.join(root, exportProfile, row.markdown_file), "utf8");
        return { row, text: markdown.slice(markdown.indexOf("\n## ")) };
      };
      const splitBody = await body(split);
      const wholeBody = await body(whole);
      assert.equal(splitBody.text, wholeBody.text, `${exportProfile}: split and complete responses render the same`);
      assert.deepEqual(splitBody.row.reading_entries, wholeBody.row.reading_entries, `${exportProfile}: both passes count the same messages`);
      assert.ok(splitBody.text.includes(codeParts.join("\n\n")), `${exportProfile}: the whitespace fragment inside the code block is kept`);
      assert.ok(splitBody.text.includes("Bearer <REDACTED>") && !splitBody.text.includes(token), `${exportProfile}: a secret split across subagent fragments is masked`);
      const headings = decodeEntities(splitBody.text).split("\n").filter((line) => line.startsWith("## ")).map((line) => line.replace(/ · .*$/, ""));
      assert.deepEqual(headings, [
        "## Probable runtime context (identified by tag only) – system-reminder",
        "## Automatic runtime context",
        "## User",
        "## Assistant",
        "## Subagent input",
        "## Subagent response",
        "## Subagent response",
        "## Subagent response",
        "## Assistant",
      ], `${exportProfile}: inputs, other agents and other messages stay separate; a blank response stays hidden`);
      assert.deepEqual(splitBody.row.reading_entries, { ASSISTANT: 2, RUNTIME_CONTEXT: 2, SUBAGENT: 4, USER: 1 });
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("one message split into many fragments is bounded by the message size limit", async () => {
  assert.equal(MAX_MESSAGE_TEXT_BYTES, 32 * 1024 * 1024, "the limit equals the shared per-record retention limit");
  const root = await tempRoot("claude-message-limit-");
  try {
    const home = path.join(root, "home");
    const id = "d1111111-1111-4111-8111-111111111111";
    const fragmentCount = 50;
    const fragment = (index) => `${String(index).padStart(4, "0")}:${"z".repeat(1019)}`;
    const records = [{ type: "user", uuid: "u0", parentUuid: null, sessionId: id, cwd: ALPHA_CWD, timestamp: "2026-12-04T09:00:00.000Z", message: { role: "user", content: "Long answer, please." } }];
    for (let index = 0; index < fragmentCount; index += 1) {
      records.push({ type: "assistant", uuid: `f${index}`, parentUuid: index ? `f${index - 1}` : "u0", sessionId: id, cwd: ALPHA_CWD, timestamp: "2026-12-04T09:00:01.000Z", message: { id: "msg_long", role: "assistant", content: [{ type: "text", text: fragment(index) }] } });
    }
    const file = path.join(home, "projects", "-work-alpha", `${id}.jsonl`);
    await writeJsonl(file, records);
    const sourceHash = sha256(await fs.readFile(file));
    const totalBytes = fragmentCount * 1024 + (fragmentCount - 1) * 2;
    const noAssets = { beginAttachment: async () => {}, abortRecord: async () => {}, commitRecord: async () => {} };

    // Control: a limit that fits the joined message delivers it whole.
    const delivered = [];
    await renderSessionMessages(file, { includeTools: false, maxMessageBytes: totalBytes }, async (message) => { delivered.push(message); });
    assert.equal(delivered.length, 2);
    assert.equal(Buffer.byteLength(delivered[1].text), totalBytes);
    assert.equal(delivered[1].text, Array.from({ length: fragmentCount }, (_, index) => fragment(index)).join("\n\n"));
    assert.deepEqual((await scanSessionForReading(file, id, { assetStore: noAssets, includeTools: false, maxMessageBytes: totalBytes })).entryCounts, { ASSISTANT: 1, USER: 1 });

    // One byte less stops both passes with an explicit error.
    await assert.rejects(renderSessionMessages(file, { includeTools: false, maxMessageBytes: totalBytes - 1 }, async () => {}), { code: "MESSAGE_SIZE_LIMIT" });
    await assert.rejects(scanSessionForReading(file, id, { assetStore: noAssets, includeTools: false, maxMessageBytes: totalBytes - 1 }), { code: "MESSAGE_SIZE_LIMIT" });

    // The export stops through the regular abort path: the source stays
    // unchanged, the generation stays marked incomplete, no reading view is published.
    const out = path.join(root, "out");
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", maxMessageBytes: 8 * 1024 }), (error) => error.code === "MESSAGE_SIZE_LIMIT" && /nothing was shortened/.test(error.message));
    assert.equal(sha256(await fs.readFile(file)), sourceHash);
    await fs.access(path.join(out, "EXPORT_INCOMPLETE.txt"));
    await assert.rejects(fs.access(path.join(out, "manifest.json")));
    assert.deepEqual(await fs.readdir(path.join(out, "markdown")).then((dirs) => Promise.all(dirs.map((dir) => fs.readdir(path.join(out, "markdown", dir))))).then((lists) => lists.flat()), [], "no partial Markdown file is published");
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "invalid"), scope: "all", maxMessageBytes: 0 }), RangeError);

    // Control: the default limit exports the complete message.
    const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "default"), scope: "all" });
    const markdown = await fs.readFile(path.join(root, "default", result.rows[0].markdown_file), "utf8");
    for (let index = 0; index < fragmentCount; index += 1) assert.ok(markdown.includes(fragment(index)));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("timestamps are compared with every supported fractional digit", async () => {
  // 800 microseconds apart: equal at millisecond precision, not here.
  assert.equal(compareTimestamps("2026-12-04T09:00:00.000100Z", "2026-12-04T09:00:00.000900Z"), -1);
  assert.equal(compareTimestamps("2026-12-04T09:00:00.000900Z", "2026-12-04T09:00:00.000100Z"), 1);
  // Mixed numbers of fractional digits.
  assert.equal(compareTimestamps("2026-12-04T09:00:00.5Z", "2026-12-04T09:00:00.500000001Z"), -1);
  assert.equal(compareTimestamps("2026-12-04T09:00:00.5Z", "2026-12-04T09:00:00.123456Z"), 1);
  // Different offsets.
  assert.equal(compareTimestamps("2026-12-04T11:00:00.000001+02:00", "2026-12-04T09:00:00.000002Z"), -1);
  assert.equal(compareTimestamps("2026-12-04T09:00:00Z", "2026-12-04T10:00:00-02:00"), -1);
  // Two representations of the same instant.
  assert.equal(compareTimestamps("2026-12-04T09:00:00.5Z", "2026-12-04T10:00:00.500000000+01:00"), 0);
  assert.equal(compareTimestamps("2026-12-04T09:00:00Z", "2026-12-04T09:00:00.000Z"), 0);

  const root = await tempRoot("claude-precision-");
  try {
    const home = path.join(root, "home");
    const id = "e1111111-1111-4111-8111-111111111111";
    const record = (uuid, timestamp) => ({ type: "user", uuid, parentUuid: null, sessionId: id, cwd: ALPHA_CWD, timestamp, message: { role: "user", content: "x" } });
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${id}.jsonl`), [
      record("t1", "2026-12-04T09:00:00.000500Z"),
      record("t2", "2026-12-04T09:00:00.000900Z"),
      record("t3", "2026-12-04T09:00:00.000100Z"),
      record("t4", "2026-12-04T08:59:59.000999-00:00"),
      record("t5", "2026-12-04T09:00:00.000900+00:00"),
    ]);
    const [discovered] = (await discoverClaudeCodeSessions(home)).sessions;
    const meta = await readClaudeCodeSessionMeta(discovered);
    assert.equal(meta.timestamp, "2026-12-04T08:59:59.000999-00:00");
    assert.equal(meta.latestTimestamp, "2026-12-04T09:00:00.000900Z", "the first of two equal instants keeps its original form");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// Records every read of a file below root: fs.createReadStream (transcript
// streams and hashing), fs/promises open in read mode and readFile. The
// returned streams keep their bytesRead for later inspection.
async function withSourceReads(root, action, { measureWindows = false } = {}) {
  const canonical = normalizeForCompare(root);
  const inside = (file) => typeof file === "string" && normalizeForCompare(path.resolve(file)).startsWith(`${canonical}${path.sep}`);
  const reads = [];
  const originalStream = fsSync.createReadStream;
  const originalOpen = fs.open;
  const originalReadFile = fs.readFile;
  const streamSpy = mock.method(fsSync, "createReadStream", function (file, ...rest) {
    const stream = originalStream.call(this, file, ...rest);
    if (inside(file)) reads.push({ file: path.resolve(file), stream });
    return stream;
  });
  const openSpy = mock.method(fs, "open", async function (file, flags = "r", ...rest) {
    const probe = { file: path.resolve(String(file)), bytes: 0 };
    const tracked = inside(file) && String(flags).startsWith("r");
    if (tracked) reads.push(probe);
    const handle = await originalOpen.call(this, file, flags, ...rest);
    if (measureWindows && tracked) {
      const read = handle.read.bind(handle);
      handle.read = async (...args) => {
        const result = await read(...args);
        probe.bytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  });
  const readFileSpy = mock.method(fs, "readFile", function (file, ...rest) {
    if (inside(file)) reads.push({ file: path.resolve(file) });
    return originalReadFile.call(this, file, ...rest);
  });
  try {
    return { result: await action().then((value) => ({ value }), (error) => ({ error })), reads };
  } finally {
    streamSpy.mock.restore();
    openSpy.mock.restore();
    readFileSpy.mock.restore();
  }
}

function normalizeForCompare(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

test("only the complete and readable profiles are accepted, before any source read", async () => {
  const root = await tempRoot("claude-profiles-");
  try {
    const home = path.join(root, "home");
    await writeClaudeCodeFixture(home);
    const sources = (await discoverClaudeCodeSessions(home)).sessions.map((entry) => entry.file);
    const before = await hashSources(sources);
    for (const exportProfile of ["constructor", "toString", "__proto__", "hasOwnProperty", "unknown", "", 1, null]) {
      const out = path.join(root, `invalid-${String(exportProfile) || "empty"}`);
      const { result, reads } = await withSourceReads(path.join(home, "projects"), () => exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", exportProfile }));
      assert.equal(result.error?.code, "INVALID_EXPORT_PROFILE", `${String(exportProfile)} is rejected`);
      assert.deepEqual(reads, [], `${String(exportProfile)}: no transcript is read`);
      await assert.rejects(fs.access(out), `${String(exportProfile)}: no output is created`);
    }
    // Controls: both profiles with their Raw semantics; no option means complete.
    const defaulted = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "default"), scope: "all" });
    assert.equal(defaulted.exportProfile, "complete");
    const complete = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "complete"), scope: "all", exportProfile: "complete" });
    for (const row of complete.rows) {
      const source = sources.find((file) => path.basename(file) === row.source_file_name && path.basename(path.dirname(file)) === row.project_storage_dir);
      assert.deepEqual(await fs.readFile(path.join(root, "complete", row.raw_export_file)), await fs.readFile(source));
    }
    const readable = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "readable"), scope: "all", exportProfile: "readable" });
    assert.ok(readable.rows.every((row) => row.raw_export_file === "" && row.raw_copy_status === "NOT_INCLUDED"));
    await assert.rejects(fs.access(path.join(root, "readable", "raw")));
    assert.deepEqual(await hashSources(sources), before);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the output folder is checked before any transcript content is read", async () => {
  const root = await tempRoot("claude-preflight-");
  try {
    const home = path.join(root, "home");
    await writeClaudeCodeFixture(home);
    const projects = path.join(home, "projects");
    const sources = (await discoverClaudeCodeSessions(home)).sessions.map((entry) => entry.file);
    const before = await hashSources(sources);
    const existingFile = path.join(root, "existing.txt");
    await fs.writeFile(existingFile, "synthetic existing file\n");
    const realTarget = path.join(root, "real-target");
    await fs.mkdir(realTarget);
    const aliasRoot = path.join(root, "alias");
    await fs.symlink(realTarget, aliasRoot, "junction");
    const invalid = [
      ["an existing file", existingFile],
      ["a folder behind a link or junction", path.join(aliasRoot, "out")],
      ["a folder inside the source", path.join(projects, "out")],
      ["a folder above the source", home],
    ];
    for (const [name, outputDirectory] of invalid) {
      const { result, reads } = await withSourceReads(projects, () => exportClaudeCodeArchive({ claudeHome: home, outputDirectory, scope: "project", project: ALPHA_CWD }));
      assert.ok(result.error, `${name} is rejected`);
      assert.deepEqual(reads.map((read) => path.basename(read.file)), [], `${name}: no transcript is read`);
    }
    assert.equal(await fs.readFile(existingFile, "utf8"), "synthetic existing file\n", "the existing target file is unchanged");
    assert.deepEqual(await fs.readdir(realTarget), [], "nothing is created behind the link");
    await assert.rejects(fs.access(path.join(projects, "out")));
    assert.deepEqual(await hashSources(sources), before);

    // A project that matches nothing leaves no created folder behind.
    const none = path.join(root, "none");
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: none, scope: "project", project: "/work/unknown" }), { code: "NO_PROJECT_MATCH" });
    await assert.rejects(fs.access(none));

    // Control: a valid folder. The other project's transcript is read only up
    // to its first recorded working directory, the selected ones completely.
    const beta = sources.find((file) => path.basename(path.dirname(file)) === "-work-beta");
    await fs.appendFile(beta, `${JSON.stringify({ type: "user", uuid: "padding", sessionId: "padding", message: { role: "user", content: "p".repeat(512 * 1024) } })}\n`);
    const betaSize = (await fs.stat(beta)).size;
    const { result, reads } = await withSourceReads(projects, () => exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "valid"), scope: "project", project: ALPHA_CWD }));
    assert.ifError(result.error);
    assert.equal(result.value.exportedSessionCount, 2);
    const betaBytes = reads.filter((read) => normalizeForCompare(read.file) === normalizeForCompare(beta) && read.stream).reduce((sum, read) => sum + read.stream.bytesRead, 0);
    assert.ok(betaBytes > 0 && betaBytes < betaSize / 2, `the other project is only routed (${betaBytes} of ${betaSize} bytes)`);
    assert.ok(reads.some((read) => path.basename(path.dirname(read.file)) === "-work-alpha"), "the selected sessions are read");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("companion folders behind links or junctions are reported, not counted", async () => {
  const root = await tempRoot("claude-companions-");
  try {
    const home = path.join(root, "home");
    const projects = path.join(home, "projects");
    const foreign = path.join(root, "foreign");
    const foreignFiles = async (count) => {
      await fs.mkdir(path.join(foreign, "subagents"), { recursive: true });
      await fs.mkdir(path.join(foreign, "tool-results"), { recursive: true });
      for (let index = 0; index < count; index += 1) {
        await fs.writeFile(path.join(foreign, `agent-${index}.jsonl`), "{}\n");
        await fs.writeFile(path.join(foreign, "subagents", `agent-${index}.jsonl`), "{}\n");
        await fs.writeFile(path.join(foreign, "tool-results", `result-${index}.txt`), "x\n");
      }
    };
    await foreignFiles(3);
    const ids = {
      control: "f1111111-1111-4111-8111-111111111111",
      rootLink: "f2222222-2222-4222-8222-222222222222",
      subagentsLink: "f3333333-3333-4333-8333-333333333333",
      toolResultsLink: "f4444444-4444-4444-8444-444444444444",
    };
    const folder = path.join(projects, "-work-alpha");
    for (const id of Object.values(ids)) await writeJsonl(path.join(folder, `${id}.jsonl`), minimalSession(id, ALPHA_CWD));
    // Control: regular companion folders are counted.
    await fs.mkdir(path.join(folder, ids.control, "subagents"), { recursive: true });
    await fs.mkdir(path.join(folder, ids.control, "tool-results"));
    await fs.writeFile(path.join(folder, ids.control, "subagents", "agent-a.jsonl"), "{}\n");
    await fs.writeFile(path.join(folder, ids.control, "subagents", "agent-b.jsonl"), "{}\n");
    await fs.writeFile(path.join(folder, ids.control, "tool-results", "r.txt"), "x\n");
    // The companion root, its subagents folder and its tool-results folder as junctions.
    await fs.symlink(foreign, path.join(folder, ids.rootLink), "junction");
    await fs.mkdir(path.join(folder, ids.subagentsLink));
    await fs.symlink(path.join(foreign, "subagents"), path.join(folder, ids.subagentsLink, "subagents"), "junction");
    await fs.mkdir(path.join(folder, ids.toolResultsLink));
    await fs.symlink(path.join(foreign, "tool-results"), path.join(folder, ids.toolResultsLink, "tool-results"), "junction");

    const expected = {
      [ids.control]: [2, 1, []],
      [ids.rootLink]: [null, null, [{ path: `-work-alpha/${ids.rootLink}`, reason: "LINK" }]],
      [ids.subagentsLink]: [null, 0, [{ path: `-work-alpha/${ids.subagentsLink}/subagents`, reason: "LINK" }]],
      [ids.toolResultsLink]: [0, null, [{ path: `-work-alpha/${ids.toolResultsLink}/tool-results`, reason: "LINK" }]],
    };
    const check = async (out) => {
      const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, out), scope: "all" });
      const manifestText = await fs.readFile(result.manifestPath, "utf8");
      assert.ok(!manifestText.includes("foreign"), "no link target is named");
      for (const row of JSON.parse(manifestText).sessions) {
        assert.deepEqual([row.subagent_transcripts_not_included, row.spilled_tool_results_not_included, row.companion_paths_not_inspected], expected[row.source_session_id], row.source_session_id);
        const markdown = decodeEntities(await fs.readFile(path.join(root, out, row.markdown_file), "utf8"));
        assert.equal(/were not inspected because they are links/.test(markdown), row.source_session_id !== ids.control);
        assert.ok(!markdown.includes("foreign"));
      }
    };
    await check("first");
    // Changing the foreign folders does not produce counted values.
    await foreignFiles(7);
    await check("second");

    // A directory symbolic link is treated like a junction where the system allows creating one.
    try {
      await fs.rm(path.join(folder, ids.rootLink));
      await fs.symlink(foreign, path.join(folder, ids.rootLink), "dir");
      const [session] = (await discoverClaudeCodeSessions(home)).sessions.filter((entry) => entry.fileSessionId === ids.rootLink);
      assert.deepEqual([session.subagentTranscripts, session.spilledToolResults, session.companionPathsNotInspected], expected[ids.rootLink]);
    } catch (error) {
      if (error?.code !== "EPERM") throw error;
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("inventory metadata stays within a per-session and an overall budget", async () => {
  assert.deepEqual(SESSION_METADATA_LIMITS, { maxDistinctValues: 1024, maxBytes: 256 * 1024 });
  assert.equal(MAX_INVENTORY_METADATA_BYTES, 64 * 1024 * 1024);
  const root = await tempRoot("claude-metadata-");
  try {
    const home = path.join(root, "home");
    const folder = path.join(home, "projects", "-work-alpha");
    const record = (id, extra = {}) => ({ type: "user", uuid: `u-${extra.version || "x"}`, parentUuid: null, sessionId: id, cwd: ALPHA_CWD, timestamp: "2026-12-04T09:00:00.000Z", message: { role: "user", content: "x" }, ...extra });
    const meta = async (id, records, limits) => {
      const file = path.join(folder, `${id}.jsonl`);
      await writeJsonl(file, records);
      const discovered = (await discoverClaudeCodeSessions(home)).sessions.find((entry) => entry.fileSessionId === id);
      return readClaudeCodeSessionMeta(discovered, { limits });
    };

    // Control: thousands of repeated identical values cost one value each.
    const repeated = "a1111111-1111-4111-8111-111111111111";
    const same = await meta(repeated, Array.from({ length: 5000 }, () => record(repeated, { version: "2.1.0" })));
    assert.deepEqual([same.sessionIds, same.cwds, same.versions], [[repeated], [ALPHA_CWD], ["2.1.0"]]);
    assert.equal(same.metadataBytes, Buffer.byteLength(repeated) + Buffer.byteLength(ALPHA_CWD) + Buffer.byteLength("2.1.0"));
    await fs.rm(path.join(folder, `${repeated}.jsonl`));

    // Many distinct values: the session ID and cwd plus 1022 versions fit 1024 values; one more does not.
    const many = "a2222222-2222-4222-8222-222222222222";
    const versions = (count) => Array.from({ length: count }, (_, index) => record(many, { version: `v${index}` }));
    assert.equal((await meta(many, versions(1022))).versions.length, 1022);
    await assert.rejects(meta(many, versions(1023)), { code: "SESSION_METADATA_LIMIT" });

    // Byte limit with UTF-8 multibyte values: bytes count, not characters.
    const bytesId = "a3333333-3333-4333-8333-333333333333";
    const wide = "版本-äöü-🙂";
    const total = Buffer.byteLength(bytesId) + Buffer.byteLength(ALPHA_CWD) + Buffer.byteLength(wide);
    assert.ok(total > bytesId.length + ALPHA_CWD.length + wide.length);
    assert.equal((await meta(bytesId, [record(bytesId, { version: wide })], { maxBytes: total })).metadataBytes, total);
    await assert.rejects(meta(bytesId, [record(bytesId, { version: wide })], { maxBytes: total - 1 }), { code: "SESSION_METADATA_LIMIT" });
    await assert.rejects(meta(bytesId, [record(bytesId, { version: wide })], { maxBytes: SESSION_METADATA_LIMITS.maxBytes + 1 }), RangeError);

    // Regular error path: the export stops, sources stay unchanged, no output remains.
    await fs.rm(path.join(folder, `${bytesId}.jsonl`));
    await writeJsonl(path.join(folder, `${many}.jsonl`), versions(1100));
    const sources = (await discoverClaudeCodeSessions(home)).sessions.map((entry) => entry.file);
    const before = await hashSources(sources);
    const out = path.join(root, "out");
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all" }), { code: "SESSION_METADATA_LIMIT" });
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "project", project: ALPHA_CWD }), { code: "SESSION_METADATA_LIMIT" });
    await assert.rejects(listClaudeCodeProjects({ claudeHome: home }), { code: "SESSION_METADATA_LIMIT" });
    await assert.rejects(fs.access(out));
    assert.deepEqual(await hashSources(sources), before);

    // The overall budget across sessions, at its boundary. Every kept session
    // is charged for its whole inventory entry (see the zero-cost test below).
    await writeJsonl(path.join(folder, `${many}.jsonl`), versions(3));
    const second = "a4444444-4444-4444-8444-444444444444";
    await writeJsonl(path.join(folder, `${second}.jsonl`), [record(second, { version: "v0" })]);
    const entries = (await discoverClaudeCodeSessions(home)).sessions;
    const metas = await Promise.all(entries.map((entry) => readClaudeCodeSessionMeta(entry)));
    const inventoryBytes = metas.reduce((total, entry) => total + inventoryEntryBytes(entry), 0);
    assert.ok(metas.every((entry) => inventoryEntryBytes(entry) > INVENTORY_BYTES_PER_SESSION + entry.metadataBytes + Buffer.byteLength(entry.file)));
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", metadataLimits: { maxInventoryBytes: inventoryBytes - 1 } }), { code: "INVENTORY_METADATA_LIMIT" });
    await assert.rejects(fs.access(out));
    const fits = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", metadataLimits: { maxInventoryBytes: inventoryBytes } });
    assert.equal(fits.exportedSessionCount, 2);
    assert.deepEqual(fits.rows.find((row) => row.source_session_id === many).claude_code_versions, ["v0", "v1", "v2"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("archive keys are unique even when a recorded ID looks like a derived key", async () => {
  assert.deepEqual(assignArchiveKeys(["r", "r", "r~1"]), ["r~2", "r~3", "r~1"]);
  assert.deepEqual(assignArchiveKeys(["r", "r~1", "r", "r~2", "r~4"]), ["r~3", "r~1", "r~5", "r~2", "r~4"]);
  assert.deepEqual(assignArchiveKeys(["a", "b", "c"]), ["a", "b", "c"], "unique IDs keep their own key");
  assert.deepEqual(assignArchiveKeys(["a", "a"]), ["a~1", "a~2"], "the usual suffixes stay");

  const root = await tempRoot("claude-keys-");
  try {
    const home = path.join(root, "home");
    const id = "c9999999-9999-4999-8999-999999999999";
    const other = "c8888888-8888-4888-8888-888888888888";
    const withImage = (recordedId) => [
      { type: "user", uuid: `${recordedId}-u`, parentUuid: null, sessionId: recordedId, cwd: ALPHA_CWD, timestamp: "2026-12-04T09:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "Image." }, { type: "image", source: { type: "base64", media_type: "image/png", data: USER_PNG_BASE64 } }] } },
    ];
    // Two copies of one session and a third transcript whose records name "<id>~1".
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${id}.jsonl`), withImage(id));
    await writeJsonl(path.join(home, "projects", "-work-copy", `${id}.jsonl`), withImage(id));
    await writeJsonl(path.join(home, "projects", "-work-alpha", `${other}.jsonl`), withImage(`${id}~1`));
    const sources = (await discoverClaudeCodeSessions(home)).sessions.map((entry) => entry.file);
    const before = await hashSources(sources);
    const out = path.join(root, "out");
    const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all" });
    assert.deepEqual(await hashSources(sources), before);
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
    assert.equal(manifest.sessions.length, 3, "no session is merged");
    const keys = manifest.sessions.map((row) => row.session_id);
    assert.equal(new Set(keys).size, 3, `keys are unique: ${keys.join(", ")}`);
    assert.deepEqual(manifest.sessions.map((row) => row.source_session_id).sort(), [id, id, `${id}~1`].sort(), "recorded IDs are kept");
    assert.equal(manifest.sessions.find((row) => row.source_file_name === `${other}.jsonl`).session_id, `${id}~1`);
    assert.equal(new Set(manifest.sessions.map((row) => row.raw_export_file)).size, 3);
    for (const row of manifest.sessions) {
      const source = sources.find((file) => path.basename(file) === row.source_file_name && path.basename(path.dirname(file)) === row.project_storage_dir);
      assert.deepEqual(await fs.readFile(path.join(out, row.raw_export_file)), await fs.readFile(source));
    }
    const assets = JSON.parse(await fs.readFile(path.join(out, "assets", "manifest.json"), "utf8"));
    const useKeys = assets.assets.flatMap((asset) => asset.uses.map((use) => use.session_id));
    assert.deepEqual(useKeys.sort(), [...keys].sort(), "each asset use names exactly one session");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("project routing reads only a bounded prefix and counts every session without a working directory once", async () => {
  assert.equal(ROUTE_READ_LIMIT_BYTES, 16 * 1024 * 1024);
  const root = await tempRoot("claude-routing-");
  try {
    const home = path.join(root, "home");
    const projects = path.join(home, "projects");
    const budget = 256 * 1024;
    const chunk = 64 * 1024;
    const padding = (id, index) => ({ type: "file-history-snapshot", messageId: `${id}-p${index}`, snapshot: { note: "p".repeat(300 * 1024) } });
    const late = (id, cwd) => [padding(id, 1), padding(id, 2), ...minimalSession(id, cwd)];
    const short = (id) => [{ type: "user", uuid: `${id}-u`, parentUuid: null, sessionId: id, timestamp: "2026-12-04T09:00:00.000Z", message: { role: "user", content: "Short prompt without a working directory." } }];
    const ids = {
      alpha: "d1111111-1111-4111-8111-111111111111",
      alphaLate: "d2222222-2222-4222-8222-222222222222",
      sharedForeign: "d3333333-3333-4333-8333-333333333333",
      bigNoCwd: "d4444444-4444-4444-8444-444444444444",
      shortSame: "d5555555-5555-4555-8555-555555555555",
      shortOther: "d6666666-6666-4666-8666-666666666666",
      betaEarly: "d7777777-7777-4777-8777-777777777777",
    };
    const alphaFolder = path.join(projects, "-work-alpha");
    const otherFolder = path.join(projects, "-work-gamma");
    // Control: the selected session records its working directory at once.
    await writeJsonl(path.join(alphaFolder, `${ids.alpha}.jsonl`), minimalSession(ids.alpha, ALPHA_CWD));
    // A session that does belong to the selection, but records its working directory late.
    await writeJsonl(path.join(alphaFolder, `${ids.alphaLate}.jsonl`), late(ids.alphaLate, ALPHA_CWD));
    // Same storage folder: another project's late transcript and a large one without any working directory.
    await writeJsonl(path.join(alphaFolder, `${ids.sharedForeign}.jsonl`), late(ids.sharedForeign, BETA_CWD));
    await writeJsonl(path.join(alphaFolder, `${ids.bigNoCwd}.jsonl`), [padding(ids.bigNoCwd, 1), padding(ids.bigNoCwd, 2), padding(ids.bigNoCwd, 3)]);
    // Short transcripts without a working directory, in the same and in another folder.
    await writeJsonl(path.join(alphaFolder, `${ids.shortSame}.jsonl`), short(ids.shortSame));
    await writeJsonl(path.join(otherFolder, `${ids.shortOther}.jsonl`), short(ids.shortOther));
    // Control: another project's working directory, recorded at once.
    await writeJsonl(path.join(otherFolder, `${ids.betaEarly}.jsonl`), minimalSession(ids.betaEarly, BETA_CWD));
    const discovered = (await discoverClaudeCodeSessions(home)).sessions;
    const fileOf = (id) => discovered.find((entry) => entry.fileSessionId === id).file;
    const sizeOf = async (id) => (await fs.stat(fileOf(id))).size;
    const before = await hashSources(discovered.map((entry) => entry.file));
    const unassigned = [ids.alphaLate, ids.sharedForeign, ids.bigNoCwd, ids.shortSame, ids.shortOther];

    // Routes of single transcripts.
    const route = (id) => readClaudeCodeSessionRoute(discovered.find((entry) => entry.fileSessionId === id), { maxReadBytes: budget });
    assert.deepEqual(await route(ids.alpha), { ...discovered.find((entry) => entry.fileSessionId === ids.alpha), cwd: ALPHA_CWD, routeUnresolved: false });
    for (const id of [ids.alphaLate, ids.sharedForeign, ids.bigNoCwd]) assert.equal((await route(id)).routeUnresolved, true, id);
    for (const id of [ids.shortSame, ids.shortOther]) assert.deepEqual([(await route(id)).cwd, (await route(id)).routeUnresolved], ["", false], id);
    await assert.rejects(readClaudeCodeSessionRoute(discovered[0], { maxReadBytes: ROUTE_READ_LIMIT_BYTES + 1 }), RangeError);
    // The shared reader's read budget is optional, validated and streaming-only.
    await assert.rejects(streamSessionRecords(fileOf(ids.alpha), { maxSourceBytes: 0 }).next(), RangeError);
    await assert.rejects(streamSessionRecords(fileOf(ids.alpha), { maxSourceBytes: 1, implementation: "legacy-reference" }).next(), TypeError);
    await assert.rejects(async () => { for await (const _ of streamSessionRecords(fileOf(ids.bigNoCwd), { maxSourceBytes: budget })); }, { code: "SESSION_READ_LIMIT" });

    const out = path.join(root, "out");
    const { result, reads } = await withSourceReads(projects, () => exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "project", project: ALPHA_CWD, maxRouteReadBytes: budget }));
    assert.ifError(result.error);
    assert.deepEqual(result.value.rows.map((row) => row.source_session_id), [ids.alpha], "only the early matching session is exported");
    const readsOf = (id) => reads.filter((read) => normalizeForCompare(read.file) === normalizeForCompare(fileOf(id)));
    // Every session without a working directory is read once: no second content pass, no full hash read.
    for (const id of unassigned) {
      const own = readsOf(id);
      assert.equal(own.length, 1, `${id} is read exactly once`);
      const limit = Math.min(await sizeOf(id), budget + chunk);
      assert.ok(own[0].stream && own[0].stream.bytesRead <= limit, `${id} is read within the budget (${own[0].stream?.bytesRead} bytes)`);
    }
    for (const id of [ids.alphaLate, ids.sharedForeign, ids.bigNoCwd]) assert.ok(readsOf(id)[0].stream.bytesRead < await sizeOf(id), `${id} is not read to its end`);
    // Control: another project's early working directory is routed once and not counted.
    assert.equal(readsOf(ids.betaEarly).length, 1);
    assert.ok(readsOf(ids.alpha).length > 1, "the selected session is read completely");

    // Manifest, result and README carry the same count and name no unassigned session.
    const manifestText = await fs.readFile(result.value.manifestPath, "utf8");
    const readme = await fs.readFile(path.join(out, "README.txt"), "utf8");
    assert.equal(result.value.sessionsNotRouted, unassigned.length);
    assert.equal(JSON.parse(manifestText).sessions_not_routed, unassigned.length);
    assert.match(readme, new RegExp(`Transcripts not assigned to a project: ${unassigned.length} \\(no working directory recorded within their first 16 MiB`));
    const outputText = [manifestText, readme, await fs.readFile(path.join(out, "index.md"), "utf8"), await fs.readFile(path.join(out, "index.html"), "utf8")].join("\n");
    for (const hidden of [...unassigned, ids.betaEarly, "-work-gamma", BETA_CWD]) assert.ok(!outputText.includes(JSON.stringify(hidden).slice(1, -1)) && !outputText.includes(hidden), `${hidden} is not named`);

    // --all processes every session completely and counts nothing as unassigned.
    const all = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "all"), scope: "all", maxRouteReadBytes: budget });
    assert.equal(all.exportedSessionCount, 7);
    assert.equal(all.sessionsNotRouted, 0);
    assert.equal(JSON.parse(await fs.readFile(all.manifestPath, "utf8")).sessions_not_routed, 0);
    const alphaLateRow = all.rows.find((row) => row.source_session_id === ids.alphaLate);
    assert.deepEqual(alphaLateRow.project_paths, [ALPHA_CWD]);
    assert.deepEqual(await fs.readFile(path.join(root, "all", alphaLateRow.raw_export_file)), await fs.readFile(fileOf(ids.alphaLate)), "the late session is complete in --all");

    // No project match: the hint counts the unassigned sessions; an own new
    // folder is removed, an existing one is kept.
    const unknown = path.resolve("/work/unknown");
    const hint = new RegExp(`${unassigned.length} transcript\\(s\\) record no working directory within their first 16 MiB`);
    const none = path.join(root, "none");
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: none, scope: "project", project: unknown, maxRouteReadBytes: budget }), (error) => error.code === "NO_PROJECT_MATCH" && hint.test(error.message));
    await assert.rejects(fs.access(none));
    const existing = path.join(root, "existing");
    await fs.mkdir(existing);
    await fs.writeFile(path.join(existing, "keep.txt"), "synthetic\n");
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: existing, scope: "project", project: unknown, maxRouteReadBytes: budget }), (error) => error.code === "NO_PROJECT_MATCH" && hint.test(error.message));
    assert.deepEqual(await fs.readdir(existing), ["keep.txt"]);

    // With the default budget the late working directories are found; only the short transcripts stay unassigned.
    const full = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "full"), scope: "project", project: ALPHA_CWD });
    assert.deepEqual(full.rows.map((row) => row.source_session_id).sort(), [ids.alpha, ids.alphaLate].sort());
    assert.equal(full.sessionsNotRouted, 3);
    assert.deepEqual(await hashSources(discovered.map((entry) => entry.file)), before);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("every kept session is charged to the overall inventory budget", async () => {
  assert.equal(INVENTORY_BYTES_PER_SESSION, 512);
  const root = await tempRoot("claude-inventory-");
  try {
    const home = path.join(root, "home");
    const folder = path.join(home, "projects", "-work-alpha");
    // Sessions that record none of the four budgeted kinds (session ID, cwd, version, model).
    const bare = (uuid) => [{ type: "user", uuid, parentUuid: null, timestamp: "2026-12-04T09:00:00.000Z", message: { role: "user", content: "Synthetic prompt without metadata." } }];
    await writeJsonl(path.join(folder, "e1111111-1111-4111-8111-111111111111.jsonl"), bare("e1-u"));
    await writeJsonl(path.join(folder, "e2222222-2222-4222-8222-222222222222.jsonl"), bare("e2-u"));
    const entries = (await discoverClaudeCodeSessions(home)).sessions;
    const sources = entries.map((entry) => entry.file);
    const before = await hashSources(sources);
    const metas = await Promise.all(entries.map((entry) => readClaudeCodeSessionMeta(entry)));
    for (const meta of metas) {
      assert.equal(meta.metadataBytes, 0, "none of the four kinds is recorded");
      const kept = Buffer.byteLength(meta.title) + Buffer.byteLength(meta.file) + Buffer.byteLength(meta.fileSessionId) + Buffer.byteLength(meta.id) + Buffer.byteLength(meta.fileSha256);
      assert.ok(inventoryEntryBytes(meta) >= INVENTORY_BYTES_PER_SESSION + kept, "the kept entry is charged");
    }
    const total = metas.reduce((sum, meta) => sum + inventoryEntryBytes(meta), 0);
    const out = path.join(root, "out");
    // The counter-check from the scan: one byte no longer admits two sessions.
    for (const maxInventoryBytes of [1, total - 1]) {
      await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", metadataLimits: { maxInventoryBytes } }), { code: "INVENTORY_METADATA_LIMIT" });
      await assert.rejects(listClaudeCodeProjects({ claudeHome: home, metadataLimits: { maxInventoryBytes } }), { code: "INVENTORY_METADATA_LIMIT" });
    }
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "project", project: ALPHA_CWD, metadataLimits: { maxInventoryBytes: 1 } }), { code: "INVENTORY_METADATA_LIMIT" }, "routing entries are charged too");
    await assert.rejects(fs.access(out));
    assert.deepEqual(await hashSources(sources), before);
    // Controls: the exact boundary and the default limit.
    assert.equal((await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", metadataLimits: { maxInventoryBytes: total } })).exportedSessionCount, 2);
    assert.equal((await listClaudeCodeProjects({ claudeHome: home })).projects.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("archive keys use one form in the session and the asset manifest", async () => {
  const uuid = "f0000000-0000-4000-8000-000000000000";
  assert.equal(archiveKeyBase({ id: "r", fileSessionId: uuid }), "r");
  assert.equal(archiveKeyBase({ id: "x".repeat(MAX_RECORDED_KEY_LENGTH), fileSessionId: uuid }), "x".repeat(MAX_RECORDED_KEY_LENGTH));
  for (const id of [" r", "r ", " r", "a/b", "a\\b", "a:b", "a\u0001b", "a\u007fb", "x".repeat(MAX_RECORDED_KEY_LENGTH + 1)]) {
    assert.equal(archiveKeyBase({ id, fileSessionId: uuid }), uuid, JSON.stringify(id));
  }
  assert.throws(() => assignArchiveKeys([" a"]), { code: "ARCHIVE_KEY_INVALID" });
  assert.throws(() => assignArchiveKeys(["x".repeat(256), "x".repeat(256)]), { code: "ARCHIVE_KEY_INVALID" }, "a derived key must stay a valid reference");

  const root = await tempRoot("claude-key-form-");
  try {
    const home = path.join(root, "home");
    const files = {
      padded: "f1111111-1111-4111-8111-111111111111",
      plainA: "f2222222-2222-4222-8222-222222222222",
      plainB: "f3333333-3333-4333-8333-333333333333",
      slash: "f4444444-4444-4444-8444-444444444444",
      long: "f5555555-5555-4555-8555-555555555555",
    };
    const recorded = { padded: " shared ", plainA: "shared", plainB: "shared", slash: "a/b", long: "z".repeat(200) };
    const withImage = (recordedId) => [
      { type: "user", uuid: "k-u", parentUuid: null, sessionId: recordedId, cwd: ALPHA_CWD, timestamp: "2026-12-04T09:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "Image." }, { type: "image", source: { type: "base64", media_type: "image/png", data: USER_PNG_BASE64 } }] } },
    ];
    for (const [name, file] of Object.entries(files)) await writeJsonl(path.join(home, "projects", "-work-alpha", `${file}.jsonl`), withImage(recorded[name]));
    const sources = (await discoverClaudeCodeSessions(home)).sessions.map((entry) => entry.file);
    const before = await hashSources(sources);
    const out = path.join(root, "out");
    const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all" });
    assert.deepEqual(await hashSources(sources), before);
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
    const byFile = Object.fromEntries(manifest.sessions.map((row) => [row.source_file_name.replace(".jsonl", ""), row]));
    assert.equal(byFile[files.padded].session_id, files.padded, "outer whitespace: the file UUID is the key");
    assert.equal(byFile[files.slash].session_id, files.slash);
    assert.equal(byFile[files.long].session_id, files.long);
    assert.deepEqual([byFile[files.plainA].session_id, byFile[files.plainB].session_id].sort(), ["shared~1", "shared~2"]);
    for (const [name, file] of Object.entries(files)) assert.equal(byFile[file].source_session_id, recorded[name], "the recorded ID is kept");
    const keys = manifest.sessions.map((row) => row.session_id);
    assert.equal(new Set(keys).size, keys.length);
    const assets = JSON.parse(await fs.readFile(path.join(out, "assets", "manifest.json"), "utf8"));
    const useKeys = assets.assets.flatMap((asset) => asset.uses.map((use) => use.session_id));
    assert.deepEqual(useKeys.sort(), [...keys].sort(), "every asset use names exactly the key of its session row");
    for (const row of manifest.sessions) {
      const source = sources.find((file) => path.basename(file) === row.source_file_name);
      assert.deepEqual(await fs.readFile(path.join(out, row.raw_export_file)), await fs.readFile(source));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("branch points are counted within a bounded set of prompt parents", async () => {
  assert.deepEqual(PROMPT_PARENT_LIMITS, { maxDistinctParents: 262144, maxBytes: 16 * 1024 * 1024 });
  const root = await tempRoot("claude-branches-");
  try {
    const home = path.join(root, "home");
    const prompts = (id, parents) => parents.map((parent, index) => ({ type: "user", uuid: `${id}-u${index}`, parentUuid: parent, sessionId: id, cwd: ALPHA_CWD, timestamp: `2026-12-04T09:00:${String(index).padStart(2, "0")}.000Z`, message: { role: "user", content: `Prompt ${index}.` } }));
    const sessions = {
      "b1111111-1111-4111-8111-111111111111": ["p1", "p1", "p1", "p2", "p2", "p3"],
      "b2222222-2222-4222-8222-222222222222": ["p1", "p1", "p1", "p2", "p2", "p3", "p4"],
      "b3333333-3333-4333-8333-333333333333": ["q".repeat(100), "q".repeat(100), "r".repeat(100)],
    };
    const [a, b, c] = Object.keys(sessions);
    for (const [id, parents] of Object.entries(sessions)) await writeJsonl(path.join(home, "projects", "-work-alpha", `${id}.jsonl`), prompts(id, parents));
    const branchPoints = async (name, promptParentLimits) => {
      const result = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, name), scope: "all", promptParentLimits });
      const counts = {};
      for (const row of result.rows) {
        counts[row.source_session_id] = row.branch_points;
        const markdown = await fs.readFile(path.join(root, name, row.markdown_file), "utf8");
        assert.equal(/Branch points were not counted/.test(markdown), row.branch_points === null, `${name}: ${row.source_session_id}`);
      }
      return counts;
    };
    // Controls: a parent with three prompts is one branch point; the default limits fit.
    assert.deepEqual(await branchPoints("default"), { [a]: 2, [b]: 2, [c]: 1 });
    assert.deepEqual(await branchPoints("count", { maxDistinctParents: 3 }), { [a]: 2, [b]: null, [c]: 1 }, "three parents fit, four do not");
    assert.deepEqual(await branchPoints("bytes", { maxBytes: 150 }), { [a]: 2, [b]: 2, [c]: null }, "bytes of distinct parents count");
    assert.deepEqual(await branchPoints("bytes-fit", { maxBytes: 200 }), { [a]: 2, [b]: 2, [c]: 1 });
    // Invalid limits stop before anything is read or created.
    const { result, reads } = await withSourceReads(path.join(home, "projects"), () => exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "invalid"), scope: "all", promptParentLimits: { maxDistinctParents: 0 } }));
    assert.ok(result.error instanceof RangeError);
    assert.deepEqual(reads, []);
    await assert.rejects(fs.access(path.join(root, "invalid")));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("only an output folder this run created itself is removed after an early stop", async () => {
  const root = await tempRoot("claude-cleanup-");
  try {
    const source = path.join(root, "source");
    await fs.mkdir(source);
    const protection = await createSourceProtection([], [{ root: source }]);
    // The run's own empty folder is removed.
    const own = path.join(root, "parents", "own");
    const identity = await createOwnOutputDirectory(own, protection);
    assert.ok(identity);
    assert.equal(await createOwnOutputDirectory(own, protection), null, "an existing folder is never claimed");
    await removeCreatedEmptyOutput(own, identity);
    await assert.rejects(fs.access(own));
    await fs.access(path.join(root, "parents")); // created parent folders stay
    // A folder that replaced the run's folder stays.
    const replaced = path.join(root, "replaced");
    const replacedIdentity = await createOwnOutputDirectory(replaced, protection);
    await fs.rename(replaced, `${replaced}-moved`);
    await fs.mkdir(replaced);
    await removeCreatedEmptyOutput(replaced, replacedIdentity);
    await fs.access(replaced);
    // A link in its place stays, and so does its target.
    const linked = path.join(root, "linked");
    const linkedIdentity = await createOwnOutputDirectory(linked, protection);
    await fs.rename(linked, `${linked}-moved`);
    await fs.symlink(`${linked}-moved`, linked, "junction");
    await removeCreatedEmptyOutput(linked, linkedIdentity);
    await fs.access(linked);
    await fs.access(`${linked}-moved`);
    // A non-empty own folder stays.
    const filled = path.join(root, "filled");
    const filledIdentity = await createOwnOutputDirectory(filled, protection);
    await fs.writeFile(path.join(filled, "keep.txt"), "synthetic\n");
    await removeCreatedEmptyOutput(filled, filledIdentity);
    assert.equal(await fs.readFile(path.join(filled, "keep.txt"), "utf8"), "synthetic\n");

    // A parallel start creates the same new output folder first: this run
    // does not own it and leaves it in place after stopping early.
    const home = path.join(root, "home");
    await writeClaudeCodeFixture(home);
    const parallel = path.join(root, "parallel");
    const originalMkdir = fs.mkdir;
    const mkdirSpy = mock.method(fs, "mkdir", async function (directory, options) {
      if (path.resolve(String(directory)) === parallel && !options?.recursive) await originalMkdir.call(this, parallel);
      return originalMkdir.call(this, directory, options);
    });
    try {
      await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: parallel, scope: "project", project: path.resolve("/work/unknown") }), { code: "NO_PROJECT_MATCH" });
    } finally {
      mkdirSpy.mock.restore();
    }
    assert.deepEqual(await fs.readdir(parallel), [], "the parallel run's folder stays");
    // Controls: a pre-existing empty folder stays; a folder created by this run is removed.
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: parallel, scope: "project", project: path.resolve("/work/unknown") }), { code: "NO_PROJECT_MATCH" });
    await fs.access(parallel);
    const fresh = path.join(root, "fresh");
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: fresh, scope: "project", project: path.resolve("/work/unknown") }), { code: "NO_PROJECT_MATCH" });
    await assert.rejects(fs.access(fresh));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("pilot CLI reports usage errors and exports with JSON output", async () => {
  const root = await tempRoot("claude-cli-");
  try {
    const home = path.join(root, "home");
    await writeClaudeCodeFixture(home);
    const cli = path.resolve("bin/export-claude-code-chats.mjs");
    await assert.rejects(execute(process.execPath, [cli, "--all"]), (error) => error.code === 2 && /--out/.test(error.stderr));
    await assert.rejects(execute(process.execPath, [cli, "--bogus"]), (error) => error.code === 2);
    const { stdout } = await execute(process.execPath, [cli, "--claude-home", home, "--all", "--out", path.join(root, "out"), "--format", "pdf", "--json"]);
    const summary = JSON.parse(stdout);
    assert.equal(summary.exportedSessionCount, 3);
    assert.deepEqual(summary.formats, { raw: true, markdown: true, html: true, docx: false, pdf: true, attachments: true });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("discovery keeps only budgeted entries and lists each folder one entry at a time", async () => {
  const root = await tempRoot("claude-discovery-");
  try {
    const home = path.join(root, "home");
    const projects = path.join(home, "projects");
    const folder = path.join(projects, "-work-alpha");
    const id = "e1111111-1111-4111-8111-111111111111";
    await writeJsonl(path.join(folder, `${id}.jsonl`), minimalSession(id, ALPHA_CWD));
    // A companion folder with many files: they are counted, never kept.
    await fs.mkdir(path.join(folder, id, "tool-results"), { recursive: true });
    for (let index = 0; index < 40; index += 1) await fs.writeFile(path.join(folder, id, "tool-results", `r-${index}.txt`), "x\n");
    // Skipped sources, including a long name with multibyte characters.
    const skippedNames = Array.from({ length: 60 }, (_, index) => `${id}.orphaned-${String(index).padStart(2, "0")}.jsonl`);
    skippedNames.push(`${"\u00e4".repeat(60)}-${String.fromCodePoint(0x1f600).repeat(20)}.jsonl`);
    for (const name of skippedNames) await fs.writeFile(path.join(folder, name), "{}\n");
    // Unrelated files are listed but not kept.
    for (let index = 0; index < 30; index += 1) await fs.writeFile(path.join(folder, `note-${index}.txt`), "x\n");
    const folderSize = 1 + 1 + skippedNames.length + 30;

    const kept = [folder, path.join(folder, `${id}.jsonl`), path.join(folder, id), ...skippedNames.map((name) => path.join(folder, name))];
    const keptBytes = kept.reduce((total, entry) => total + discoveryEntryBytes(entry), 0);
    assert.equal(discoveryEntryBytes(skippedNames.at(-1)), DISCOVERY_BYTES_PER_ENTRY + 120 + 1 + 80 + 6, "names count by their UTF-8 length (207 bytes, within the 255-byte name limit of common filesystems)");

    // A normal inventory: complete, deterministic and with exact companion counts.
    const normal = await discoverClaudeCodeSessions(home);
    assert.equal(normal.sessions.length, 1);
    assert.equal(normal.sessions[0].spilledToolResults, 40);
    assert.deepEqual(normal.skipped.map((entry) => path.basename(entry.path)), [...skippedNames].sort((left, right) => left < right ? -1 : left > right ? 1 : 0));
    assert.deepEqual(await discoverClaudeCodeSessions(home), normal);
    // Exactly at both limits the inventory is the same; one entry or one byte less stops it.
    assert.deepEqual(await discoverClaudeCodeSessions(home, { limits: { maxEntries: kept.length, maxBytes: keptBytes } }), normal);
    await assert.rejects(discoverClaudeCodeSessions(home, { limits: { maxEntries: kept.length - 1 } }), { code: "DISCOVERY_LIMIT" });
    await assert.rejects(discoverClaudeCodeSessions(home, { limits: { maxBytes: keptBytes - 1 } }), { code: "DISCOVERY_LIMIT" });
    for (const limits of [{ maxEntries: 0 }, { maxEntries: DISCOVERY_LIMITS.maxEntries + 1 }, { maxBytes: 1.5 }, null]) {
      await assert.rejects(discoverClaudeCodeSessions(home, { limits }), RangeError);
    }

    // With a small budget the folder is not collected first: the listing
    // stops at the first entry beyond the budget.
    const listed = new Map();
    let readdirCalls = 0;
    const originalOpendir = fs.opendir;
    const originalReaddir = fs.readdir;
    const opendirSpy = mock.method(fs, "opendir", async function (directory, ...rest) {
      const handle = await originalOpendir.call(this, directory, ...rest);
      const key = path.relative(projects, directory) || ".";
      listed.set(key, 0);
      return {
        async *[Symbol.asyncIterator]() {
          for await (const entry of handle) {
            listed.set(key, listed.get(key) + 1);
            yield entry;
          }
        },
      };
    });
    const readdirSpy = mock.method(fs, "readdir", function (...args) {
      readdirCalls += 1;
      return originalReaddir.apply(this, args);
    });
    try {
      await assert.rejects(discoverClaudeCodeSessions(home, { limits: { maxEntries: 10 } }), (error) => error.code === "DISCOVERY_LIMIT" && /Nothing was exported or shortened/.test(error.message));
      const listedInFolder = listed.get("-work-alpha");
      assert.ok(listedInFolder >= 10 && listedInFolder < folderSize, `the folder listing stopped early (${listedInFolder} of ${folderSize})`);
      assert.equal(listed.has(path.join("-work-alpha", id, "tool-results")), false, "no companion folder is listed after the stop");
      // The companion files are listed one at a time as well.
      listed.clear();
      await discoverClaudeCodeSessions(home);
      assert.equal(listed.get(path.join("-work-alpha", id, "tool-results")), 40);
      assert.equal(readdirCalls, 0, "no folder is read as a whole");
      // Abort while a folder is listed.
      const controller = new AbortController();
      let seen = 0;
      opendirSpy.mock.mockImplementation(async function (directory, ...rest) {
        const handle = await originalOpendir.call(this, directory, ...rest);
        return { async *[Symbol.asyncIterator]() { for await (const entry of handle) { if ((seen += 1) === 3) controller.abort(); yield entry; } } };
      });
      await assert.rejects(discoverClaudeCodeSessions(home, { abortSignal: controller.signal }), { code: "EXPORT_CANCELLED" });
    } finally {
      opendirSpy.mock.restore();
      readdirSpy.mock.restore();
    }

    // Export and listing stop before any transcript is read or any folder is created.
    const out = path.join(root, "out");
    const { result, reads } = await withSourceReads(projects, () => exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", discoveryLimits: { maxEntries: 10 } }));
    assert.equal(result.error?.code, "DISCOVERY_LIMIT");
    assert.deepEqual(reads, []);
    await assert.rejects(fs.access(out));
    await assert.rejects(listClaudeCodeProjects({ claudeHome: home, discoveryLimits: { maxBytes: keptBytes - 1 } }), { code: "DISCOVERY_LIMIT" });
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", discoveryLimits: { maxEntries: -1 } }), RangeError);
    const complete = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all", discoveryLimits: { maxEntries: kept.length, maxBytes: keptBytes } });
    assert.equal(complete.exportedSessionCount, 1);
    assert.equal(JSON.parse(await fs.readFile(complete.manifestPath, "utf8")).skipped_sources.length, skippedNames.length);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the reading view counts a bounded set of omitted kinds with exact frequencies", async () => {
  const root = await tempRoot("claude-omissions-");
  try {
    const home = path.join(root, "home");
    const kinds = (count) => Array.from({ length: count }, (_, index) => ({ type: `kind-${String(index).padStart(4, "0")}`, uuid: `k${index}` }));
    const ids = { within: "e2111111-1111-4111-8111-111111111111", over: "e2222222-2222-4222-8222-222222222222", many: "e2333333-3333-4333-8333-333333333333" };
    const repeated = Array.from({ length: 500 }, (_, index) => ({ type: "kind-0000", uuid: `r${index}` }));
    const sessionWith = (id, extra) => [...minimalSession(id, ALPHA_CWD), ...extra];
    const write = async (id, records) => {
      const homeFor = path.join(root, id);
      await writeJsonl(path.join(homeFor, "projects", "-work-alpha", `${id}.jsonl`), records);
      return homeFor;
    };
    const withinHome = await write(ids.within, sessionWith(ids.within, [...kinds(8), ...repeated]));
    const overHome = await write(ids.over, sessionWith(ids.over, kinds(9)));
    const manyHome = await write(ids.many, sessionWith(ids.many, kinds(OMISSION_LIMITS.maxCategories * 2)));

    // At the limit: every kind with its exact count.
    const within = await exportClaudeCodeArchive({ claudeHome: withinHome, outputDirectory: path.join(root, "within"), scope: "all", omissionLimits: { maxCategories: 8 } });
    const omissions = JSON.parse(await fs.readFile(within.manifestPath, "utf8")).sessions[0].reading_view_omissions;
    assert.equal(Object.keys(omissions).length, 8);
    assert.equal(omissions["record:kind-0000"], 501);
    for (let index = 1; index < 8; index += 1) assert.equal(omissions[`record:kind-${String(index).padStart(4, "0")}`], 1);

    // Beyond the limit, and with many kinds under the default limit, the
    // export stops through the incomplete-generation path.
    for (const [homeFor, out, options] of [[overHome, "over", { omissionLimits: { maxCategories: 8 } }], [manyHome, "many", {}]]) {
      const sources = (await discoverClaudeCodeSessions(homeFor)).sessions.map((entry) => entry.file);
      const before = await hashSources(sources);
      const target = path.join(root, out);
      await assert.rejects(exportClaudeCodeArchive({ claudeHome: homeFor, outputDirectory: target, scope: "all", ...options }), (error) => error.code === "OMISSION_CATEGORY_LIMIT" && /Nothing was merged or dropped/.test(error.message));
      const entries = await fs.readdir(target);
      assert.ok(entries.includes("EXPORT_INCOMPLETE.txt"), entries.join(","));
      assert.ok(!entries.includes("manifest.json") && !entries.includes(".codex-export.lock"), entries.join(","));
      assert.deepEqual(await hashSources(sources), before, "sources are unchanged");
    }
    // Invalid limits are refused before any folder is created.
    for (const omissionLimits of [{ maxCategories: 0 }, { maxCategories: OMISSION_LIMITS.maxCategories + 1 }, null]) {
      const target = path.join(root, "invalid");
      await assert.rejects(exportClaudeCodeArchive({ claudeHome: withinHome, outputDirectory: target, scope: "all", omissionLimits }), RangeError);
      await assert.rejects(fs.access(target));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the --list text shows control characters of recorded values visibly, --json keeps them", async () => {
  const root = await tempRoot("claude-list-display-");
  try {
    const home = path.join(root, "home");
    const char = (code) => String.fromCharCode(code);
    const [LF, CR, TAB, ESC, BEL] = [10, 13, 9, 27, 7].map(char);
    const cwds = {
      newline: `/work/evil${LF}9${TAB}2026-01-01T00:00:00.000Z${TAB}/work/fake`,
      carriage: `/work/carriage${CR}/work/over`,
      tab: `/work/a${TAB}b`,
      ansi: `/work/ansi${ESC}[2J${ESC}]0;title${BEL}${ESC}[31mred`,
      windows: "C:\\Work\\App",
    };
    const ids = ["e3111111-1111-4111-8111-111111111111", "e3222222-2222-4222-8222-222222222222", "e3333333-3333-4333-8333-333333333333", "e3444444-4444-4444-8444-444444444444", "e3555555-5555-4555-8555-555555555555"];
    const entries = Object.entries(cwds);
    for (const [index, [, cwd]] of entries.entries()) await writeJsonl(path.join(home, "projects", `-work-${index}`, `${ids[index]}.jsonl`), minimalSession(ids[index], cwd));
    const cli = path.resolve("bin/export-claude-code-chats.mjs");

    const { stdout } = await execute(process.execPath, [cli, "--claude-home", home, "--list"]);
    const lines = stdout.split("\n").filter(Boolean);
    assert.equal(lines.length, entries.length, "one line per project");
    for (const line of lines) assert.equal(line.split("\t").length, 3, `three columns: ${JSON.stringify(line)}`);
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(stdout), "no control character but the line ends and column tabs");
    const shown = lines.map((line) => line.split("\t")[2]);
    assert.ok(shown.includes("/work/evil\\u000A9\\u00092026-01-01T00:00:00.000Z\\u0009/work/fake"));
    assert.ok(shown.includes("/work/carriage\\u000D/work/over"));
    assert.ok(shown.includes("/work/a\\u0009b"));
    assert.ok(shown.includes("/work/ansi\\u001B[2J\\u001B]0;title\\u0007\\u001B[31mred"));
    assert.ok(shown.includes("C:\\Work\\App"), "backslashes of ordinary paths are kept");

    // --json and the returned values keep the original text.
    const parsed = JSON.parse((await execute(process.execPath, [cli, "--claude-home", home, "--list", "--json"])).stdout);
    assert.deepEqual(parsed.projects.map((project) => project.cwd).sort(), Object.values(cwds).sort());
    const listed = await listClaudeCodeProjects({ claudeHome: home });
    assert.deepEqual(listed.projects.map((project) => project.cwd).sort(), Object.values(cwds).sort());
    // The original value still selects its project.
    const selected = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "out"), scope: "project", project: cwds.newline });
    assert.deepEqual(selected.rows.map((row) => row.project_paths), [[cwds.newline]]);

    // Storage folder names shown for projects without a working directory.
    assert.equal(formatProjectLine({ sessions: 2, latestTimestamp: "", cwd: "", projectStorageDirs: [`a${LF}b`, `c${ESC}[0m`, "\u00e4-ok"] }), "2\t\t(unknown) a\\u000Ab, c\\u001B[0m, \u00e4-ok");
    assert.equal(displayField(`x${char(0x9b)}y${char(0x2028)}z${char(0x202e)}`), "x\\u009By\\u2028z\\u202E");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

function paddingLines(totalBytes, tag) {
  // Metadata records of exactly totalBytes bytes, each at most 4 MiB.
  const lines = [];
  let remaining = totalBytes;
  for (let index = 0; remaining > 0; index += 1) {
    const empty = `${JSON.stringify({ type: "file-history-snapshot", messageId: `${tag}-${index}`, snapshot: { note: "" } })}\n`.length;
    const size = remaining - 4 * 1024 * 1024 > empty ? 4 * 1024 * 1024 : remaining;
    lines.push(`${JSON.stringify({ type: "file-history-snapshot", messageId: `${tag}-${index}`, snapshot: { note: "p".repeat(size - empty) } })}\n`);
    remaining -= size;
  }
  return lines.join("");
}

test("Claude history titles use complete bounded records and never select a project", async () => {
  const root = await tempRoot("claude-picker-titles-");
  try {
    const dir = path.join(root, "projects", "synthetic");
    await fs.mkdir(dir, { recursive: true });
    const write = async (n, cwd, records) => {
      const sessionId = "aaaaaaaa-2222-4222-8222-" + String(n).padStart(12, "0");
      const file = path.join(dir, sessionId + ".jsonl");
      await writeJsonl(file, [{ type: "user", cwd, sessionId, message: { content: "Opening prompt" } }, ...records]);
      return file;
    };
    const custom = customTitle => ({ type: "custom-title", customTitle });
    const ai = aiTitle => ({ type: "ai-title", aiTitle });
    const padding = { type: "file-history-snapshot", note: "x".repeat(512 * 1024) };
    const longFile = await write(1, "/one", [custom("Early title"), padding, custom("Final rename"), ai("Later generated title")]);
    await write(2, "/two", [ai("Generated only")]);
    await write(3, "/group", [custom("First chat")]);
    await write(4, "/group", [custom("Second chat")]);
    await write(5, "/middle", [padding, custom("Outside both windows"), padding]);
    await write(6, "/masked", [ai("Synthetic Bearer " + "X".repeat(40))]);
    const list = (options = {}) => listRoutableClaudeProjects({ claudeHome: root, ...options });
    const { result, reads } = await withSourceReads(dir, () => list(), { measureWindows: true });
    assert.ifError(result.error);
    const byPath = new Map(result.value.map(project => [project.cwd, project]));
    assert.equal(byPath.get("/one").sessionTitle, "Final rename");
    assert.equal(byPath.get("/two").sessionTitle, "Generated only");
    assert.equal(byPath.get("/middle").sessionTitle, "Opening prompt");
    assert.equal(byPath.get("/masked").sessionTitle, "Synthetic Bearer <REDACTED>");
    assert.equal(byPath.get("/group").sessionCount, 2);
    assert.equal(Object.hasOwn(byPath.get("/group"), "sessionTitle"), false);
    assert.equal(reads.filter(read => !read.stream).length, 4, "only singleton transcripts receive title windows");
    const physical = reads.filter(probe => probe.file === longFile);
    assert.equal(physical.find(probe => !probe.stream).bytes, 128 * 1024);
    const budget = 160 * 1024;
    const reduced = await withSourceReads(dir, () => list({ maxRouteReadBytes: budget }), { measureWindows: true });
    assert.ifError(reduced.result.error);
    const total = reduced.reads.filter(probe => probe.file === longFile)
      .reduce((n, probe) => n + (probe.stream?.bytesRead ?? probe.bytes), 0);
    assert.ok(total <= budget, "routing, physical read-ahead and extra title reads share the allowance");
    assert.equal(reduced.result.value.find(project => project.cwd === "/one").sessionTitle, "Final rename");
    const { result: limited, reads: smallReads } = await withSourceReads(dir, () => list({ maxRouteReadBytes: 512 }));
    assert.ifError(limited.error);
    assert.equal(limited.value.find(project => project.cwd === "/one").sessionTitle, "Opening prompt");
    assert.equal(smallReads.filter(read => read.file === longFile).length, 1, "read-ahead consumed the allowance; no extra title read");
    const plain = await list({ includeSessionTitles: false });
    assert.ok(plain.every(project => !Object.hasOwn(project, "sessionTitle")));
    assert.equal(plain.find(project => project.cwd === "/one").binding, byPath.get("/one").binding);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the routing budget reads every record whose line ends within it", async () => {
  const root = await tempRoot("claude-route-budget-");
  try {
    const dir = path.join(root, "files");
    await fs.mkdir(dir);
    const write = async (name, text) => {
      const file = path.join(dir, name);
      await fs.writeFile(file, text);
      return { file };
    };
    const route = async (entry, maxReadBytes) => {
      const { cwd, routeUnresolved } = await readClaudeCodeSessionRoute(entry, maxReadBytes === undefined ? {} : { maxReadBytes });
      return [cwd, routeUnresolved];
    };
    const line = (value) => `${JSON.stringify(value)}\n`;

    // The scan's case: a 70-byte first record inside one larger read chunk.
    const first = line({ type: "user", uuid: "u1", cwd: "/w/alpha", message: { content: "" } });
    assert.equal(first.length, 70);
    const tail = line({ type: "user", uuid: "u2", message: { content: "x".repeat(5113 - 70 - 53) } });
    const scanCase = await write("scan.jsonl", first + tail);
    assert.equal((await fs.stat(scanCase.file)).size, 5113);
    assert.deepEqual(await route(scanCase, 4000), ["/w/alpha", false]);
    // Just before, on and after the end of the record (its line break).
    assert.deepEqual(await route(scanCase, 68), ["", true]);
    assert.deepEqual(await route(scanCase, 69), ["", true], "a record whose line break lies beyond the budget is not read");
    assert.deepEqual(await route(scanCase, 70), ["/w/alpha", false]);
    assert.deepEqual(await route(scanCase, 71), ["/w/alpha", false]);

    // A budget ending inside a multibyte character is a read limit, not broken JSON or UTF-8.
    const multibyte = line({ type: "user", uuid: "m1", cwd: "/w/\u00e4\u00f6\u00fc-\u6f22\u5b57" });
    const cut = Buffer.byteLength(multibyte.slice(0, multibyte.indexOf("\u00f6"))) + 1;
    const multibyteCase = await write("multibyte.jsonl", multibyte + tail);
    assert.deepEqual(await route(multibyteCase, cut), ["", true]);
    assert.deepEqual(await route(multibyteCase, Buffer.byteLength(multibyte)), ["/w/\u00e4\u00f6\u00fc-\u6f22\u5b57", false]);
    const plain = line({ type: "user", uuid: "p1", message: { content: "\u00e4\u00f6\u00fc ohne Arbeitsverzeichnis" } });
    const secondCut = await write("second-cut.jsonl", plain + multibyte);
    const records = [];
    await assert.rejects(async () => {
      for await (const record of streamSessionRecords(secondCut.file, { maxSourceBytes: Buffer.byteLength(plain) + cut })) records.push(record.recordNumber);
    }, (error) => error.code === "SESSION_READ_LIMIT" && error.recordNumber === 2);
    assert.deepEqual(records, [1], "the complete first record is read before the limit");
    await assert.rejects(async () => {
      for await (const _ of streamSessionRecords(multibyteCase.file, { maxSourceBytes: cut }));
    }, { code: "SESSION_READ_LIMIT" });

    // A file that ends exactly at the budget, with and without a final line break.
    const exact = await write("exact.jsonl", first);
    assert.deepEqual(await route(exact, 70), ["/w/alpha", false]);
    const noBreak = await write("no-break.jsonl", first.trimEnd());
    assert.deepEqual(await route(noBreak, 69), ["/w/alpha", false]);
    // No working directory within the budget, and none at all.
    const late = await write("late.jsonl", tail + first);
    assert.deepEqual(await route(late, 4000), ["", true]);
    const none = await write("none.jsonl", tail);
    assert.deepEqual(await route(none, 16 * 1024), ["", false]);
    // The physical read stays within the budget plus one read-ahead chunk.
    const big = await write("big.jsonl", paddingLines(512 * 1024, "big") + first);
    const { result, reads } = await withSourceReads(dir, () => readClaudeCodeSessionRoute(big, { maxReadBytes: 100 * 1024 }));
    assert.equal(result.value.routeUnresolved, true);
    assert.equal(reads.length, 1);
    assert.ok(reads[0].stream.bytesRead <= 100 * 1024 + 64 * 1024, `${reads[0].stream.bytesRead} bytes read`);

    // The unreduced CLI default of 16 MiB: a working directory whose line
    // ends exactly at 16 MiB is found, one byte later it is not.
    const home = path.join(root, "home");
    const folder = path.join(home, "projects", "-work-alpha");
    const atLimit = "e4111111-1111-4111-8111-111111111111";
    const beyond = "e4222222-2222-4222-8222-222222222222";
    const sessionText = (id, extra) => {
      const [cwdRecord, ...rest] = minimalSession(id, ALPHA_CWD).map(line);
      return paddingLines(ROUTE_READ_LIMIT_BYTES - Buffer.byteLength(cwdRecord) + extra, id) + cwdRecord + rest.join("");
    };
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, `${atLimit}.jsonl`), sessionText(atLimit, 0));
    await fs.writeFile(path.join(folder, `${beyond}.jsonl`), sessionText(beyond, 1));
    const sessions = (await discoverClaudeCodeSessions(home)).sessions;
    const before = await hashSources(sessions.map((entry) => entry.file));
    assert.deepEqual(await route(sessions.find((entry) => entry.fileSessionId === atLimit)), [ALPHA_CWD, false]);
    assert.deepEqual(await route(sessions.find((entry) => entry.fileSessionId === beyond)), ["", true]);
    const cli = path.resolve("bin/export-claude-code-chats.mjs");
    const { stdout } = await execute(process.execPath, [cli, "--claude-home", home, "--project", ALPHA_CWD, "--out", path.join(root, "out"), "--profile", "readable", "--json"], { maxBuffer: 16 * 1024 * 1024 });
    const summary = JSON.parse(stdout);
    assert.equal(summary.exportedSessionCount, 1);
    assert.equal(summary.sessionsNotRouted, 1);
    assert.deepEqual(await hashSources(sessions.map((entry) => entry.file)), before);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// Control characters and backslashes are built from code points so that the
// test source itself holds no escape sequences.
const BS = String.fromCharCode(92);
const ch = (code) => String.fromCodePoint(code);
const [LF, CR, TAB, ESC, BEL] = [10, 13, 9, 27, 7].map(ch);
const RAW_CONTROL = new RegExp(`[${[[0, 8], [11, 31], [127, 159]].map(([from, to]) => `${ch(from)}-${ch(to)}`).join("")}${[0x61c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202e, 0x2066, 0x2069].map(ch).join("")}]`, "u");

async function runCli(args) {
  const cli = path.resolve("bin/export-claude-code-chats.mjs");
  try {
    const { stdout, stderr } = await execute(process.execPath, [cli, ...args], { maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

// Decodes the CLI display form: \uXXXX after an odd run of backslashes is
// an escaped character; otherwise a run before "u" is halved.
function decodeDisplay(shown) {
  let out = "";
  for (let index = 0; index < shown.length;) {
    if (shown[index] !== BS) { out += shown[index]; index += 1; continue; }
    let end = index;
    while (shown[end] === BS) end += 1;
    const run = end - index;
    if (shown[end] !== "u") { out += BS.repeat(run); index = end; continue; }
    if (run % 2) { out += BS.repeat((run - 1) / 2) + ch(parseInt(shown.slice(end + 1, end + 5), 16)); index = end + 5; }
    else { out += `${BS.repeat(run / 2)}u`; index = end + 1; }
  }
  return out;
}

test("Claude home resolves local parent links, and rejects remote link text before touching projects", async (t) => {
  const root = await tempRoot("claude-local-home-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, "profile");
  const home = path.join(profile, ".claude");
  const alias = path.join(root, "profile-link");
  const id = "e5333333-2222-4222-8222-222222222222";
  await writeJsonl(path.join(home, "projects", "synthetic", id + ".jsonl"), minimalSession(id, ALPHA_CWD));
  await fs.symlink(profile, alias, "junction");
  const linked = path.join(alias, ".claude");
  t.mock.method(os, "homedir", () => alias);
  const choices = [{ claudeHome: linked }, { env: { CLAUDE_CONFIG_DIR: linked } }, { env: {} }];
  for (const options of [{ claudeHome: home }, ...choices]) {
    const [item] = await listRoutableClaudeProjects(options);
    assert.equal(item.cwd, ALPHA_CWD);
    assert.ok(item.binding);
  }
  const archive = { outputDirectory: path.join(root, "out"), scope: "all", createExportSubdirectory: true };
  assert.equal((await exportClaudeCodeArchive({ ...archive, claudeHome: linked })).exportedSessionCount, 1);

  // Replace only the stored link text. No network filesystem is needed or contacted.
  let target;
  const readlink = fs.readlink;
  t.mock.method(fs, "readlink", (file, ...rest) => file === alias ? target : readlink(file, ...rest));
  const forbidden = [];
  for (const method of ["lstat", "realpath", "opendir", "open", "stat"]) {
    const original = fs[method];
    t.mock.method(fs, method, (file, ...rest) => {
      if (String(file).includes("synthetic-server") || String(file).toLowerCase().split(path.sep).includes("projects")) {
        forbidden.push([method, file]);
        throw new Error("Unexpected access to a rejected source");
      }
      return original(file, ...rest);
    });
  }
  for (target of ["\\\\synthetic-server\\share", "//synthetic-server/share", "\\\\.\\synthetic-server", "\\\\?\\UNC\\synthetic-server\\share", "\\Device\\synthetic-server"]) {
    for (const options of [...choices, { claudeHome: target }]) {
      await assert.rejects(listClaudeCodeProjects(options), { code: "UNSAFE_EXPORT_PATH" });
      await assert.rejects(listRoutableClaudeProjects(options), { code: "UNSAFE_EXPORT_PATH" });
      await assert.rejects(exportClaudeCodeArchive({ ...archive, ...options }), { code: "UNSAFE_EXPORT_PATH" });
    }
  }
  t.mock.method(os, "homedir", () => "//synthetic-server/share");
  await assert.rejects(listRoutableClaudeProjects({ env: {} }), { code: "UNSAFE_EXPORT_PATH" });
  assert.deepEqual(forbidden, []);
  assert.equal((await fs.readdir(archive.outputDirectory)).length, 1);
});

test("the projects folder is bound to the Claude Code home before it is listed", async () => {
  const root = await tempRoot("claude-projects-root-");
  try {
    // A foreign folder shaped like a projects folder, with a transcript.
    const foreign = path.join(root, "foreign");
    const foreignId = "e5111111-1111-4111-8111-111111111111";
    await writeJsonl(path.join(foreign, "-work-foreign", `${foreignId}.jsonl`), minimalSession(foreignId, "/work/foreign"));
    const foreignFile = path.join(foreign, "-work-foreign", `${foreignId}.jsonl`);
    const foreignBefore = await hashSources([foreignFile]);
    // A regular home as control.
    const regular = path.join(root, "regular");
    const regularId = "e5222222-2222-4222-8222-222222222222";
    await writeJsonl(path.join(regular, "projects", "-work-alpha", `${regularId}.jsonl`), minimalSession(regularId, ALPHA_CWD));
    assert.deepEqual((await listClaudeCodeProjects({ claudeHome: regular })).projects.map((project) => project.cwd), [ALPHA_CWD]);
    // The home itself may be reached through a link: aliases of the home are not refused.
    const linkedHome = path.join(root, "linked-home");
    await fs.symlink(regular, linkedHome, "junction");
    assert.deepEqual((await listClaudeCodeProjects({ claudeHome: linkedHome })).projects.map((project) => project.cwd), [ALPHA_CWD]);

    // A missing projects folder.
    const missing = path.join(root, "missing");
    await fs.mkdir(missing);
    await assert.rejects(listClaudeCodeProjects({ claudeHome: missing }), { code: "NO_SESSIONS" });
    await assert.rejects(exportClaudeCodeArchive({ claudeHome: missing, outputDirectory: path.join(root, "out-missing"), scope: "all" }), { code: "NO_SESSIONS" });
    const missingCli = await runCli(["--claude-home", missing, "--list", "--json"]);
    assert.equal(missingCli.code, 1);
    assert.match(missingCli.stderr, /^NO_SESSIONS: /);

    const homes = [];
    const junctionHome = path.join(root, "junction-home");
    await fs.mkdir(junctionHome);
    await fs.symlink(foreign, path.join(junctionHome, "projects"), "junction");
    homes.push(junctionHome);
    // A directory symbolic link, where the system allows creating one.
    const symlinkHome = path.join(root, "symlink-home");
    await fs.mkdir(symlinkHome);
    try {
      await fs.symlink(foreign, path.join(symlinkHome, "projects"), "dir");
      homes.push(symlinkHome);
    } catch (error) {
      if (error?.code !== "EPERM") throw error;
    }

    for (const home of homes) {
      const opened = [];
      const originalOpendir = fs.opendir;
      const opendirSpy = mock.method(fs, "opendir", function (directory, ...rest) {
        opened.push(directory);
        return originalOpendir.call(this, directory, ...rest);
      });
      const refused = (error) => error.code === "UNSAFE_EXPORT_PATH" && /symbolic link or junction and is not followed/.test(error.message);
      const out = path.join(root, `out-${path.basename(home)}`);
      let listing;
      let exporting;
      try {
        listing = await withSourceReads(foreign, () => listClaudeCodeProjects({ claudeHome: home }));
        exporting = await withSourceReads(foreign, () => exportClaudeCodeArchive({ claudeHome: home, outputDirectory: out, scope: "all" }));
      } finally {
        opendirSpy.mock.restore();
      }
      assert.ok(refused(listing.result.error), String(listing.result.error));
      assert.ok(refused(exporting.result.error), String(exporting.result.error));
      assert.deepEqual([...listing.reads, ...exporting.reads], [], "no foreign transcript is read");
      assert.deepEqual(opened, [], "nothing behind the link is listed");
      await assert.rejects(fs.access(out));
      for (const args of [["--list"], ["--list", "--json"]]) {
        const cli = await runCli(["--claude-home", home, ...args]);
        assert.equal(cli.code, 1);
        assert.equal(cli.stdout, "");
        assert.match(cli.stderr, /^UNSAFE_EXPORT_PATH: The Claude Code projects folder is a symbolic link or junction/);
        assert.ok(!cli.stderr.includes("/work/foreign"));
      }
      // The link and its target are unchanged.
      assert.ok((await fs.lstat(path.join(home, "projects"))).isSymbolicLink());
    }
    assert.deepEqual(await hashSources([foreignFile]), foreignBefore);
    assert.deepEqual(await fs.readdir(foreign), ["-work-foreign"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the --list text keeps escaped characters and literal escape text apart", async () => {
  const root = await tempRoot("claude-list-decodable-");
  try {
    const home = path.join(root, "home");
    const cwds = [
      `/work/a${LF}b`, `/work/a${BS}u000Ab`,
      `/work/c${CR}d`, `/work/c${BS}u000Dd`,
      `/work/e${TAB}f`, `/work/e${BS}u0009f`,
      `/work/g${ESC}[31mh`, `/work/g${BS}u001B[31mh`,
      `/work/i${BS}${LF}j`, `/work/i${BS}${BS}u000Aj`,
      `/work/k${ch(0x9b)}l${ch(0x202e)}m${ch(0x61c)}n`,
      `C:${BS}Work${BS}App`, `C:${BS}work${BS}utils`, `${BS}${BS}server${BS}share${BS}project`,
      "(unknown) -work-plain",
    ];
    const ids = cwds.map((_, index) => `e6${String(index).padStart(6, "0")}-1111-4111-8111-111111111111`);
    for (const [index, cwd] of cwds.entries()) await writeJsonl(path.join(home, "projects", `-work-${index}`, `${ids[index]}.jsonl`), minimalSession(ids[index], cwd));
    // Sessions without a working directory are shown by their storage folder.
    const noCwd = (id) => [{ type: "user", uuid: `${id}-u`, parentUuid: null, sessionId: id, timestamp: "2026-12-04T09:00:00.000Z", message: { role: "user", content: "No working directory." } }];
    const storageDirs = ["-work-plain", "-work-a, b"];
    for (const [index, dir] of storageDirs.entries()) {
      const id = `e7${String(index).padStart(6, "0")}-1111-4111-8111-111111111111`;
      await writeJsonl(path.join(home, "projects", dir, `${id}.jsonl`), noCwd(id));
    }

    const listed = await runCli(["--claude-home", home, "--list"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.ok(!RAW_CONTROL.test(listed.stdout), "no raw control or direction character is printed");
    const lines = listed.stdout.split(LF).filter(Boolean);
    assert.equal(lines.length, cwds.length + storageDirs.length, "one line per project");
    const shown = lines.map((line) => {
      const columns = line.split(TAB);
      assert.equal(columns.length, 3, JSON.stringify(line));
      return columns[2];
    });
    assert.equal(new Set(shown).size, shown.length, "different values never look the same");
    const decoded = shown.map((text) => text.startsWith("(unknown) ")
      ? { dirs: text.slice("(unknown) ".length).split(", ").map(decodeDisplay) }
      : { cwd: decodeDisplay(text) });
    assert.deepEqual(decoded.filter((entry) => entry.cwd !== undefined).map((entry) => entry.cwd).sort(), [...cwds].sort());
    assert.deepEqual(decoded.filter((entry) => entry.dirs).map((entry) => entry.dirs).sort(), storageDirs.map((dir) => [dir]).sort());
    // Ordinary Windows and UNC paths look as they are; a real line break and its literal text differ.
    assert.ok(shown.includes(`C:${BS}Work${BS}App`));
    assert.ok(shown.includes(`${BS}${BS}server${BS}share${BS}project`));
    assert.ok(shown.includes(`C:${BS}work${BS}${BS}utils`));
    assert.ok(shown.includes(`/work/a${BS}u000Ab`) && shown.includes(`/work/a${BS}${BS}u000Ab`));
    assert.ok(shown.includes(`${BS}u0028unknown) -work-plain`) && shown.includes("(unknown) -work-plain"));
    assert.ok(shown.includes(`(unknown) -work-a${BS}u002C b`));

    // --json parses to the original values and prints no raw C1 or direction characters.
    const json = await runCli(["--claude-home", home, "--list", "--json"]);
    assert.equal(json.code, 0, json.stderr);
    assert.ok(!RAW_CONTROL.test(json.stdout));
    const parsed = JSON.parse(json.stdout);
    assert.deepEqual(parsed.projects.map((project) => project.cwd).filter(Boolean).sort(), [...cwds].sort());
    assert.deepEqual(parsed, JSON.parse(JSON.stringify(await listClaudeCodeProjects({ claudeHome: home }))));
    // The original value still selects its project, and only that one.
    const selected = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "out"), scope: "project", project: `/work/a${BS}u000Ab` });
    assert.deepEqual(selected.rows.map((row) => row.project_paths), [[`/work/a${BS}u000Ab`]]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("CLI errors and outputs show dynamic values with visible escapes and keep exit codes", async () => {
  const root = await tempRoot("claude-cli-errors-");
  try {
    const oneLine = (text) => {
      assert.ok(text.endsWith(LF), JSON.stringify(text));
      assert.equal(text.slice(0, -1).includes(LF), false, JSON.stringify(text));
      assert.ok(!RAW_CONTROL.test(text) && !text.includes(CR), JSON.stringify(text));
    };
    // An invalid argument and an unknown option.
    const argument = `x${LF}y${ESC}[2J${BS}u000A`;
    const invalid = await runCli([argument]);
    assert.equal(invalid.code, 2);
    assert.equal(invalid.stdout, "");
    oneLine(invalid.stderr);
    assert.equal(invalid.stderr, `USAGE: Unexpected argument: x${BS}u000Ay${BS}u001B[2J${BS}${BS}u000A${LF}`);
    const option = `--bo${ESC}]0;title${BEL}gus`;
    const unknown = await runCli([option]);
    assert.equal(unknown.code, 2);
    assert.equal(unknown.stderr, `USAGE: Unknown option: --bo${BS}u001B]0;title${BS}u0007gus${LF}`);
    // A filesystem error that names a path with control characters.
    const home = path.join(root, `home${LF}${ESC}[31m${TAB}x`);
    const missing = await runCli(["--claude-home", home, "--list"]);
    assert.equal(missing.code, 1);
    assert.equal(missing.stdout, "");
    oneLine(missing.stderr);
    assert.ok(missing.stderr.startsWith("NO_SESSIONS: "), missing.stderr);
    assert.ok(missing.stderr.includes(`home${BS}u000A${BS}u001B[31m${BS}u0009x`), missing.stderr);

    // Programmatic callers get the original error objects.
    await assert.rejects(runClaudeCodeCli([argument]), (error) => error.code === "USAGE" && error.message === `Unexpected argument: ${argument}`);
    await assert.rejects(runClaudeCodeCli(["--claude-home", home, "--list"]), (error) => error.code === "NO_SESSIONS" && error.message.includes(home));

    // The export summary escapes the output paths; --json keeps them.
    const source = path.join(root, "source");
    await writeClaudeCodeFixture(source);
    const out = path.join(root, `out${ch(0x202e)}${ch(0x7f)}x`);
    const exported = await runCli(["--claude-home", source, "--all", "--out", out]);
    assert.equal(exported.code, 0, exported.stderr);
    assert.ok(!RAW_CONTROL.test(exported.stdout), JSON.stringify(exported.stdout));
    assert.ok(exported.stdout.includes(`out${BS}u202E${BS}u007Fx`));
    const again = await runCli(["--claude-home", source, "--all", "--out", out, "--json"]);
    assert.equal(again.code, 0, again.stderr);
    assert.ok(!RAW_CONTROL.test(again.stdout));
    assert.equal(JSON.parse(again.stdout).outputDirectory, out);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("unpaired surrogates are escaped losslessly and stay apart from U+FFFD", async () => {
  const root = await tempRoot("claude-list-surrogates-");
  try {
    const [HIGH, LOW, FFFD, PAIR] = [ch(0xd800), ch(0xdc00), ch(0xfffd), ch(0x1f600)];
    // Unit level: escapes, the real replacement character, literal escape text and a valid pair.
    assert.equal(displayField(`a${HIGH}b`), `a${BS}uD800b`);
    assert.equal(displayField(`a${LOW}b`), `a${BS}uDC00b`);
    assert.equal(displayField(`a${LOW}${HIGH}b`), `a${BS}uDC00${BS}uD800b`, "a reversed pair is two unpaired surrogates");
    assert.equal(displayField(`a${HIGH}`), `a${BS}uD800`);
    assert.equal(displayField(`a${FFFD}b`), `a${FFFD}b`);
    assert.equal(displayField(`a${PAIR}b`), `a${PAIR}b`);
    assert.equal(displayField(`a${BS}uD800b`), `a${BS}${BS}uD800b`);
    assert.equal(displayField(`a${BS}${HIGH}b`), `a${BS}${BS}${BS}uD800b`);
    assert.equal(decodeDisplay(displayField(`a${BS}${HIGH}b`)), `a${BS}${HIGH}b`);
    assert.equal(formatProjectLine({ sessions: 1, latestTimestamp: "", cwd: "", projectStorageDirs: [`d${HIGH}`] }), `1${TAB}${TAB}(unknown) d${BS}uD800`);

    const home = path.join(root, "home");
    const cwds = [
      `/work/s${HIGH}x`,
      `/work/s${LOW}x`,
      `/work/s${LOW}${HIGH}x`,
      `/work/s${HIGH}`,
      `/work/s${FFFD}x`,
      `/work/s${BS}uD800x`,
      `/work/s${BS}uDC00x`,
      `/work/s${BS}${HIGH}x`,
      `/work/s${PAIR}x`,
    ];
    const ids = cwds.map((_, index) => `e8${String(index).padStart(6, "0")}-1111-4111-8111-111111111111`);
    for (const [index, cwd] of cwds.entries()) await writeJsonl(path.join(home, "projects", `-work-${index}`, `${ids[index]}.jsonl`), minimalSession(ids[index], cwd));
    const cli = path.resolve("bin/export-claude-code-chats.mjs");

    // The real CLI process with buffered stdout: the bytes are valid UTF-8,
    // only the real U+FFFD prints as U+FFFD, and every line decodes back.
    const { stdout: bytes } = await execute(process.execPath, [cli, "--claude-home", home, "--list"], { encoding: "buffer" });
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    assert.equal([...text].filter((char) => char === FFFD).length, 1, "only the recorded replacement character is printed as U+FFFD");
    assert.ok(text.includes(PAIR), "a valid surrogate pair prints as its character");
    const lines = text.split(LF).filter(Boolean);
    assert.equal(lines.length, cwds.length, "one line per project");
    const shown = lines.map((line) => {
      const columns = line.split(TAB);
      assert.equal(columns.length, 3, JSON.stringify(line));
      return columns[2];
    });
    assert.equal(new Set(shown).size, shown.length, "different paths never look the same");
    assert.deepEqual(shown.map(decodeDisplay).sort(), [...cwds].sort());
    assert.ok(shown.includes(`/work/s${BS}uD800x`) && shown.includes(`/work/s${BS}${BS}uD800x`));

    // --json keeps the original values, also after UTF-8 encoding.
    const { stdout: jsonBytes } = await execute(process.execPath, [cli, "--claude-home", home, "--list", "--json"], { encoding: "buffer" });
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes));
    assert.deepEqual(parsed.projects.map((project) => project.cwd).sort(), [...cwds].sort());
    // The original value still selects only its own project, not the one with U+FFFD.
    const selected = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, "out"), scope: "project", project: cwds[0], exportProfile: "readable" });
    assert.deepEqual(selected.rows.map((row) => row.source_session_id), [ids[0]]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the documented handoff passes the parsed cwd from --list --json to --project", async () => {
  const root = await tempRoot("claude-list-handoff-");
  try {
    const home = path.join(root, "home");
    const realBreak = `/work/a${LF}b`;
    const literalEscape = `/work/a${BS}u000Ab`;
    const ids = { [realBreak]: "e9111111-1111-4111-8111-111111111111", [literalEscape]: "e9222222-2222-4222-8222-222222222222" };
    for (const [index, cwd] of [realBreak, literalEscape].entries()) await writeJsonl(path.join(home, "projects", `-work-${index}`, `${ids[cwd]}.jsonl`), minimalSession(ids[cwd], cwd));

    // Parse --list --json and choose each entry deliberately by its cwd.
    const listed = await runCli(["--claude-home", home, "--list", "--json"]);
    assert.equal(listed.code, 0, listed.stderr);
    const projects = JSON.parse(listed.stdout).projects;
    assert.equal(projects.length, 2);
    for (const wanted of [realBreak, literalEscape]) {
      const [entry] = projects.filter((project) => project.cwd === wanted);
      const out = path.join(root, `out-${ids[wanted]}`);
      const exported = await runCli(["--claude-home", home, "--project", entry.cwd, "--out", out, "--profile", "readable", "--json"]);
      assert.equal(exported.code, 0, exported.stderr);
      assert.equal(JSON.parse(exported.stdout).exportedSessionCount, 1);
      const sessions = JSON.parse(await fs.readFile(path.join(out, "manifest.json"), "utf8")).sessions;
      assert.deepEqual(sessions.map((session) => [session.source_session_id, session.project_paths]), [[ids[wanted], [wanted]]], "only the chosen project is exported");
    }

    // What the guide warns against: the text display of the real line break
    // names the other project, and the unparsed JSON literal names none.
    const display = (await runCli(["--claude-home", home, "--list"])).stdout.split(LF).filter(Boolean).map((line) => line.split(TAB)[2]);
    assert.ok(display.includes(`/work/a${BS}u000Ab`));
    const copied = await runCli(["--claude-home", home, "--project", `/work/a${BS}u000Ab`, "--out", path.join(root, "out-copied"), "--profile", "readable", "--json"]);
    assert.equal(copied.code, 0, copied.stderr);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, "out-copied", "manifest.json"), "utf8")).sessions.map((session) => session.source_session_id), [ids[literalEscape]]);
    const literal = JSON.stringify(realBreak).slice(1, -1);
    const unparsed = await runCli(["--claude-home", home, "--project", literal, "--out", path.join(root, "out-literal")]);
    assert.equal(unparsed.code, 1);
    assert.match(unparsed.stderr, /^NO_PROJECT_MATCH: /);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the CLI refuses a --project value with U+FFFD or an unpaired surrogate before it reads or writes", async () => {
  const root = await tempRoot("claude-project-argument-");
  try {
    const [HIGH, LOW, FFFD, PAIR] = [ch(0xd800), ch(0xdc00), ch(0xfffd), ch(0x1f600)];
    // Unit level: only U+FFFD and unpaired surrogates are refused.
    for (const value of [`/w/s${HIGH}x`, `/w/s${LOW}x`, `/w/s${LOW}${HIGH}x`, `/w/s${HIGH}`, `/w/s${FFFD}x`]) {
      assert.throws(() => assertExactProjectArgument(value), { code: "UNSUPPORTED_PROJECT_ARGUMENT" }, JSON.stringify(value));
    }
    for (const value of [`/w/s${PAIR}x`, "/work/plain", "C:\\Work\\App", `/w/s${BS}uD800x`, `/w/s${BS}uFFFDx`]) assertExactProjectArgument(value);

    const home = path.join(root, "home");
    const projects = path.join(home, "projects");
    const cwds = { high: `/work/s${HIGH}x`, low: `/work/s${LOW}x`, replacement: `/work/s${FFFD}x`, pair: `/work/s${PAIR}x`, plain: "/work/plain" };
    const ids = { high: "e9a11111-1111-4111-8111-111111111111", low: "e9a22222-2222-4222-8222-222222222222", replacement: "e9a33333-3333-4333-8333-333333333333", pair: "e9a44444-4444-4444-8444-444444444444", plain: "e9a55555-5555-4555-8555-555555555555" };
    const files = [];
    for (const [index, key] of Object.keys(cwds).entries()) {
      const file = path.join(projects, `-work-${index}`, `${ids[key]}.jsonl`);
      await writeJsonl(file, minimalSession(ids[key], cwds[key]));
      files.push(file);
    }
    const before = await hashSources(files);
    const listed = JSON.parse((await runCli(["--claude-home", home, "--list", "--json"])).stdout).projects;
    const parsedCwd = (key) => listed.find((project) => project.cwd === cwds[key]).cwd;

    // The real CLI process: a high or low unpaired surrogate (which may arrive
    // as U+FFFD) and a real U+FFFD stop with a controlled error. No output
    // folder is created, so nothing of another project is exported.
    for (const key of ["high", "low", "replacement"]) {
      const out = path.join(root, `out-${key}`);
      const run = await runCli(["--claude-home", home, "--project", parsedCwd(key), "--out", out, "--profile", "readable", "--json"]);
      assert.equal(run.code, 1, key);
      assert.equal(run.stdout, "", key);
      assert.match(run.stderr, /^UNSUPPORTED_PROJECT_ARGUMENT: /, key);
      await assert.rejects(fs.lstat(out), { code: "ENOENT" }, `${key}: no output folder`);
    }

    // In process, with the original value: refused before the projects folder
    // is listed or any transcript is opened.
    const listings = [];
    const originalOpendir = fs.opendir;
    const opendirSpy = mock.method(fs, "opendir", function (directory, ...rest) {
      listings.push(directory);
      return originalOpendir.call(this, directory, ...rest);
    });
    try {
      for (const key of ["high", "low", "replacement"]) {
        const out = path.join(root, `in-process-${key}`);
        const { result, reads } = await withSourceReads(projects, () => runClaudeCodeCli(["--claude-home", home, "--project", cwds[key], "--out", out]));
        assert.equal(result.error?.code, "UNSUPPORTED_PROJECT_ARGUMENT", key);
        assert.deepEqual(reads, [], `${key}: no transcript opened`);
        await assert.rejects(fs.lstat(out), { code: "ENOENT" }, `${key}: no output folder`);
      }
    } finally {
      opendirSpy.mock.restore();
    }
    assert.deepEqual(listings, [], "the projects folder was not listed");
    assert.deepEqual(await hashSources(files), before, "sources are unchanged");

    // A valid surrogate pair and an ordinary path still work through the CLI.
    for (const key of ["pair", "plain"]) {
      const out = path.join(root, `out-${key}`);
      const run = await runCli(["--claude-home", home, "--project", parsedCwd(key), "--out", out, "--profile", "readable", "--json"]);
      assert.equal(run.code, 0, run.stderr);
      const sessions = JSON.parse(await fs.readFile(path.join(out, "manifest.json"), "utf8")).sessions;
      assert.deepEqual(sessions.map((session) => [session.source_session_id, session.project_paths]), [[ids[key], [cwds[key]]]], key);
    }

    // The programmatic API selects each project exactly by its original value.
    for (const key of Object.keys(cwds)) {
      const selected = await exportClaudeCodeArchive({ claudeHome: home, outputDirectory: path.join(root, `api-${key}`), scope: "project", project: cwds[key], exportProfile: "readable" });
      assert.deepEqual(selected.rows.map((row) => row.source_session_id), [ids[key]], key);
    }
    assert.deepEqual(await hashSources(files), before, "sources are unchanged");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
