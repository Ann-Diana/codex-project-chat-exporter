# Shared document model and PDF export

Exporter 0.3.0 can add one PDF reading view per exported session. PDF is opt-in, never combines sessions, and is rendered directly from `lib/document-model.mjs`; DOCX is not an intermediate format.

## Selection

```powershell
node .\bin\export-codex-project-chats.mjs --all --profile readable --format pdf --out C:\cx\codex-export
```

The shared JavaScript API uses `documentFormats: ["pdf"]`. In VS Code, run **Chat Exporter: Export…**, choose scope and profile, then choose **Add PDF**. Omitting the format selection preserves the existing profile exactly.

## Rendering contract

PDFs follow the existing session-relative naming under `pdf/<project>/<session>.pdf`. They use A4 portrait pages, fixed 54-point side/top margins, a 60-point bottom margin, deterministic page numbers, and stable wrapping. Titles, limited metadata including the shared confirmed model history, roles including unclassified records, headings, paragraphs, lists, code blocks, and message order come from the common model. One model is labelled `Model`; a chronological multi-model history is labelled `Models` and joined with ` → `. The visible project field is reduced to its final display-name segment so an absolute source path does not enter the PDF.

PNG and JPEG assets are embedded proportionally within the printable page. Repeated content reuses one PDF image object. GIF, WebP, and `.bin` remain labelled attachment references and are never converted. Missing, changed, or corrupt assets abort that session document.

Attachment occurrences use the same classified record selection as text. Tool-only images require `includeTools`; verified source mirrors render once. Readable omits every `replacement_history` occurrence. Complete renders unmatched history images in a labelled `Additional stored context` section. Equal bytes in independent genuine turns remain separate visible occurrences.

Canonical bounded HTTP/HTTPS links become URI annotations. Invalid, overlong, local, UNC/device, `file:`, `javascript:`, `data:`, and other targets remain non-clickable labelled text. The renderer never downloads a target. It creates no external images, file actions, launch actions, JavaScript, forms, embedded files, or other active content.

## Structural validation and reading fidelity

The validator follows the classic cross-reference table and parses all object dictionaries, escaped names, strings and references. It skips stream payloads by their exact lengths: `/3D` in a compressed page stream, ordinary text, metadata or an HTTP URL is harmless. Actual 3D, JavaScript, Launch, RichMedia and embedded-file structures remain forbidden. Unsupported encryption, incremental revisions and object/xref streams are rejected rather than interpreted permissively. The file path uses bounded 64-KiB reads; no additional JSONL pass is needed.

List starts and nesting come from the shared model. Document labels use en dashes; source punctuation changes only under the Readable prose rule below. Local targets appear as `[local file not included]`; no local preview files are gathered and no external relative-asset actions are added.

The shared model also retains unordered marker families, distinguishes standalone lists from lists immediately announced by an ordinary colon-ending paragraph, and preserves true nesting. Standalone top-level markers begin at the body margin; only announced and nested items move inward. Hard source lines remain separate layout lines. Consecutive structural path-tree lines are rendered as monospace preformatted text, while lone tree glyphs and arbitrary multiline paths remain ordinary prose.

Readable alone applies its documented typographic and internal-metadata normalization before Markdown, DOCX, and PDF consume the same text. Natural direct-user and assistant prose changes EM DASH (`U+2014`) to EN DASH (`U+2013`), but inline/fenced code, URLs, paths, filenames, technical examples, IDs, and hashes remain source-faithful. Structurally complete standalone `<oai-mem-citation>` blocks from assistant metadata are hidden; incomplete, ambiguous, quoted, code-contained, and user-literal forms remain. Complete, Source snapshots, and Raw JSONL are unchanged.

## Fonts and missing glyphs

The renderer uses only the bundled Noto Sans, Noto Sans Mono, Noto Sans Symbols, Noto Sans Symbols 2, and Noto Emoji 3.002 variable monochrome outline faces described in `fonts/README.md`. Font bytes are hashed before parsing. Text is segmented into Unicode graphemes; missing primary glyphs use the two symbol faces, the emoji face, and then the monospace face in a fixed order. An explicit emoji-presentation selector instead prefers the emoji face before the symbol faces so text and emoji presentations cannot collide in one PDF subset's ToUnicode map. Multi-codepoint graphemes must retain their complete ordered code-point mapping after shaping. Variation selectors and joiners therefore remain attached to one supported grapheme, or the complete grapheme receives one visible marker; neither can silently disappear or render as an independent false character. Arrows, check marks, warning signs, emoji, plus/minus, and comparison signs remain selectable as their original Unicode characters. Each mixed-font run derives its baseline, pagination, and line height from the primary face's ascender/descender metrics instead of applying character-specific offsets.

If no bundled face can represent a valid grapheme, PDF alone renders a deterministic visible marker such as `[unsupported glyph U+10FFFF]` or `[unsupported glyph U+1F604 U+200D U+1F604]`; the multi-codepoint form lists every code point in source order. It does not mutate the shared document model, Markdown, HTML, DOCX, Raw JSONL, or source snapshots. A malformed unpaired UTF-16 surrogate remains a controlled PDF error rather than being mislabeled as a valid Unicode glyph. No operating-system font, remote lookup, image substitution, or runtime installation is used.

## Reproducibility and publication

Creation/modification dates are fixed at 2000-01-01T00:00:00Z before PDFKit derives the document ID. Metadata insertion order, object order, font subsets, image reuse, compression, and page numbering are deterministic. Repeated exports are byte-identical on Node.js 22 and 24.

Publication uses the exporter's exclusive run-owned temporary file. A differing existing destination is rejected, and failed writes remove only the verified run-owned partial file. `EXPORT_INCOMPLETE.txt` remains the archive-level failure marker until the whole export is verified.

The exporter still performs one asset-collection pass and one shared reading-view pass per selected session; PDF does not add a third complete JSONL pass and does not retain other sessions in memory.

Run the paired PDF/DOCX large-line diagnostics with:

```powershell
node scripts/diagnostics/pdf-large-line.mjs --size-mib 16
node scripts/diagnostics/pdf-large-line.mjs --size-mib 115
```

The diagnostic uses one large non-renderable `.bin` attachment so it exercises JSONL parsing, base64 decoding, deduplicated asset publication, integrity hashing, attachment fallback, and document publication without conflating the result with a single image decoder's unavoidable buffer. Separate renderer and integration tests embed real PNG and JPEG fixtures. Each run checks source-byte identity, one document per format, no unexpected media embedding, zero temporary residue, PDF Peak RSS below 384 MiB, and flags PDF runtime above 1.5 times the corresponding DOCX run for investigation.

Measurements on 2026-08-25 with Node.js 24.19.0:

| JSONL input | PDF | DOCX | PDF / DOCX | PDF Peak RSS | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| 16 MiB | 1,245.190 ms | 1,184.063 ms | 1.052 | 155.613 MiB | pass |
| 115 MiB | 7,471.683 ms | 7,415.534 ms | 1.008 | 253.344 MiB | pass |

Both runs left no temporary residue and preserved the JSONL source byte-for-byte. Neither ratio crossed the 1.5 investigation threshold.

Create an offline manual-review archive from synthetic records only with:

```powershell
node scripts/diagnostics/create-pdf-review-fixture.mjs --out C:\cx\pdf-review
```

The command refuses to reuse an existing export generation and prints the path of its single PDF.
