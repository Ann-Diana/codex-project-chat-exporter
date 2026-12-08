import { PRODUCT_NAME } from "./product-name.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as fontkit from "fontkit";
import PDFDocument from "pdfkit";

import { DOCUMENT_BLOCK_KIND, blockedLinkLabel, classifyLinkTarget } from "./document-model.mjs";
import { VerifiedAssetError, resolveVerifiedLocalAsset } from "./verified-asset.mjs";
import { pdfByteReader, validatePdfStructure } from "./pdf-structure.mjs";
import { createAbortCheckpoint, throwIfAborted } from "./export-abort.mjs";

const FIXED_PDF_DATE = new Date("2000-01-01T00:00:00.000Z");
const DEFAULT_FONT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fonts");
const PAGE_MARGINS = Object.freeze({ top: 54, right: 54, bottom: 60, left: 54 });
const BODY_SIZE = 10.5;
const BODY_LINE_GAP = 2.5;
const FOOTER_SIZE = 8;
const FONT_FILES = Object.freeze({
  regular: Object.freeze({ name: "NotoSans", file: "NotoSans-Regular.ttf", sha256: "478c558ea716033cd60c03438f628dfa75694dcf6b5f6d505a2f05fd2b4f3823" }),
  bold: Object.freeze({ name: "NotoSans-Bold", file: "NotoSans-Bold.ttf", sha256: "1df075a380fc7cb898acf64c1f7b3b4dd780de3caa860178bf929de35817a913" }),
  italic: Object.freeze({ name: "NotoSans-Italic", file: "NotoSans-Italic.ttf", sha256: "467e3f89eeca4108bb8710a2b9e0cf2281ac56d5b0609211a83776d0505eecb5" }),
  mono: Object.freeze({ name: "NotoSansMono", file: "NotoSansMono-Regular.ttf", sha256: "65b5e2b2c4a1fba9ae8be1f026cb35b03dcb8886d9b2a4147054fde12f7e767d" }),
  symbols: Object.freeze({ name: "NotoSansSymbols", file: "NotoSansSymbols-Regular.ttf", sha256: "d0e98e9a2c046594c5021437273943be7e79e0fd980fde125279e22302212595" }),
  symbols2: Object.freeze({ name: "NotoSansSymbols2", file: "NotoSansSymbols2-Regular.ttf", sha256: "c4a0a80f0041ce4be81e2478faad22776d23edb98ae3f0d19bd37044820ecf9d" }),
  emoji: Object.freeze({ name: "NotoEmoji", file: "NotoEmoji-Variable.ttf", sha256: "de6c18832938afc99caf132b39d6a30a19bac7f2e812e28db2535b4608d27551" }),
});
const ACTIVE_LINE_METRICS = Symbol("active PDF line metrics");
const GRAPHEME_SEGMENTER = new Intl.Segmenter("und", { granularity: "grapheme" });
const loadedFontSets = new Map();

class BaselineAlignedPdfDocument extends PDFDocument {
  currentLineHeight(includeGap) {
    const metrics = this[ACTIVE_LINE_METRICS];
    if (!metrics) return super.currentLineHeight(includeGap);
    const gap = includeGap ? metrics.lineGap : 0;
    return (metrics.ascent - metrics.descent + gap) / metrics.unitsPerEm * this._fontSize;
  }
}

export class PdfExportError extends Error {
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "PdfExportError";
    this.code = code;
  }
}

export async function resolveVerifiedPdfAsset(assetStore, exportRoot, attachment) {
  try {
    return await resolveVerifiedLocalAsset(assetStore, exportRoot, attachment, { includeData: (entry) => entry.extension === "png" || entry.extension === "jpg" });
  } catch (error) {
    if (!(error instanceof VerifiedAssetError)) throw error;
    throw new PdfExportError(`PDF_${error.code}`, error.message.replace("document packaging", "PDF rendering"), error);
  }
}

