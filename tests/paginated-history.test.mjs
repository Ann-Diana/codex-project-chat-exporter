import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import zlib from "node:zlib";

import JSZip from "jszip";

import { exportArchive, INCOMPLETE_MARKER_NAME, readSessionDiscoveryMeta } from "../bin/export-codex-project-chats.mjs";
import { createRolloutReadStream } from "../lib/rollout-source.mjs";
import { validateCanonicalPdf } from "../lib/pdf-renderer.mjs";

const zstdCompress = typeof zlib.zstdCompress === "function" ? promisify(zlib.zstdCompress) : null;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PARENT_ID = "11111111-1111-7111-8111-111111111111";
const CHILD_ID = "22222222-2222-7222-8222-222222222222";
const GRANDCHILD_ID = "33333333-3333-7333-8333-333333333333";
const PROJECT_PARENT = process.platform === "win32" ? "C:\\Synthetic\\Parent" : "/synthetic/Parent";
const PROJECT_CHILD = process.platform === "win32" ? "C:\\Synthetic\\Child" : "/synthetic/Child";
const PROJECT_UNKNOWN = process.platform === "win32" ? "C:\\Synthetic\\Unknown" : "/synthetic/Unknown";

function sessionMeta(id, cwd, timestamp, extra = {}, ordinal = 0) {
  return { ordinal, type: "session_meta", timestamp, payload: { id, cwd, timestamp, source: "vscode", thread_source: "user", history_mode: "paginated", ...extra } };
}

function turn(ordinal, model, timestamp, cwd = PROJECT_PARENT) {
  return { ordinal, type: "turn_context", timestamp, payload: { cwd, model, turn_id: `turn-${ordinal}` } };
}

function user(ordinal, text, timestamp, content = null) {
  return {
    ordinal,
    type: "response_item",
    timestamp,
    payload: {
      type: "message",
      role: "user",
      content: content || [{ type: "input_text", text }],
      internal_chat_message_metadata_passthrough: { turn_id: `turn-${ordinal}` },
    },
  };
}

function userMirror(ordinal, text, timestamp) {
  return { ordinal, type: "event_msg", timestamp, payload: { type: "user_message", message: text } };
}

function assistant(ordinal, text, timestamp) {
  return { ordinal, type: "response_item", timestamp, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } };
}

function toolCall(ordinal, marker, timestamp) {
  return { ordinal, type: "response_item", timestamp, payload: { type: "function_call", name: "synthetic_tool", arguments: JSON.stringify({ marker }) } };
}

function toolOutput(ordinal, marker, timestamp) {
  return { ordinal, type: "response_item", timestamp, payload: { type: "function_call_output", call_id: `call-${ordinal - 1}`, output: marker } };
}

