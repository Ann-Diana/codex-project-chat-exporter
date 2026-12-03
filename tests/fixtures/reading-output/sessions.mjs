import fs from "node:fs/promises";
import path from "node:path";

export const PROJECT_PATH = "/projects/golden";
export const FALLBACK_STARTED_AT = "2026-01-04T04:05:06.000Z";
export const ACTIVE_SESSION_ID = "11111111-1111-7111-8111-111111111111";
export const SUBAGENT_SESSION_ID = "22222222-2222-7222-8222-222222222222";
export const FALLBACK_SESSION_ID = "33333333-3333-7333-8333-333333333333";
export const SMALL_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export async function writePreviewFixture(codexHome) {
  const first = SMALL_PNG_DATA_URL;
  const second = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCioAAAAASUVORK5CYII=";
  const file = "data:application/octet-stream;base64,AQIDBA==";
  const cases = [
    { title: "Zero images", ordinary: [] },
    { title: "One image", ordinary: [first] },
    { title: "Two images", ordinary: [second, first] },
    { title: "Three images", ordinary: [first, second, first] },
    { title: "Many images", ordinary: Array.from({ length: 16 }, (_, i) => i % 2 ? first : second) },
    { title: "Files only", ordinary: [file, file] },
    { title: "Mixed attachments", ordinary: [file, first, file, second, first, file, second], stored: [second, file, first] },
    { title: "Shared preview limit", ordinary: [second], stored: [file, first, second, first] },
    { title: "Stored only", ordinary: [], stored: [second, file, first, second] },
  ];
  const directory = path.join(codexHome, "sessions");
  await fs.mkdir(directory, { recursive: true });
  const timestamp = "2026-11-29T10:00:00Z";
  function message(text, urls) {
    return { type: "message", role: "user", content: [
      { type: "input_text", text }, ...urls.map(image_url => ({ type: "input_image", image_url })),
    ] };
  }
  for (const [i, fixture] of cases.entries()) {
    fixture.id = "abababab-0000-7000-8000-" + String(i + 1).padStart(12, "0");
    const records = [
      { type: "session_meta", payload: { id: fixture.id, cwd: PROJECT_PATH, timestamp, thread_source: "user" } },
      { type: "response_item", payload: message("Synthetic attachment example.", fixture.ordinary) },
    ];
    if (fixture.stored) records.push({ type: "compacted", payload: { replacement_history: [message("Stored copy", fixture.stored)] } });
    await fs.writeFile(path.join(directory, "rollout-" + fixture.id + ".jsonl"), jsonl(records));
  }
  await fs.writeFile(path.join(codexHome, "session_index.jsonl"), jsonl(cases.map(({id, title}) => ({ id, thread_name: title }))));
  return cases;
}

function jsonl(items) {
  return `${items.map((item) => JSON.stringify(item)).join("\n")}\n`;
}

const activeEvents = [
  {
    type: "session_meta",
    timestamp: "2026-01-02T10:00:00.000Z",
    payload: {
      id: ACTIVE_SESSION_ID,
      cwd: PROJECT_PATH,
      timestamp: "2026-01-02T10:00:00.000Z",
      source: "vscode",
      thread_source: "user",
    },
  },
  {
    type: "turn_context",
    timestamp: "2026-01-02T10:00:00.050Z",
    payload: { cwd: PROJECT_PATH, model: "gpt-5.5", turn_id: "active-turn" },
  },
  {
    type: "response_item",
    timestamp: "2026-01-02T10:00:00.100Z",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "# AGENTS.md instructions\n<environment_context>fixture runtime context</environment_context>" }],
      internal_chat_message_metadata_passthrough: { turn_id: "active-turn" },
    },
  },
  {
    type: "response_item",
    timestamp: "2026-01-02T10:00:01.000Z",
    payload: {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "Fixture direct request with image." },
        { type: "input_image", image_url: SMALL_PNG_DATA_URL },
      ],
      internal_chat_message_metadata_passthrough: { turn_id: "active-turn" },
    },
  },
  {
    type: "event_msg",
    timestamp: "2026-01-02T10:00:01.001Z",
    payload: { type: "user_message", message: "Fixture direct request with image.", images: [SMALL_PNG_DATA_URL] },
  },
  {
    type: "response_item",
    timestamp: "2026-01-02T10:00:02.000Z",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixture assistant answer." }] },
  },
  {
    type: "turn_context",
    timestamp: "2026-01-02T10:00:02.500Z",
    payload: { cwd: PROJECT_PATH, model: "gpt-5.6-sol", turn_id: "active-turn-2" },
  },
  {
    type: "response_item",
    timestamp: "2026-01-02T10:00:03.000Z",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Fixture unclassified user-role record." }],
      internal_chat_message_metadata_passthrough: { turn_id: "unpaired-turn" },
    },
  },
  {
    type: "response_item",
    timestamp: "2026-01-02T10:00:04.000Z",
    payload: { type: "function_call", name: "fixture_tool", arguments: "{\"value\":\"fixture\"}" },
  },
];

