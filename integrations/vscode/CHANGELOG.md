# Changelog

## 0.2.38

- Verify the local target of Claude Code home and its parent links before listing or exporting sessions. Stop project selection with an explanation if the complete display would exceed its limits.

## 0.2.37

- Show the chat title for a single Claude Code session and the folder name and session count for a group. The full project path remains searchable and available from the info icon.

## 0.2.36

- Show the folder name first in Claude Code project history. Hover over the info icon to read the full path, or search for any part of it.

## 0.2.35

- Preserve embedded WebP attachments in the asset folder and preview them in HTML and Markdown. Word and PDF list the exported asset filename. Clarify when Claude Code tool previews require **Include Tools**.

## 0.2.34 – Unreleased

- Rename the product to **Codex & Claude Code Chat Exporter** and the VS Code sidebar to **Chat Exporter**. Update archive headings and document properties for both sources. Existing extension, command and configuration IDs stay compatible.

## 0.2.33 – Unreleased

- Choose Codex or Claude Code before selecting the workspace, a recorded project or all local sessions. Claude Code uses the Complete or Readable profile with optional DOCX and PDF, and supports a user-configured local home.
- Align the Claude HTML index with the Codex index and confine PDF links to their visible text. Refine heading size and reading-notice spacing.

## 0.2.32 – Unreleased

- Update the bundled stream-json dependency from 3.5.0 to 3.7.0 to address three security advisories.

## 0.2.31 – Unreleased

- Verify Markdown image markers with bounded PNG and JPEG reads, including JPEG frame headers late in the file. The exporter still verifies the entire local attachment before using its dimensions.

## 0.2.30 – Unreleased

- Reject destinations inside protected source directories, including ordinary names starting with two dots. Bound title-index line, field and retained metadata sizes before export.
- Render session Markdown metadata as literal text and bind attachment-manifest uses to verified decoded occurrences.
- The separate Windows launcher passes free-text arguments directly to Node and creates a private report for each diagnostic run.

## 0.2.29 – Unreleased

- Keep POSIX project identities and Raw filenames with literal backslashes distinct. Preserve local index links and render project names and titles as text, including protocol-relative URLs.
- Recognize Base64 images with leading whitespace within the streaming record budget. Report physical discovery bytes after the file stream closes.
- Reject a file configured as the export base before opening session content.

## 0.2.28 – Unreleased

- Ask before including referenced history from another recorded project. The CLI accepts repeatable exact paths with `--history-project`.
- Read explicit Guardian origin fields, stream encrypted context presence, and enforce discovery and record-buffer limits with explicit errors.
- Render index metadata as literal Markdown text, encode local file link paths by segment, and probe the destination volume before reading session content.

## 0.2.27 – Unreleased

- Show up to two image previews per Assets cell. Expand the image count to see the rest in order. File attachments stay accessible in their original context.

## 0.2.26 – Unreleased

- Match the HTML index to the warm white and gold hero palette, with shared gold, cyan, coral and mint colors for format labels and file links.
- Keep storage badges on one line without leading dots. Scale the page title to its available width and keep it on one line.

## 0.2.25 – Unreleased

- Refine the HTML index with an archive header, available-format labels, export totals, compact storage badges and clearer file links. Keep the search bar visible while scrolling on desktop.
- Preserve the 1,440-pixel content limit and keep wide tables inside their own scroll region. All labels remain in English.

## 0.2.24 – Unreleased

- Center the HTML index within a 1,440-pixel maximum width. Give conversation titles the remaining column space, keep attachment previews compact, and scroll wide tables within their own region on smaller screens.
- Refresh spacing, typography, table rows, search focus and the collapsed Guardian section.

## 0.2.23 – Unreleased

- Recognize nested Guardian reviews when the selected threads confirm the parent chain to the root session. Reviews without readable content then appear in the collapsed HTML section.

## 0.2.22 – Unreleased

- In the HTML index, collapse only confirmed Guardian reviews whose generated reading view has no readable content. Sessions with messages, attachments or visible tool activity stay in the main list.
- Source snapshots exported without a reading view stay in the main list. Search covers both sections.

## 0.2.21 – Unreleased

- Group Guardian reviews when the rollout ID identifies the child and the secondary session ID matches its recorded parent. Conflicting identities or origins stay in the main list.
- Use English for reading-view notices, HTML index labels and counts, and VS Code folder-conflict messages and buttons. Conversation text keeps its original language.

## 0.2.20 – Unreleased

- Group confirmed internal Codex Guardian review sessions in a collapsible HTML index section. Search includes both sections and shows their counts.
- Explain when Markdown, Word and PDF reading views have no renderable conversation content. Identify encrypted context when present and distinguish unsupported data from content hidden by export settings.
- Preserve all exported sessions. Raw exports remain byte-identical when enabled.

Guardian review is used by Codex’s automatic approval system and is also part of Daybreak Red Team’s safety controls. [Codex approval reviewer configuration](https://github.com/openai/codex/blob/main/codex-rs/core/config.schema.json) · [OpenAI Daybreak Red Team](https://openai.com/daybreak/red-team/).

## 0.2.19 – Local export folders

- Each VS Code export creates a new dated subfolder in the chosen base folder. Opening the latest export uses the completed subfolder. The CLI keeps its explicit output path.

## 0.2.18 – Local export compatibility candidate

- Project history and workspace export share the same multipart source selection. Zstandard rollouts and referenced predecessors are verified and streamed through all export profiles.

## 0.2.2 – 2026-10-02

- Clarify the Marketplace description and README introductions for local OpenAI Codex exports.
- Add AI and Chat categories and focused search keywords; derive packaged VSIX categories from the extension manifest.
- Use VS Code's native Cancel action when confirming a historical project path, and show the correct singular or plural session count. Only explicit confirmation continues the export.
- Verify packaged categories and keywords and correct the published 0.2.1 changelog date.
- Bundled CLI remains 0.4.0; export behavior and archive, coverage and asset schemas are unchanged.

## 0.2.1 – 2026-09-28

- Explain destination collisions without overwriting existing files; offer “Anderen Ordner wählen…” to retry the same selection in another folder for this run, or “Ordner öffnen” to inspect the destination.
- Add a native Codex Exporter Activity Bar view with Export…, Open Latest Export, Open Export Folder and Extension Settings, using a bundled monochrome icon.
- Update installation instructions for the published Marketplace listing. Bundled CLI remains 0.4.0.

## 0.2.0 – First Marketplace release

- Introduced the Visual Studio Code Marketplace listing under `ann-diana.codex-project-chat-exporter-vscode`.
- Bundled exporter core 0.4.0 for local project-aware Markdown, HTML, DOCX and PDF exports, optional verified Raw snapshots, and auditable reading-view coverage.
- Kept archive format 1, coverage schema 1 and asset schema 2 unchanged.

## 0.1.5 – GitHub VSIX

- Corrected packaged documentation links and clarified local export requirements and document formats.
