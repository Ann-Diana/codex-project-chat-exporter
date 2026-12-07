import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import xmlJs from "xml-js";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createContext, createFakeVscode, folder } from "./vscode-host.mjs";

const require = createRequire(import.meta.url);

// Separate synthetic WebP files let the test identify which source supplied an asset.
const USER_WEBP = "UklGRloAAABXRUJQVlA4WAoAAAAQAAAAAgAAAQAAQUxQSAcAAAAAbGxsbGxsAFZQOCAsAAAA0AEAnQEqAwACAAFAJiWgAnS6AfgAA7AA/vWJH/5xLHU7u7P/4s5GI7LwAAA=";
const TOOL_WEBP = "UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAfQpWL0sv+BiOh/AAA=";
const webpPart = data => ({ type: "image", source: { type: "base64", media_type: "image/webp", data } });

// Exercise the registered command from the extracted extension. No runtime is injected.
export async function checkInstalledCommands(installedRoot, temp, codexHome) {
  const { createExtensionAdapter, COMMANDS } = require(path.join(installedRoot, "src", "vscode-adapter.cjs"));
  const home = path.join(temp, "claude-home");
  const directory = path.join(home, "projects", "synthetic");
  const base = path.join(temp, "ui-exports");
  const workspace = path.join(temp, "workspace");
  await fs.mkdir(directory, { recursive: true });
  await fs.mkdir(base);
  await fs.writeFile(path.join(base, "manifest.json"), "foreign manifest");
  const paths = ["/project/\uD800", "/project/\uFFFD", "/project/\\uD800", workspace, "/project/\uDC00",
    "C:\\Synthetic\\first\\sample", "C:\\Synthetic\\second\\sample"];
  const files = [];
  for (const [i, cwd] of paths.entries()) {
    const id = "bbbbbbbb-1111-4111-8111-" + String(i + 1).padStart(12, "0");
    const file = path.join(directory, id + ".jsonl");
    const records = [{ type: "user", uuid: "prompt", sessionId: id, cwd, message: { role: "user", content: "Synthetic " + i } }];
    if (cwd === workspace) {
      records[0].message.content = [{ type: "text", text: "Synthetic screenshot" }, webpPart(USER_WEBP)];
      records.push({ type: "user", uuid: "preview", sessionId: id, cwd, message: { role: "user",
        content: [{ type: "tool_result", tool_use_id: "read-preview", content: [webpPart(TOOL_WEBP)] }] } });
    }
    if (i === 0) records.push({ type: "ai-title", aiTitle: "Generated title" });
    if (i === 1) records.push({ type: "custom-title", customTitle: "Renamed chat" });
    const data = records.map(record => JSON.stringify(record)).join("\n") + "\n";
    await fs.writeFile(file, data);
    files.push({ id, file, data });
  }

  let source = "claude-code", scope = "recorded-project", profile = "complete", wanted = paths[0];
  let tooltips, selectedTooltip, expectedProfiles = ["complete", "readable"];
  const fake = createFakeVscode({
    config: { claudeHome: home, codexHome, outputDirectory: base },
    workspaceFolders: [folder(workspace)],
    warningSelector: (_, actions) => actions.includes("Export recorded sessions") ? "Export recorded sessions" : undefined,
    quickPickSelector(items, { placeHolder }) {
      if (placeHolder === "Choose a conversation source") {
        assert.deepEqual(items.map(item => item.label), ["Codex", "Claude Code"]);
        return items.find(item => item.source === source);
      }
      if (placeHolder === "Choose what to export") return items.find(item => item.scope === scope);
      if (placeHolder === "Choose a project folder from Claude Code history") {
        tooltips = items.map(item => item.buttons[0].tooltip);
        for (const [i, item] of items.entries()) {
          assert.equal(item.buttons[0].iconPath.id, "info");
          assert.ok(item.label.endsWith(tooltips[i]));
          if (item.project.cwd === paths[0]) assert.ok(item.label.startsWith("Generated title  ·  "));
          if (item.project.cwd === paths[1]) assert.ok(item.label.startsWith("Renamed chat  ·  "));
          if (item.project.cwd === paths[6]) assert.ok(item.label.startsWith("Synthetic 6  ·  "));
        }
        const selected = items.find(item => item.project.cwd === wanted);
        selectedTooltip = selected.buttons[0].tooltip;
        return selected;
      }
      if (placeHolder === "Choose an export profile") {
        assert.deepEqual(items.map(item => item.profile), expectedProfiles);
        return items.find(item => item.profile === profile);
      }
      return items.find(item => item.documentFormats?.length === 2);
    },
  });
  const context = createContext(installedRoot);
  await createExtensionAdapter(fake.vscode).activate(context);
  const outputs = new Set();
  const checkedSources = new Set();
  async function run() {
    const result = await fake.registered.get(COMMANDS.exportMenu)();
    assert.equal(path.dirname(result.outputDirectory), base);
    assert.ok(!outputs.has(result.outputDirectory));
    outputs.add(result.outputDirectory);
    await fake.registered.get(COMMANDS.openLatestArchive)();
    assert.equal(fake.opened.at(-1), result.htmlIndexPath);
    await fake.registered.get(COMMANDS.openExportFolder)();
    assert.equal(fake.opened.at(-1), result.outputDirectory);
    assert.ok(path.basename(result.outputDirectory).startsWith("Chat-Export_"));
    const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
    if (!checkedSources.has(source)) {
      const [row] = manifest.sessions;
      await checkArchiveBranding(result.outputDirectory, row, source === "codex" ? "Codex" : "Claude Code");
      checkedSources.add(source);
    }
    return { result, manifest };
  }
  for (const index of [0, 1, 2, 4, 5, 6]) {
    wanted = paths[index];
    const { result, manifest } = await run();
    assert.equal(new Set(tooltips).size, paths.length);
    assert.ok(tooltips.includes("/project/\\uD800") && tooltips.includes("/project/\\\\uD800"));
    const confirmation = fake.messages.filter(entry => entry.type === "warning").at(-1);
    assert.ok(confirmation.message.includes("recorded under " + selectedTooltip + "?"));
    const [row] = manifest.sessions;
    assert.equal(manifest.sessions.length, 1);
    assert.equal(row.project, wanted);
    assert.equal(row.source_session_id, files[index].id);
    assert.equal(await fs.readFile(path.join(result.outputDirectory, row.raw_export_file), "utf8"), files[index].data);
    for (const key of ["docx_file", "pdf_file", "markdown_file"]) await fs.access(path.join(result.outputDirectory, row[key]));
  }
  scope = "project";
  profile = "readable";
  const current = await run();
  assert.equal(current.manifest.sessions[0].project, workspace);
  assert.equal(current.manifest.sessions[0].raw_export_file, "");
  await checkWebpAssets(current, false);
  fake.config.set("includeTools", true);
  profile = "complete";
  const withPreviews = await run();
  await checkWebpAssets(withPreviews, true);
  const raw = withPreviews.manifest.sessions[0].raw_export_file;
  assert.equal(await fs.readFile(path.join(withPreviews.result.outputDirectory, raw), "utf8"), files[3].data);
  fake.config.set("includeTools", false);
  profile = "readable";
  scope = "all";
  const all = await run();
  assert.equal(all.manifest.sessions.length, paths.length);
  assert.equal(all.result.exportedProjectCount, paths.length);
  assert.equal(new Set(all.manifest.sessions.map(row => row.project_dir)).size, paths.length);
  source = "codex";
  expectedProfiles = [...expectedProfiles, "source-snapshots"];
  assert.ok((await run()).manifest.sessions.length > 0);
  assert.equal(await fs.readFile(path.join(base, "manifest.json"), "utf8"), "foreign manifest");
  for (const { file, data } of files) assert.equal(await fs.readFile(file, "utf8"), data);
}