const subagentEvents = [
  {
    type: "session_meta",
    timestamp: "2026-01-03T11:00:00.000Z",
    payload: {
      id: SUBAGENT_SESSION_ID,
      cwd: PROJECT_PATH,
      timestamp: "2026-01-03T11:00:00.000Z",
      source: { subagent: { name: "fixture" } },
      thread_source: "subagent",
      parent_thread_id: ACTIVE_SESSION_ID,
    },
  },
  {
    type: "turn_context",
    timestamp: "2026-01-03T11:00:00.500Z",
    payload: { cwd: PROJECT_PATH, model: "codex-auto-review", turn_id: "subagent-turn" },
  },
  {
    type: "response_item",
    timestamp: "2026-01-03T11:00:01.000Z",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Fixture parent-agent handoff." }],
      internal_chat_message_metadata_passthrough: { turn_id: "subagent-turn" },
    },
  },
  {
    type: "event_msg",
    timestamp: "2026-01-03T11:00:01.001Z",
    payload: { type: "user_message", message: "Fixture parent-agent handoff." },
  },
  {
    type: "response_item",
    timestamp: "2026-01-03T11:00:02.000Z",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixture subagent answer." }] },
  },
];

const fallbackEvents = [
  {
    type: "turn_context",
    timestamp: "2026-01-04T04:05:07.000Z",
    payload: { cwd: PROJECT_PATH, model: "gpt-fixture" },
  },
  {
    type: "response_item",
    timestamp: "2026-01-04T04:05:08.000Z",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Fixture fallback user-role record." }],
      internal_chat_message_metadata_passthrough: { turn_id: "fallback-turn" },
    },
  },
  {
    type: "response_item",
    timestamp: "2026-01-04T04:05:09.000Z",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixture fallback answer." }] },
  },
];

export async function writeReadingOutputFixture(codexHome) {
  const activeDir = path.join(codexHome, "sessions", "2026", "01", "02");
  const archivedDir = path.join(codexHome, "archived_sessions");
  await fs.mkdir(activeDir, { recursive: true });
  await fs.mkdir(archivedDir, { recursive: true });

  const activePath = path.join(activeDir, `rollout-2026-01-02T10-00-00-${ACTIVE_SESSION_ID}.jsonl`);
  const subagentPath = path.join(activeDir, `rollout-2026-01-03T11-00-00-${SUBAGENT_SESSION_ID}.jsonl`);
  const fallbackPath = path.join(archivedDir, `rollout-2025-12-31T23-59-59-${FALLBACK_SESSION_ID}.jsonl`);
  await fs.writeFile(activePath, jsonl(activeEvents), "utf8");
  await fs.writeFile(subagentPath, jsonl(subagentEvents), "utf8");
  await fs.writeFile(fallbackPath, jsonl(fallbackEvents), "utf8");
  const activeTime = new Date("2026-01-02T10:00:05.000Z");
  const subagentTime = new Date("2026-01-03T11:00:03.000Z");
  const fallbackTime = new Date(FALLBACK_STARTED_AT);
  await fs.utimes(activePath, activeTime, activeTime);
  await fs.utimes(subagentPath, subagentTime, subagentTime);
  await fs.utimes(fallbackPath, fallbackTime, fallbackTime);

  return { activePath, archivedDir, fallbackPath, sessionsDir: path.join(codexHome, "sessions"), subagentPath };
}

