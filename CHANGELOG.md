# Changelog

All notable changes to this project are documented here.

The latest published release is `v0.4.0`, dated 2026-09-23.

## Unreleased

### VS Code extension candidate 0.2.38

- Verify the local target of Claude Code home and its parent links before listing or exporting sessions. Stop project selection with an explanation if the complete display would exceed its limits.

### VS Code extension candidate 0.2.37

- Show the chat title for a single Claude Code session and the folder name and session count for a group. The full project path remains searchable and available from the info icon.

### VS Code extension candidate 0.2.36

- Show the folder name first in Claude Code project history. Hover over the info icon to read the full path, or search for any part of it.

### VS Code extension candidate 0.2.35

- Preserve embedded WebP attachments in the asset folder and preview them in HTML and Markdown. Word and PDF list the exported asset filename. Clarify when Claude Code tool previews require **Include Tools**.

### VS Code extension candidate 0.2.34

- Rename the product to **Codex & Claude Code Chat Exporter** and the VS Code sidebar to **Chat Exporter**. Update archive headings and document properties for both sources. Existing extension, command and configuration IDs stay compatible.

### VS Code extension candidate 0.2.33

- Choose Codex or Claude Code before selecting the workspace, a recorded project or all local sessions. Claude Code uses the Complete or Readable profile with optional DOCX and PDF, and supports a user-configured local home.
- Align the Claude HTML index with the Codex index and confine PDF links to their visible text. Refine heading size and reading-notice spacing.

### VS Code extension candidate 0.2.32

- Update the bundled stream-json dependency from 3.5.0 to 3.7.0 to address three security advisories.

### VS Code extension candidate 0.2.31

- Verify Markdown image markers with bounded PNG and JPEG reads, including JPEG frame headers late in the file. The exporter still verifies the entire local attachment before using its dimensions.

### VS Code extension candidate 0.2.30

- Reject destinations inside protected source directories, including ordinary names starting with two dots. Bound title-index line, field and retained metadata sizes before export.
- Render session Markdown metadata as literal text and bind attachment-manifest uses to verified decoded occurrences.
- The separate Windows launcher passes free-text arguments directly to Node and creates a private report for each diagnostic run.

### VS Code extension candidate 0.2.29

- Keep POSIX project identities and Raw filenames with literal backslashes distinct. Preserve local index links and render project names and titles as text, including protocol-relative URLs.
- Recognize Base64 images with leading whitespace within the streaming record budget. Report physical discovery bytes after the file stream closes.
- Reject a file configured as the export base before opening session content.

### VS Code extension candidate 0.2.28

- Ask before including referenced history from another recorded project. The CLI accepts repeatable exact paths with `--history-project`.
- Read explicit Guardian origin fields, stream encrypted context presence, and enforce discovery and record-buffer limits with explicit errors.
- Render index metadata as literal Markdown text, encode local file link paths by segment, and probe the destination volume before reading session content.

### VS Code extension candidate 0.2.27

- Show up to two image previews per Assets cell. Expand the image count to see the rest in order. File attachments stay accessible in their original context.

### VS Code extension candidate 0.2.26

- Match the HTML index to the warm white and gold hero palette, with shared gold, cyan, coral and mint colors for format labels and file links.
- Keep storage badges on one line without leading dots. Scale the page title to its available width and keep it on one line.

### VS Code extension candidate 0.2.25

- Refine the HTML index with an archive header, available-format labels, export totals, compact storage badges and clearer file links. Keep the search bar visible while scrolling on desktop.
- Preserve the 1,440-pixel content limit and keep wide tables inside their own scroll region. All labels remain in English.

### VS Code extension candidate 0.2.24

- Center the HTML index within a 1,440-pixel maximum width. Give conversation titles the remaining column space, keep attachment previews compact, and scroll wide tables within their own region on smaller screens.
- Refresh spacing, typography, table rows, search focus and the collapsed Guardian section.

### VS Code extension candidate 0.2.23

- Recognize nested Guardian reviews when the selected threads confirm the parent chain to the root session. Reviews without readable content then appear in the collapsed HTML section.

### VS Code extension candidate 0.2.22

- In the HTML index, collapse only confirmed Guardian reviews whose generated reading view has no readable content. Sessions with messages, attachments or visible tool activity stay in the main list.
- Source snapshots exported without a reading view stay in the main list. Search covers both sections.

### VS Code extension candidate 0.2.21

- Group Guardian reviews when the rollout ID identifies the child and the secondary session ID matches its recorded parent. Conflicting identities or origins stay in the main list.
- Use English for reading-view notices, HTML index labels and counts, and VS Code folder-conflict messages and buttons. Conversation text keeps its original language.

### VS Code extension candidate 0.2.20

- Group confirmed internal Codex Guardian review sessions in a collapsible HTML index section. Search includes both sections and shows their counts.
- Explain when Markdown, Word and PDF reading views have no renderable conversation content. Identify encrypted context when present and distinguish unsupported data from content hidden by export settings.
- Preserve all exported sessions. Raw exports remain byte-identical when enabled.