async function checkWebpAssets({ result, manifest }, includeTools) {
  const root = result.outputDirectory;
  const [session] = manifest.sessions;
  const assets = JSON.parse(await fs.readFile(path.join(root, manifest.assets_manifest), "utf8")).assets;
  assert.equal(assets.length, includeTools ? 2 : 1);
  const html = await fs.readFile(result.htmlIndexPath, "utf8");
  const markdown = await fs.readFile(path.join(root, session.markdown_file), "utf8");
  const doc = await JSZip.loadAsync(await fs.readFile(path.join(root, session.docx_file)));
  const docText = await doc.file("word/document.xml").async("string");
  for (const [encoded, expected] of [[USER_WEBP, true], [TOOL_WEBP, includeTools]]) {
    const bytes = Buffer.from(encoded, "base64");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const name = `${sha}.webp`;
    assert.equal(html.includes(`<img src="assets/${name}"`), expected);
    assert.equal(markdown.includes(`assets/${name})`), expected);
    assert.equal(docText.includes(name), expected);
    const asset = assets.find(entry => entry.sha256 === sha);
    assert.equal(Boolean(asset), expected);
    if (asset) {
      assert.equal(asset.mime_type, "image/webp");
      assert.deepEqual(await fs.readFile(path.join(root, asset.path)), bytes);
    }
  }
}

async function checkArchiveBranding(directory, row, source) {
  const product = "Codex & Claude Code Chat Exporter";
  const escaped = "Codex &amp; Claude Code Chat Exporter";
  const html = await fs.readFile(path.join(directory, "index.html"), "utf8");
  assert.ok(html.includes(`<h1>${escaped}</h1>`));
  assert.ok(html.includes(`<title>${escaped} · ${source} archive</title>`));
  assert.ok(html.includes(`<footer class="page-footer">${escaped} · Local conversation archive</footer>`));
  for (const [file, heading] of [["index.md", "# " + product], ["README.txt", product]]) {
    const lines = (await fs.readFile(path.join(directory, file), "utf8")).split("\n");
    assert.equal(lines[0], heading);
    assert.ok(lines.includes("Source: " + source));
  }
  const docx = await JSZip.loadAsync(await fs.readFile(path.join(directory, row.docx_file)));
  const coreXml = await docx.file("docProps/core.xml").async("string");
  const props = xmlJs.xml2js(coreXml, { compact: true })["cp:coreProperties"];
  assert.equal(props["dc:creator"]._text, product);
  assert.equal(props["cp:lastModifiedBy"]._text, product);
  assert.ok(props["dc:subject"]._text.startsWith(source + " session "));

  const pdf = (await fs.readFile(path.join(directory, row.pdf_file))).toString("latin1");
  for (const field of ["Author", "Creator", "Producer"]) {
    const reference = pdf.split("/" + field + " ")[1]?.split(" 0 R")[0];
    assert.ok(reference && pdf.includes(`\n${reference} 0 obj\n(${product})\nendobj`), field);
  }
}