export async function writeGuardianFixture(codexHome) {
  const assistant = { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Visible answer." }] } };
  const user = { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Visible question." }] } };
  const encrypted = { type: "response_item", payload: { type: "compaction", encrypted_content: "opaque-fixture-content" } };
  const settings = { type: "event_msg", payload: { type: "thread_settings_applied" } };
  const guardian = { source: { subagent: { other: "guardian" } } };
  const parentId = "bbbbbbbb-0000-7000-8000-000000000001";
  const otherId = "cccccccc-0000-7000-8000-000000000002";
  const lineageId = n => "dddddddd-0000-7000-8000-" + String(n).padStart(12, "0");
  const root = lineageId(1), middle = lineageId(2), deeper = lineageId(3);
  const nested = { thread_source: "guardian_review", ...guardian, session_id: root, parent_thread_id: middle };
  const spawn = { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: root } } },
    session_id: root, parent_thread_id: root, forked_from_id: root, history_mode: "paginated", subagent_history_start_ordinal: 2 };
  const copiedRoot = { type: "session_meta", ordinal: 1, payload: { id: root, session_id: root, thread_source: "user", source: "vscode" } };
  const parentLink = { session_id: parentId, parent_thread_id: parentId };
  const germanText = "Prüfung abgeschlossen. Gespräch unverändert.";
  const germanReply = { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: germanText }] } };
  const noticeText = "This reading view has no conversation messages to display.";
  const quotedNotice = { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: noticeText }] } };
  const attachment = { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_image", image_url: SMALL_PNG_DATA_URL }] } };
  const tool = { type: "response_item", payload: { type: "function_call", name: "fixture", arguments: "{}" } };
  const cases = [
    { title: "Guardian review", origin: { thread_source: "guardian_review" }, records: [encrypted, settings], internal: true, notice: "encrypted" },
    { title: "Alternate check", origin: { thread_source: "subagent", ...guardian }, records: [user, assistant, encrypted], internal: true },
    { title: "Guardian review", origin: { thread_source: "user" }, records: [user, assistant] },
    { title: "Assistant alone", records: [assistant] },
    { title: "Attachment alone", records: [attachment] },
    { title: "Tools alone", records: [tool], notice: "tools" },
    { title: "Internal attachment only", origin: guardian, records: [attachment], internal: true },
    { title: "Stored attachment only", origin: guardian, records: [{ type: "compacted", payload: { replacement_history: [attachment.payload] } }], internal: true, notice: "readable" },
    { title: "Internal assistant only", origin: guardian, records: [assistant], internal: true },
    { title: "Internal tool only", origin: guardian, records: [tool], internal: true, notice: "tools" },
    { title: "Quoted reading notice", origin: guardian, records: [quotedNotice], internal: true, conversationText: noticeText },
    { title: "Conflicting context only", origin: { thread_source: "user", ...guardian }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Unrecognized record", records: [{ type: "future_payload", payload: { encrypted_content: "opaque-fixture-content" } }], notice: "unknown" },
    { title: "Conflicting origin", origin: { thread_source: "user", ...guardian }, records: [assistant] },
    { title: "Missing origin", records: [settings], notice: "unknown" },
    { title: "Other reviewer", origin: { thread_source: "guardian_review", source: { subagent: { other: "external" } } }, records: [assistant] },
    { title: "Conflicting records", origin: guardian, records: [{ type: "session_meta", payload: { thread_source: "user" } }, assistant] },
    { title: "Opaque extra metadata", origin: { ["__proto__"]: { thread_source: "guardian_review" } }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Conflicting sources", origin: { source: "cli" }, records: [{ type: "session_meta", payload: guardian }, assistant] },
    { title: "Other session metadata", records: [{ type: "session_meta", payload: { id: "another-session", ...guardian } }, assistant] },
    { title: "Parent-linked private context", origin: { thread_source: "guardian_review", ...guardian, ...parentLink }, records: [encrypted, settings], internal: true, notice: "encrypted" },
    { title: "Parent-linked full review", origin: { ...guardian, ...parentLink }, records: [user, germanReply], internal: true, conversationText: germanText },
    { title: "Unrelated secondary ID", origin: { ...guardian, session_id: otherId, parent_thread_id: parentId }, records: [assistant] },
    { title: "Uncorroborated secondary ID", origin: { ...guardian, session_id: parentId }, records: [assistant] },
    { title: "Parent ID without child ID", records: [{ type: "session_meta", payload: { ...guardian, ...parentLink } }, assistant] },
    { title: "Wrong primary ID", records: [{ type: "session_meta", payload: { id: otherId, ...guardian, ...parentLink } }, assistant] },
    { title: "Changed parent", origin: { ...guardian, ...parentLink }, records: [{ type: "session_meta", payload: { parent_thread_id: otherId } }, assistant] },
    { title: "Parent-linked direct user", origin: { thread_source: "user", ...guardian, ...parentLink }, records: [assistant] },
    { title: "Parent link without Guardian provenance", origin: parentLink, records: [assistant] },
    { title: "Invalid record format", records: [{ type: "response_item", payload: { type: "message", role: "assistant", content: 42 } }], notice: "invalid" },
    { title: "Self-parent conflict", origin: id => ({ ...guardian, parent_thread_id: id }), records: [assistant] },
    { title: "Matching session IDs", origin: id => ({ ...guardian, session_id: id }), records: [assistant], internal: true },
    { title: "Secondary ID identifies child", origin: id => ({ ...guardian, id: undefined, session_id: id }), records: [assistant], internal: true },
    { title: "Non-string parent alias", origin: { ...guardian, session_id: 17, parent_thread_id: 17 }, records: [assistant] },
    { title: "Empty cipher", origin: guardian, records: [{ type: "response_item", payload: { type: "compaction", encrypted_content: "  " } }], internal: true, notice: "unknown" },
    { title: "Profile normalization", records: [{ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: [
      "<oai-mem-citation>", "<citation_entries>", "MEMORY.md:1-2|note=[synthetic]", "</citation_entries>", "<rollout_ids>",
      "44444444-4444-7444-8444-444444444444", "</rollout_ids>", "</oai-mem-citation>",
    ].join("\n") }] } }], notice: "readable" },
  ];
  cases.push(
    { title: "Nested encrypted review", origin: nested, records: [encrypted, settings], internal: true, notice: "encrypted" },
    { title: "Deeper readable review", origin: { ...nested, parent_thread_id: deeper }, records: [assistant], internal: true },
    { title: "False root exists elsewhere", origin: { ...nested, session_id: lineageId(4) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Missing intermediate", origin: { ...nested, parent_thread_id: lineageId(5) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Cyclic lineage", origin: { ...nested, parent_thread_id: lineageId(6) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Direct alias into cycle", origin: { ...nested, parent_thread_id: lineageId(6), session_id: lineageId(6) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Parent with inconsistent identity", origin: { ...nested, parent_thread_id: lineageId(8) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Conflicting spawn parent", origin: { ...nested, parent_thread_id: lineageId(9) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Missing root", origin: { ...nested, session_id: lineageId(10), parent_thread_id: lineageId(11) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Foreign header outside inherited prefix", origin: { ...nested, parent_thread_id: lineageId(12) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Unrelated inherited identity", origin: { ...nested, parent_thread_id: lineageId(13) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Malformed inherited ordinal", origin: { ...nested, parent_thread_id: lineageId(14) }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Nested ordinary session", origin: { session_id: root, parent_thread_id: middle }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Nested disputed origin", origin: { ...nested, thread_source: "user" }, records: [encrypted, settings], notice: "encrypted" },
    { title: "Nested disputed root", origin: nested, records: [{ type: "session_meta", payload: { session_id: lineageId(4) } }, encrypted, settings], notice: "encrypted" },
    { title: "Root", id: root, origin: { thread_source: "user", session_id: root }, records: [user] },
    { title: "Parent with inherited root header", id: middle, origin: spawn, ordinal: 0, records: [copiedRoot, assistant] },
    { title: "Deeper parent", id: deeper, origin: { session_id: root, parent_thread_id: middle }, records: [assistant] },
    { title: "Unrelated root", id: lineageId(4), records: [user] },
    { title: "Cycle A", id: lineageId(6), origin: { parent_thread_id: lineageId(7) }, records: [assistant] },
    { title: "Cycle B", id: lineageId(7), origin: { parent_thread_id: lineageId(6) }, records: [assistant] },
    { title: "Disputed parent", id: lineageId(8), origin: { parent_thread_id: root }, records: [{ type: "session_meta", payload: { parent_thread_id: lineageId(4) } }, assistant] },
    { title: "Disputed spawn", id: lineageId(9), origin: { parent_thread_id: root, source: { subagent: { thread_spawn: { parent_thread_id: lineageId(4) } } } }, records: [assistant] },
    { title: "Parent of absent root", id: lineageId(11), origin: { parent_thread_id: lineageId(10), session_id: lineageId(10) }, records: [assistant] },
    { title: "Late foreign header", id: lineageId(12), origin: { ...spawn, subagent_history_start_ordinal: 1 }, ordinal: 0, records: [copiedRoot, assistant] },
    { title: "Wrong fork header", id: lineageId(13), origin: spawn, ordinal: 0, records: [{ ...copiedRoot, payload: { ...copiedRoot.payload, id: lineageId(4) } }, assistant] },
    { title: "Invalid fork ordinal", id: lineageId(14), origin: spawn, ordinal: 0, records: [{ ...copiedRoot, ordinal: { valueOf: 1, toString: 1 } }, assistant] },
  );
  const sessionDir = path.join(codexHome, "sessions");
  await fs.mkdir(sessionDir, { recursive: true });
  const timestamp = "2026-11-29T10:00:00Z";
  const indexed = [];
  for (const [index, fixture] of cases.entries()) {
    fixture.id ??= "aaaaaaaa-0000-7000-8000-" + String(index + 1).padStart(12, "0");
    const origin = typeof fixture.origin === "function" ? fixture.origin(fixture.id) : fixture.origin;
    const payload = { cwd: PROJECT_PATH, id: fixture.id, timestamp, ...origin };
    const source = jsonl([{ type: "session_meta", ordinal: fixture.ordinal, payload }, ...fixture.records]);
    await fs.writeFile(path.join(sessionDir, "rollout-" + fixture.id + ".jsonl"), source);
    indexed.push({ id: fixture.id, thread_name: fixture.title });
  }
  await fs.writeFile(path.join(codexHome, "session_index.jsonl"), jsonl(indexed));
  return cases;
}