export async function buildDeterministicPdf(options = {}) {
  throwIfAborted(options.abortSignal, "PDF rendering");
  const header = options.header;
  const messages = options.messages || [];
  if (!header?.origin?.sessionId) throw new TypeError("A session document header is required");
  if (typeof options.resolveAsset !== "function") throw new TypeError("resolveAsset must be a function");
  const fonts = loadFontSet(options.fontRoot || DEFAULT_FONT_ROOT);
  throwIfAborted(options.abortSignal, "PDF font loading");
  const glyphCache = new Map();
  const checkpoint = createAbortCheckpoint(options.abortSignal, "PDF block processing", 16);
  let doc;
  const chunks = [];
  const completed = new Promise((resolve, reject) => {
    try {
      doc = new BaselineAlignedPdfDocument({
        autoFirstPage: true,
        bufferPages: true,
        compress: true,
        displayTitle: true,
        info: {
          Producer: PRODUCT_NAME,
          Creator: PRODUCT_NAME,
          Title: header.title,
          Author: PRODUCT_NAME,
          Subject: options.subject || `Codex session ${header.origin.sessionId}`,
          Keywords: options.keywords || "Codex session export",
          CreationDate: FIXED_PDF_DATE,
          ModDate: FIXED_PDF_DATE,
        },
        margins: PAGE_MARGINS,
        size: "A4",
      });
      doc.once("error", reject);
      if (options.outputStream) {
        options.outputStream.once("error", reject);
        options.outputStream.once("finish", () => resolve(null));
        doc.pipe(options.outputStream);
      } else {
        doc.on("data", (chunk) => chunks.push(chunk));
        doc.once("end", () => resolve(Buffer.concat(chunks)));
      }
    } catch (error) {
      reject(error);
    }
  });

  try {
    registerFonts(doc, fonts);
    renderHeader(doc, header, fonts, glyphCache);
    await checkpoint();
    const imageCache = new Map();
    for (const message of messages) {
      await checkpoint();
      ensureSpace(doc, 42);
      renderPlainText(doc, `${message.label}${timestampSuffix(message.timestamp)}`, {
        font: "bold", fontSize: 14, color: "#255B86", after: 7, sessionId: header.origin.sessionId,
      }, fonts, glyphCache);
      for (const block of message.blocks) {
        await checkpoint();
        renderBlock(doc, block, header.origin.sessionId, fonts, glyphCache);
      }
      for (const attachment of message.attachments) {
        await checkpoint();
        await renderAttachment(doc, attachment, options.resolveAsset, imageCache, header.origin.sessionId, fonts, glyphCache);
      }
      doc.moveDown(0.35);
    }
    throwIfAborted(options.abortSignal, "PDF page finalization");
    addPageNumbers(doc, header.origin.sessionId, fonts, glyphCache);
    throwIfAborted(options.abortSignal, "PDF page finalization");
    doc.end();
    const result = await completed;
    throwIfAborted(options.abortSignal, "PDF finalization");
    return result === null ? null : validateCanonicalPdf(result, { abortSignal: options.abortSignal });
  } catch (error) {
    if (options.outputStream && !options.outputStream.destroyed) options.outputStream.destroy(error);
    if (doc && !doc.destroyed) doc.destroy(error);
    completed.catch(() => {});
    if (error instanceof PdfExportError || error?.code === "EXPORT_CANCELLED") throw error;
    throw new PdfExportError(error?.code || "PDF_RENDER_ERROR", `Failed to render PDF for session ${header.origin.sessionId}`, error);
  }
}

export async function validateCanonicalPdfFile(filePath, options = {}) {
  throwIfAborted(options.abortSignal, "PDF validation");
  const handle = await fsp.open(filePath, "r");
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size < 64n) throw new PdfExportError("PDF_STRUCTURE_INVALID", "The generated PDF is missing or too small");
    const fileSize = Number(before.size);
    if (!Number.isSafeInteger(fileSize)) throw new PdfExportError("PDF_STRUCTURE_INVALID", "The generated PDF is too large to validate safely");
    validatePdfStructure(pdfByteReader(handle.fd, fileSize), PdfExportError);
    throwIfAborted(options.abortSignal, "PDF validation");
    const after = await handle.stat({ bigint: true });
    if (!sameFileSnapshot(before, after)) throw new PdfExportError("PDF_STRUCTURE_INVALID", "The generated PDF changed while it was being validated");
    return true;
  } finally {
    await handle.close();
  }
}

