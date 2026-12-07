# Claude Code sessions (pilot)

The pilot exports local Claude Code session transcripts with the existing archive layer. Use the separate Claude Code CLI or select Claude Code in the VS Code extension. Both use the same local export API.

```powershell
node .\bin\export-claude-code-chats.mjs --list
node .\bin\export-claude-code-chats.mjs --project C:\path\to\project --out C:\cc\claude-export --format docx,pdf
```

`--list` prints a masked display for reading. For `--project`, use the `cwd` value of the chosen entry from the parsed `--list --json` output, or a local path; see [Project selection](#project-selection).

## Source

Claude Code writes one JSONL transcript per session to `<claude home>/projects/<encoded working directory>/<session id>.jsonl`; the home is `CLAUDE_CONFIG_DIR` or `~/.claude`. Claude Code documents this entry format as internal and changing between versions, and deletes transcripts after `cleanupPeriodDays` (default 30 days). The mapping below therefore covers only fields observed in recorded transcripts. `manifest.json` records the Claude Code versions seen in each session.

The projects folder must be a real folder at its own place in the Claude Code home. If it is a symbolic link, junction or alias, `--list`, `--list --json` and every export stop with `UNSAFE_EXPORT_PATH` before anything in it is listed or read; the home itself may be reached through a link. Changes made by another process after this check stay outside the protection boundary described in SECURITY.md.

Only regular files named `<uuid>.jsonl` are exported. Set-aside transcripts (`*.orphaned-*.jsonl`) and links are listed as skipped sources. A `--project` export lists only skipped files in storage folders whose sessions all belong to that project; it counts the others in `skipped_sources_outside_selection` without naming them. An `--all` export lists every skipped file. Subagent transcripts (`<session>/subagents/`) and spilled tool outputs (`<session>/tool-results/`) are counted and named in the reading view, but not exported. A companion folder that is a link, junction or alias is not followed: its count is `null` and `companion_paths_not_inspected` names it by its place in the projects folder.

Folders are listed one entry at a time. The listing keeps at most 262,144 entries and 64 MiB: project folders, transcript-like files (sessions and skipped sources), possible companion folders and companion paths not inspected. Each counts 256 bytes plus the UTF-8 length of its path. Other files are passed over and companion files are only counted, so neither is kept. A larger projects folder stops `--list` and every export with `DISCOVERY_LIMIT` before any transcript is read; nothing is shortened.

## Project selection

`--project` takes the original recorded working directory of a project, or a local path. The text of `--list` is a display for reading, not input for `--project`: it shows control characters, terminal escapes, line or direction marks and unpaired UTF-16 surrogates in recorded values as visible `\uXXXX` escapes, so each project stays one line and no value turns into U+FFFD when printed as UTF-8. The form can be decoded without guessing: a run of backslashes directly before such an escape or before a literal `u` is doubled, so `\u000A` is a line break and `\\u000A` that literal text. Other backslashes, as in `C:\Work\App`, are shown as they are. A working directory that starts with `(` shows it as `\u0028`, so it cannot be mistaken for `(unknown)`, and a comma in a storage folder name shows as `\u002C`. Error messages and the other text output of the CLI are shown the same way, with unchanged exit codes. To select a project, run `--list --json`, parse the output with a JSON parser, choose the intended entry in `projects` and pass its `cwd` value unchanged as the single argument after `--project`. Do not copy a path from the text display, or a quoted string with its escapes from the JSON output: `--project` does not decode escapes, so such a copy can name a different project or none (`NO_PROJECT_MATCH`). Recorded paths are compared lexically and the same way on every operating system: a path that starts with `/` is a POSIX path and keeps its case, so `/work/App` and `/work/app` are two projects. Other absolute paths follow the Windows rules, so `C:\Work\App`, `c:/work/app/` and `\\?\C:\Work\App` are one project. The filesystem is never consulted.

The CLI refuses a `--project` value that contains U+FFFD (the replacement character) or an unpaired UTF-16 surrogate. It stops with `UNSUPPORTED_PROJECT_ARGUMENT` before it reads a transcript or creates the output folder. The `cwd` value parsed from `--list --json` is still the original, but on its way into the new process an unpaired surrogate can be replaced with U+FFFD, so the value that arrives could name a different project. The CLI cannot tell such a replacement from a real U+FFFD, so it also refuses working directories that really contain U+FFFD. It does not decode, guess or switch to another selection. To export such a project on its own, use the programmatic API in one Node.js process, which compares the original value exactly:

```js
import { exportClaudeCodeArchive, listClaudeCodeProjects } from "./lib/claude-code-export.mjs";

const { projects } = await listClaudeCodeProjects();
const chosen = projects[0]; // choose the intended entry deliberately
await exportClaudeCodeArchive({ scope: "project", project: chosen.cwd, outputDirectory: "C:\\cc\\claude-export" });
```

Save these lines as a `.mjs` file in the repository folder and run it with `node`. The API takes the same choices as the CLI, such as `claudeHome`, `exportProfile` and `documentFormats`.

Before any transcript is read, the export checks the profile (`complete` or `readable`) and the output folder, including its separation from the source and the hard-link probe. If the run stops before it writes anything, it removes an output folder only when it created that folder itself and it is still the same empty folder.

A `--project` export then reads each transcript only up to its first recorded working directory, and at most its first 16 MiB (plus one 64 KiB read-ahead chunk). A record counts as read within that part when its line break, or the end of the file, lies within it; a record cut by the limit is not parsed and is not treated as broken JSON. Only sessions whose working directory is found there and matches the selection are read completely. A session without a working directory in that part, because the limit is reached first or none is recorded, is not read again, whatever folder it is stored in. Each such session is counted once in `sessions_not_routed` (manifest, export result and README.txt) without being named, and only an `--all` export includes it. This also applies to a session of the selected project whose working directory first appears after 16 MiB.

For a single-session project the VS Code picker prefers a recorded custom title, then a Claude-generated title, then the first direct user prompt. It uses hints from routing and up to 128 KiB of the remaining read budget for complete records at the beginning and end. A title recorded only in an uninspected section may be unavailable. Without a title it shows the folder name. Multi-session projects show the folder and count.

The inventory keeps at most 1,024 distinct metadata values (session IDs, working directories, Claude Code versions, models) and 256 KiB of them per session. All sessions together may use 64 MiB: each kept session counts 512 bytes plus the UTF-8 length of everything kept for it (paths, IDs, title and the values above), about 1.5 KiB for a usual session. A larger inventory stops the export with `SESSION_METADATA_LIMIT` or `INVENTORY_METADATA_LIMIT`; nothing is shortened.

## Reading view mapping

| Transcript content | Reading view |
| --- | --- |
| `user` text | User |
| Leading `<system-reminder>`, `<task-notification>` and `<local-command-*>` blocks in other `user` records | Probable runtime context (identified by tag only); text typed in that form is labelled the same way |
| `user` with `isMeta` | Automatic runtime context |
| `user` with `isCompactSummary`; `system` `compact_boundary` | Compaction summary; Conversation compacted |
| `user`/`assistant` with `isSidechain` | Subagent input; Subagent response; consecutive records of one message ID and agent are merged |
| `assistant` text | Assistant; consecutive records of one message ID are merged, including whitespace-only parts |
| Embedded Base64 images in user messages | Deduplicated assets regardless of **Include Tools**. WebP is shown in HTML and Markdown and listed as an attachment in Word and PDF. |
| `tool_use`, `tool_result` (including their images) | Only with `--include-tools` (VS Code: **Include Tools**). This includes image previews returned by tools such as Read. |
| `thinking`, `redacted_thinking` | Not shown |
| Every other record type or content part | Not shown |

Nothing is dropped silently. Each reading view states how many thinking blocks, tool calls, tool results and metadata records it omits, and `manifest.json` lists every omitted kind with its count (`reading_view_omissions`). A session may record at most 1,024 distinct omitted kinds; more stop the export with `OMISSION_CATEGORY_LIMIT` and leave the folder marked incomplete (`EXPORT_INCOMPLETE.txt`) instead of merging or dropping kinds. Tag-only runtime context is counted in `manifest.json` (`runtime_context_identified_by_tag_only`) and named in the reading view. Records appear in file order. One merged message may hold at most 32 MiB of text, the same limit the reader applies to one record; a larger message stops the export with `MESSAGE_SIZE_LIMIT` instead of being shortened. Two user prompts with the same parent, which a rewind leaves behind, are reported as branch points. The count keeps at most 262,144 distinct prompt parents (16 MiB) per session; beyond that, `branch_points` is `null` and the reading view says the branch points were not counted. A changed working directory is named in the reading view.

## Archive

The archive follows [archive format version 1](archive-format-v1.md) with `session_source: "claude-code"`. Raw JSONL is a verified byte-identical snapshot. Markdown, HTML, DOCX and PDF are derived reading views, and token-shaped secrets are masked there by default. The archive key of a session (`session_id` in both manifests) is its recorded session ID when that has at most 128 characters and no outer whitespace, control characters, `/`, `\` or `:`; otherwise it is the transcript's file name UUID. Session IDs are only unique per transcript file: when two selected transcripts share a key, the archive keys them `<id>~1`, `<id>~2`, skipping any key another transcript uses, and keeps `source_session_id`, `source_file_name` and `project_storage_dir`.

## Not yet covered

- Embedding subagent transcripts and spilled tool outputs.
- Rendering abandoned branches separately from the active path.
- `attachment` records such as `queued_command`, whose meaning is not yet verified.
- Cloud sessions, which are not stored locally.
- VS Code integration and a combined Codex/Claude Code archive.
