import { PRODUCT_NAME } from "./product-name.mjs";
import path from "node:path";
import { formatModelHistory } from "./model-history.mjs";
import { toPosixPath } from "./path-safety.mjs";

const DERIVED_ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
export function formatDerivedTimestamp(value) {
  if (!value) return "";
  const timestamp = String(value);
  return DERIVED_ISO_TIMESTAMP_PATTERN.test(timestamp) && Number.isFinite(Date.parse(timestamp)) ? timestamp : "invalid timestamp";
}
export function indexUrl(relPath) {
  return toPosixPath(relPath).split("/").map(segment => encodeURIComponent(segment).replaceAll("(", "%28").replaceAll(")", "%29")).join("/");
}
function htmlEscape(value) { return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function htmlLink(relPath, label) { const link = toPosixPath(relPath); return link ? `<a href="${htmlEscape(indexUrl(link))}">${htmlEscape(label || path.posix.basename(link))}</a>` : ""; }
function renderHtmlAssetReferences(references) {
  if (!references.length) return "";
  let previewsRemaining = 2;
  function render(items, offset = 0) {
    const visible = [];
    const moreImages = [];
    for (const [index, reference] of items.entries()) {
      const target = htmlEscape(encodeURI(toPosixPath(reference.path)));
      const label = `Attachment ${offset + index + 1}`;
      if (!reference.renderable) {
        visible.push(`<a href="${target}">${label} (file)</a>`);
        continue;
      }
      const image = `<a href="${target}"><img src="${target}" alt="${label}" loading="lazy"></a>`;
      if (previewsRemaining > 0) {
        visible.push(image);
        previewsRemaining--;
      } else {
        moreImages.push(image);
      }
    }
    const previews = visible.length ? `<div class="assets">${visible.join("")}</div>` : "";
    if (!moreImages.length) return previews;
    const count = moreImages.length;
    return `${previews}<details class="more-images"><summary>+${count} more ${count === 1 ? "image" : "images"}</summary><div class="assets">${moreImages.join("")}</div></details>`;
  }
  const ordinary = references.filter(reference => reference.reading_disposition !== "ADDITIONAL_STORED_CONTEXT");
  const additional = references.filter(reference => reference.reading_disposition === "ADDITIONAL_STORED_CONTEXT");
  return `${ordinary.length ? render(ordinary) : ""}${additional.length ? `<details class="additional-context"><summary>Additional stored context</summary>${render(additional, ordinary.length)}</details>` : ""}`;
}
export function renderHtmlIndex(rows, generatedAt, options = {}) {
  const isClaude = options.source === "claude-code";
  const source = isClaude ? "Claude Code" : "Codex";
  const reducedMetadata = Boolean(options.reducedMetadata);
  const assetStore = options.assetStore;
  const includeRawColumn = rows.some((row) => Boolean(row.raw_export_file));
  const includeMarkdownColumn = rows.some((row) => Boolean(row.markdown_file));
  const includeDocxColumn = rows.some((row) => Boolean(row.docx_file));
  const includePdfColumn = rows.some((row) => Boolean(row.pdf_file));
  const guardianSectionLabel = "Guardian reviews without readable content";
  const mainRows = [];
  const guardianRows = [];
  for (const row of rows) {
    const view = options.guardianViews?.get(row);
    if (view?.hasContent === false) guardianRows.push(row);
    else mainRows.push(row);
  }
  function renderRow(row, groupLabel) {
    const startedAt = formatDerivedTimestamp(row.started_at);
    const updatedAt = formatDerivedTimestamp(row.updated_at);
    const modelSummary = formatModelHistory(row.model_history ?? row.models);
    const project = row.project || row.project_storage_dir || "";
    let projectName = row.project_name || project;
    if (isClaude && row.project) {
      const pathApi = row.project.startsWith("/") ? path.posix : path.win32;
      projectName = pathApi.basename(row.project) || row.project;
    }
    const fields = reducedMetadata
      ? [projectName, row.storage, startedAt, row.session_id]
      : [projectName, row.title || row.session_id, row.storage, startedAt, updatedAt, modelSummary.value];
    if (options.guardianViews?.has(row)) fields.push("Internal Guardian reviews");
    if (groupLabel) fields.push(groupLabel);
    if (isClaude) fields.push(project);
    const searchText = fields.join(" ");
    const searchable = isClaude ? searchText : searchText.toLowerCase();
    const projectCell = `<td><span class="project-name"${isClaude && projectName !== project ? ` title="${htmlEscape(project)}"` : ""}>${htmlEscape(projectName)}</span></td>`;
    const storageCell = isClaude
      ? '<td><span class="storage-badge" title="Local Claude Code transcript">local</span></td>'
      : `<td><span class="storage-badge${!row.storage || row.storage === "active" ? " is-active" : ""}">${htmlEscape(row.storage || "active")}</span></td>`;
    const rawCell = includeRawColumn ? `<td class="file-link format-raw">${row.raw_export_file ? htmlLink(row.raw_export_file, path.posix.basename(toPosixPath(row.raw_export_file))) : ""}</td>` : "";
    const markdownCell = includeMarkdownColumn ? `<td class="file-link format-markdown">${row.markdown_file ? htmlLink(row.markdown_file, path.posix.basename(toPosixPath(row.markdown_file))) : ""}</td>` : "";
    const docxCell = includeDocxColumn ? `<td class="file-link format-word">${row.docx_file ? htmlLink(row.docx_file, path.posix.basename(toPosixPath(row.docx_file))) : ""}</td>` : "";
    const pdfCell = includePdfColumn ? `<td class="file-link format-pdf">${row.pdf_file ? htmlLink(row.pdf_file, path.posix.basename(toPosixPath(row.pdf_file))) : ""}</td>` : "";
    const assetsCell = `<td>${renderHtmlAssetReferences(assetStore?.readingReferencesForSession(row.session_id) || [])}</td>`;
    if (reducedMetadata) return `      <tr data-search="${htmlEscape(searchable)}">${projectCell}${storageCell}<td class="session-date">${htmlEscape(startedAt)}</td><td>${htmlEscape(row.session_id)}</td>${assetsCell}${docxCell}${pdfCell}${rawCell}</tr>`;
    return `      <tr data-search="${htmlEscape(searchable)}">${projectCell}<td class="session-title">${htmlEscape(row.title || row.session_id)}</td>${storageCell}<td class="session-date">${htmlEscape(startedAt)}</td><td class="session-model">${htmlEscape(modelSummary.value)}</td>${assetsCell}${markdownCell}${docxCell}${pdfCell}${rawCell}</tr>`;
  }
  const filterPlaceholder = reducedMetadata ? "Project, storage, date or session ID" : isClaude ? "Project, title, date or model" : "Project, title, date, model, active or archived";
  const totals = isClaude
    ? [["Sessions exported", rows.length], ["Projects", options.projectCount], ["Unique assets", options.uniqueAssets]]
    : [["Sessions exported", rows.length], ["Main list", mainRows.length], [guardianSectionLabel, guardianRows.length]];
  const profileNote = reducedMetadata ? "\n  <p class=\"meta\">Source snapshots intentionally use a reduced index and do not inspect complete readable metadata.</p>"
    : isClaude && !includeRawColumn ? '<p class="meta">Raw JSONL snapshots are not included in the readable profile.</p>' : "";
  const formatBadges = [
    includeMarkdownColumn && ["markdown", "Markdown"],
    includeDocxColumn && ["word", "Word"],
    includePdfColumn && ["pdf", "PDF"],
    includeRawColumn && ["raw", "Raw"],
  ].filter(Boolean).map(([format, label]) => `<span class="format-badge format-${format}">${label}</span>`).join("");
  const header = reducedMetadata
    ? `<th>Project</th><th>Storage</th><th>Started</th><th>Session ID</th><th>Assets</th>${includeDocxColumn ? "<th>DOCX</th>" : ""}${includePdfColumn ? "<th>PDF</th>" : ""}${includeRawColumn ? "<th>Raw</th>" : ""}`
    : `<th>Project</th><th>Title</th><th>Storage</th><th>Started</th><th>Model</th><th>Assets</th>${includeMarkdownColumn ? "<th>Markdown</th>" : ""}${includeDocxColumn ? "<th>DOCX</th>" : ""}${includePdfColumn ? "<th>PDF</th>" : ""}${includeRawColumn ? "<th>Raw</th>" : ""}`;
  function renderTable(group, groupLabel = "") {
    const columns = `<col class="col-project">${reducedMetadata ? "" : '<col class="col-title">'}<col class="col-storage"><col class="col-date">${reducedMetadata ? '<col class="col-session-id">' : '<col class="col-model">'}<col class="col-assets">${!reducedMetadata && includeMarkdownColumn ? '<col class="col-file">' : ""}${includeDocxColumn ? '<col class="col-file">' : ""}${includePdfColumn ? '<col class="col-file">' : ""}${includeRawColumn ? '<col class="col-file">' : ""}`;
    return `<div class="table-scroll" role="region" aria-label="${htmlEscape(groupLabel || "Main session list")}" tabindex="0"><table>
    <colgroup>${columns}</colgroup>
    <thead><tr>${header}</tr></thead>
    <tbody>
${group.map(row => renderRow(row, groupLabel)).join("\n")}
    </tbody>
  </table></div>`;
  }
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${htmlEscape(PRODUCT_NAME)} · ${source} archive</title>
  <style>
    * { box-sizing: border-box; }
    :root { color-scheme: light; --ink: #202725; --muted: #726e65; --line: #e4ddd2; --accent: #8a590a; }
    body { ${isClaude ? "min-height: 100vh; " : ""}font-family: system-ui, -apple-system, Segoe UI, sans-serif; margin: 0; padding: clamp(1.25rem, 3vw, 3rem); color: var(--ink); background: radial-gradient(ellipse at 2% 0%, #fff8df, transparent 35rem), linear-gradient(180deg, #f5f0ea, #fbfaf8 28rem); line-height: 1.5; }
    main { max-width: 1440px; margin: 0 auto; }
    .page-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 1.5rem; margin-bottom: 1.5rem; }
    .heading-group { display: flex; flex: 1 1 46rem; align-items: flex-start; gap: 1rem; min-width: 0; }
    .heading-copy { flex: 1; min-width: 0; }
    .brand-mark { display: grid; place-items: center; flex: 0 0 3.25rem; height: 3.25rem; border: 1px solid #ecd8a8; border-radius: 1rem; color: #b87900; background: linear-gradient(145deg, #fff, #fff9e8); box-shadow: 0 4px 14px #bd8b2114; }
    .brand-mark svg { width: 1.65rem; height: 1.65rem; }
    .eyebrow { margin: 0 0 0.4rem; color: var(--accent); font-size: 0.7rem; font-weight: 750; letter-spacing: 0.13em; text-transform: uppercase; }
    h1 { margin: 0 0 0.55rem; font-size: clamp(0.85rem, 3vw, 2.1rem); line-height: 1.17; letter-spacing: -0.035em; font-weight: 700; white-space: nowrap; }
    @supports (font-size: 1cqi) {
      .heading-copy { container-type: inline-size; }
      h1 { font-size: min(2.1rem, 5cqi); }
    }
    .meta { color: var(--muted); margin: 0; font-size: 0.8rem; overflow-wrap: anywhere; }
    .meta + .meta { margin-top: 0.4rem; }
    .format-list { flex: 0 0 auto; max-width: 100%; text-align: right; }
    .format-label { display: block; color: var(--muted); font-size: 0.7rem; margin-bottom: 0.5rem; }
    .format-badges { display: flex; gap: 0.35rem; flex-wrap: wrap; }
    .format-badge { border: 1px solid var(--format-border); border-radius: 0.4rem; padding: 0.25rem 0.55rem; background: var(--format-bg); color: var(--format-ink); font-size: 0.7rem; font-weight: 700; }
    .format-markdown { --format-ink: #8c5700; --format-bg: #fff6d8; --format-border: #efd17f; }
    .format-word { --format-ink: #006d8f; --format-bg: #e7faff; --format-border: #9fdce9; }
    .format-pdf { --format-ink: #b43d43; --format-bg: #fff0ef; --format-border: #efbdba; }
    .format-raw { --format-ink: #147252; --format-bg: #e8fbf2; --format-border: #a8dfc7; }
    .overview { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); margin: 0 0 1.35rem; border: 1px solid var(--line); border-radius: 0.9rem; background: #ffffffc9; }
    .overview > div { display: flex; flex-direction: column; padding: 1rem 1.4rem; }
    .overview > div + div { border-left: 1px solid var(--line); }
    .overview dt { color: var(--muted); font-size: 0.78rem; }
    .overview dd { order: -1; margin: 0 0 0.1rem; font-size: 1.7rem; line-height: 1.2; font-weight: 750; letter-spacing: -0.035em; font-variant-numeric: tabular-nums; }
    .overview > div:first-child dd { color: var(--accent); }
    .toolbar { position: sticky; top: 0.75rem; z-index: 2; display: flex; gap: 1rem 1.5rem; align-items: center; justify-content: space-between; margin-bottom: 1.4rem; padding: 1rem 1.15rem; border: 1px solid var(--line); border-radius: 0.9rem; background: #fff; box-shadow: 0 5px 20px #62553b09; }
    .search-field { flex: 1 1 28rem; max-width: 35rem; min-width: 0; }
    label { display: block; margin-bottom: 0.4rem; font-size: 0.77rem; font-weight: 700; }
    .input-shell { display: flex; align-items: center; gap: 0.6rem; padding-left: 0.8rem; border: 1px solid #d4c8b2; border-radius: 0.5rem; background: #fffdf8; }
    .input-shell svg { flex: 0 0 1rem; width: 1rem; height: 1rem; color: #938269; }
    .input-shell:focus-within { border-color: #b7831c; box-shadow: 0 0 0 3px #d9aa351f; }
    input { display: block; width: 100%; min-width: 0; padding: 0.65rem 0.75rem 0.65rem 0; border: 0; border-radius: 0.5rem; font: inherit; font-size: 0.85rem; background: transparent; color: var(--ink); }
    input::placeholder { color: #7b776f; }
    :focus-visible { outline: 2px solid #9a6a0a; outline-offset: 3px; }
    .count { flex: 1 1 20rem; max-width: 35rem; color: var(--muted); font-size: 0.78rem; text-align: right; }
    .section-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin: 0 0 0.65rem; }
    h2 { margin: 0; font-size: 0.9rem; font-weight: 700; }
    .section-heading p { margin: 0; color: var(--muted); font-size: 0.75rem; }
    .table-scroll { max-width: 100%; overflow-x: auto; border: 1px solid var(--line); border-radius: 0.85rem; background: #fff; box-shadow: 0 4px 18px #62553b05; }
    table { border-collapse: collapse; table-layout: fixed; width: 100%; min-width: ${isClaude ? "86rem" : "78rem"}; }
    .col-project { width: ${isClaude ? "15rem" : "8.5rem"}; }
    .col-storage { width: 5.75rem; }
    .col-date { width: 11.5rem; }
    .col-model { width: 8rem; }
    .col-assets { width: 9rem; }
    .col-file { width: 6.5rem; }
    th, td { border-bottom: 1px solid #eee9df; padding: 0.85rem 0.65rem; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
    th { background: #f8f5ef; color: #706653; font-weight: 700; font-size: 0.67rem; letter-spacing: 0.045em; text-transform: uppercase; }
    td { font-size: 0.85rem; }
    tbody tr:nth-child(even) { background: #fdfcf9; }
    tbody tr:hover { background: #fffaf0; }
    tbody tr:last-child td { border-bottom: 0; }
    .session-title { font-weight: 600; color: var(--ink); }
    .project-name { ${isClaude ? "display: block; white-space: nowrap; overflow-x: auto; " : ""}color: #72695c; font-size: 0.76rem; }
    .storage-badge { display: inline-block; padding: 0.25rem 0.5rem; border: 1px solid #ded9d1; border-radius: 0.35rem; background: #f6f4f0; color: #6f6b62; font-size: 0.7rem; white-space: nowrap; overflow-wrap: normal; }
    .storage-badge.is-active { color: #2b7154; background: #edf9f2; border-color: #cde8d9; }
    .session-date, .session-model { color: var(--muted); font-size: 0.76rem; }
    .session-date { font-variant-numeric: tabular-nums; }
    .file-link { font-size: 0.75rem; }
    .file-link a { display: inline-block; max-width: 100%; padding: 0.25rem 0.4rem; border: 1px solid var(--format-border); border-radius: 0.35rem; color: var(--format-ink); background: var(--format-bg); text-decoration: none; line-height: 1.4; }
    .file-link a:hover { color: var(--format-ink); background: var(--format-bg); border-color: var(--format-border); filter: brightness(0.97); }
    a { color: #006f8e; text-underline-offset: 0.2em; }
    a:hover { color: #005870; }
    .assets { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: flex-start; }
    .assets img { display: block; max-width: 3.5rem; max-height: 3.5rem; object-fit: contain; border: 1px solid var(--line); border-radius: 0.4rem; box-shadow: 0 2px 6px #62553b0a; }
    #guardian-reviews { margin-top: 1.5rem; }
    #guardian-reviews > summary { cursor: pointer; font-weight: 650; font-size: 0.85rem; padding: 1rem 1.1rem; border: 1px solid var(--line); border-radius: 0.75rem; background: #f4f1eb; color: #72644f; }
    #guardian-reviews > summary::marker { color: #a38a60; }
    .summary-count { display: inline-block; margin-left: 0.45rem; padding: 0.1rem 0.45rem; border: 1px solid #e1d8c8; border-radius: 0.35rem; background: #fff; font-size: 0.73rem; font-variant-numeric: tabular-nums; }
    #guardian-reviews[open] > summary { margin-bottom: 0.75rem; }
    .additional-context, .more-images { margin-top: 0.6rem; }
    .additional-context summary, .more-images summary { cursor: pointer; font-weight: 650; }
    .page-footer { margin-top: 1.5rem; color: var(--muted); font-size: 0.72rem; text-align: center; }
    @media (max-width: 40rem) {
      body { padding: 1.25rem 0.75rem; }
      .page-header { align-items: flex-start; flex-direction: column; gap: 0.85rem; }
      .brand-mark { flex-basis: 2.5rem; height: 2.5rem; border-radius: 0.7rem; }
      .heading-group { flex: none; width: 100%; gap: 0.7rem; }
      .format-list { text-align: left; padding-left: 3.2rem; }
      .format-label { display: none; }
      .overview > div { padding: 0.85rem 0.7rem; }
      .overview dd { font-size: 1.45rem; }
      .overview dt { font-size: 0.7rem; }
      .toolbar { position: static; flex-direction: column; align-items: stretch; gap: 0.7rem; padding: 0.85rem; }
      .search-field, .count { flex: auto; max-width: none; }
      .count { text-align: left; }
      .section-heading { align-items: flex-start; flex-direction: column; gap: 0.2rem; }
    }
    @media print {
      body { padding: 0; background: #fff; }
      .toolbar { position: static; box-shadow: none; }
      .table-scroll { overflow: visible; box-shadow: none; }
      table { min-width: 0; table-layout: auto; }
    }
  </style>
</head>
<body>
  <main>
  <header class="page-header">
    <div class="heading-group">
      <span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M5 4h14v11H9l-4 4V4Z"/><path d="M8 8h8M8 11h5"/></svg></span>
      <div class="heading-copy">
        <p class="eyebrow">${source} conversation archive</p>
        <h1>${htmlEscape(PRODUCT_NAME)}</h1>
        <p class="meta">Generated: ${htmlEscape(generatedAt)}</p>${profileNote}
      </div>
    </div>
    ${formatBadges ? `<div class="format-list"><span class="format-label">Available formats</span><div class="format-badges">${formatBadges}</div></div>` : ""}
  </header>
  <dl class="overview" aria-label="Export totals">
    ${totals.map(([label, count]) => `<div><dt>${label}</dt><dd>${count}</dd></div>`).join("\n    ")}
  </dl>
  <div class="toolbar">
    <div class="search-field">
      <label for="filter">Filter sessions</label>
      <div class="input-shell"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg><input id="filter" type="search" placeholder="${filterPlaceholder}" autocomplete="off"></div>
    </div>
    <span class="count" id="count" role="status">Search covers ${rows.length} ${rows.length === 1 ? "session" : "sessions"}</span>
  </div>
  ${mainRows.length ? `<div class="section-heading"><h2>Session files</h2><p>Choose a format to open a conversation.</p></div>${renderTable(mainRows)}` : ""}
  ${guardianRows.length ? `<details id="guardian-reviews">
    <summary>${guardianSectionLabel} <span class="summary-count">${guardianRows.length}</span></summary>
    ${renderTable(guardianRows, guardianSectionLabel)}
  </details>` : ""}
  <footer class="page-footer">${htmlEscape(PRODUCT_NAME)} · Local conversation archive</footer>
  </main>
  <script>
    const input = document.getElementById("filter");
    const count = document.getElementById("count");
    const rows = Array.from(document.querySelectorAll("tbody tr"));
    const guardian = document.getElementById("guardian-reviews");
    const totalLabel = count.textContent;
    let searching = false;
    let previouslyOpen = false;
    function applyFilter() {
      const terms = input.value.toLowerCase().trim().split(/\\s+/).filter(Boolean);
      const active = terms.length > 0;
      if (guardian && active && !searching) previouslyOpen = guardian.open;
      let visible = 0;
      let internal = 0;
      for (const row of rows) {
        const haystack = ${isClaude ? '(row.dataset.search || "").toLowerCase()' : 'row.dataset.search || ""'};
        const show = terms.every((term) => haystack.includes(term));
        row.hidden = !show;
        if (show) {
          visible += 1;
          if (guardian?.contains(row)) internal += 1;
        }
      }
      if (guardian) {
        guardian.hidden = active && !internal;
        if (active || searching) guardian.open = active ? internal > 0 : previouslyOpen;
      }
      searching = active;
      count.textContent = active
        ? visible + " of " + rows.length + (rows.length === 1 ? " session" : " sessions")${isClaude ? "" : ` + " · Main list (" + (visible - internal) + ") · ${guardianSectionLabel} (" + internal + ")"`}
        : totalLabel;
    }
    input.addEventListener("input", applyFilter);
  </script>
</body>
</html>
`;
}
