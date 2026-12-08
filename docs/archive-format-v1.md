# Codex & Claude Code Chat Exporter archive format version 1

This document specifies archive format version 1 independently of the exporter or extension product version. It describes preservation and reading-view semantics; it does not define a working Codex import format.

## Representation model

An export can contain:

- canonical raw JSONL snapshots in `raw/`;
- classified Markdown reading views in `md/` or `markdown/`;
- deduplicated decoded embedded attachments and their usage manifest in `assets/`;
- `index.html` and `index.md` for navigation;
- `manifest.json` for export and source-mapping metadata;
- `README.txt` with a local summary.

When raw export is enabled, each raw JSONL file is a byte-identical snapshot of the source bytes accepted during the export. Raw JSONL is the canonical lossless representation. Markdown and HTML are derived reading views and do not represent every raw event.

When raw export is disabled, the export contains no new canonical session bytes. The manifest still identifies `raw_jsonl` as the canonical representation type but marks each omitted snapshot explicitly.

The streaming reader retains only presence for the top-level payload encrypted-context field. Per JSONL record, retained ordinary UTF-8 data, keys and structural slots have a 32 MiB accounting budget. Embedded attachment bytes stream separately. An over-budget record stops the export explicitly. These limits do not truncate Raw snapshots.

## Persisted rollout boundaries

