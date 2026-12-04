import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import JSZip from "jszip";
import { marked } from "marked";
import { xml2js } from "xml-js";
import { exportArchive, INCOMPLETE_MARKER_NAME } from "../bin/export-codex-project-chats.mjs";
import { SESSION_READER_IMPLEMENTATION } from "../lib/session-record-reader.mjs";
import {
  ACTIVE_SESSION_ID,
  FALLBACK_SESSION_ID,
  FALLBACK_STARTED_AT,
  SMALL_PNG_DATA_URL,
  SUBAGENT_SESSION_ID,
  writeReadingOutputFixture,
  writeGuardianFixture,
  writePreviewFixture,
} from "./fixtures/reading-output/sessions.mjs";

const fixtureRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "reading-output");
const profiles = ["complete", "readable", "source-snapshots"];
const readerImplementations = Object.values(SESSION_READER_IMPLEMENTATION);

test("the Assets column limits image previews and retains ordered links in their original context", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codex-asset-preview-")));
  try {
    const codexHome = path.join(temp, "source");
    const cases = await writePreviewFixture(codexHome);
    const result = await exportArchive({ codexHome, outputDirectory: path.join(temp, "out"), scope: "all", exportProfile: "complete" });
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
    const html = await fs.readFile(result.htmlIndexPath, "utf8");
    const tbody = html.split("<tbody>")[1].split("</tbody>")[0].replaceAll('loading="lazy">', 'loading="lazy"/>');
    const rows = xml2js("<tbody>" + tbody + "</tbody>").elements[0].elements;
    assert.equal(rows.length, cases.length);
    const children = (node, name) => (node?.elements || []).filter(child => child.name === name);
    function checkGroup(node, urls, offset, freePreviews) {
      const links = urls.map((url, i) => {
        const image = url.startsWith("data:image/");
        const hash = createHash("sha256").update(Buffer.from(url.split(",")[1], "base64")).digest("hex");
        return { href: "assets/" + hash + (image ? ".png" : ".bin"), label: "Attachment " + (offset + i + 1) + (image ? "" : " (file)"), image };
      });
      function readLinks(div) {
        return children(div, "a").map(a => {
          const img = children(a, "img")[0];
          if (img) assert.equal(img.attributes.src, a.attributes.href);
          return { href: a.attributes.href, label: img ? img.attributes.alt : a.elements[0].text, image: Boolean(img) };
        });
      }
      const overflow = links.filter(link => link.image).slice(freePreviews);
      assert.deepEqual(readLinks(children(node, "div")[0]), links.filter(link => !overflow.includes(link)));
      const details = children(node, "details").filter(d => d.attributes.class === "more-images");
      assert.equal(details.length, Number(overflow.length > 0));
      if (overflow.length) {
        assert.ok(!Object.hasOwn(details[0].attributes, "open"));
        assert.equal(children(details[0], "summary")[0].elements[0].text, "+" + overflow.length + (overflow.length === 1 ? " more image" : " more images"));
        assert.deepEqual(readLinks(children(details[0], "div")[0]), overflow);
      }
      return Math.max(0, freePreviews - links.filter(link => link.image).length);
    }
    for (const fixture of cases) {
      const session = manifest.sessions.find(s => s.session_id === fixture.id);
      const row = rows.find(row => children(row, "td").some(cell => children(cell, "a").some(a => a.attributes.href === portable(session.raw_export_file))));
      assert.ok(row, fixture.title);
      const cell = children(row, "td")[5];
      const remaining = checkGroup(cell, fixture.ordinary, 0, 2);
      const stored = children(cell, "details").filter(d => d.attributes.class === "additional-context");
      assert.equal(stored.length, Number(Boolean(fixture.stored)));
      if (fixture.stored) {
        assert.ok(!Object.hasOwn(stored[0].attributes, "open"));
        assert.equal(children(stored[0], "summary")[0].elements[0].text, "Additional stored context");
        checkGroup(stored[0], fixture.stored, fixture.ordinary.length, remaining);
      }
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

async function pathExists(candidate) {
  return fs.stat(candidate).then(() => true, () => false);
}

async function listFiles(root) {
  const files = [];
  async function walk(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile()) files.push(path.relative(root, absolute).replaceAll("\\", "/"));
    }
  }
  await walk(root);
  return files.sort();
}

function portable(value) {
  return typeof value === "string" ? value.replaceAll("\\", "/") : value;
}

function normalizeManifest(manifest, replacements) {
  const normalized = structuredClone(manifest);
  normalized.generated_at = "<GENERATED_AT>";
  normalized.codex_home = "<CODEX_HOME>";
  normalized.sessions_dir = "<SESSIONS_DIR>";
  normalized.archived_sessions_dir = "<ARCHIVED_DIR>";
  normalized.session_index = "<SESSION_INDEX>";
  for (const session of normalized.sessions) {
    session.source_jsonl = portable(replaceExact(session.source_jsonl, replacements));
    session.source_relative_path = portable(session.source_relative_path);
    session.markdown_file = portable(session.markdown_file);
    session.raw_export_file = portable(session.raw_export_file);
    if (session.raw_verified_at) session.raw_verified_at = "<RAW_VERIFIED_AT>";
  }
  return normalized;
}

function replaceExact(text, replacements) {
  let normalized = text;
  for (const [value, token] of replacements.sort((left, right) => right[0].length - left[0].length)) {
    if (value) normalized = normalized.split(value).join(token);
  }
  return normalized;
}

async function captureGolden(outputDir, codexHome, fixturePaths) {
  const files = await listFiles(outputDir);
  const manifest = JSON.parse(await fs.readFile(path.join(outputDir, "manifest.json"), "utf8"));
  const replacements = [
    [manifest.generated_at, "<GENERATED_AT>"],
    [codexHome, "<CODEX_HOME>"],
    [fixturePaths.sessionsDir, "<SESSIONS_DIR>"],
    [fixturePaths.archivedDir, "<ARCHIVED_DIR>"],
    [path.join(codexHome, "session_index.jsonl"), "<SESSION_INDEX>"],
  ];
  const textSha256 = {};
  for (const relative of files.filter((file) => file.endsWith(".md"))) {
    const normalized = replaceExact(await fs.readFile(path.join(outputDir, relative), "utf8"), replacements);
    textSha256[relative] = createHash("sha256").update(normalized).digest("hex");
  }
  const normalizedHtml = replaceExact(await fs.readFile(path.join(outputDir, "index.html"), "utf8"), replacements);
  const assetManifest = JSON.parse(await fs.readFile(path.join(outputDir, "assets", "manifest.json"), "utf8"));
  const assetSha256 = {};
  for (const relative of files.filter((file) => file.startsWith("assets/") && file !== "assets/manifest.json")) {
    assetSha256[relative] = createHash("sha256").update(await fs.readFile(path.join(outputDir, relative))).digest("hex");
  }
  return {
    files,
    manifest: normalizeManifest(manifest, replacements),
    asset_manifest: assetManifest,
    asset_sha256: assetSha256,
    index_html_sha256: createHash("sha256").update(normalizedHtml).digest("hex"),
    text_sha256: textSha256,
  };
}

function assertOrdered(text, fragments) {
  let previous = -1;
  for (const fragment of fragments) {
    const current = text.indexOf(fragment);
    assert.ok(current > previous, `expected ordered fragment: ${fragment}`);
    previous = current;
  }
}

test("version 0.4.0 reference and streaming readers preserve all profile golden outputs", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codex-reading-golden-")));
  try {
    const codexHome = path.join(temp, ".codex");
    const fixturePaths = await writeReadingOutputFixture(codexHome);

    for (const profile of profiles) {
      for (const readerImplementation of readerImplementations) {
      const outputDir = path.join(temp, `output-${profile}-${readerImplementation}`);
      await exportArchive({
        codexHome,
        scope: "all",
        outputDirectory: outputDir,
        exportProfile: profile,
        includeTools: true,
        _readerImplementation: readerImplementation,
      });

      const manifest = JSON.parse(await fs.readFile(path.join(outputDir, "manifest.json"), "utf8"));
      const sessions = new Map(manifest.sessions.map((session) => [session.session_id, session]));
      const active = sessions.get(ACTIVE_SESSION_ID);
      const subagent = sessions.get(SUBAGENT_SESSION_ID);
      const fallback = sessions.get(FALLBACK_SESSION_ID);
      assert.ok(active && subagent && fallback);
      assert.equal(active.title, profile === "source-snapshots" ? "Codex session 11111111…" : "Fixture direct request with image.");
      assert.equal(active.storage, "active");
      assert.equal(active.started_at, "2026-01-02T10:00:00.000Z");
      assert.equal(subagent.storage, "active");
      assert.equal(fallback.storage, "archived");
      assert.equal(fallback.started_at, FALLBACK_STARTED_AT);
      assert.notEqual(fallback.started_at, "2025-12-31T23:59:59.000Z", "started_at must come from the source mtime, not the filename");
      assert.equal(await pathExists(path.join(outputDir, INCOMPLETE_MARKER_NAME)), false);
      assert.equal(await pathExists(path.join(outputDir, "manifest.json")), true);
      assert.equal(await pathExists(path.join(outputDir, "index.html")), true);
      assert.equal(manifest.assets_manifest, "assets/manifest.json");
      assert.equal(manifest.asset_occurrences, 2);
      assert.equal(manifest.unique_assets, 1);
      assert.equal(manifest.unique_asset_bytes, Buffer.from(SMALL_PNG_DATA_URL.slice(SMALL_PNG_DATA_URL.indexOf(",") + 1), "base64").length);
      assert.equal(manifest.formats.attachments, true);
      assert.equal(manifest.replacement_history_in_reading_views, profile !== "readable");
      assert.equal(manifest.replacement_history_source_unchanged, true);
      const histories = new Map(manifest.session_model_histories.map((entry) => [entry.session_id, entry]));
      if (profile === "complete" || profile === "readable") {
        assert.deepEqual(histories.get(ACTIVE_SESSION_ID).models, ["gpt-5.5", "gpt-5.6-sol"]);
        assert.deepEqual(histories.get(SUBAGENT_SESSION_ID).models, ["codex-auto-review"]);
        assert.equal(active.model, "gpt-5.6-sol", "the version-1 compatibility field remains the last confirmed model");
        assert.equal(histories.get(ACTIVE_SESSION_ID).models.includes("codex-auto-review"), false);
      } else {
        assert.ok([...histories.values()].every((entry) => entry.models.length === 0), "metadata-only source snapshots must not claim models without parsing turns");
      }
      const assetManifest = JSON.parse(await fs.readFile(path.join(outputDir, manifest.assets_manifest), "utf8"));
      assert.equal(assetManifest.assets.length, 1);
      assert.equal(assetManifest.assets[0].uses.length, 2);
      assert.equal(assetManifest.assets[0].renderable, true);
      assert.equal(assetManifest.assets[0].extension, "png");

      if (profile === "complete" || profile === "readable") {
        assert.equal(await pathExists(path.join(outputDir, "index.md")), true);
        for (const session of manifest.sessions) assert.ok(session.markdown_file && await pathExists(path.join(outputDir, session.markdown_file)));
        const activeMarkdown = await fs.readFile(path.join(outputDir, active.markdown_file), "utf8");
        const subagentMarkdown = await fs.readFile(path.join(outputDir, subagent.markdown_file), "utf8");
        assertOrdered(activeMarkdown, [
          "<summary>Automatic runtime context – AGENTS / ENVIRONMENT",
          "## User – 2026-01-02T10:00:01.000Z",
          "## Assistant – 2026-01-02T10:00:02.000Z",
          "<summary>Unclassified user-role record",
          "## Tool function&#95;call – fixture&#95;tool",
        ]);
        assert.match(subagentMarkdown, /<summary>Subagent input \/ parent-agent handoff/);
        assert.match(activeMarkdown, /- Models: gpt-5&#46;5 → gpt-5&#46;6-sol/);
        assert.equal(activeMarkdown.includes(SMALL_PNG_DATA_URL), false, "the current reading view must not inline the embedded image payload");
        assert.match(activeMarkdown, /!\[Attachment 1\]\(\.\.\/\.\.\/assets\/[0-9a-f]{64}\.png\)/);
        const markdownIndex = await fs.readFile(path.join(outputDir, "index.md"), "utf8");
        const htmlIndex = await fs.readFile(path.join(outputDir, "index.html"), "utf8");
        assert.ok(markdownIndex.includes(portable(active.markdown_file)));
        assert.ok(htmlIndex.includes(`href="${portable(active.markdown_file)}"`));
        assert.ok(htmlIndex.includes("gpt-5.5 → gpt-5.6-sol"));
        assert.match(htmlIndex, /<img src="assets\/[0-9a-f]{64}\.png" alt="Attachment 1" loading="lazy">/);
      } else {
        assert.equal(await pathExists(path.join(outputDir, "index.md")), false);
        assert.ok(manifest.sessions.every((session) => session.markdown_file === ""));
        assert.ok(manifest.sessions.every((session) => session.user_messages === null));
        const htmlIndex = await fs.readFile(path.join(outputDir, "index.html"), "utf8");
        assert.ok(htmlIndex.includes("Source snapshots intentionally use a reduced index and do not inspect complete readable metadata."));
        assert.match(htmlIndex, /<img src="assets\/[0-9a-f]{64}\.png" alt="Attachment 1" loading="lazy">/);
      }

      if (profile === "complete" || profile === "source-snapshots") {
        for (const session of manifest.sessions) {
          assert.ok(session.raw_export_file);
          assert.deepEqual(
            await fs.readFile(path.join(outputDir, session.raw_export_file)),
            await fs.readFile(session.source_jsonl),
            "Raw JSONL must remain byte-identical to its source fixture",
          );
        }
        const rawHref = portable(active.raw_export_file);
        const htmlIndex = await fs.readFile(path.join(outputDir, "index.html"), "utf8");
        assert.ok(htmlIndex.includes(`href="${rawHref}"`));
        if (profile === "complete") {
          const markdownIndex = await fs.readFile(path.join(outputDir, "index.md"), "utf8");
          assert.ok(markdownIndex.includes(rawHref));
        }
      } else {
        assert.ok(manifest.sessions.every((session) => session.raw_export_file === ""));
        assert.equal(await pathExists(path.join(outputDir, "raw")), false);
      }

      const actual = await captureGolden(outputDir, codexHome, fixturePaths);
      const expectedPath = path.join(fixtureRoot, `${profile}.golden.json`);
      const expected = JSON.parse(await fs.readFile(expectedPath, "utf8"));
      assert.deepEqual(actual, expected);
      }
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test("Guardian grouping and empty reading notices follow origin and rendered content in every profile", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "guardian-reading-")));
  const codexHome = path.join(temp, "source");
  try {
    const fixtures = await writeGuardianFixture(codexHome);
    for (const [exportProfile, documentFormats, includeTools] of [
      ["complete", ["docx", "pdf"], false],
      ["complete", [], true],
      ["readable", ["docx", "pdf"], true],
      ["source-snapshots", [], false],
      ["source-snapshots", ["docx"], true],
      ["source-snapshots", ["pdf"], false],
    ]) {
      const outputDirectory = path.join(temp, [exportProfile, ...documentFormats].join("-"));
      const result = await exportArchive({ codexHome, outputDirectory, scope: "all", exportProfile, documentFormats, includeTools });
      const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
      const html = await fs.readFile(result.htmlIndexPath, "utf8");
      const evaluated = exportProfile !== "source-snapshots" || documentFormats.length > 0;
      const expectsNotice = fixture => fixture.notice === "tools" ? !includeTools : fixture.notice === "readable" ? exportProfile === "readable" : Boolean(fixture.notice);
      const grouped = new Set(fixtures.filter(fixture => evaluated && fixture.internal && expectsNotice(fixture)));
      const [main, guardian = ""] = html.split('<details id="guardian-reviews">');
      assert.equal(Boolean(guardian), grouped.size > 0, "unevaluated snapshots stay in the main list");
      if (grouped.size) {
        const summary = guardian.trimStart().match(/^<summary>[\s\S]*?<\/summary>/)?.[0];
        assert.ok(summary, "the Guardian section must begin with its summary");
        const expected = '<summary>Guardian reviews without readable content <span class="summary-count">' + grouped.size + '</span></summary>';
        assert.deepEqual(xml2js(summary), xml2js(expected));
      }
      assert.equal(manifest.sessions.length, fixtures.length);
      assert.equal(html.split("<tr data-search=").length - 1, fixtures.length);
      for (const fixture of fixtures) {
        const row = manifest.sessions.find(session => session.session_id === fixture.id);
        const label = exportProfile + " / " + fixture.title;
        assert.ok(row, label);
        const expectedGroup = grouped.has(fixture) ? guardian : main;
        const otherGroup = grouped.has(fixture) ? main : guardian;
        for (const file of [row.raw_export_file, row.markdown_file, row.docx_file, row.pdf_file].filter(Boolean)) {
          const href = 'href="' + portable(file) + '"';
          assert.ok(expectedGroup.includes(href), label + " missing " + href);
          assert.ok(!otherGroup.includes(href), label + " duplicate " + href);
          await fs.access(path.join(outputDirectory, file));
        }
        if (row.raw_export_file) assert.deepEqual(await fs.readFile(path.join(outputDirectory, row.raw_export_file)), await fs.readFile(row.source_jsonl));
        const primaryLink = row.markdown_file || row.docx_file || row.pdf_file || row.raw_export_file;
        const htmlRow = expectedGroup.split("<tr data-search=").map(part => part.split("</tr>")[0]).find(part => part.includes('href="' + portable(primaryLink) + '"'));
        assert.equal(htmlRow.includes("internal guardian reviews"), Boolean(fixture.internal), label + " origin search");
        const views = [];
        if (row.markdown_file) views.push(await fs.readFile(path.join(outputDirectory, row.markdown_file), "utf8"));
        if (row.docx_file) {
          const docx = await JSZip.loadAsync(await fs.readFile(path.join(outputDirectory, row.docx_file)));
          views.push(await docx.file("word/document.xml").async("string"));
        }
        const expectNotice = expectsNotice(fixture);
        for (const view of views) {
          const noticeText = "This reading view has no conversation messages to display.";
          assert.equal(view.split(noticeText).length - 1, Number(expectNotice) + Number(fixture.conversationText === noticeText), label);
          assert.equal(view.includes("The source contains encrypted context"), fixture.notice === "encrypted", label);
          assert.equal(view.includes("record or content types"), fixture.notice === "encrypted" || fixture.notice === "unknown", label);
          assert.equal(view.includes("hidden by the selected export profile or tool settings."), expectNotice && ["tools", "readable"].includes(fixture.notice), label);
          assert.equal(view.includes("Some data does not match a supported record format."), fixture.notice === "invalid", label);
          assert.equal(view.includes("Raw JSONL"), Boolean(row.raw_export_file), label);
          assert.ok(!view.includes("opaque-fixture-content"), label);
          if (fixture.conversationText) assert.ok(view.includes(fixture.conversationText), label);
        }
        if (fixture.notice === "encrypted") {
          const thread = manifest.coverage.logical_threads.find(thread => thread.session_id === fixture.id || thread.thread_id === fixture.id);
          assert.equal(thread.inner_units.dispositions.UNKNOWN_RAW_ONLY, 2, "retain coverage evidence for both unhandled record types");
        }
      }
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});

test("index metadata stays literal and readable Raw links resolve to the original filename", async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "index-literals-")));
  try {
    const codexHome = path.join(temp, "synthetic"), source = path.join(codexHome, "sessions");
    await fs.mkdir(source, { recursive: true });
    const id = "77777777-7777-7777-8777-777777777777", cwd = path.join(temp, "www.example.invalid");
    const prefix = process.platform === "win32" ? "notes" : "notes\\revision?";
    const name = "rollout-" + prefix + " #1 (draft) %-" + id + ".jsonl";
    const title = "Chart ![x](https://a.invalid/i) [x](https://a.invalid/) <b>test</b> | www.a.invalid //example.invalid/archive";
    const raw = JSON.stringify({ type: "session_meta", payload: { id, cwd, timestamp: "2026-01-02T10:00:00Z" } }) + "\n";
    await fs.writeFile(path.join(source, name), raw);
    await fs.writeFile(path.join(codexHome, "session_index.jsonl"), JSON.stringify({ id, thread_name: title }) + "\n");
    const result = await exportArchive({ codexHome, scope: "all", outputDirectory: path.join(temp, "out"), pathStyle: "readable" });
    const md = await fs.readFile(result.markdownIndexPath, "utf8");
    const dom = xml2js("<root>" + marked.parse(md) + "</root>", { compact: false });
    const elements = (n, tag) => [...(n.name === tag ? [n] : []), ...(n.elements || []).flatMap(child => elements(child, tag))];
    const sessionMd = await fs.readFile(path.join(result.outputDirectory, result.rows[0].markdown_file), "utf8");
    const header = sessionMd.split("\n>").at(0);
    const parsedHeader = xml2js("<root>" + marked.parse(header) + "</root>", { compact: false });
    assert.deepEqual(elements(parsedHeader, "h1")[0].elements, [{ type: "text", text: title }]);
    for (const tag of ["img", "a", "b"]) assert.equal(elements(parsedHeader, tag).length, 0);
    assert.ok(elements(parsedHeader, "li").some(node => node.elements[0].text === "Project: " + cwd));
    const cells = elements(dom, "td");
    assert.equal(cells[0].elements[0].text, "www.example.invalid");
    assert.deepEqual(cells[1].elements, [{ type: "text", text: title }]);
    assert.equal(elements(dom, "img").length, 0);
    const links = elements(dom, "a").map(a => a.attributes.href);
    assert.equal(links.length, 2);
    const rawUrl = links.find(href => href.startsWith("raw/"));
    assert.ok(rawUrl.includes("%23") && rawUrl.includes("%28") && rawUrl.includes("%29") && rawUrl.includes("%25"));
    const target = new URL(rawUrl, "file:///archive/");
    assert.equal(target.hash + target.search, "");
    assert.equal(decodeURIComponent(target.pathname.slice(9)), result.rows[0].raw_export_file.split(path.sep).join("/"));
    if (process.platform !== "win32") assert.ok(rawUrl.includes("%5C") && rawUrl.includes("%3F"));
    const html = await fs.readFile(result.htmlIndexPath, "utf8");
    assert.ok(html.includes('href="' + rawUrl + '"'));
    assert.equal(await fs.readFile(path.join(result.outputDirectory, decodeURIComponent(rawUrl)), "utf8"), raw);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
});