function jsonl(records) {
  return Buffer.from(`${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
}

function prefixBoundary(records) {
  const bytes = jsonl(records);
  const lastOrdinal = records.at(-1)?.ordinal;
  return { bytes, historyBase: { thread_id: PARENT_ID, end_ordinal_exclusive: lastOrdinal + 1, end_byte_offset: bytes.length } };
}

function rolloutName(timestamp, threadId, rolloutId = "") {
  const stamp = timestamp.replaceAll(":", "-").replace(/\.000Z$/, "");
  return `rollout-${stamp}-${threadId}${rolloutId ? `_${rolloutId}` : ""}.jsonl`;
}

async function writeRollout(root, storage, timestamp, threadId, records, rolloutId = "") {
  const directory = storage === "archived"
    ? path.join(root, "archived_sessions")
    : path.join(root, "sessions", "2026", "09", "01");
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, rolloutName(timestamp, threadId, rolloutId));
  await fs.writeFile(file, jsonl(records));
  return file;
}

async function writeIndex(root, entries) {
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "session_index.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

async function filesWithExtension(root, extension) {
  const result = [];
  async function walk(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (file.endsWith(extension)) result.push(file);
    }
  }
  await walk(root);
  return result.sort();
}

async function transcriptText(output) {
  const markdown = (await filesWithExtension(output, ".md")).find((file) => path.basename(file) !== "index.md");
  const html = await fs.readFile(path.join(output, "index.html"), "utf8");
  return { markdown: await fs.readFile(markdown, "utf8"), html };
}

async function docxText(output) {
  const [file] = await filesWithExtension(output, ".docx");
  const zip = await JSZip.loadAsync(await fs.readFile(file), { checkCRC32: true });
  return zip.file("word/document.xml").async("string");
}

async function createParentChild(root, { parentStorage = "active", includeAfter = true } = {}) {
  const parentTimestamp = "2026-09-01T10:00:00.000Z";
  const childTimestamp = "2026-09-01T11:00:00.000Z";
  const parentPrefix = [
    sessionMeta(PARENT_ID, PROJECT_PARENT, parentTimestamp),
    turn(1, "gpt-5.5", "2026-09-01T10:00:01.000Z"),
    user(2, "PARENT_PREFIX_USER", "2026-09-01T10:00:02.000Z", [
      { type: "input_text", text: "PARENT_PREFIX_USER" },
      { type: "input_image", image_url: `data:image/png;base64,${PNG}` },
    ]),
    userMirror(3, "PARENT_PREFIX_USER", "2026-09-01T10:00:02.001Z"),
    toolCall(4, "PARENT_PREFIX_TOOL", "2026-09-01T10:00:03.000Z"),
    toolOutput(5, "PARENT_PREFIX_TOOL_OUTPUT", "2026-09-01T10:00:03.001Z"),
    assistant(6, "PARENT_PREFIX_ASSISTANT", "2026-09-01T10:00:04.000Z"),
  ];
  const boundary = prefixBoundary(parentPrefix);
  const parentRecords = includeAfter
    ? [...parentPrefix, toolCall(7, "PARENT_AFTER_TOOL", "2026-09-01T10:00:05.000Z"), toolOutput(8, "PARENT_AFTER_TOOL_OUTPUT", "2026-09-01T10:00:05.001Z"), user(9, "PARENT_AFTER_BOUNDARY", "2026-09-01T10:00:06.000Z")]
    : parentPrefix;
  const childRecords = [
    sessionMeta(CHILD_ID, PROJECT_CHILD, childTimestamp, {
      forked_from_id: PARENT_ID,
      history_base: boundary.historyBase,
    }, boundary.historyBase.end_ordinal_exclusive),
    turn(8, "gpt-5.6-sol", "2026-09-01T11:00:01.000Z", PROJECT_CHILD),
    user(9, "CHILD_DELTA_USER", "2026-09-01T11:00:02.000Z"),
    userMirror(10, "CHILD_DELTA_USER", "2026-09-01T11:00:02.001Z"),
    assistant(11, "CHILD_DELTA_ASSISTANT", "2026-09-01T11:00:03.000Z"),
  ];
  const parentFile = await writeRollout(root, parentStorage, parentTimestamp, PARENT_ID, parentRecords);
  const childFile = await writeRollout(root, "active", childTimestamp, CHILD_ID, childRecords);
  await writeIndex(root, [
    { id: PARENT_ID, thread_name: "Synthetic parent", updated_at: "2026-09-01T10:00:05.000Z" },
    { id: CHILD_ID, thread_name: "Synthetic child", updated_at: "2026-09-01T11:00:03.000Z" },
  ]);
  return { boundary, childFile, childRecords, parentFile, parentPrefix, parentRecords };
}

function errorCode(code) {
  return (error) => error?.code === code;
}

test("paginated child reconstructs an archived parent prefix once across every reading format", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-positive-")));
  try {
    const codexHome = path.join(temp, "codex-home");
    const fixture = await createParentChild(codexHome, { parentStorage: "archived" });
    const output = path.join(temp, "output");
    const result = await exportArchive({
      codexHome,
      scope: "recorded-project",
      recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
      outputDirectory: output,
      exportProfile: "complete",
      includeTools: false,
      documentFormats: ["docx", "pdf"],
    });
    assert.equal(result.rows.length, 1);
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    const row = manifest.sessions[0];
    assert.equal(row.session_id, CHILD_ID);
    assert.equal(row.project, PROJECT_CHILD);
    assert.equal(row.title, "Synthetic child");
    assert.deepEqual(manifest.session_model_histories[0].models, ["gpt-5.5", "gpt-5.6-sol"]);
    assert.deepEqual(manifest.history_reference_closure[0].segments.map((segment) => segment.storage), ["archived"]);
    assert.equal(manifest.history_reference_closure[0].segments[0].snapshot_kind, "DERIVED_EXACT_PREFIX");
    const { markdown, html } = await transcriptText(output);
    const wordXml = await docxText(output);
    for (const rendered of [markdown, wordXml]) {
      assert.equal(rendered.split("PARENT_PREFIX_USER").length - 1, 1);
      assert.equal(rendered.split("PARENT_PREFIX_ASSISTANT").length - 1, 1);
      assert.equal(rendered.split("CHILD_DELTA_USER").length - 1, 1);
      assert.equal(rendered.includes("PARENT_AFTER_BOUNDARY"), false);
      assert.equal(rendered.includes("PARENT_PREFIX_TOOL"), false);
      assert.equal(rendered.includes("PARENT_PREFIX_TOOL_OUTPUT"), false);
      assert.equal(rendered.includes("PARENT_AFTER_TOOL"), false);
      assert.equal(rendered.includes("PARENT_AFTER_TOOL_OUTPUT"), false);
    }
    assert.match(html, /Synthetic child/);
    assert.ok(html.includes("gpt-5.5") && html.includes("gpt-5.6-sol"));
    assert.equal(html.includes("PARENT_AFTER_BOUNDARY"), false);
    const [pdfFile] = await filesWithExtension(output, ".pdf");
    validateCanonicalPdf(await fs.readFile(pdfFile));
    const closure = manifest.history_reference_closure[0].segments[0];
    const prefix = await fs.readFile(path.join(output, closure.snapshot_file));
    assert.deepEqual(prefix, fixture.boundary.bytes);
    assert.equal(createHash("sha256").update(prefix).digest("hex"), closure.prefix_sha256);
    assert.deepEqual(await fs.readFile(path.join(output, row.raw_export_file)), await fs.readFile(fixture.childFile));
    const assets = JSON.parse(await fs.readFile(path.join(output, "assets", "manifest.json"), "utf8"));
    assert.equal(assets.assets.length, 1);
    assert.equal(assets.assets[0].uses.filter((use) => use.reading_disposition === "VISIBLE").length, 1);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("tool selection applies equally to inherited and child records", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-tools-")));
  try {
    const codexHome = path.join(temp, "codex-home");
    await createParentChild(codexHome);
    const hidden = path.join(temp, "hidden");
    const visible = path.join(temp, "visible");
    await exportArchive({ codexHome, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: hidden, exportProfile: "readable" });
    await exportArchive({ codexHome, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: visible, exportProfile: "readable", includeTools: true });
    assert.equal((await transcriptText(hidden)).markdown.includes("PARENT_PREFIX_TOOL"), false);
    const visibleMarkdown = (await transcriptText(visible)).markdown;
    assert.equal(visibleMarkdown.includes("PARENT_PREFIX_TOOL"), true);
    assert.equal(visibleMarkdown.includes("PARENT_PREFIX_TOOL_OUTPUT"), true);
    assert.equal(visibleMarkdown.includes("PARENT_AFTER_TOOL"), false);
    assert.equal(visibleMarkdown.includes("PARENT_AFTER_TOOL_OUTPUT"), false);
    const hiddenManifest = JSON.parse(await fs.readFile(path.join(hidden, "manifest.json"), "utf8"));
    assert.equal(hiddenManifest.history_reference_closure[0].segments[0].snapshot_kind, "NOT_INCLUDED");
    assert.equal(hiddenManifest.history_reference_closure[0].segments[0].snapshot_file, "");
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("Source snapshots preserve Child Raw plus the exact bounded Parent closure", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-source-profile-")));
  try {
    const root = path.join(temp, "codex-home");
    const fixture = await createParentChild(root);
    const output = path.join(temp, "output");
    await exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: output, exportProfile: "source-snapshots" });
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    const segment = manifest.history_reference_closure[0].segments[0];
    assert.equal(manifest.sessions[0].markdown_file, "");
    assert.equal(manifest.coverage.status_axes.reading_view_coverage.status, "NOT_GENERATED");
    assert.equal(manifest.coverage.formats.html.role, "METADATA_INDEX");
    assert.equal(manifest.coverage.formats.markdown.status, "NOT_GENERATED");
    assert.equal(manifest.coverage.formats.raw_jsonl.status, "HASH_VERIFIED_AT_EXPORT");
    assert.equal(segment.snapshot_kind, "DERIVED_EXACT_PREFIX");
    assert.deepEqual(await fs.readFile(path.join(output, segment.snapshot_file)), fixture.boundary.bytes);
    assert.deepEqual(await fs.readFile(path.join(output, manifest.sessions[0].raw_export_file)), await fs.readFile(fixture.childFile));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("a reverted Parent resolves by rollout ID while retaining its stable thread ID", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-reverted-")));
  try {
    const root = path.join(temp, "codex-home");
    const stableThreadId = "55555555-5555-7555-8555-555555555555";
    const parentTimestamp = "2026-09-01T09:00:00.000Z";
    const childTimestamp = "2026-09-01T10:00:00.000Z";
    const parent = [sessionMeta(stableThreadId, PROJECT_PARENT, parentTimestamp), assistant(1, "REVERTED_PARENT_PREFIX", parentTimestamp)];
    const boundary = prefixBoundary(parent).historyBase;
    boundary.thread_id = PARENT_ID;
    await writeRollout(root, "archived", parentTimestamp, stableThreadId, parent, PARENT_ID);
    await writeRollout(root, "active", childTimestamp, CHILD_ID, [sessionMeta(CHILD_ID, PROJECT_CHILD, childTimestamp, { forked_from_id: stableThreadId, history_base: boundary }, 2), assistant(3, "REVERTED_CHILD_DELTA", childTimestamp)]);
    const output = path.join(temp, "output");
    await exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: output, exportProfile: "complete" });
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    const segment = manifest.history_reference_closure[0].segments[0];
    assert.equal(segment.rollout_id, PARENT_ID);
    assert.equal(segment.thread_id, stableThreadId);
    assert.match((await transcriptText(output)).markdown, /REVERTED_PARENT_PREFIX/);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("a reverted Child retains its stable thread ID after Complete Raw publication", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-reverted-child-")));
  try {
    const codexHome = path.join(temp, "codex-home");
    const parentTimestamp = "2026-09-01T10:00:00.000Z";
    const childTimestamp = "2026-09-01T11:00:00.000Z";
    const parent = [sessionMeta(PARENT_ID, PROJECT_PARENT, parentTimestamp), assistant(1, "PARENT", parentTimestamp)];
    const boundary = prefixBoundary(parent);
    await writeRollout(codexHome, "archived", parentTimestamp, PARENT_ID, parent);
    const child = [
      sessionMeta(CHILD_ID, PROJECT_CHILD, childTimestamp, { forked_from_id: PARENT_ID, history_base: boundary.historyBase }, 2),
      assistant(3, "CHILD", childTimestamp),
    ];
    await writeRollout(codexHome, "active", childTimestamp, CHILD_ID, child, GRANDCHILD_ID);
    const output = path.join(temp, "output");
    await exportArchive({ codexHome, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: output, exportProfile: "complete", pathStyle: "readable" });
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    assert.equal(manifest.sessions[0].session_id, CHILD_ID);
    assert.match(manifest.sessions[0].source_original_filename, new RegExp(`${CHILD_ID}_${GRANDCHILD_ID}\\.jsonl$`));
    assert.match(manifest.sessions[0].raw_export_name, new RegExp(`^s0001-rollout-.+${CHILD_ID}_${GRANDCHILD_ID}\\.jsonl$`));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("duplicate rollout ordinals never truncate later valid records or alter Raw JSONL", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-duplicate-ordinal-")));
  try {
    const codexHome = path.join(temp, "codex-home");
    const timestamp = "2026-09-01T12:00:00.000Z";
    const id = "44444444-4444-7444-8444-444444444444";
    const records = [
      sessionMeta(id, PROJECT_CHILD, timestamp),
      turn(1, "gpt-5.5", "2026-09-01T12:00:01.000Z"),
      { ordinal: 1, type: "event_msg", timestamp: "2026-09-01T12:00:01.001Z", payload: { type: "thread_settings", model: "gpt-5.5" } },
      user(2, "DUPLICATE_ORDINAL_LATER_USER", "2026-09-01T12:00:02.000Z"),
      userMirror(3, "DUPLICATE_ORDINAL_LATER_USER", "2026-09-01T12:00:02.001Z"),
      assistant(4, "DUPLICATE_ORDINAL_LATER_ASSISTANT", "2026-09-01T12:00:03.000Z"),
    ];
    const source = await writeRollout(codexHome, "active", timestamp, id, records);
    await writeIndex(codexHome, [{ id, thread_name: "Duplicate ordinal fixture", updated_at: "2026-09-01T12:00:03.000Z" }]);
    const output = path.join(temp, "output");
    await exportArchive({ codexHome, scope: "all", outputDirectory: output, exportProfile: "complete" });
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    const markdown = (await transcriptText(output)).markdown;
    assert.match(markdown, /DUPLICATE_ORDINAL_LATER_USER/);
    assert.match(markdown, /DUPLICATE_ORDINAL_LATER_ASSISTANT/);
    assert.deepEqual(await fs.readFile(path.join(output, manifest.sessions[0].raw_export_file)), await fs.readFile(source));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("byte-identical active and archived sources remain visible but produce one logical conversation", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-identical-sources-")));
  try {
    const root = path.join(temp, "codex-home");
    const parentTime = "2026-09-01T10:00:00.000Z";
    const childTime = "2026-09-01T11:00:00.000Z";
    const parent = [sessionMeta(PARENT_ID, PROJECT_PARENT, parentTime), assistant(1, "IDENTICAL_PARENT_ONCE", parentTime)];
    const boundary = prefixBoundary(parent).historyBase;
    await writeRollout(root, "active", parentTime, PARENT_ID, parent);
    await writeRollout(root, "archived", parentTime, PARENT_ID, parent);
    await writeRollout(root, "active", childTime, CHILD_ID, [
      sessionMeta(CHILD_ID, PROJECT_CHILD, childTime, { forked_from_id: PARENT_ID, history_base: boundary }, 2),
      assistant(3, "IDENTICAL_CHILD", childTime),
    ]);
    const output = path.join(temp, "output");
    await exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: output, exportProfile: "complete" });
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    const parentSources = manifest.coverage.physical_sources.filter((source) => source.thread_id === PARENT_ID);
    assert.equal(parentSources.length, 2);
    assert.equal(parentSources.filter((source) => source.usages.some((usage) => usage.relation_status === "IDENTICAL_DUPLICATE_SOURCE")).length, 1);
    const duplicateUse = parentSources.flatMap((source) => source.usages).find((usage) => usage.relation_status === "IDENTICAL_DUPLICATE_SOURCE");
    assert.equal(duplicateUse.identity_evidence.scope, "FULL_FILE");
    assert.ok(duplicateUse.canonical_source_id);
    assert.equal((await transcriptText(output)).markdown.split("IDENTICAL_PARENT_ONCE").length - 1, 1);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("a history reference can target a noncanonical rollout alias after full-byte duplicate proof", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-identical-alias-")));
  try {
    const root = path.join(temp, "codex-home");
    const stableThreadId = "55555555-5555-7555-8555-555555555555";
    const parentTime = "2026-09-01T10:00:00.000Z";
    const childTime = "2026-09-01T11:00:00.000Z";
    const parent = [sessionMeta(stableThreadId, PROJECT_PARENT, parentTime), assistant(1, "NONCANONICAL_ALIAS_PARENT", parentTime)];
    const boundary = prefixBoundary(parent).historyBase;
    boundary.thread_id = GRANDCHILD_ID;
    await writeRollout(root, "active", parentTime, stableThreadId, parent, PARENT_ID);
    await writeRollout(root, "archived", parentTime, stableThreadId, parent, GRANDCHILD_ID);
    await writeRollout(root, "active", childTime, CHILD_ID, [
      sessionMeta(CHILD_ID, PROJECT_CHILD, childTime, { history_base: boundary }, 2),
      assistant(3, "NONCANONICAL_ALIAS_CHILD", childTime),
    ]);
    const output = path.join(temp, "output");
    await exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: output, exportProfile: "complete" });
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    assert.equal(manifest.history_reference_closure[0].segments[0].rollout_id, GRANDCHILD_ID);
    const markdown = (await transcriptText(output)).markdown;
    assert.match(markdown, /NONCANONICAL_ALIAS_PARENT/);
    assert.match(markdown, /NONCANONICAL_ALIAS_CHILD/);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("duplicate, regressive and skipped inner ordinals remain visible in parent prefixes and Child deltas", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-ordinal-anomalies-")));
  try {
    const root = path.join(temp, "codex-home");
    const parentTime = "2026-09-01T10:00:00.000Z";
    const childTime = "2026-09-01T11:00:00.000Z";
    const parent = [
      sessionMeta(PARENT_ID, PROJECT_PARENT, parentTime),
      assistant(2, "PREFIX_SKIPPED", parentTime),
      user(2, "PREFIX_DUPLICATE", parentTime),
      assistant(1, "PREFIX_REGRESSIVE", parentTime),
      user(4, "PREFIX_LATER_USER", parentTime),
      assistant(5, "PREFIX_LATER_ASSISTANT", parentTime),
    ];
    const boundary = prefixBoundary(parent).historyBase;
    await writeRollout(root, "active", parentTime, PARENT_ID, parent);
    const child = [
      sessionMeta(CHILD_ID, PROJECT_CHILD, childTime, { forked_from_id: PARENT_ID, history_base: boundary }, 6),
      turn(8, "gpt-5.6-sol", childTime, PROJECT_CHILD),
      user(8, "CHILD_DUPLICATE", childTime),
      assistant(7, "CHILD_REGRESSIVE", childTime),
      user(10, "CHILD_LATER_USER", childTime),
      assistant(11, "CHILD_LATER_ASSISTANT", childTime),
    ];
    const childFile = await writeRollout(root, "active", childTime, CHILD_ID, child);
    const output = path.join(temp, "output");
    await exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: output, exportProfile: "complete" });
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    const markdown = (await transcriptText(output)).markdown;
    for (const marker of ["PREFIX_LATER_USER", "PREFIX_LATER_ASSISTANT", "CHILD_LATER_USER", "CHILD_LATER_ASSISTANT"]) assert.match(markdown, new RegExp(marker));
    const anomalies = manifest.coverage.logical_threads[0].anomalies;
    assert.equal(anomalies.duplicate_ordinal, 2);
    assert.equal(anomalies.regressive_ordinal, 2);
    assert.equal(anomalies.skipped_ordinal, 4);
    assert.deepEqual(await fs.readFile(path.join(output, manifest.sessions[0].raw_export_file)), await fs.readFile(childFile));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("history references fail closed for missing, ambiguous, cyclic and invalid boundaries", async (t) => {
  const cases = [
    ["missing parent", "HISTORY_PARENT_MISSING", "REFERENCED_SOURCE_MISSING", async (root) => {
      const timestamp = "2026-09-01T13:00:00.000Z";
      await writeRollout(root, "active", timestamp, CHILD_ID, [sessionMeta(CHILD_ID, PROJECT_CHILD, timestamp, { forked_from_id: PARENT_ID, history_base: { thread_id: PARENT_ID, end_ordinal_exclusive: 2, end_byte_offset: 10 } })]);
    }],
    ["cycle", "HISTORY_REFERENCE_CYCLE", "REFERENCE_CYCLE", async (root) => {
      const parentTime = "2026-09-01T10:00:00.000Z";
      const childTime = "2026-09-01T11:00:00.000Z";
      const parent = [sessionMeta(PARENT_ID, PROJECT_PARENT, parentTime, { history_base: { thread_id: CHILD_ID, end_ordinal_exclusive: 1, end_byte_offset: 1 } }, 1)];
      const parentBoundary = prefixBoundary(parent).historyBase;
      await writeRollout(root, "active", parentTime, PARENT_ID, parent);
      await writeRollout(root, "active", childTime, CHILD_ID, [sessionMeta(CHILD_ID, PROJECT_CHILD, childTime, { forked_from_id: PARENT_ID, history_base: parentBoundary })]);
    }],
    ["unsafe identifier", "HISTORY_INVALID_BOUNDARY", "", async (root) => {
      const timestamp = "2026-09-01T13:00:00.000Z";
      await writeRollout(root, "active", timestamp, CHILD_ID, [sessionMeta(CHILD_ID, PROJECT_CHILD, timestamp, { forked_from_id: PARENT_ID, history_base: { thread_id: "..\\outside", end_ordinal_exclusive: 2, end_byte_offset: 10 } })]);
    }],
    ["non-paginated child", "HISTORY_MODE_INVALID", "", async (root) => {
      const timestamp = "2026-09-01T13:00:00.000Z";
      await writeRollout(root, "active", timestamp, CHILD_ID, [sessionMeta(CHILD_ID, PROJECT_CHILD, timestamp, { forked_from_id: PARENT_ID, history_mode: "legacy", history_base: { thread_id: PARENT_ID, end_ordinal_exclusive: 2, end_byte_offset: 10 } })]);
    }],
  ];
  for (const [name, expected, relationStatus, arrange] of cases) {
    await t.test(name, async () => {
      const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-invalid-")));
      try {
        const root = path.join(temp, "codex-home");
        await arrange(root);
        await assert.rejects(
          () => exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: path.join(temp, "output"), exportProfile: "readable" }),
          (error) => errorCode(expected)(error) && (!relationStatus || error.relationStatus === relationStatus),
        );
      } finally {
        await fs.rm(temp, { recursive: true, force: true });
      }
    });
  }
});

test("multiple parent files may alias one validated prefix without claiming full-file identity", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-prefix-alias-")));
  try {
    const root = path.join(temp, "codex-home");
    const stableOne = "55555555-5555-7555-8555-555555555555";
    const stableTwo = "66666666-6666-7666-8666-666666666666";
    const parentTime = "2026-09-01T10:00:00.000Z";
    const commonPrefix = [sessionMeta(PARENT_ID, PROJECT_PARENT, parentTime), assistant(1, "PREFIX_ALIAS_COMMON", parentTime)];
    const boundary = prefixBoundary(commonPrefix).historyBase;
    await writeRollout(root, "active", parentTime, stableOne, [...commonPrefix, assistant(2, "SUFFIX_ONE", parentTime)], PARENT_ID);
    await writeRollout(root, "archived", parentTime, stableTwo, [...commonPrefix, assistant(2, "SUFFIX_TWO", parentTime)], PARENT_ID);
    const childTime = "2026-09-01T11:00:00.000Z";
    await writeRollout(root, "active", childTime, CHILD_ID, [
      sessionMeta(CHILD_ID, PROJECT_CHILD, childTime, { forked_from_id: PARENT_ID, history_base: boundary }, 2),
      assistant(3, "PREFIX_ALIAS_CHILD", childTime),
    ]);
    const output = path.join(temp, "output");
    await exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: output, exportProfile: "complete" });
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    const aliases = manifest.coverage.physical_sources.filter((source) => source.rollout_id === PARENT_ID);
    assert.equal(aliases.length, 2);
    assert.ok(aliases.every((source) => source.full_file_record_count === null));
    assert.ok(aliases.every((source) => source.usages[0].identity_evidence.scope === "REFERENCED_PREFIX"));
    assert.notEqual(aliases[0].full_size_bytes, null);
    assert.equal((await transcriptText(output)).markdown.includes("SUFFIX_ONE"), false);
    assert.equal((await transcriptText(output)).markdown.includes("SUFFIX_TWO"), false);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("paginated source and Child metadata ordinals are validated", async (t) => {
  for (const [name, expected, parentOrdinal, childOrdinal] of [
    ["source metadata", "HISTORY_SOURCE_ORDINAL_MISMATCH", 4, 2],
    ["Child metadata", "HISTORY_CHILD_ORDINAL_MISMATCH", 0, 9],
  ]) {
    await t.test(name, async () => {
      const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-metadata-ordinal-")));
      try {
        const root = path.join(temp, "codex-home");
        const parentTimestamp = "2026-09-01T10:00:00.000Z";
        const childTimestamp = "2026-09-01T11:00:00.000Z";
        const parent = [sessionMeta(PARENT_ID, PROJECT_PARENT, parentTimestamp, {}, parentOrdinal), assistant(parentOrdinal + 1, "ORDINAL_PARENT", parentTimestamp)];
        const bytes = jsonl(parent);
        const historyBase = { thread_id: PARENT_ID, end_ordinal_exclusive: parentOrdinal + 2, end_byte_offset: bytes.length };
        await writeRollout(root, "active", parentTimestamp, PARENT_ID, parent);
        await writeRollout(root, "active", childTimestamp, CHILD_ID, [sessionMeta(CHILD_ID, PROJECT_CHILD, childTimestamp, { forked_from_id: PARENT_ID, history_base: historyBase }, childOrdinal), assistant(childOrdinal + 1, "ORDINAL_CHILD", childTimestamp)]);
        await assert.rejects(() => exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: path.join(temp, "output"), exportProfile: "readable" }), errorCode(expected));
      } finally {
        await fs.rm(temp, { recursive: true, force: true });
      }
    });
  }
});

test("history boundaries reject negative, past-end, inside-record and ordinal-mismatched values", async (t) => {
  const variants = [
    ["negative", "HISTORY_INVALID_BOUNDARY", (base) => ({ ...base, end_byte_offset: -1 })],
    ["past end", "HISTORY_BYTE_OFFSET_OUT_OF_RANGE", (base) => ({ ...base, end_byte_offset: base.end_byte_offset + 10_000 })],
    ["inside record", "HISTORY_BOUNDARY_NOT_RECORD_ALIGNED", (base) => ({ ...base, end_byte_offset: base.end_byte_offset - 2 })],
    ["ordinal mismatch", "HISTORY_BOUNDARY_MISMATCH", (base) => ({ ...base, end_ordinal_exclusive: base.end_ordinal_exclusive + 1 })],
  ];
  for (const [name, expected, mutate] of variants) {
    await t.test(name, async () => {
      const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-boundary-")));
      try {
        const root = path.join(temp, "codex-home");
        const parentTimestamp = "2026-09-01T10:00:00.000Z";
        const childTimestamp = "2026-09-01T11:00:00.000Z";
        const parent = [sessionMeta(PARENT_ID, PROJECT_PARENT, parentTimestamp), turn(1, "gpt-5.5", "2026-09-01T10:00:01.000Z")];
        const base = prefixBoundary(parent).historyBase;
        await writeRollout(root, "active", parentTimestamp, PARENT_ID, parent);
        await writeRollout(root, "active", childTimestamp, CHILD_ID, [sessionMeta(CHILD_ID, PROJECT_CHILD, childTimestamp, { forked_from_id: PARENT_ID, history_base: mutate(base) })]);
        await assert.rejects(() => exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: path.join(temp, "output"), exportProfile: "readable" }), errorCode(expected));
      } finally {
        await fs.rm(temp, { recursive: true, force: true });
      }
    });
  }
});

test("multi-stage history reuses selected full Raw sources without duplicate physical prefixes", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-chain-")));
  try {
    const root = path.join(temp, "codex-home");
    const parentTimestamp = "2026-09-01T10:00:00.000Z";
    const childTimestamp = "2026-09-01T11:00:00.000Z";
    const grandTimestamp = "2026-09-01T12:00:00.000Z";
    const parent = [sessionMeta(PARENT_ID, PROJECT_CHILD, parentTimestamp), turn(1, "gpt-5.5", "2026-09-01T10:00:01.000Z"), assistant(2, "CHAIN_PARENT", "2026-09-01T10:00:02.000Z")];
    const parentBoundary = prefixBoundary(parent);
    const child = [sessionMeta(CHILD_ID, PROJECT_CHILD, childTimestamp, { forked_from_id: PARENT_ID, history_base: parentBoundary.historyBase }, 3), turn(4, "gpt-5.6-sol", "2026-09-01T11:00:01.000Z", PROJECT_CHILD), assistant(5, "CHAIN_CHILD", "2026-09-01T11:00:02.000Z")];
    const childBytes = jsonl(child);
    const childBoundary = { thread_id: CHILD_ID, end_ordinal_exclusive: 6, end_byte_offset: childBytes.length };
    const grand = [sessionMeta(GRANDCHILD_ID, PROJECT_CHILD, grandTimestamp, { forked_from_id: CHILD_ID, history_base: childBoundary }, 6), assistant(7, "CHAIN_GRANDCHILD", "2026-09-01T12:00:01.000Z")];
    await writeRollout(root, "active", parentTimestamp, PARENT_ID, parent);
    await writeRollout(root, "active", childTimestamp, CHILD_ID, child);
    await writeRollout(root, "active", grandTimestamp, GRANDCHILD_ID, grand);
    await writeIndex(root, [
      { id: PARENT_ID, thread_name: "Chain parent" },
      { id: CHILD_ID, thread_name: "Chain child" },
      { id: GRANDCHILD_ID, thread_name: "Chain grandchild" },
    ]);
    const output = path.join(temp, "output");
    await exportArchive({ codexHome: root, scope: "all", outputDirectory: output, exportProfile: "complete" });
    const manifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    assert.equal(manifest.sessions.length, 3);
    assert.equal(manifest.history_reference_closure.length, 2);
    assert.ok(manifest.history_reference_closure.flatMap((entry) => entry.segments).every((segment) => segment.snapshot_kind === "SELECTED_FULL_SOURCE"));
    assert.equal((await filesWithExtension(path.join(output, "raw"), ".jsonl")).length, 3);
    assert.equal(await fs.stat(path.join(output, "raw", "history-prefixes")).then(() => true, () => false), false);
    const grandRow = manifest.sessions.find((row) => row.session_id === GRANDCHILD_ID);
    const grandMarkdown = await fs.readFile(path.join(output, grandRow.markdown_file), "utf8");
    for (const marker of ["CHAIN_PARENT", "CHAIN_CHILD", "CHAIN_GRANDCHILD"]) assert.equal(grandMarkdown.split(marker).length - 1, 1);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("shared parent prefixes are stored once and accepted by previous-generation validation", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-shared-prefix-")));
  try {
    const root = path.join(temp, "codex-home");
    const parentTimestamp = "2026-09-01T10:00:00.000Z";
    const parent = [sessionMeta(PARENT_ID, PROJECT_PARENT, parentTimestamp), assistant(1, "SHARED_PARENT_PREFIX", "2026-09-01T10:00:01.000Z")];
    const historyBase = prefixBoundary(parent).historyBase;
    await writeRollout(root, "active", parentTimestamp, PARENT_ID, parent);
    for (const [id, timestamp, marker] of [
      [CHILD_ID, "2026-09-01T11:00:00.000Z", "SHARED_CHILD_ONE"],
      [GRANDCHILD_ID, "2026-09-01T12:00:00.000Z", "SHARED_CHILD_TWO"],
    ]) {
      await writeRollout(root, "active", timestamp, id, [sessionMeta(id, PROJECT_CHILD, timestamp, { forked_from_id: PARENT_ID, history_base: historyBase }, 2), assistant(3, marker, timestamp)]);
    }
    const output = path.join(temp, "output");
    await exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: output, exportProfile: "complete" });
    const firstManifest = JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"));
    const segments = firstManifest.history_reference_closure.flatMap((closure) => closure.segments);
    assert.equal(new Set(segments.map((segment) => segment.snapshot_file)).size, 1);
    assert.equal((await filesWithExtension(path.join(output, "raw", "history-prefixes"), ".jsonl")).length, 1);
    await exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory: output, exportProfile: "complete" });
    assert.equal((await filesWithExtension(path.join(output, "raw", "history-prefixes"), ".jsonl")).length, 1);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("cancellation during parent-prefix publication preserves foreign files and leaves no temporary prefix", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-abort-")));
  try {
    const root = path.join(temp, "codex-home");
    await createParentChild(root);
    const output = path.join(temp, "output");
    await fs.mkdir(output);
    const foreign = path.join(output, "foreign.txt");
    await fs.writeFile(foreign, "FOREIGN", "utf8");
    const controller = new AbortController();
    await assert.rejects(() => exportArchive({
      codexHome: root,
      scope: "recorded-project",
      recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
      outputDirectory: output,
      exportProfile: "complete",
      abortSignal: controller.signal,
      _historyOptions: { beforePrefixChunk: () => controller.abort() },
    }), errorCode("EXPORT_CANCELLED"));
    assert.equal(await fs.readFile(foreign, "utf8"), "FOREIGN");
    assert.equal(await fs.stat(path.join(output, INCOMPLETE_MARKER_NAME)).then(() => true, () => false), true);
    const allFiles = await filesWithExtension(output, "");
    assert.equal(allFiles.some((file) => file.includes(".partial-") || file.includes(".previous-")), false);
    assert.equal(allFiles.some((file) => file.includes(`${path.sep}history-prefixes${path.sep}`)), false);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("cancellation during inherited parent streaming stops before a completed export", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-stream-abort-")));
  try {
    const root = path.join(temp, "codex-home");
    await createParentChild(root);
    const output = path.join(temp, "output");
    const controller = new AbortController();
    let hashInstance = 0;
    const rawHashFactory = () => {
      hashInstance += 1;
      const hash = createHash("sha256");
      return {
        update(chunk) {
          hash.update(chunk);
          if (hashInstance === 2) controller.abort();
          return this;
        },
        digest(encoding) { return hash.digest(encoding); },
      };
    };
    await assert.rejects(() => exportArchive({
      codexHome: root,
      scope: "recorded-project",
      recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
      outputDirectory: output,
      exportProfile: "readable",
      abortSignal: controller.signal,
      _readerOptions: { inputChunkBytes: 32, rawHashFactory },
    }), errorCode("EXPORT_CANCELLED"));
    assert.equal(await fs.stat(path.join(output, INCOMPLETE_MARKER_NAME)).then(() => true, () => false), true);
    assert.equal(await fs.stat(path.join(output, "manifest.json")).then(() => true, () => false), false);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("a parent changed during prefix publication fails closed", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-change-")));
  try {
    const root = path.join(temp, "codex-home");
    const fixture = await createParentChild(root);
    let changed = false;
    await assert.rejects(() => exportArchive({
      codexHome: root,
      scope: "recorded-project",
      recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
      outputDirectory: path.join(temp, "output"),
      exportProfile: "complete",
      _historyOptions: {
        beforePrefixChunk: async () => {
          if (changed) return;
          changed = true;
          await fs.appendFile(fixture.parentFile, "\n");
        },
      },
    }), errorCode("SOURCE_CHANGED_DURING_EXPORT"));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("a child changed between metadata and delta streaming fails closed", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-child-race-")));
  try {
    const codexHome = path.join(temp, "codex-home");
    const fixture = await createParentChild(codexHome);
    const originalBytes = await fs.readFile(fixture.childFile);
    let childOpenCount = 0;
    const output = path.join(temp, "output");
    await assert.rejects(() => exportArchive({
      codexHome,
      scope: "recorded-project",
      recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
      outputDirectory: output,
      exportProfile: "readable",
      _readerOptions: {
        io: {
          createReadStream(file, options) {
            const input = fsSync.createReadStream(file, options);
            if (path.resolve(file) !== path.resolve(fixture.childFile) || ++childOpenCount !== 1) return input;
            const destroy = input._destroy.bind(input);
            input._destroy = (error, callback) => destroy(error, (destroyError) => {
              fsSync.writeFileSync(fixture.childFile, Buffer.concat([originalBytes, Buffer.from(" ")]));
              callback(destroyError);
            });
            return input;
          },
        },
      },
    }), errorCode("SOURCE_CHANGED_DURING_EXPORT"));
    assert.equal(await fs.stat(path.join(output, "manifest.json")).then(() => true, () => false), false);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("final verification rejects a published prefix changed after its initial hash check", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-published-change-")));
  try {
    const root = path.join(temp, "codex-home");
    await createParentChild(root);
    const output = path.join(temp, "output");
    const foreign = path.join(output, "foreign.txt");
    await fs.mkdir(output);
    await fs.writeFile(foreign, "FOREIGN", "utf8");
    await assert.rejects(() => exportArchive({
      codexHome: root,
      scope: "recorded-project",
      recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
      outputDirectory: output,
      exportProfile: "complete",
      _historyOptions: {
        afterPrefixPublication: async ({ destination }) => fs.writeFile(destination, "CHANGED", "utf8"),
      },
    }), errorCode("EXPORT_VERIFICATION_FAILED"));
    assert.equal(await fs.readFile(foreign, "utf8"), "FOREIGN");
    assert.equal(await fs.stat(path.join(output, INCOMPLETE_MARKER_NAME)).then(() => true, () => false), true);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("selected metadata beyond the bounded first-record limit fails closed", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-metadata-limit-")));
  try {
    const root = path.join(temp, "codex-home");
    const parentTimestamp = "2026-09-01T10:00:00.000Z";
    const childTimestamp = "2026-09-01T11:00:00.000Z";
    const parent = [sessionMeta(PARENT_ID, PROJECT_PARENT, parentTimestamp), assistant(1, "PARENT", parentTimestamp)];
    const boundary = prefixBoundary(parent).historyBase;
    await writeRollout(root, "active", parentTimestamp, PARENT_ID, parent);
    const oversizedMeta = sessionMeta(CHILD_ID, PROJECT_CHILD, childTimestamp, {
      unrelated: "x".repeat((16 * 1024 * 1024) + 1),
      forked_from_id: PARENT_ID,
      history_base: boundary,
    }, boundary.end_ordinal_exclusive);
    await writeRollout(root, "active", childTimestamp, CHILD_ID, [oversizedMeta, assistant(3, "CHILD", childTimestamp)]);
    await assert.rejects(() => exportArchive({
      codexHome: root,
      scope: "all",
      outputDirectory: path.join(temp, "output"),
      exportProfile: "complete",
    }), errorCode("SESSION_METADATA_LIMIT_EXCEEDED"));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("project selection cannot silently omit an unclassifiable oversized metadata record", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-metadata-selection-limit-")));
  try {
    const root = path.join(temp, "codex-home");
    const timestamp = "2026-09-01T12:00:00.000Z";
    await writeRollout(root, "active", timestamp, CHILD_ID, [sessionMeta(CHILD_ID, PROJECT_CHILD, timestamp), assistant(1, "VISIBLE", timestamp)]);
    const oversizedMeta = sessionMeta(GRANDCHILD_ID, PROJECT_UNKNOWN, timestamp, {
      unrelated: "x".repeat((16 * 1024 * 1024) + 1),
    });
    await writeRollout(root, "active", "2026-09-01T12:01:00.000Z", GRANDCHILD_ID, [oversizedMeta]);
    await assert.rejects(() => exportArchive({
      codexHome: root,
      scope: "recorded-project",
      recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
      outputDirectory: path.join(temp, "output"),
      exportProfile: "complete",
    }), errorCode("SESSION_METADATA_LIMIT_EXCEEDED"));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("compressed rollouts preserve original Raw bytes and render the complete decoded stream", { skip: !zstdCompress }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-zstd-")));
  try {
    const root = path.join(temp, "codex-home");
    const timestamp = "2026-09-01T14:00:00.000Z";
    const records = [sessionMeta(CHILD_ID, PROJECT_CHILD, timestamp), assistant(1, "COMPRESSED_CONTENT", timestamp)];
    const directory = path.join(root, "sessions", "2026", "09", "01");
    await fs.mkdir(directory, { recursive: true });
    const compressed = path.join(directory, `${rolloutName(timestamp, CHILD_ID)}.zst`);
    await fs.writeFile(compressed, await zstdCompress(jsonl(records), { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }));
    const discovery = await readSessionDiscoveryMeta(compressed);
    assert.equal(discovery.compressed, true);
    assert.equal(discovery.id, CHILD_ID);
    assert.equal(discovery.cwd, PROJECT_CHILD);
    const original = await fs.readFile(compressed);
    for (const exportProfile of ["complete", "readable", "source-snapshots"]) {
      const outputDirectory = path.join(temp, exportProfile);
      const result = await exportArchive({ codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT], outputDirectory, exportProfile });
      const row = result.rows[0];
      assert.equal(row.logical_jsonl_sha256, createHash("sha256").update(jsonl(records)).digest("hex"));
      if (exportProfile !== "readable") {
        assert.deepEqual(await fs.readFile(path.join(outputDirectory, row.raw_export_file)), original);
        assert.equal(row.raw_sha256, createHash("sha256").update(original).digest("hex"));
      }
      if (exportProfile !== "source-snapshots") assert.match((await transcriptText(outputDirectory)).markdown, /COMPRESSED_CONTENT/);
    }
    assert.deepEqual(await fs.readFile(compressed), original);

    const corrupt = path.join(directory, `${rolloutName("2026-09-01T15:00:00.000Z", GRANDCHILD_ID)}.zst`);
    await fs.writeFile(corrupt, Buffer.from("not-zstandard", "utf8"));
    await assert.rejects(() => readSessionDiscoveryMeta(corrupt), errorCode("COMPRESSED_ROLLOUT_INVALID"));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("a compressed Parent prefix reconstructs with a plain child and verifies in selected-full and derived form", { skip: !zstdCompress }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-zstd-parent-")));
  try {
    const root = path.join(temp, "codex-home");
    const parentTimestamp = "2026-09-01T14:00:00.000Z";
    const childTimestamp = "2026-09-01T15:00:00.000Z";
    const parent = [sessionMeta(PARENT_ID, PROJECT_PARENT, parentTimestamp), assistant(1, "COMPRESSED_PARENT", parentTimestamp)];
    const boundary = prefixBoundary(parent).historyBase;
    const archived = path.join(root, "archived_sessions");
    await fs.mkdir(archived, { recursive: true });
    await fs.writeFile(path.join(archived, `${rolloutName(parentTimestamp, PARENT_ID)}.zst`), await zstdCompress(jsonl(parent)));
    await writeRollout(root, "active", childTimestamp, CHILD_ID, [sessionMeta(CHILD_ID, PROJECT_CHILD, childTimestamp, { forked_from_id: PARENT_ID, history_base: boundary }, 2), assistant(3, "CHILD", childTimestamp)]);
    for (const scope of ["recorded-project", "all"]) {
      const outputDirectory = path.join(temp, scope);
      const result = await exportArchive({ codexHome: root, scope, ...(scope === "all" ? {} : { recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT] }), outputDirectory, exportProfile: "complete" });
      const child = result.rows.find(row => row.session_id === CHILD_ID);
      const markdown = await fs.readFile(path.join(outputDirectory, child.markdown_file), "utf8");
      assert.match(markdown, /COMPRESSED_PARENT/);
      assert.match(markdown, /CHILD/);
      const segment = child.history_reference.segments[0];
      assert.equal(segment.source_representation, "jsonl_zstd");
      assert.equal(segment.snapshot_kind, scope === "all" ? "SELECTED_FULL_SOURCE" : "DERIVED_EXACT_PREFIX");
      assert.equal(segment.prefix_sha256, createHash("sha256").update(jsonl(parent)).digest("hex"));
      const snapshot = await fs.readFile(path.join(outputDirectory, segment.snapshot_file));
      assert.deepEqual(scope === "all" ? zlib.zstdDecompressSync(snapshot) : snapshot, Buffer.from(jsonl(parent)));
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("compressed deltas and inherited prefixes retain exact bytes across frames, profiles and reruns", { skip: !zstdCompress }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zstd-closure-")));
  try {
    const codexHome = path.join(temp, "home");
    const fixture = await createParentChild(codexHome, { parentStorage: "archived" });
    const originals = new Map();
    for (const file of [fixture.parentFile, fixture.childFile]) {
      const bytes = await fs.readFile(file);
      const mid = Math.floor(bytes.length / 2);
      const skip = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 2, 0, 0, 0, 0x80, 0xff]);
      const encoded = Buffer.concat([await zstdCompress(bytes.subarray(0, mid)), skip, await zstdCompress(bytes.subarray(mid))]);
      originals.set(file + ".zst", encoded);
      await fs.writeFile(file + ".zst", encoded);
      await fs.unlink(file);
    }
    const options = { codexHome, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
      outputDirectory: path.join(temp, "out"), exportProfile: "complete", documentFormats: ["docx", "pdf"] };
    for (let run = 0; run < 2; run++) {
      const result = await exportArchive(options);
      const row = result.rows[0];
      const out = relative => path.join(options.outputDirectory, relative);
      assert.deepEqual(await fs.readFile(out(row.raw_export_file)), originals.get(fixture.childFile + ".zst"));
      assert.deepEqual(await fs.readFile(out(row.history_reference.segments[0].snapshot_file)), Buffer.from(jsonl(fixture.parentPrefix)));
      const markdown = await fs.readFile(out(row.markdown_file), "utf8");
      assert.match(markdown, /PARENT_PREFIX_ASSISTANT/);
      assert.doesNotMatch(markdown, /PARENT_AFTER_BOUNDARY/);
      assert.match(await docxText(options.outputDirectory), /PARENT_PREFIX_ASSISTANT/);
      await validateCanonicalPdf(await fs.readFile(out(row.pdf_file)));
      assert.equal(result.assetSummary.uniqueAssets, 1);
      for (const [file, bytes] of originals) assert.deepEqual(await fs.readFile(file), bytes);
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("truncated frames, checksum failures and trailing junk invalidate even a compressed parent suffix", { skip: !zstdCompress }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zstd-damaged-")));
  try {
    const codexHome = path.join(temp, "home");
    const fixture = await createParentChild(codexHome, { parentStorage: "archived" });
    const prefix = await zstdCompress(jsonl(fixture.parentPrefix));
    const suffix = await zstdCompress(jsonl(fixture.parentRecords.slice(fixture.parentPrefix.length)), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
    const checksum = Buffer.from(suffix);
    checksum[checksum.length - 1] ^= 1;
    await fs.unlink(fixture.parentFile);
    const fragments = [suffix.subarray(0, 1), suffix.subarray(0, -5), suffix.subarray(0, -1), checksum, Buffer.from("junk")];
    for (const [i, bad] of fragments.entries()) {
      const damaged = Buffer.concat([prefix, bad]);
      const file = fixture.parentFile + ".zst";
      await fs.writeFile(file, damaged);
      const outputDirectory = path.join(temp, "out-" + i);
      await assert.rejects(() => exportArchive({ codexHome, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
        outputDirectory, exportProfile: "complete" }), errorCode("COMPRESSED_ROLLOUT_INVALID"));
      assert.equal(fsSync.existsSync(path.join(outputDirectory, "manifest.json")), false);
      assert.deepEqual(await fs.readFile(file), damaged);
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("an active compressed stream cancels and an export detects a replaced, equal-length parent", { skip: !zstdCompress }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zstd-cancel-")));
  try {
    const codexHome = path.join(temp, "home");
    const fixture = await createParentChild(codexHome, { parentStorage: "archived" });
    const file = fixture.parentFile + ".zst";
    const original = await zstdCompress(await fs.readFile(fixture.parentFile));
    await fs.writeFile(file, original);
    await fs.unlink(fixture.parentFile);
    const abort = new AbortController();
    const stream = createRolloutReadStream(file, { highWaterMark: 1, signal: abort.signal, onPhysicalChunk: () => abort.abort() });
    await assert.rejects(async () => { for await (const _ of stream) {} }, { name: "AbortError" });
    for (const mode of ["cancel", "replace"]) {
      const outputDirectory = path.join(temp, mode);
      const controller = new AbortController();
      await assert.rejects(() => exportArchive({ codexHome, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, historyProjects: [PROJECT_PARENT],
        outputDirectory, exportProfile: "complete", abortSignal: controller.signal,
        onProgress(event) {
          if (event.phase !== "writing") return;
          if (mode === "cancel") controller.abort();
          else {
            fsSync.renameSync(file, file + ".original");
            fsSync.writeFileSync(file, original);
          }
        } }), errorCode(mode === "cancel" ? "EXPORT_CANCELLED" : "SOURCE_CHANGED_DURING_EXPORT"));
      assert.ok(fsSync.existsSync(path.join(outputDirectory, INCOMPLETE_MARKER_NAME)));
      assert.equal(fsSync.existsSync(path.join(outputDirectory, ".codex-export.lock")), false);
      assert.deepEqual(await fs.readFile(file), original);
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("an uncompressed rollout shadows its compressed sibling deterministically", { skip: !zstdCompress }, async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paginated-history-shadow-")));
  try {
    const root = path.join(temp, "codex-home");
    const timestamp = "2026-09-01T16:00:00.000Z";
    const records = [sessionMeta(CHILD_ID, PROJECT_CHILD, timestamp), assistant(1, "PLAIN_SOURCE_WINS", timestamp)];
    const plain = await writeRollout(root, "active", timestamp, CHILD_ID, records);
    await fs.writeFile(`${plain}.zst`, await zstdCompress(jsonl([sessionMeta(CHILD_ID, PROJECT_CHILD, timestamp), assistant(1, "COMPRESSED_SHADOW", timestamp)])));
    const output = path.join(temp, "output");
    await exportArchive({ codexHome: root, scope: "all", outputDirectory: output, exportProfile: "readable" });
    const markdown = (await transcriptText(output)).markdown;
    assert.match(markdown, /PLAIN_SOURCE_WINS/);
    assert.equal(markdown.includes("COMPRESSED_SHADOW"), false);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("a fork inherits the parent's readable messages but only its own Guardian origin", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "guardian-history-")));
  const codexHome = path.join(temp, "source");
  try {
    const start = "2026-09-01T10:00:00.000Z";
    const later = "2026-09-01T11:00:00.000Z";
    const parent = [sessionMeta(PARENT_ID, PROJECT_PARENT, start, { thread_source: "guardian_review" }), assistant(1, "Inherited answer.", start)];
    const { historyBase } = prefixBoundary(parent);
    await writeRollout(codexHome, "active", start, PARENT_ID, parent);
    await writeRollout(codexHome, "active", later, CHILD_ID, [
      sessionMeta(CHILD_ID, PROJECT_CHILD, later, { forked_from_id: PARENT_ID, history_base: historyBase }, 2),
    ]);
    const result = await exportArchive({ codexHome, outputDirectory: path.join(temp, "out"), scope: "all" });
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
    const html = await fs.readFile(result.htmlIndexPath, "utf8");
    assert.ok(!html.includes('<details id="guardian-reviews">'));
    assert.equal(manifest.sessions.length, 2);
    for (const row of manifest.sessions) {
      const markdown = await fs.readFile(path.join(result.outputDirectory, row.markdown_file), "utf8");
      assert.ok(markdown.includes("Inherited answer."));
      assert.ok(!markdown.includes("no conversation messages to display"));
      const link = 'href="' + row.markdown_file.replaceAll("\\", "/") + '"';
      const indexRow = html.split("<tr data-search=").map(part => part.split("</tr>")[0]).find(part => part.includes(link));
      assert.ok(indexRow, "both readable sessions remain in the main list");
      assert.equal(indexRow.includes("internal guardian reviews"), row.session_id === PARENT_ID);
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("a scoped export requires consent for the exact predecessor project and binds the approved source", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "history-consent-")));
  try {
    const codexHome = path.join(temp, "source");
    const { parentFile } = await createParentChild(codexHome);
    const options = { codexHome, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD, outputDirectory: path.join(temp, "exports"), createExportSubdirectory: true };
    await assert.rejects(exportArchive(options), { code: "HISTORY_PROJECT_CONFIRMATION_REQUIRED" });
    await assert.rejects(exportArchive({ ...options, historyProjects: [PROJECT_UNKNOWN] }), { code: "HISTORY_PROJECT_CONFIRMATION_REQUIRED" });
    const asked = [];
    await assert.rejects(exportArchive({ ...options, onConfirmHistoryProject: cwd => { asked.push(cwd); return false; } }), { code: "EXPORT_CANCELLED" });
    assert.deepEqual(asked, [PROJECT_PARENT]);
    await assert.rejects(fs.access(options.outputDirectory), { code: "ENOENT" });
    const accepted = await exportArchive({ ...options, onConfirmHistoryProject: cwd => cwd === PROJECT_PARENT });
    assert.deepEqual(accepted.rows.map(row => row.session_id), [CHILD_ID]);
    const view = (await transcriptText(accepted.outputDirectory)).markdown;
    assert.ok(view.includes("PARENT_PREFIX_USER") && view.includes("CHILD_DELTA_USER"));
    await assert.rejects(exportArchive({ ...options, onConfirmHistoryProject: async () => { await fs.appendFile(parentFile, "\n"); return true; } }), { code: "SOURCE_CHANGED_DURING_EXPORT" });
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("POSIX history consent distinguishes a literal terminal backslash in both directions", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "history-path-")));
  try {
    const plain = process.platform === "win32" ? "/synthetic/a" : path.join(temp, "project");
    const literal = plain + "\\";
    if (process.platform !== "win32") {
      await fs.mkdir(plain);
      await fs.mkdir(literal);
      assert.notEqual((await fs.stat(plain)).ino, (await fs.stat(literal)).ino);
    }
    const timestamp = "2026-09-01T10:00:00.000Z";
    for (const [actual, other] of [[plain, literal], [literal, plain]]) {
      const root = path.join(temp, actual === plain ? "first" : "second");
      const parent = [sessionMeta(PARENT_ID, actual, timestamp), assistant(1, "Confirmed parent", timestamp)];
      await writeRollout(root, "active", timestamp, PARENT_ID, parent);
      await writeRollout(root, "active", timestamp, CHILD_ID, [
        sessionMeta(CHILD_ID, PROJECT_CHILD, timestamp, { history_base: prefixBoundary(parent).historyBase }, 2),
        assistant(3, "Child", timestamp),
      ]);
      const opts = { codexHome: root, scope: "recorded-project", recordedProjectPath: PROJECT_CHILD,
        outputDirectory: path.join(root, "exports"), createExportSubdirectory: true };
      await assert.rejects(exportArchive({ ...opts, historyProjects: [other] }), { code: "HISTORY_PROJECT_CONFIRMATION_REQUIRED" });
      assert.equal(fsSync.existsSync(opts.outputDirectory), false);
      const accepted = await exportArchive({ ...opts, historyProjects: [actual] });
      assert.deepEqual(accepted.rows.map(row => row.session_id), [CHILD_ID]);
      assert.ok((await transcriptText(accepted.outputDirectory)).markdown.includes("Confirmed parent"));
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("compressed discovery caps OS bytes including read-ahead and limits frames before project routing", { skip: !zstdCompress }, async t => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "discovery-budget-")));
  try {
    const file = path.join(temp, "bounded.jsonl.zst");
    const metadata = await zstdCompress(jsonl([sessionMeta(CHILD_ID, PROJECT_CHILD, "2026-09-01T10:00:00Z")]));
    const header = Buffer.alloc(8); header.writeUInt32LE(0x184d2a50);
    const maxRecordBytes = 1024, physicalLimit = 128 * 1024 + maxRecordBytes;
    const padding = Buffer.alloc(physicalLimit); header.writeUInt32LE(padding.length, 4);
    await fs.writeFile(file, Buffer.concat([header, padding, metadata]));
    let physical;
    const io = { createReadStream(input, options) { physical = fsSync.createReadStream(input, options); return physical; } };
    await assert.rejects(readSessionDiscoveryMeta(file, { maxRecordBytes, io }), { code: "SESSION_DISCOVERY_LIMIT_EXCEEDED" });
    assert.equal(physical.bytesRead, physicalLimit);
    assert.equal((await readSessionDiscoveryMeta(file)).cwd, PROJECT_CHILD);
    // A successful first record can leave an outstanding OS read of the suffix.
    await fs.writeFile(file, Buffer.concat([metadata, header, padding]));
    const routed = await readSessionDiscoveryMeta(file, { maxRecordBytes, io });
    assert.equal(physical.closed, true);
    assert.equal(routed.discoverySnapshot.bytesRead, physical.bytesRead);
    const controller = new AbortController();
    const cancellingIo = { createReadStream(input, options) {
      const stream = io.createReadStream(input, options);
      stream.once("data", () => controller.abort());
      return stream;
    } };
    await assert.rejects(readSessionDiscoveryMeta(file, { maxRecordBytes, io: cancellingIo, abortSignal: controller.signal }), error => {
      assert.equal(physical.closed, true);
      assert.ok(physical.bytesRead > 0);
      assert.equal(error.bytesRead, physical.bytesRead);
      return error.code === "EXPORT_CANCELLED";
    });
    const defaultLimit = (16 * 1024 + 128) * 1024;
    header.writeUInt32LE(defaultLimit, 4);
    await fs.writeFile(file, Buffer.concat([header, Buffer.alloc(defaultLimit), metadata]));
    await assert.rejects(readSessionDiscoveryMeta(file, { io }), { code: "SESSION_DISCOVERY_LIMIT_EXCEEDED" });
    assert.equal(physical.bytesRead, defaultLimit);
    t.diagnostic("Observed physical file bytes at capped EOF: " + physicalLimit + " (small budget), " + physical.bytesRead + " (default)");
    header.writeUInt32LE(0, 4);
    const frameList = n => Buffer.concat([...Array(n).fill(header), metadata]);
    await fs.writeFile(file, frameList(4096));
    await assert.rejects(readSessionDiscoveryMeta(file), { code: "SESSION_DISCOVERY_LIMIT_EXCEEDED" });
    await fs.writeFile(file, frameList(4095));
    assert.equal((await readSessionDiscoveryMeta(file)).cwd, PROJECT_CHILD);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});
