# pi-docs-slim

Resident-surface trimming for Pi: docs guidance, optional tools, and
project-irrelevant skills stay out of every request.

Upstream chain: [robzolkos/pi-slim](https://github.com/robzolkos/pi-slim) →
[kunkun9527/pi-docs-slim](https://github.com/kunkun9527/pi-docs-slim) → this
fork. Full behavior docs live upstream; this README only covers the fork.

## Install

```bash
pi install git:github.com/SHAWNSVAN/pi-docs-slim
```

Requires Pi `>=0.87.1`. Remove upstream `pi-slim` / `@ssk_dev/pi-docs-slim`
first if installed — both register `/pi`.

## Personal changes vs kunkun9527/pi-docs-slim

- Merged the standalone lean-tools extension (`extensions/lean-tools.ts`):
  optional/admin tools (`mcp`, context-mode `ctx_*` except `ctx_execute`/
  `ctx_search`) are removed from the active tool list at session start, so
  their schemas are not per-request cost. The model loads them back on
  demand via the `load_tools` loader (deferred loading, additive). An explicit `--tools` flag wins.
- In Godot projects (detected by `project.godot`, no hardcoded paths),
  skills named in `<agent-dir>/pi-docs-slim/config.json` are filtered out of
  the system prompt. The agent directory defaults to `~/.pi/agent` and honors
  `PI_CODING_AGENT_DIR`. Config shape:
  `{"filteredSkills": ["modern-web-guidance", "chrome-extensions"]}`.
  When the file is absent or invalid, the default two skills above apply;
  `{"filteredSkills": []}` disables filtering. Project files are never read
  for this filter.
- The skill list is rendered compactly (format adapted from
  [pi-cache-optimizer](https://github.com/jiangge/pi-cache-optimizer), MIT):
  names and full descriptions stay, the XML envelope and repeated paths go.
  Skills under `<root>/<name>/SKILL.md` are grouped by root; other paths are
  listed explicitly. Written through Pi's structured `skills` section, and
  skipped when it would not shorten the list, on the Codex transport, for
  forced prompts, or when the prompt already carries a skill list.
- Wide-output guard: bash commands likely to exceed context-mode's fixed
  4,096-byte tool-result cut (wide `sed`/`awk` ranges, bare `cat`, large
  `head`/`tail`) are blocked with a pointer to read offset/limit or
  ctx_execute, instead of costing a stub-and-re-read round trip.
- Batch guidance section: independent read-only exploration (read/grep/
  read-only bash) goes out in one message, dependent and mutating calls stay
  sequential, small edits prefer edit over whole-file write. Written through
  a structured `tool_batching` section. Based on 14 days of measured
  sessions: 89% single-call turns, consecutive single read-only turns cap at
  13% of tool turns.
- Wide read/ctx_execute result cap: results over context-mode's 4,096-byte
  cut are first capped in a tool_result handler to head+tail within 3,800
  bytes, with `line|text` numbers and a continuation hint, instead of a stub
  plus re-read round trip. Failed results are capped tail-heavy (head/tail
  25/75, diagnostics live at the end) instead of passing through;
  multi-block/image results still pass through.
- Slimmed docs; everything else is upstream's — see the upstream README.

## License

MIT. Original pi-slim © Rob Zolkos; lean fork © kunkun9527; skill-list
format adapted from pi-cache-optimizer © jiangge.
