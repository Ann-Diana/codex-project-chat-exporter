# Moved and renamed projects

Codex records the working directory (`cwd`) in each session. A current workspace name is not a durable project identity. The VS Code adapter therefore matches the current workspace by a lexical absolute-path identity and never guesses from similar folder names or silently includes descendants. On Windows this identity normalizes drive-letter case, slash direction, trailing separators and equivalent local `\\?\` drive or UNC forms; it does not use basename, descendant, filesystem search or fuzzy matching.

In **Chat Exporter: Export…**, choose **Codex**, then **Project from Codex history…**, the export profile and one of the four document-format options. The picker displays each distinct canonical first-record `cwd` identity, its stored path variants, retained session count, total source bytes plus first and last session timestamps. Project routing parses only the first JSONL record and accepts `session_meta` or `turn_context` metadata there; a later conversation record is never inspected to recover a path. The picker and export use the same physical-source grouping. They select the terminal multipart segment from its explicit history chain and prefer active storage for verified byte-identical copies. The displayed byte count sums the retained sources. A fingerprint also covers the selected files and their inventoried predecessors.

A workspace export without a match explains that the folder may have moved or been renamed and offers the same picker. Selecting a path different from the current workspace requires **Export recorded sessions** in a modal confirmation: all sessions under that historical cwd will be exported and several logically distinct projects can be mixed there. Dismissing any picker creates no export, changes no remembered completed-export state and selects nothing automatically. The output directory is created only after the export starts.

Recorded paths are selection data, not files to open or search. No alias is saved; no preview/workspace resources are collected. There is no per-session picker yet. Existing local/trusted-desktop restrictions still apply.

## CLI and shared API

`--recorded-project <cwd>` selects one verbatim recorded path, without basename, descendant or fuzzy matching. Use `--list` to inspect recorded paths. This explicit CLI option authorizes that exact selection; it cannot be combined with `--all` or `--project`. The existing `--project <name-or-path>` CLI search remains unchanged.

The shared `exportArchive` contract accepts:

- `scope: "project", workspacePath`: exact workspace matching. `projectFilter` retains existing explicit search semantics when `workspacePath` is omitted.
- `scope: "recorded-project", recordedProjectPath`: exact recorded-path export.
- `scope: "recorded-project", onSelectRecordedProject`: interactive selection from the existing inventory.
- `onSelectRecordedProject` on project scope: optional recovery only after no match. It receives frozen `{ reason: "requested" | "no-match", projects }`; each project has `cwd`, `recordedPaths`, `sessionCount`, `sourceBytes`, `firstSessionAt` and `lastSessionAt`. Return one exact offered cwd after caller-side confirmation or `null`/`undefined` to cancel. Invented values fail with `INVALID_PROJECT_SELECTION`; cancellation throws `EXPORT_CANCELLED`. VS Code handles that as cancellation rather than success or failure.

Distinct candidates with the same thread ID are hashed sequentially to establish physical equality or an explicit chain. The normal **Current Workspace** path uses the same bounded metadata-only inventory and does not pay for historical-picker content parsing. A non-metadata type is rejected as soon as its top-level type is known. Confirmed first-record metadata is tokenized with bounded field accumulation rather than retained as one JSON value, so valid long `session_meta` records remain discoverable; the physical first record has a 16 MiB fail-closed byte cap and individual routing fields have smaller explicit limits. VS Code discovery is cancellable, and cancellation stops directory, index, or first-record scanning before any export begins. Source stability checks still apply after interactive selection; duplicate verification can read whole physical files for hashing. Compressed routing reads at most 16 MiB plus 128 KiB of physical input and at most 4,096 frames per source. Reaching either budget before the routing record is available stops discovery explicitly.

For a project export, VS Code asks before including referenced history from another recorded project. The confirmation covers that named project for the current attempt. The CLI accepts repeatable `--history-project <absolute-recorded-cwd>` authorizations. Unknown predecessor projects stop a scoped export. An all-sessions export already covers all inventoried projects.

The optional session title index accepts lines up to 1 MiB, IDs up to 4 KiB, titles up to 64 KiB, and timestamps up to 256 bytes (UTF-8). The retained index has a 32 MiB accounting budget including 128 bytes per distinct ID. Replacing an existing entry releases its previous charge. An exceeded limit stops the operation explicitly.