Guardian review is used by Codex’s automatic approval system and is also part of Daybreak Red Team’s safety controls. [Codex approval reviewer configuration](https://github.com/openai/codex/blob/main/codex-rs/core/config.schema.json) · [OpenAI Daybreak Red Team](https://openai.com/daybreak/red-team/).

## 0.4.0 – 2026-09-23

### Added

- Added additive root coverage schema 1 with separate physical-record, inner-unit, reconstruction, source-integrity, reading-view, anomaly, and format status reporting.
- Added complete physical-source inventory for selected logical threads, including full-byte alias equivalence classes, prefix-only alias evidence, and explicitly shadowed `.jsonl.zst` paths.

### Changed

- Published VS Code extension 0.2.0 in the Marketplace.
- Reconstruct same-thread continuation files only through explicit `history_base` chains; unlinked, ambiguous, conflicting, missing, or cyclic relations now fail closed with a machine-readable relation status.
- Preserve physical order and all later valid turns across duplicate, regressive, or skipped inner ordinals while retaining strict metadata anchors, byte boundaries, hashes, and source identities.
- Preserve orphan tool outputs as independent events, report missing, empty, unknown, and ambiguous `call_id` states, and render structured tool values deterministically.
- Count repeated continuation records without dropping later metadata, keep unknown message-content parts distinct from rendered parts, and use reconstructed logical record numbers for inherited assets.
- Keep coverage payload-free after each record is classified so Source-snapshot peak memory remains close to the 0.3.1 baseline.

### Limits

- Destination-space preflight, a general multi-GB guarantee, and bounded-memory DOCX/PDF rendering remain deferred. Raw copying and hashing are chunked, but ordinary large JSON strings can still be materialized by the record projector.

## 0.3.1 – 2026-09-06

### Fixed

- Fixed five broken documentation links in the packaged Visual Studio Code extension.

### Changed

- Presented requirements, entry points, and HTML, DOCX, and PDF output more clearly.
- Updated GitHub Actions to immutably pinned Node 24-based versions.
- Export behavior and the archive format remain unchanged.

## 0.3.0 – 2026-09-04

### Added

- Added deterministic per-session DOCX and PDF exports, individually or together, from one shared document model.
- Added inline image rendering with a deduplicated asset folder and provenance manifest.
- Added confirmed chronological model histories without merging subagent models into parent sessions.
- Added exact historical project selection, canonical path grouping and recorded spelling variants.
- Added direct CLI text or JSON reports, stable error codes and controlled cancellation cleanup.

### Changed

- Improved readable document structure for headings, lists, code blocks, links and selected images.
- Added deterministic bundled emoji and glyph fallback with visible ordered code-point markers for unsupported graphemes.
- Reconstructed paginated fork histories from validated local `history_base` rollout references.

## 0.2.0 – 2026-08-20

### Added

- Added Complete, Readable, and Source snapshots export profiles to the shared exporter, available through the CLI and the VS Code extension.
- Added an experimental VS Code extension with three visible commands, scope and profile selection, progress reporting, and actions for opening the latest export or its output folder.

### Changed

- Markdown reading views now distinguish direct user turns, assistant responses, subagent inputs, automatic runtime contexts, and unclassified user-role records without changing canonical Raw events.
- Improved Source snapshots performance while retaining export-time SHA-256 verification.
- Replaced continuing Raw-integrity claims with time-specific verification metadata and documented mandatory rehashing before later use.
- Aligned export, privacy, archive-format, and security documentation with the current unreleased branch.
- Clarified the project's bulk, project-aware, and VS Code scope after Codex 0.148.0 introduced native export of the current TUI conversation.

### Fixed

- Completed escaping of backslashes, pipes, and line breaks in Markdown index table cells.
- Preserved the original source-derived `started_at` fallback when parsing a copied Raw snapshot without `session_meta`.

### Security

- Separated source and output paths, including path and link aliases, and limited cleanup to files owned by the current export run.
- Bound Raw snapshot publication to the exclusively created temporary-file identity and rejected identity changes before, during, or after publication.
- Isolated concurrent export contexts and prevented simultaneous exports to the same destination.
- Used machine-scoped local paths for `codexProjectChatExporter.outputDirectory` and `codexProjectChatExporter.codexHome` so their absolute values are not transferred to other computers through VS Code Settings Sync; required trusted local workspaces, and rejected remote, web, UNC, and Windows device-path export targets.
- Limited VSIX replacement to the exact current candidate, blocked unexpected `dist/` artifacts, and cleaned only uniquely named run-owned staging paths.
- Pinned installed extensions to their bundled exporter core with a packaged SHA-256 integrity record.
- Revalidated the last successful export folder and HTML index immediately before open actions; changed or unverifiable targets are refused.

### Removed

- Removed the obsolete `open-project.cmd` helper. The numbered Windows launcher now covers all supported workflows.

## 0.1.0 – 2026-07-22

Initial public release.

### Added

- Bulk export of local Codex sessions grouped by stored project/work folder.
- Scanning of active and archived session directories.
- Numbered Windows launcher menu for exporting, project/session listing, and diagnostics.
- Project-level counts plus an individual `--list-sessions` view that distinguishes active and archived chats.
- `--diagnose` output with active/archived scan paths, JSONL counts, incomplete metadata, invalid JSON lines, and ID mismatch warnings.
- Readable Markdown transcripts.
- Added optional inclusion of recorded tool-call inputs and outputs in Markdown transcripts.
- Optional unchanged raw JSONL copies.
- Filterable local HTML index, Markdown index, manifest, and summary file.
- Fallback titles derived from the first user message when no indexed title exists.
- Recovery of session IDs from standard rollout filenames when `session_meta` is missing or malformed.
- Recovery of working-directory metadata from `turn_context` and embedded `<cwd>` environment blocks.
- Short-path output mode for Windows portability.
- Windows double-click launcher with documented Mark-of-the-Web / Smart App Control handling.
- Synthetic screenshots for the HTML index, Windows launcher, and generated archive structure.
- Best-effort Markdown secret redaction.
- Guard against writing private exports into the repository folder.
- Helper and end-to-end tests using synthetic session data.