export function validateCanonicalPdf(buffer, options = {}) {
  throwIfAborted(options.abortSignal, "PDF validation");
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  validatePdfStructure(pdfByteReader(bytes), PdfExportError);
  throwIfAborted(options.abortSignal, "PDF validation");
  return bytes;
}

function loadFontSet(fontRoot) {
  const root = path.resolve(fontRoot);
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  if (loadedFontSets.has(key)) return loadedFontSets.get(key);
  const loaded = {};
  for (const [style, definition] of Object.entries(FONT_FILES)) {
    const fontPath = path.join(root, definition.file);
    let data;
    try {
      data = fs.readFileSync(fontPath);
    } catch (error) {
      throw new PdfExportError("PDF_FONT_MISSING", `Required bundled PDF font is unavailable: ${definition.file}`, error);
    }
    const sha256 = createHash("sha256").update(data).digest("hex");
    if (sha256 !== definition.sha256) throw new PdfExportError("PDF_FONT_INTEGRITY", `Bundled PDF font failed integrity verification: ${definition.file}`);
    let parsed;
    try {
      parsed = fontkit.create(data);
    } catch (error) {
      throw new PdfExportError("PDF_FONT_INVALID", `Bundled PDF font cannot be parsed: ${definition.file}`, error);
    }
    loaded[style] = Object.freeze({ ...definition, data, parsed });
  }
  const result = Object.freeze(loaded);
  loadedFontSets.set(key, result);
  return result;
}

function registerFonts(doc, fonts) {
  for (const definition of Object.values(fonts)) doc.registerFont(definition.name, definition.data);
}

function renderHeader(doc, header, fonts, glyphCache) {
  renderPlainText(doc, header.title, { font: "bold", fontSize: 20, color: "#255B86", after: 9, sessionId: header.origin.sessionId }, fonts, glyphCache);
  const metadata = [
    ["Project", safePdfProjectDisplayName(header.metadata.project)], ["Storage", header.metadata.storage], ["Session ID", header.metadata.sessionId],
    ["Started", header.metadata.startedAt], ["Updated", header.metadata.updatedAt], [header.metadata.modelLabel || "Model", header.metadata.model],
    ["Raw JSONL", header.metadata.rawReference],
  ].filter(([, value]) => value);
  for (const [label, value] of metadata) {
    renderPlainText(doc, `• ${label}: ${value}`, { font: "regular", fontSize: 9.5, color: "#202020", after: 2, sessionId: header.origin.sessionId }, fonts, glyphCache);
  }
  renderPlainText(doc, header.metadata.rawReference ? "This PDF is a classified, derived reading view. Raw JSONL remains the canonical lossless representation when included." : "This PDF is a classified, derived reading view.", {
    font: "italic", fontSize: 9, color: "#555555", before: 7, after: 14, sessionId: header.origin.sessionId,
  }, fonts, glyphCache);
  if (header.readingNotice) renderPlainText(doc, header.readingNotice, { font: "regular", fontSize: 11, after: 9, sessionId: header.origin.sessionId }, fonts, glyphCache);
}

function renderBlock(doc, block, sessionId, fonts, glyphCache) {
  if (block.kind === DOCUMENT_BLOCK_KIND.HEADING) {
    ensureSpace(doc, 38);
    const size = [11.5, 11, 10.5, 10.5, 10, 10][Math.min(Math.max(block.level - 1, 0), 5)];
    renderInlines(doc, block.inlines, { font: "bold", fontSize: size, color: "#204969", before: 8, after: 4, sessionId }, fonts, glyphCache);
    return;
  }
  if (block.kind === DOCUMENT_BLOCK_KIND.LIST) {
    const counters = new Map();
    block.items.forEach((item) => {
      const sequence = item.sequence ?? 0;
      const number = counters.get(sequence) ?? item.start ?? block.start ?? 1;
      counters.set(sequence, number + 1);
      const prefix = (item.ordered ?? block.ordered) ? `${number}. ` : `${item.marker || "•"} `;
      const baseIndent = block.announced ? 32 : 14;
      renderInlines(doc, [{ kind: "text", text: prefix }, ...item.inlines], {
        font: "regular", fontSize: BODY_SIZE, color: "#202020", indent: baseIndent + (item.level || 0) * 18, hanging: 14, after: 3, sessionId,
      }, fonts, glyphCache);
    });
    doc.moveDown(0.2);
    return;
  }
  if (block.kind === DOCUMENT_BLOCK_KIND.CODE) {
    renderCodeBlock(doc, block.text, sessionId, fonts, glyphCache);
    return;
  }
  renderInlines(doc, block.inlines, { font: "regular", fontSize: BODY_SIZE, color: "#202020", after: 7, sessionId }, fonts, glyphCache);
}

