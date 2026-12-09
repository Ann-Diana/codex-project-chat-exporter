# Codex & Claude Code Chat Exporter for Visual Studio Code

Export your local OpenAI Codex and Claude Code conversations to Markdown, HTML, editable Word documents and searchable PDFs.

Choose your current workspace, a previous project or all local sessions. Keep the results for project documentation, review or handoff.

**Free and open source. No telemetry or cloud conversion. No separate Node.js installation required.** Original session data remains unchanged.

[![VS Code](https://img.shields.io/badge/VS%20Code-1.101%2B-007ACC?style=flat-square)](#requirements)
[![Manual test](https://img.shields.io/badge/manual%20test-Windows-0078D4?style=flat-square)](#tested-scope-and-limits)
[![License](https://img.shields.io/github/license/Ann-Diana/codex-claude-code-chat-exporter?style=flat-square)](LICENSE)
[![Tests](https://img.shields.io/github/actions/workflow/status/Ann-Diana/codex-claude-code-chat-exporter/test.yml?branch=main&style=flat-square&label=tests)](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/actions/workflows/test.yml)

<p>
  <img src="images/codex-project-chat-exporter-hero.png" alt="Chat export illustration with Word, PDF, Markdown, HTML, JSONL and assets" width="820">
</p>

> **Open Chat Exporter → Export… → choose Codex or Claude Code, scope and profile → Add DOCX and PDF → choose a base folder.**

DOCX and PDF are generated directly on your computer, without Word or LibreOffice. Local Codex or Claude Code session files are required; ordinary ChatGPT web conversations and cloud-only tasks are outside the supported scope.

## Requirements

- Visual Studio Code Desktop 1.101 or newer
- a trusted local VS Code window
- local Codex or Claude Code session data

The packaged VSIX includes the exporter runtime. No separate Node.js installation or office suite is required.

## Installation

Open Extensions in VS Code Desktop, search for `ann-diana.codex-project-chat-exporter-vscode` and select **Install**. You can also open the [Marketplace listing](https://marketplace.visualstudio.com/items?itemName=ann-diana.codex-project-chat-exporter-vscode).

For manual installation of a version that is also available as a VSIX on GitHub Releases:

1. Download that version's VSIX from a [published release](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/releases).
2. In VS Code Desktop, open Extensions with `Ctrl+Shift+X`.
3. Select `…`, then **Install from VSIX…**.
4. Choose the downloaded file and reload VS Code if prompted.

Terminal installation is also available:

```powershell
code --install-extension "C:\path\to\codex-project-chat-exporter-vscode-<version>.vsix"
```

## Export

Open **Chat Exporter** in the Activity Bar and select **Export…**, or run **Chat Exporter: Export…**. Choose:

1. **Source and scope** – choose Codex or Claude Code, then Current Workspace, a project from its history or All Sessions.
2. **Profile** – Complete export, Readable export or, for Codex, Source snapshots.
3. **Document formats** – standard formats only, DOCX, PDF or both.
4. **Base folder** – each export creates a new subfolder, for example `Chat-Export_2026-11-29_15-30-00`. If the name already exists, the exporter adds a unique suffix and starts the export without overwriting existing files.

When a different recorded project path is selected, the extension asks for confirmation before continuing. Cancelling a picker creates no export and does not replace the last successful export state. The dated subfolder is created after source selection and path checks. Both open commands use the latest completed subfolder.

### Existing export files

If the base path is occupied by a file or a file conflict occurs inside a running export, the extension offers another base folder. Choose **Choose Another Folder…** to retry the confirmed sources, profile and document formats in a new subfolder. **Open Folder** opens the attempted folder when available. The alternate folder applies only to this run; saved settings stay unchanged. Picker selections are never reused automatically. Cancelling or closing either dialog starts no retry and preserves the last successful export status.

### Scopes

- **Current Workspace** matches the open local folder against stored `cwd` metadata by exact path identity. It does not inspect arbitrary workspace files or fall back to fuzzy matching.
- **Project from Codex history…** or **Project from Claude Code history…** selects an exact recorded path from the chosen source even when the former folder no longer exists. Claude Code history shows the chat title for a single session when available, or the folder name and count for several. Search any part of the path or hover over the info icon to read it.
- **All Sessions** includes the selected source’s local sessions, including active and archived sessions for Codex. Claude Code project selection uses the first working directory found within the routing limit; All Sessions also includes unrouted transcripts.

### Profiles and formats

- **Complete export** includes readable views, manifests, assets and verified Raw JSONL snapshots.
- **Readable export** includes readable views, manifests and assets without new Raw snapshots.
- **Source snapshots** (Codex only) preserves verified Raw JSONL with a reduced HTML index and no Markdown transcripts.

DOCX, PDF or both can be added to any profile. Both document formats are rendered directly from the shared document model; PDF is not converted from DOCX. PNG and JPEG appear inline. WebP is preserved in the asset folder, shown in Markdown and HTML, and listed by filename in Word and PDF.

## Visual flow

1. Choose the export scope.

   ![VS Code scope picker with Current Workspace, project history and all sessions](images/01-scope-picker.png)

2. If needed, choose an exact project identity from Codex history.

   ![VS Code historical project picker with grouped path variants, counts, sizes and dates](images/02-project-history-picker.png)

3. Choose standard output, DOCX, PDF or both document formats.

   ![VS Code document format picker](images/03-document-format-picker.png)

4. Confirm the completed export and canonical project grouping.

   ![VS Code success notification for three sessions grouped into one project](images/04-export-success.png)

## Settings

- **Output Directory** (`codexProjectChatExporter.outputDirectory`) – optional absolute local base folder for dated export subfolders. If empty, the extension asks for a folder for every export. Picker selections apply only to the current run.
- **Codex Home** (`codexProjectChatExporter.codexHome`) – optional absolute local Codex data directory. If empty, the extension uses `CODEX_HOME` or the default `.codex` folder.
- **Claude Home** (`codexProjectChatExporter.claudeHome`) – optional absolute local Claude Code data directory. Defaults to `CLAUDE_CONFIG_DIR` or the local `.claude` folder.
- **Path Style** (Codex only) (`codexProjectChatExporter.pathStyle`) – short Windows-friendly paths or longer readable names.
- **Include Tools** (`codexProjectChatExporter.includeTools`) – off by default. Enable it for potentially sensitive tool calls, results and assets, including Browser, `view_image` and Claude Code previews stored in tool results. Images embedded in your own messages are included either way. Raw JSONL stays byte-identical.
- **Diagnostic Output** (`codexProjectChatExporter.diagnosticOutput`) – writes message-free, path-redacted timing information for a troubleshooting run.

Output Directory, Codex Home and Claude Home accept only absolute local paths. Web, remote, UNC and Windows device locations are rejected. A mapped drive can still be network-backed without being reliably identifiable as such.

## Commands

- **Chat Exporter: Export…**
- **Chat Exporter: Open Latest Export**
- **Chat Exporter: Open Export Folder**
- **Chat Exporter: Extension Settings**

All four actions are also available in the native **Chat Exporter** sidebar. Its bundled monochrome Activity Bar icon follows the VS Code theme.

The open commands use only the last successfully completed export and revalidate the local target before opening it.

## Privacy and safety

- No telemetry, uploader or application-level remote content fetch is included.
- The extension reads the selected local session store and, for Codex, its session index, not arbitrary workspace files.
- Exports can contain private messages, usernames, paths, source code, tool output and attachments. Review every generated file before sharing.
- The output channel displays local export paths.
- Raw JSONL is source-faithful and is not automatically safe to share.
- Validated HTTP and HTTPS links may remain clickable without being fetched. Local, launch, JavaScript and other active targets are blocked in DOCX and PDF.

## Cancellation

The export progress notification is cancellable. A cancellation before publication leaves no regular result. If a multi-session or multi-format generation has already begun publishing, `EXPORT_INCOMPLETE.txt` can remain and invalidates the entire folder as a completed archive.

## Tested scope and limits

Manual acceptance covers local VS Code Desktop on Windows with local `file:` workspaces and both local sources in 0.2.33. Remote and web Extension Hosts are not supported. Linux and macOS desktop use is not explicitly blocked, but manual acceptance is not claimed.

The extension does not import sessions, restore Codex UI state, export cloud-only tasks without local files or export ordinary ChatGPT web conversations. Raw snapshots remain private source material and require review before sharing.

## More information

- [Project README](https://github.com/Ann-Diana/codex-claude-code-chat-exporter#readme)
- [FAQ](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/blob/main/FAQ.md)
- [Support and bug reports: GitHub Issues](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/issues)
- [Security policy](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/blob/main/SECURITY.md)
- [Archive format v1](https://github.com/Ann-Diana/codex-claude-code-chat-exporter/blob/main/docs/archive-format-v1.md)
- [Packaged VSIX test plan](PACKAGED_TEST_PLAN.md)

## License

MIT – see [LICENSE](LICENSE).
