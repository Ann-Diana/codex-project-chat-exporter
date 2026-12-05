import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import test from "node:test";
import { promisify } from "node:util";

import { MAX_MESSAGE_TEXT_BYTES, exportClaudeCodeArchive, guardStreamErrors, listClaudeCodeProjects, renderSessionMessages, scanSessionForReading, writeChunk } from "../lib/claude-code-export.mjs";
import { claudeProjectIdentity, compareTimestamps, discoverClaudeCodeSessions, projectClaudeCodeRecord, readClaudeCodeSessionMeta, splitRuntimeContext } from "../lib/claude-code-source.mjs";
import {
  ALPHA_CWD,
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
    assert.ok(html.includes("Parser review") && !html.includes("<script"), "the HTML index escapes content and has no script");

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
    const index = await fs.readFile(path.join(root, "out", "index.md"), "utf8");
    const row = index.split("\n").find((line) => line.includes("Pipe"));
    assert.equal(row.split("|").length, 8, "the title stays inside one table cell");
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