function renderCodeBlock(doc, text, sessionId, fonts, glyphCache) {
  const normalized = normalizeText(text || " ");
  validateAndSegment(normalized, "mono", sessionId, fonts, glyphCache);
  const x = doc.page.margins.left + 8;
  const width = contentWidth(doc) - 16;
  doc.font(fonts.mono.name).fontSize(8.5);
  const estimated = Math.max(18, doc.heightOfString(normalized, { width, lineGap: 2 }) + 10);
  if (estimated <= usablePageHeight(doc)) ensureSpace(doc, Math.min(estimated, usablePageHeight(doc)));
  const top = doc.y;
  const available = doc.page.height - doc.page.margins.bottom - top;
  if (estimated <= available) {
    doc.save().fillColor("#F3F5F7").rect(doc.page.margins.left, top - 4, contentWidth(doc), estimated).fill().restore();
  }
  renderPlainText(doc, normalized, { font: "mono", fontSize: 8.5, color: "#202020", x, width, lineGap: 2, after: 8, sessionId }, fonts, glyphCache);
}

async function renderAttachment(doc, attachment, resolveAsset, imageCache, sessionId, fonts, glyphCache) {
  let asset;
  try {
    asset = await resolveAsset(attachment);
  } catch (error) {
    if (error instanceof PdfExportError) throw error;
    throw new PdfExportError(error?.code || "PDF_ASSET_ERROR", `Failed to resolve a PDF asset for session ${sessionId}`, error);
  }
  const label = `Attachment ${attachment.origin.attachmentOrdinal}`;
  const basename = path.posix.basename(asset.path);
  if (!asset.renderable || (asset.extension !== "png" && asset.extension !== "jpg")) {
    renderPlainText(doc, `${label}: ${basename} (${asset.mediaType}; not embedded; retained as an attachment reference)`, {
      font: "italic", fontSize: 9.5, color: "#555555", before: 4, after: 7, sessionId,
    }, fonts, glyphCache);
    return;
  }
  let image = imageCache.get(asset.sha256);
  if (!image) {
    try {
      image = doc.openImage(asset.data);
    } catch (error) {
      throw new PdfExportError("PDF_ASSET_INVALID", `The image asset for session ${sessionId} cannot be decoded`, error);
    }
    imageCache.set(asset.sha256, image);
  }
  renderPlainText(doc, `${label}: ${basename}`, { font: "bold", fontSize: 9.5, color: "#202020", before: 5, after: 4, sessionId }, fonts, glyphCache);
  const maxWidth = contentWidth(doc);
  const maxHeight = Math.min(360, usablePageHeight(doc) - 28);
  const scale = Math.min(1, maxWidth / image.width, maxHeight / image.height);
  const renderedWidth = image.width * scale;
  const renderedHeight = image.height * scale;
  ensureSpace(doc, renderedHeight + 10);
  const imageTop = doc.y;
  doc.image(image, doc.page.margins.left, imageTop, { width: renderedWidth, height: renderedHeight });
  doc.y = imageTop + renderedHeight + 8;
}

function renderInlines(doc, inlines, options, fonts, glyphCache) {
  const runs = [];
  for (const inline of inlines || []) {
    if (inline.kind === "link") {
      if (inline.blocked) {
        runs.push({ text: `${inline.label} ${blockedLinkLabel(inline.reason)}`, color: "#9C2F2F" });
      } else {
        const classified = classifyLinkTarget(inline.target);
        if (!classified.allowed || classified.target !== inline.target) {
          runs.push({ text: `${inline.label} [blocked invalid-link]`, color: "#9C2F2F" });
        } else {
          runs.push({ text: `${inline.label} (${inline.target})`, color: "#255B86", link: inline.target, underline: true });
        }
      }
    } else {
      runs.push({ text: String(inline.text || "") });
    }
  }
  renderTextRuns(doc, runs, options, fonts, glyphCache);
}