The exporter treats each selected rollout JSONL file as an append-ordered source and streams it through the physical end of the file. A historical `task_started` record without a matching terminal event does not bound the session, invent a terminal event or hide later complete turns. This preserves the local records implicated by [Codex issue #41591](https://github.com/openai/codex/issues/41591) without attempting to repair Codex state.

Codex 0.153.0 can store a paginated rollout reference in `session_meta.payload.history_base` when `session_meta.payload.history_mode` is `paginated`. Its `thread_id` names the immutable source rollout ID. `end_ordinal_exclusive` is the first excluded source ordinal and `end_byte_offset` is the byte immediately after the last included JSONL record. The byte offset addresses the uncompressed JSONL representation. The exporter resolves that ID only through its already inventoried active and archived session roots, validates both boundaries against the same exact prefix and reconstructs the logical stream as oldest Parent prefix through Child delta.

Physical record order is authoritative. Where an ordinal field is present, it must be a nonnegative safe integer; missing ordinals in older non-paginated records are not invented. Duplicate, regressive, and skipped present ordinals are recorded as anomalies and do not sort, deduplicate, overwrite, or truncate later valid records. In a paginated chain, the first metadata ordinal of every segment remains anchored to its predecessor boundary; every Parent-prefix ordinal must be below `end_ordinal_exclusive`; and the final record in that prefix must still equal `end_ordinal_exclusive - 1`. Byte offsets, prefix hashes, source identity, and change detection remain strict.

Canonical filenames use their sole UUID as both stable thread ID and rollout ID. A replaced or reverted filename has the form `rollout-<timestamp>-<stable-thread-id>_<rollout-id>.jsonl`; references resolve by the trailing rollout ID while export identity remains the stable thread ID. Multi-stage chains are followed recursively. Equal stable thread IDs, timestamps, storage classes, or similar filenames are not relationship evidence by themselves.

All present candidate sources are inventoried before selection. Full-file aliases enter one equivalence class only after equal byte length and SHA-256 have been verified over each complete file. Every path and rollout ID remains individually visible with `IDENTICAL_DUPLICATE_SOURCE`, and an explicit reference may resolve through any ID in that class. Graph reconstruction operates on those proven classes, so a byte-identical active or archived alias cannot create a false conflict; equal size or equal prefixes alone never collapse full sources. A unique terminal source may also be selected from one explicit, acyclic `history_base` chain. Otherwise the export fails closed with a machine-readable relation status: `REFERENCED_SOURCE_MISSING`, `PRESENT_BUT_UNLINKED`, `AMBIGUOUS_ORDER`, `CONFLICTING_REFERENCE`, or `REFERENCE_CYCLE`. Multiple candidates for one reference may be accepted when the exact referenced prefixes validate to the same bytes, but that proves only prefix identity—not equality of their unread suffixes. A physically absent file that no present source references cannot be detected from the local inventory.

Discovery reads only a bounded first metadata record. A selected record that exceeds that bound fails with `SESSION_METADATA_LIMIT_EXCEEDED` rather than proceeding without potentially late history fields.

Codex can opt in to Zstandard-compressed `.jsonl.zst` rollouts. A plain `.jsonl` file shadows its same-path compressed sibling. The paired compressed path remains in `coverage.physical_sources` with `SHADOWED_BY_UNCOMPRESSED`, whether the plain source was selected directly or entered the closure only through `history_base`. It records its compressed byte size, no hash, no record count, no read range, and no content-identity evidence. This reports presence only: the shadow is not parsed, decompressed, included in the logical view, or claimed as an archive-format-v1 Raw source. A selected compressed rollout keeps its original .jsonl.zst bytes in Raw. Its raw_sha256 and raw_size_bytes verify the stored representation. The session also records logical_jsonl_sha256 and logical_jsonl_size_bytes over the complete decoded JSONL. Coverage full-file sizes and hashes refer to storage bytes, while read ranges and history boundaries count decoded bytes. A derived parent prefix is plain .jsonl. A separately selected full parent retains its source encoding. The exporter verifies every required compressed stream through its final frame, including bytes after a referenced prefix. It accepts concatenated frames and bounds the decoder window to 128 MiB. A damaged stream fails with COMPRESSED_ROLLOUT_INVALID. Runtimes without Node's native Zstandard decoder report COMPRESSED_ROLLOUT_UNSUPPORTED.

`session_index.jsonl` may supply a title only through the documented title-validation path. Its timestamp does not determine last activity, turn count or export extent. Those values come from the selected rollout itself, including records later than a stale index entry. This is the exporter boundary relevant to [Codex issue #41707](https://github.com/openai/codex/issues/41707).

Persisted `function_call`, `function_call_output`, `custom_tool_call` and `custom_tool_call_output` records remain independent tool records. `include_tools` controls their derived Markdown, DOCX, PDF and asset representation without reclassifying them as direct conversation messages. String, array, and object values are rendered deterministically; structured values never fall through JavaScript's `[object Object]` conversion. Output linkage distinguishes `NO_CALL_ID_PRESENT`, `EMPTY_CALL_ID`, `UNMATCHED`, `AMBIGUOUS_CALL_ID`, and `SCHEMA_INVALID_CALL_ID`. Missing IDs are not assumed invalid unless a format contract proves that requirement, and no output is paired by proximity, empty ID, or position. Empty strings and whitespace-only strings are never matching keys. A nonempty ID is otherwise opaque: boundary characters are neither trimmed nor normalized. A technical mirror is collapsed only for one unique nonempty ID plus proven content identity. A subagent rollout remains an independent session, while its explicit source `parent_thread_id` stays preserved in Raw JSONL. This covers the persisted collaboration and Unified Exec forms relevant to [Codex issue #41590](https://github.com/openai/codex/issues/41590); it does not promise import, resume or repair behavior.

## Generation completion marker

`EXPORT_INCOMPLETE.txt` invalidates the entire export generation while it exists. In that state, `manifest.json`, `assets/manifest.json`, `index.html`, and `index.md` are not valid descriptions or reading views of the current files, even if they are present and individually well formed.

The exporter creates the marker before changing files from an existing generation. It publishes and verifies the new manifest before removing the run-owned marker. Marker removal is the generation commit point. A failed or interrupted export leaves the marker in place; it does not claim that the previous generation was restored.

A verifier or future importer must check for `EXPORT_INCOMPLETE.txt` before reading `manifest.json` and must reject the export when the marker exists. The marker contains only a fixed status explanation and no session content or local paths.

The manifest describes archive membership and source mapping. It is not an authenticated ownership record and never authorizes destructive filesystem cleanup. Files from older exports or unknown files in a reused output folder can remain; a differing pre-existing file at a required path causes the new generation to fail closed.

## Manifest header

`manifest.json` uses:

```json
{
  "archive_format_version": 1,
  "coverage_schema_version": 1,
  "coverage": { "scope": "REQUESTED_GENERATION" },
  "canonical_representation": "raw_jsonl",
  "canonical_representation_included": true,
  "export_profile": "complete",
  "formats": { "raw": true, "markdown": true, "html": true, "docx": false, "pdf": false, "attachments": true },
  "assets_manifest": "assets/manifest.json",
  "include_tools": false,
  "replacement_history_in_reading_views": false,
  "replacement_history_source_unchanged": true,
  "asset_occurrences": 2,
  "unique_assets": 1,
  "unique_asset_bytes": 68
}
```

Relevant top-level fields include:

- `archive_format_version`: currently `1`.
- `coverage_schema_version`: currently `1`; it versions only the additive root coverage object.
- `coverage`: physical-source inventory, reconstruction evidence, disjoint counts, anomaly counters, format roles, and three separate status axes.
- `canonical_representation`: currently `raw_jsonl`.
- `canonical_representation_included`: whether this export contains the canonical Raw JSONL snapshots.
- `export_profile`: `complete`, `readable`, or `source-snapshots`.
- `formats`: explicit format flags. Deduplicated embedded attachments are always enabled; `docx` or `pdf` is true only after its explicit format selection.
- `generated_at`: export timestamp.
- `codex_home`, `sessions_dir`, `archived_sessions_dir`, and `session_index`: local diagnostic paths.
- `path_style`: `short` or `readable`.
- `assets_manifest`: the canonical export-relative `assets/manifest.json` path.
- `include_tools`: the effective tool-record selection used by all derived reading views.
- `replacement_history_in_reading_views`: whether `replacement_history` may contribute the labelled `Additional stored context` area. It is `false` for Readable and `true` for Complete and Source snapshots.
- `replacement_history_source_unchanged`: always `true`; profile filtering changes only derived views and selected derived assets, never source or Raw JSONL bytes.
- `asset_occurrences`, `unique_assets`, and `unique_asset_bytes`: aggregate decoded-asset counts and unique-byte volume. `deduplicated_asset_bytes_saved` additionally reports repeated occurrence bytes not stored again.
- `sessions`: ordered exported-session metadata.
- `history_reference_closure`: optional paginated-history source evidence for affected sessions only.

Top-level absolute paths are local diagnostics. They are not needed to reconstruct the portable source mapping and are not share-safe.

The version-1 root manifest has an open, forward-compatible content model. A consumer that supports `archive_format_version: 1` must ignore unknown top-level fields while continuing to validate every field it uses for format selection, path authorization, integrity, or source mapping. Producers may add optional root metadata without changing the archive-format version only when it does not alter the meaning or required validation of existing fields. Consumers are not required to preserve unknown fields when writing a new generation. An incompatible semantic or structural change requires a new `archive_format_version`.

This rule applies only to additive fields in the root `manifest.json`. It does not relax the separately versioned and deliberately strict `assets/manifest.json` schema, and an unknown root field never authorizes an additional archive path.

`session_model_histories` is additive root metadata. It contains one entry per exported session with the session ID, the chronological sequence of models confirmed by `turn_context.payload.model` after consecutive duplicates are collapsed, and a status. `thread_settings.model` is corroborating configuration only and cannot add a model to this sequence. The legacy `sessions[].model` field remains the last confirmed value for version-1 consumers; reading views and the HTML index use the complete root history. A fork whose copied records cannot be separated reliably from fork-local turns has status `WITHHELD_FORK_INHERITANCE` and an empty sequence rather than an inferred history.

`history_reference_closure` is also additive root metadata. It does not change the meaning, byte identity or path of any selected `sessions[]` Raw snapshot. An older version-1 consumer may ignore this field and any unreferenced derived prefix file, but it must not interpret an unknown field as permission to read, overwrite or delete that file. The current exporter validates the field before it treats a derived prefix path as part of a replaceable generation. Because the canonical selected-session mapping and every pre-existing required field retain their version-1 meaning, paginated exports remain archive format version 1. A future change that replaces selected-session Raw semantics or makes closure mandatory for all consumers would require a new archive-format version.

### Coverage schema 1

`coverage` is optional additive root metadata for archive-format-v1 consumers and mandatory in exports produced by the 0.4 core. It never authorizes a path; replacement validation continues to use only the existing version-1 path-bearing fields and the strict history-closure schema.

Coverage keeps three levels separate:

1. every syntactically valid physical outer JSONL record in the byte range that was actually read receives exactly one of `KNOWN_CONTENT_RECORD`, `KNOWN_CONTROL_RECORD`, `UNKNOWN_RECORD_TYPE`, or `SCHEMA_INVALID_RECORD`;
2. every discovered inner payload, supported direct-message content group, relevant immediate `replacement_history` content part, unsupported or unknown immediate message-content part, and tool unit receives exactly one of `RENDERED`, `SUPPRESSED_BY_PROFILE`, `MIRRORED_OR_DEDUPLICATED`, `KNOWN_CONTENT_RAW_ONLY`, `UNKNOWN_RAW_ONLY`, or `SCHEMA_INVALID_RAW_ONLY`; non-empty known `replacement_history` text and each known attachment part are classified separately, so an attachment disposition cannot cover sibling text; a known text part whose `text` field is not a string receives its own `SCHEMA_INVALID_RAW_ONLY` unit in direct messages and `replacement_history`, is not rendered or coerced, and cannot be covered by a sibling content part; a valid empty `replacement_history` text string retains the existing no-content behavior and does not create an artificial unit; a known `replacement_history` container does not classify its children implicitly, and an unknown outer record contributes one conservative unknown-body unit regardless of where or whether a payload field appears;
3. format status reports whether Raw JSONL, the JSON manifest, the HTML metadata index, and the shared Markdown/DOCX/PDF reading view were generated and verified. HTML is an index, not a transcript; JSON is structured metadata; JSONL is canonical source; Markdown, DOCX, and PDF are derived views.

For every logical thread, each level states its own total and disjoint counts; the counts at one level are never added to another. Ordinal, unknown-type, tool-linkage, and segment anomalies are orthogonal counters and do not replace a primary classification or disposition. Expected test values are handwritten independently of the production counter.

When unknown units or schema-invalid known text units exist, `logical_threads[].semantic_gaps` groups them by disposition, stable reason code, schema type labels, and an abstract structure path such as `payload.replacement_history[*].content[*]`. Its positive `UNKNOWN_RAW_ONLY` counts equal the thread's `UNKNOWN_RAW_ONLY` count. A known text part with an invalid `text` field uses `SCHEMA_INVALID_KNOWN_TEXT_EXPECTED_STRING_ACTUAL_<ACTUAL_TYPE>` and is counted once; the actual type is `NUMBER`, `BOOLEAN`, `NULL`, `OBJECT`, `ARRAY`, or `MISSING`. The evidence contains no unknown or invalid message text, object values, array values, or other raw content. Immediate unknown content elements are counted once; nested fields inside one unknown element are not recursively multiplied.

The same immediate-content classification is the reading-view projection boundary. Only content represented by a `RENDERED` unit may contribute text, attachments, or descendants to Markdown, the HTML index, DOCX, or PDF. `SCHEMA_INVALID_RAW_ONLY`, `UNKNOWN_RAW_ONLY`, `KNOWN_CONTENT_RAW_ONLY`, and `SUPPRESSED_BY_PROFILE` subtrees are opaque to reading-view traversal. `MIRRORED_OR_DEDUPLICATED` contributes no second output; only its canonical `RENDERED` origin may appear. A valid sibling remains independently projectable, but an invalid or Raw-only object cannot make a nested image, URL, text, or attachment visible.

The parent message container is validated before any immediate child. A direct or `replacement_history` message is schema-valid here only when it is an object with `type: "message"`, an exact role of `user`, `assistant`, `developer`, or `tool`, and an array-valued `content`. A missing, empty, whitespace-only, unknown, or non-string role and a missing or non-array `content` value produce one opaque `SCHEMA_INVALID_RAW_ONLY` container unit; nested values are not rediscovered as text or assets. For a valid container, every immediate child receives its own internal projection identity and disposition, so invalid or unknown children do not suppress valid siblings.

Coverage, asset authorization, Markdown, the HTML asset index, and the shared DOCX/PDF document input consume the same internal projection records. Each projected unit has a stable internal ID, physical occurrence, abstract path, semantic kind, validity, one primary disposition, and an optional canonical mirror reference. Render data is materialized only for `RENDERED` units during the verified second read and is not retained in the projection plan. The internal projection is not an additional archive member and does not change coverage schema 1 or archive format 1.

`logical_threads[].outer_records` aggregates the physical read ranges attributed to that thread, including records inferred for a full-byte-identical alias. `logical_threads[].inner_units` instead counts the reconstructed logical reading model: a byte-identical physical alias is not repeated as a second conversation. The two totals therefore have different scopes and are not expected to match.

`physical_sources` distinguishes full-file metadata from `read_ranges`. A Parent used only through a verified prefix has a prefix record count while `full_file_record_count` remains `null`. `full_sha256` is `null` unless the complete physical file was actually hashed. Prefix identity is recorded with `scope: REFERENCED_PREFIX`; full duplicates use `scope: FULL_FILE`. A `SHADOWED_BY_UNCOMPRESSED` usage has no read range or identity evidence and therefore contributes no outer-record count.

The status axes make limited claims:

- source integrity `VERIFIED_READ_RANGES` proves export-time stability of the byte ranges used, not unread suffixes, future file state, or absent unreferenced files;
- reconstruction is `SINGLE_SOURCE` or `CHAIN_VALID` per logical thread and proves only the explicit local evidence described above;
- reading-view coverage is `ACCOUNTED_FOR`, `PARTIAL`, `INDETERMINATE`, or `NOT_GENERATED`. Unknown valid semantics make the view `INDETERMINATE`; known content retained only in Raw makes it `PARTIAL`. A known control record with no conversation content does neither.

Syntactically invalid JSON remains a fatal parser error. The exporter leaves an incomplete generation marker and does not publish a completed manifest containing speculative counts for unread records.

Each closure entry identifies one selected Child session and contains its ordered inherited segments. A segment records:

- immutable `rollout_id` and stable filename `thread_id`;
- `storage`, `source_root` and a validated root-relative `source_relative_path`;
- `source_representation`;
- exact `end_ordinal_exclusive`, `end_byte_offset`, `prefix_size_bytes` and lowercase `prefix_sha256`;
- `snapshot_kind` and `snapshot_file`.

`NOT_INCLUDED` means the profile does not publish source bytes. `SELECTED_FULL_SOURCE` reuses the Parent's already selected byte-identical Raw snapshot. `DERIVED_EXACT_PREFIX` stores only the referenced bytes below `raw/history-prefixes/`; it is labelled as a derived range and never as a complete original rollout. Identical required prefixes share one physical file. Later Parent bytes are neither read for reconstruction nor copied into that derived snapshot. Cross-project sources remain visible through their storage class and source-relative mapping without widening the selected session set.

## Asset manifest schema 2

Every profile includes `assets/manifest.json`, even when no embedded attachments occur. Its stable header is:

```json
{
  "schema_version": 2,
  "hash_algorithm": "sha256",
  "assets": []
}
```

Each selected unique decoded byte sequence appears once as `assets/<lowercase-sha256>.<validated-extension>`. The asset entry records the SHA-256, path, canonical MIME type, validated extension, byte count, renderability, and every retained ordered use. Uses include role, record/content type, timestamp, classification, tool origin, reading disposition, and canonical/mirror ordinals in addition to the schema-1 identity and optional MIME fields. Equal bytes in different genuine turns remain separate uses; only structurally proven mirrors share a canonical occurrence.

Schema 2 preserves the schema-1 asset-entry and path contract but is an explicit consumer compatibility boundary. Consumers that require version 1 must add schema-2 handling. Root `archive_format_version` remains 1 because Raw/session layout and canonical restore semantics are unchanged; the exporter accepts prior asset schema 1 during safe replacement validation.

PNG, JPEG, GIF, and WebP require bounded decoded-header validation. Other bytes, SVG, HTML, truncated signatures, and MIME spoofing are retained as non-renderable `.bin` with `application/octet-stream`. Declared MIME never determines a filename or renderability. Local and remote references are not copied or downloaded.

The exporter probes exclusive hard-link publication inside the target filesystem before opening session streams. Asset files are never overwritten. An authorized existing target is reused only after regular-file, identity, size, SHA-256, and validated-type checks. `assets/manifest.json` is published only after all records, assets, uses, and final validations succeed. See [the asset-store contract](asset-store.md) for the complete publication and cleanup rules.

## Portable source mapping

Each session entry records:

- `session_id` and `storage` (`active` or `archived`);
- `source_root` (`sessions` or `archived_sessions`);
- a validated forward-slash `source_relative_path` beneath that root;
- `source_original_filename`;
- a collision-safe `raw_export_file` and `raw_export_name` when raw data is included;
- the local absolute `source_jsonl` path for diagnostics.

Portable tooling should use `source_root` plus `source_relative_path`. It must not require the original absolute path. The relative path is rejected if it is absolute, escapes its declared root, or does not end with the recorded original filename.

Export filenames may differ from source basenames. Short-path output uses compact session codes; readable output keeps the original basename behind a collision-safe session prefix.

## Snapshot integrity

Before finalizing a raw snapshot, the exporter:

1. records source size and modification time;
2. copies the source to a temporary file;
3. records source size and modification time again;
4. atomically publishes the temporary file at its final Raw path;
5. hashes that published Raw path once with SHA-256, or calculates the same hash during the required snapshot parse;
6. compares that hash with the stable source hash collected during routing or a conservative source-hash fallback;
7. checks size and modification time before and after verification as additional change indicators.

The exporter retries an unstable source up to three times. A persistent change produces `SOURCE_CHANGED_DURING_EXPORT`; a locked or inaccessible source produces `SOURCE_SNAPSHOT_LOCKED`; other copy failures produce `SOURCE_SNAPSHOT_FAILED`. The affected export run fails rather than recording an unverified Raw copy as verified at export.

For an included Raw snapshot checked at export time:

- `snapshot_status` is `STABLE`;
- `raw_copy_status` is `VERIFIED_AT_EXPORT`;
- `raw_verified_at` is the ISO-8601 time of that successful export-time check;
- `raw_sha256` is the expected SHA-256 of the bytes checked at that time;
- `raw_size_bytes` is the exported size;
- the before/after source size and modification-time fields are populated.

For raw-disabled output:

- `snapshot_status` is `NOT_INCLUDED`;
- `raw_copy_status` is `NOT_INCLUDED`;
- `raw_verified_at` is `null`;
- `raw_sha256` is empty;
- raw size and source-copy fields are `null`.

In concrete manifest form, omitted Raw data uses `snapshot_status: "NOT_INCLUDED"`, `raw_copy_status: "NOT_INCLUDED"`, `raw_verified_at: null`, and `raw_sha256: ""`.

`STABLE` describes only the source observed during the snapshot operation. `raw_verified_at` records when the export-time hash check completed; `VERIFIED_AT_EXPORT` states that the bytes read from the published Raw path matched `raw_sha256` during that check, not that integrity continues afterward. Raw files remain mutable; size and modification time are change indicators, not cryptographic proof. `raw_sha256` allows a later consumer to hash the current Raw file again and detect a mismatch.

## JSONL counts and order

Event order is the physical line order inside the canonical raw JSONL file. The manifest does not duplicate that sequence.

Per-session counts are:

- `jsonl_line_count`: non-empty JSONL lines observed by the parser;
- `parsed_event_count`: non-empty lines successfully parsed as JSON;
- `invalid_jsonl_line_count`: non-empty lines that failed JSON parsing.

Syntactically invalid JSON remains present in the original source, but parsing fails closed. No completed manifest claims counts for the unread remainder.

## Session identity and deduplication

The exporter uses `session_meta.payload.id` when available and can recover a standard session ID from a `rollout-...-<id>.jsonl` filename when metadata is incomplete.

Files with the same stable session ID are not merged or preferred merely because one is active, newer, or similarly named. Byte-identical full files may share one deterministic canonical source after length and SHA-256 proof; the current selection rule then prefers active storage followed by timestamp and path. Nonidentical files require one explicit `history_base` chain with a unique terminal source. Unlinked, forked, conflicting, or cyclic groups fail closed. Different IDs are not merged merely because titles or contents match.

The manifest preserves the session ID, active/archived source classification, source mapping, original filename, raw hash, and physical raw line order required for later tooling.

## User-role classification

The parser separates:

- `DIRECT_USER_TURN`: a confirmed direct user turn in a direct-user session;
- `SUBAGENT_INPUT`: a confirmed subagent input / parent-agent handoff;
- `AUTOMATIC_RUNTIME_CONTEXT`: an unpaired user-role record structurally associated with a turn that also contains a confirmed input;
- `UNCLASSIFIED_USER_ROLE_RECORD`: a user-role record whose role cannot be established safely.

Subagent inputs are not counted as direct human user turns. Runtime-context labels can identify bounded AGENTS, plugin, or environment markers, but text keywords alone do not promote an arbitrary record to a trusted classification.

Session origin uses explicit first-party metadata before source heuristics. A non-empty `parent_thread_id` establishes a coupled `SUBAGENT`; without a parent, a non-empty `forked_from_id` establishes `FORK`. `thread_source: user` establishes `DIRECT_USER` only when neither parent nor fork metadata is present. Contradictory explicit evidence and missing session metadata remain `UNKNOWN`; a source-string heuristic is considered only when usable explicit origin fields are absent.

Classification affects only derived metadata and reading-view labels. It never deletes or rewrites raw JSONL events.

## Mirrored user-event pairing

Observed direct inputs can appear twice in the source event stream: once as `response_item.message` with role `user`, followed by `event_msg.user_message`. The classifier pairs them only when all required structural checks pass:

1. the records are directly adjacent parsed events;
2. the `event_msg.user_message` follows within 0 to 100 milliseconds;
3. its message exactly equals the canonical `input_text` representation;
4. image-bound wrapper text immediately surrounding an `input_image` is excluded structurally, not by broad text removal;
5. attachment references match exactly, in order, and in count.

A turn ID is not required because the observed `event_msg.user_message` representation does not carry one. Adjacency and timing alone are insufficient: text and attachment identity must also match.

For local images, an embedded data URL and a local path are different representations and do not prove the same attachment identity. Equal attachment counts alone never establish a pair. If identity cannot be proven, the user-role record remains fully preserved in raw JSONL and appears as `UNCLASSIFIED_USER_ROLE_RECORD` in the reading view.

Repeated confirmed messages are not deduplicated by content. Each independently confirmed adjacent pair remains a separate turn.

## Fail-safe behavior

The classifier fails closed:

- different adjacent text is not paired;
- events outside the 100-millisecond window are not paired;
- different or structurally incomparable attachments are not paired;
- unknown session kinds do not become direct-user sessions merely because a user-role event exists;
- a rejected mirror candidate cannot fall back to automatic runtime context solely because another confirmed record shares its turn ID;
- uncertain records remain visible as unclassified rather than being silently removed.

The classification model is best effort for currently observed Codex event structures. Future source-format changes can produce additional unclassified records without causing raw data loss.

## Display titles

`display_title` is an export label, not session identity. The exporter checks a `session_index.jsonl` title but rejects it when it matches a classified technical context or a known technical-context title. It otherwise uses the first confirmed direct user turn or a neutral deterministic fallback.

Title changes do not modify the session ID, source mapping, raw filename mapping, or raw bytes.

## Derived reading views

Markdown includes:

- non-empty confirmed direct-user text;
- non-empty assistant message text;
- labelled subagent inputs, runtime contexts, and unclassified user-role records;
- tool calls and tool outputs only when explicitly enabled.

Attachments follow the same record selection. Verified user-event and browser/tool-result mirrors render once. Readable suppresses every `replacement_history` occurrence from Markdown, HTML, DOCX, and PDF, including history-only assets. Complete retains unmatched history images once in a labelled `Additional stored context` section rather than as ordinary turns; non-empty sibling history text is not represented by that image section and remains `KNOWN_CONTENT_RAW_ONLY` unless the complete message is verified as a mirror. Source snapshots preserve their existing forensic stored-context behavior. Source and Raw JSONL bytes are never changed by this policy.

Reasoning, internal events, invalid JSON lines, and other event types remain available only in raw JSONL unless separately rendered. Markdown masking is best effort and does not make the view safe to share.

`index.html` and, where present, `index.md` provide metadata navigation. Complete and Readable HTML indexes filter project, title, date, model, and storage status; they are not transcript full-text search engines.

When DOCX is selected, each session manifest entry includes one `docx_file` export-relative path and the indexes link to that per-session document. DOCX is a classified derived view based on the shared document contract; it is never canonical and never combines sessions. PNG/JPEG media may be embedded, while conservative attachment references represent GIF, WebP, `.bin`, missing rendering support, or blocked local links. Controlled HTTP/HTTPS hyperlink relationships are allowed; external image/media/resource relationships and active content are forbidden, and no remote target is fetched.

When PDF is selected, each session entry similarly includes one `pdf_file` path. PDF is rendered directly from the same common document contract, not through DOCX. It embeds repository-local hash-verified fonts and PNG/JPEG assets, uses attachment references for GIF/WebP/`.bin`, and permits only controlled HTTP/HTTPS URI actions. File, launch, JavaScript, forms, embedded files, external images, and remote retrieval are forbidden.

Without DOCX or PDF selection, the `source-snapshots` profile intentionally omits Markdown transcripts and `index.md`. Its reduced HTML metadata index links to Raw snapshots checked at export time and to assets selected by the same streamed reading policy; classification-derived session counters remain `null`. Selecting DOCX or PDF explicitly adds the per-session document pass, populated counters, document links, and the corresponding full metadata index while still omitting Markdown.

## Import boundary

Version 1 prepares portable preservation metadata but implements no import command and has no validated Codex roundtrip. It does not promise reconstruction of Codex UI state, indexes, project registration, sidebar history, Codex-native attachment registration, or future compatibility with Codex's internal format.

A future importer must reject any generation containing `EXPORT_INCOMPLETE.txt` before reading its manifest. For a completed generation, it must use canonical raw JSONL and validated manifest mapping, hash every current Raw file again, compare that digest with `raw_sha256`, and reject any mismatch before consuming the file. It must also avoid overwriting an existing local session unless a separately designed, explicit conflict policy proves that action safe. Markdown or HTML alone is insufficient. Neither the format version, a stored hash, nor portable source mapping establishes import capability, permanent tamper resistance, sealing, or restore readiness.

## Privacy boundary

Raw JSONL, Markdown, HTML, DOCX, PDF, both manifests, and decoded files below `assets/` can contain confidential chats, local paths, runtime contexts, tool data, source code, identifiers, and attachment data or references. Absolute diagnostic paths must be removed from any separately designed share-safe derivative. No current export format should be published without manual privacy review.
