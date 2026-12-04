# Claude Code sessions (pilot)

The pilot exports local Claude Code session transcripts with the existing archive layer. It is CLI-only, separate from the Codex CLI and not part of the VS Code extension yet.

```powershell
node .\bin\export-claude-code-chats.mjs --list
node .\bin\export-claude-code-chats.mjs --project C:\path\to\project --out C:\cc\claude-export --format docx,pdf
```

## Source

Claude Code writes one JSONL transcript per session to `<claude home>/projects/<encoded working directory>/<session id>.jsonl`; the home is `CLAUDE_CONFIG_DIR` or `~/.claude`. Claude Code documents this entry format as internal and changing between versions, and deletes transcripts after `cleanupPeriodDays` (default 30 days). The mapping below therefore covers only fields observed in recorded transcripts. `manifest.json` records the Claude Code versions seen in each session.

Only regular files named `<uuid>.jsonl` are exported. Set-aside transcripts (`*.orphaned-*.jsonl`) and links are listed as skipped sources. Subagent transcripts (`<session>/subagents/`) and spilled tool outputs (`<session>/tool-results/`) are counted and named in the reading view, but not exported.

## Reading view mapping

| Transcript content | Reading view |
| --- | --- |
| `user` text | User |
| Leading `<system-reminder>`, `<task-notification>` and `<local-command-*>` blocks in other `user` records | Probable runtime context (identified by tag only); text typed in that form is labelled the same way |
| `user` with `isMeta` | Automatic runtime context |
| `user` with `isCompactSummary`; `system` `compact_boundary` | Compaction summary; Conversation compacted |
| `user`/`assistant` with `isSidechain` | Subagent input; Subagent response |
| `assistant` text | Assistant; consecutive records of one message ID are merged |
| Embedded Base64 images in user messages | Deduplicated local assets |
| `tool_use`, `tool_result` (including their images) | Only with `--include-tools` |
| `thinking`, `redacted_thinking` | Not shown |
| Every other record type or content part | Not shown |

Nothing is dropped silently. Each reading view states how many thinking blocks, tool calls, tool results and metadata records it omits, and `manifest.json` lists every omitted kind with its count (`reading_view_omissions`). Tag-only runtime context is counted in `manifest.json` (`runtime_context_identified_by_tag_only`) and named in the reading view. Records appear in file order. Two user prompts with the same parent, which a rewind leaves behind, are reported as branch points. A changed working directory is named in the reading view.

## Archive

The archive follows [archive format version 1](archive-format-v1.md) with `session_source: "claude-code"`. Raw JSONL is a verified byte-identical snapshot. Markdown, HTML, DOCX and PDF are derived reading views, and token-shaped secrets are masked there by default. Session IDs are only unique per transcript file: when two selected transcripts share one, the archive keys them `<id>~1`, `<id>~2` and keeps `source_session_id`, `source_file_name` and `project_storage_dir`.

## Not yet covered

- Embedding subagent transcripts and spilled tool outputs.
- Rendering abandoned branches separately from the active path.
- `attachment` records such as `queued_command`, whose meaning is not yet verified.
- Cloud sessions, which are not stored locally.
- VS Code integration and a combined Codex/Claude Code archive.