function renderPlainText(doc, text, options, fonts, glyphCache) {
  renderTextRuns(doc, [{ text }], options, fonts, glyphCache);
}

function renderTextRuns(doc, sourceRuns, options, fonts, glyphCache) {
  if (options.before) doc.moveDown(options.before / Math.max(1, options.fontSize || BODY_SIZE));
  const defaultFont = options.font || "regular";
  const fontSize = options.fontSize || BODY_SIZE;
  const referenceMetrics = fonts[defaultFont].parsed;
  const logicalLines = [[]];
  let endsWithLineBreak = false;
  for (const source of sourceRuns) {
    const text = normalizeText(source.text);
    if (text.length) endsWithLineBreak = text.endsWith("\n");
    const lines = text.split("\n");
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      for (const segment of validateAndSegment(lines[lineIndex], defaultFont, options.sessionId, fonts, glyphCache)) {
        logicalLines.at(-1).push({ ...source, ...segment });
      }
      if (lineIndex < lines.length - 1) logicalLines.push([]);
    }
  }
  if (endsWithLineBreak && logicalLines.length > 1 && logicalLines.at(-1).length === 0) logicalLines.pop();
  const x = options.x ?? (doc.page.margins.left + (options.indent || 0) - (options.hanging || 0));
  const width = options.width ?? (contentWidth(doc) - (options.indent || 0));
  const previousMetrics = doc[ACTIVE_LINE_METRICS];
  doc[ACTIVE_LINE_METRICS] = referenceMetrics;
  try {
    for (const logicalLine of logicalLines) {
      const runs = logicalLine.length ? logicalLine : [{ text: " ", font: defaultFont }];
      runs.forEach((run, index) => {
        doc.font(fonts[run.font].name).fontSize(fontSize).fillColor(run.color || options.color || "#202020");
        const textOptions = {
          baseline: -(referenceMetrics.ascent / referenceMetrics.unitsPerEm) * fontSize,
          continued: index < runs.length - 1,
          lineGap: options.lineGap ?? BODY_LINE_GAP,
          // PDFKit inherits undefined options on continued text, including link targets.
          link: run.link ?? null,
          underline: run.underline === true,
          width,
        };
        if (index === 0) doc.text(run.text, x, doc.y, textOptions);
        else doc.text(run.text, textOptions);
      });
    }
    doc.font(fonts[defaultFont].name).fontSize(fontSize);
    doc.fillColor("#202020");
    if (options.after) doc.moveDown(options.after / Math.max(1, fontSize));
  } finally {
    if (previousMetrics) doc[ACTIVE_LINE_METRICS] = previousMetrics;
    else delete doc[ACTIVE_LINE_METRICS];
  }
}

function validateAndSegment(text, primaryStyle, sessionId, fonts, glyphCache) {
  const segments = [];
  let currentFont = "";
  let currentText = "";
  for (const { segment: grapheme } of GRAPHEME_SEGMENTER.segment(text)) {
    const invalid = Array.from(grapheme).map((character) => character.codePointAt(0)).find(isSurrogateCodePoint);
    if (invalid !== undefined) {
      throw new PdfExportError("PDF_INVALID_UNICODE", `PDF export for session ${sessionId} cannot represent invalid UTF-16 unit U+${formatCodePoint(invalid)}`);
    }
    const font = selectFont(primaryStyle, grapheme, fonts, glyphCache);
    const rendered = font ? grapheme : unsupportedGlyphLabel(grapheme);
    const renderedFont = font || primaryStyle;
    if (renderedFont !== currentFont && currentText) {
      segments.push({ text: currentText, font: currentFont });
      currentText = "";
    }
    currentFont = renderedFont;
    currentText += rendered;
  }
  if (currentText) segments.push({ text: currentText, font: currentFont });
  return segments;
}

