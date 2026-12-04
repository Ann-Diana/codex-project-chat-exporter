// Synthetic Claude Code transcripts. Field names and record shapes follow
// transcripts written by Claude Code 2.1.334; all content is invented.
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

export const CLAUDE_CODE_VERSION = "2.1.334";
export const ALPHA_CWD = path.resolve("/work/alpha");
export const BETA_CWD = path.resolve("/work/beta");
export const LINEAR_SESSION_ID = "a1111111-1111-4111-8111-111111111111";
export const REWIND_SESSION_ID = "a2222222-2222-4222-8222-222222222222";
export const USER_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
export const TOOL_PNG_BASE64 = rgbPng().toString("base64");
export const FAKE_TOKEN = "ghp_" + "A".repeat(36);

const ALPHA_DIR = "-work-alpha";
const BETA_DIR = "-work-beta";

function rgbPng() {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = table[(c ^ byte) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.from([0, 0, 128, 255]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function at(second) {
  return `2026-11-30T09:00:${String(second).padStart(2, "0")}.000Z`;
}

function base(sessionId, cwd, uuid, parentUuid, second) {
  return { parentUuid, isSidechain: false, userType: "external", cwd, sessionId, version: CLAUDE_CODE_VERSION, gitBranch: "main", type: "", uuid, timestamp: at(second) };
}

function user(sessionId, cwd, uuid, parentUuid, second, content, extra = {}) {
  return { ...base(sessionId, cwd, uuid, parentUuid, second), type: "user", message: { role: "user", content }, ...extra };
}

function assistant(sessionId, cwd, uuid, parentUuid, second, messageId, content) {
  return { ...base(sessionId, cwd, uuid, parentUuid, second), type: "assistant", requestId: `req_${messageId}`, message: { id: messageId, type: "message", role: "assistant", model: "claude-test-model", content, stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } };
}

export function linearSession(sessionId = LINEAR_SESSION_ID, cwd = ALPHA_CWD) {
  const s = sessionId;
  return [
    { type: "queue-operation", operation: "enqueue", timestamp: at(0), sessionId: s },
    { ...base(s, cwd, "att-date", null, 1), type: "attachment", attachment: { type: "date", date: "2026-11-30" } },
    user(s, cwd, "u1", "att-date", 2, [
      { type: "text", text: "<system-reminder>\nInjected context the person did not write.\n</system-reminder>" },
      { type: "text", text: `Please review the parser. My token is ${FAKE_TOKEN}` },
      { type: "image", source: { type: "base64", media_type: "image/png", data: USER_PNG_BASE64 } },
    ]),
    assistant(s, cwd, "a1", "u1", 3, "msg_01", [{ type: "thinking", thinking: "private reasoning", signature: "sig" }]),
    assistant(s, cwd, "a2", "a1", 4, "msg_01", [{ type: "text", text: "First part of the answer." }]),
    assistant(s, cwd, "a3", "a2", 5, "msg_01", [{ type: "text", text: "Second part of the answer." }]),
    assistant(s, cwd, "a4", "a3", 6, "msg_01", [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/work/alpha/parser.js" } }]),
    user(s, cwd, "u2", "a4", 7, [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "const parse = () => {};" }, { type: "image", source: { type: "base64", media_type: "image/png", data: TOOL_PNG_BASE64 } }] }], { toolUseResult: { type: "text" }, sourceToolAssistantUUID: "a4" }),
    { ...base(s, cwd, "sys1", "u2", 8), type: "system", subtype: "stop_hook_summary", hookCount: 0, hookInfos: [], hookErrors: [], level: "suggestion" },
    { type: "custom-title", customTitle: "Parser review", sessionId: s },
    { type: "future-record-type", sessionId: s, payload: { nested: true } },
    { ...base(s, cwd, "cb1", null, 9), type: "system", subtype: "compact_boundary", content: "Conversation compacted", logicalParentUuid: "sys1", compactMetadata: { trigger: "manual", preTokens: 1000 } },
    user(s, cwd, "u3", "cb1", 10, "This session is being continued from a previous conversation. Summary: parser reviewed.", { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    user(s, cwd, "u4", "u3", 11, [{ type: "text", text: "Caveat: generated while the user ran a local command." }], { isMeta: true }),
    user(s, cwd, "u5", "u4", 12, "Thanks, ship it."),
    assistant(s, cwd, "a5", "u5", 13, "msg_02", [{ type: "text", text: "Done — shipped." }]),
  ];
}

function rewindSession() {
  const s = REWIND_SESSION_ID;
  const cwd = ALPHA_CWD;
  return [
    user(s, cwd, "r1", null, 20, "Try approach one."),
    assistant(s, cwd, "r2", "r1", 21, "msg_r1", [{ type: "text", text: "Approach one result." }]),
    user(s, cwd, "r3", "r2", 22, "Actually, try approach two."),
    user(s, cwd, "r4", "r2", 23, "Rewound: try approach three instead."),
    assistant(s, cwd, "r5", "r4", 24, "msg_r2", [{ type: "text", text: "Approach three result." }]),
    { type: "relocated", relocatedCwd: path.resolve("/work/alpha-renamed"), sessionId: s },
  ];
}

export async function writeJsonl(file, records) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
}

// Writes a complete synthetic Claude home and returns the source files.
export async function writeClaudeCodeFixture(claudeHome) {
  const projects = path.join(claudeHome, "projects");
  const linear = path.join(projects, ALPHA_DIR, `${LINEAR_SESSION_ID}.jsonl`);
  const rewind = path.join(projects, ALPHA_DIR, `${REWIND_SESSION_ID}.jsonl`);
  // A hand-copied transcript reuses a session ID in another project.
  const copied = path.join(projects, BETA_DIR, `${LINEAR_SESSION_ID}.jsonl`);
  await writeJsonl(linear, linearSession());
  await writeJsonl(rewind, rewindSession());
  await writeJsonl(copied, linearSession(LINEAR_SESSION_ID, BETA_CWD));
  // Files next to the rewind session that the pilot does not export.
  await writeJsonl(path.join(projects, ALPHA_DIR, REWIND_SESSION_ID, "subagents", "agent-a1.jsonl"), [user(REWIND_SESSION_ID, ALPHA_CWD, "sa1", null, 30, "subagent task", { isSidechain: true })]);
  await fs.writeFile(path.join(projects, ALPHA_DIR, REWIND_SESSION_ID, "subagents", "agent-a1.meta.json"), "{}\n");
  await fs.mkdir(path.join(projects, ALPHA_DIR, REWIND_SESSION_ID, "tool-results"), { recursive: true });
  await fs.writeFile(path.join(projects, ALPHA_DIR, REWIND_SESSION_ID, "tool-results", "toolu_9.txt"), "large output\n");
  // A transcript Claude Code set aside instead of deleting it.
  const orphaned = path.join(projects, ALPHA_DIR, `${LINEAR_SESSION_ID}.orphaned-20261130-abc.jsonl`);
  await writeJsonl(orphaned, linearSession());
  return { projects, linear, rewind, copied, orphaned };
}