function selectFont(primaryStyle, grapheme, fonts, glyphCache) {
  if (grapheme === "\n" || grapheme === "\r") return primaryStyle;
  const key = `${primaryStyle}:${grapheme}`;
  if (glyphCache.has(key)) return glyphCache.get(key);
  let selected = "";
  const emojiPresentation = Array.from(grapheme, (character) => character.codePointAt(0)).includes(0xfe0f);
  if (!emojiPresentation && fontSupportsGrapheme(fonts[primaryStyle].parsed, grapheme)) selected = primaryStyle;
  else {
    const fallbacks = emojiPresentation ? ["emoji", "symbols", "symbols2", "mono"] : ["symbols", "symbols2", "emoji", "mono"];
    for (const fallback of fallbacks) {
      if (fallback !== primaryStyle && fontSupportsGrapheme(fonts[fallback].parsed, grapheme)) {
        selected = fallback;
        break;
      }
    }
  }
  glyphCache.set(key, selected);
  return selected;
}

function fontSupportsGrapheme(font, grapheme) {
  const codePoints = Array.from(grapheme, (character) => character.codePointAt(0));
  const required = codePoints.filter((codePoint) => !isGraphemeFormatCodePoint(codePoint));
  const visible = required.length ? required : codePoints;
  if (!visible.every((codePoint) => font.hasGlyphForCodePoint(codePoint))) return false;
  if (codePoints.length === 1) return true;
  const shaped = font.layout(grapheme);
  if (!shaped.glyphs.length || shaped.glyphs.some((glyph) => glyph.id === 0)) return false;
  const mappedCodePoints = shaped.glyphs.flatMap((glyph) => glyph.codePoints || []);
  return mappedCodePoints.length === codePoints.length
    && mappedCodePoints.every((codePoint, index) => codePoint === codePoints[index]);
}

function unsupportedGlyphLabel(grapheme) {
  const codePoints = Array.from(grapheme, (character) => character.codePointAt(0));
  if (codePoints.length === 1) return `[unsupported glyph U+${formatCodePoint(codePoints[0])}]`;
  return `[unsupported glyph ${codePoints.map((codePoint) => `U+${formatCodePoint(codePoint)}`).join(" ")}]`;
}

function isGraphemeFormatCodePoint(codePoint) {
  return codePoint === 0x200c
    || codePoint === 0x200d
    || (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
    || (codePoint >= 0xe0020 && codePoint <= 0xe007f)
    || (codePoint >= 0xe0100 && codePoint <= 0xe01ef);
}

function isSurrogateCodePoint(codePoint) {
  return codePoint >= 0xd800 && codePoint <= 0xdfff;
}

function formatCodePoint(codePoint) {
  return codePoint.toString(16).toUpperCase().padStart(4, "0");
}

function normalizeText(value) {
  return String(value ?? "").replaceAll("\t", "    ");
}

function addPageNumbers(doc, sessionId, fonts, glyphCache) {
  const range = doc.bufferedPageRange();
  for (let offset = 0; offset < range.count; offset += 1) {
    doc.switchToPage(range.start + offset);
    const label = `Page ${offset + 1} of ${range.count}`;
    validateAndSegment(label, "regular", sessionId, fonts, glyphCache);
    const bottomMargin = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font(fonts.regular.name).fontSize(FOOTER_SIZE).fillColor("#666666").text(
      label,
      doc.page.margins.left,
      doc.page.height - 38,
      { align: "center", lineBreak: false, width: contentWidth(doc) },
    );
    doc.page.margins.bottom = bottomMargin;
  }
  if (doc.bufferedPageRange().count !== range.count) throw new PdfExportError("PDF_PAGE_NUMBER_LAYOUT", `PDF page numbering changed the page count for session ${sessionId}`);
}

function ensureSpace(doc, height) {
  if (doc.y + height <= doc.page.height - doc.page.margins.bottom) return;
  doc.addPage();
}

function contentWidth(doc) {
  return doc.page.width - doc.page.margins.left - doc.page.margins.right;
}

function usablePageHeight(doc) {
  return doc.page.height - doc.page.margins.top - doc.page.margins.bottom;
}

function timestampSuffix(value) {
  return value ? ` – ${value}` : "";
}

export function safePdfProjectDisplayName(value) {
  const segments = String(value || "").replaceAll("\\", "/").split("/").filter(Boolean);
  const candidate = segments.at(-1) || "";
  return candidate.endsWith(":") ? "" : candidate;
}

function sameFileSnapshot(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}
