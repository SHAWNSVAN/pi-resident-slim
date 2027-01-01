# pi-resident-slim

English | [简体中文](README.zh-CN.md)

Keeps Pi's resident surface small: built-in documentation guidance and low-frequency optional tools stay out of ordinary requests, project-irrelevant skills are filtered for Godot projects, and common tool-output waste is reduced.

## Features

- Documentation guidance on demand: removes Pi's built-in docs guidance from ordinary requests. `/pi <request>` writes the current host's native Pi docs guidance into that user message once at `message_end` (inside `<pi_docs>`), so Pi persists it in the transcript for the run's tool turns and later turns see the same historical message. The system-prompt prefix stays unchanged, ordinary user messages gain nothing, and custom or project docs and fenced examples are preserved; forced prompts are cleaned before sending.
- Deferred optional tools: on initial startup or `new_session`, removes `mcp`, `web_access`, and `ctx_batch`, `ctx_batch_execute`, `ctx_execute_file`, `ctx_fetch_and_index`, `ctx_index`, `ctx_resume`, `ctx_stats`, `ctx_doctor`, `ctx_upgrade`, `ctx_purge`, `ctx_insight` from the active tool list. On resume, fork, and reload, optional tools declared active by the session transcript stay active; optional tools the transcript does not declare active are trimmed. `ctx_execute` and `ctx_search` remain active. An explicit `--tools` flag disables this trimming.
- On-demand loader: registers `load_tools`, which adds matching available optional tools to the active list by name or substring. It covers only the deferred optional set above (such as `ctx_stats`), not `grep`, `find`, or `ls`. Loaded tools stay active for the rest of the session; later trimming by other extensions, such as `tool-curfew` for `ctx_stats`, still applies.
- Native tool discovery: registers `grep`, `find`, and `ls` with Pi's `deferred` exposure using Pi's built-in tool definitions, so their schemas stay out of direct tool declarations until Pi's native `tool_search` finds and activates them. `load_tools` neither lists nor loads these three. After activation they are declared directly with their original schemas and executors; their activation state across later turns, resume, and session branches follows Pi's native active-tool state. Empty, unmatched, repeated, and unregistered queries keep Pi's native handling and do not activate other tools.
- Codemode: when Pi's `codemode` tool is enabled, scripts may call only `grep`, `find`, and `ls`; a script call to any other tool, including active or dynamically registered tools, is rejected before execution with an error, so the rejected tool's executor never runs. The three tools are callable from scripts even before `tool_search` activates them for direct calls, and keep their schemas and result handling: allowed `grep` calls retain output normalization, the wide-result cap, and multi-file rotation. Outgoing `codemode` tool descriptions are revised to state that scripts may call only `grep`, `find`, and `ls`, that `read`, `bash`, and other normal tools should be called outside the script, and that tools whose script name and signature are already known can be called directly while `return await api(...)` looks up missing APIs; other tool descriptions are unchanged.
- Godot skill filter: in a Godot project, removes configured skill names before the prompt is built. The config is agent-level, not project-level, and filtering only runs when `project.godot` is found in the current directory or an ancestor up to the nearest `.git` boundary.
- Compact skill list: when at least four visible skills are present and the compact form is shorter, replaces Pi's verbose XML list with grouped names and full descriptions. Conventional `<root>/<name>/SKILL.md` paths are grouped by root; other paths remain explicit. Skills listed in `alwaysSkills` keep their full description text (CRLF normalized to LF) while the rest use the one-line compact form. Rendering is byte-deterministic: stable sorting with tie-breakers, normalized line endings, and per-entry formatting independent of directory traversal, mtimes, or unrelated entries. The compressed section is written directly to Pi's structured `skills` section, so Pi's `appendSystemPrompt` / `contextFiles` merge order cannot roll it back to the verbose list. Compression is skipped on the Codex transport, for forced prompts, when a custom prompt already contains `<available_skills>`, when another extension owns the `skills` section, when no sections object exists, or when no skill-reading tool is available.
- Batch guidance: adds a structured `tool_batching` section when `read` or `bash` is among the selected tools (the default selection includes both), unless a forced prompt is active or the section is already owned. Independent read-only exploration is batched; dependent and mutating calls stay sequential; small edits prefer edit over a whole-file write.
- Wide-output guard: blocks risky bash commands before execution when their output is likely to exceed context-mode's fixed 4,096-byte cut, including wide `sed`/`awk` ranges, whole-file `cat`-like reads, `head`/`tail` over 80 lines or 4,096 bytes, and `rtk read` without a line cap (`--head-lines`, `--tail-lines`, `--max-lines`, or `-m`) or with a cap over 80 lines. The block points to narrower `read` usage or `ctx_execute`. Command segments that redirect stdout, end in a limiting filter, or read stat-able files are exempt: exact single-file prints (`cat`, `tac`, `head`/`tail` without `--verbose`, quiet `sed -n`, default `rtk read`) up to 4,096 bytes, and transforming or multi-file commands totaling under 3,500 bytes. Explicit path-like missing targets count as short shell errors rather than blocked output.
- Command-output normalization: single-text `bash`, `grep`, and `ctx_execute` results are normalized losslessly: ANSI escapes are stripped, progress rows keep only their final state, adjacent duplicate lines fold into `line (Nx)`, and grep-style context rows become canonical `path:line: text`. Arbitrary mixed output that does not look like grep rows is left unchanged. `read` results are never normalized.
- Wide-result cap: for single-text `read` results over 4,096 bytes, caps the content to at most 3,800 bytes with numbered head and tail segments and a continuation hint. Successful `read` results favor the head; failed results use a tail-heavy 25/75 head/tail budget so diagnostics at the end survive. `ctx_execute` results are never capped or written to temp files and pass through with only command-output normalization. Multi-block and image results pass through unchanged.
- Multi-file grep rotation: when a `grep` result spans multiple files and is truncated (tool limit/marker or over the 4,096-byte guard trigger), matches are regrouped by file and replayed round-robin (one match per file per round) within the same 3,800-byte cap so later files are not dropped wholesale. Rows keep the canonical `path:line: text` form, and the cap hint reports how many files and rows were omitted. Untruncated results, single-file results, and non-grep tools behave as before; `read` output is unchanged.

## Install

Install from npm:

```bash
pi install npm:@shawn-svan/pi-resident-slim
```

Or install from GitHub:

```bash
pi install git:github.com/SHAWNSVAN/pi-resident-slim
```

Use one source only, and do not keep another plugin that registers the `/pi` command.

## Requirements

- Pi `>=1.12.0` (`@earendil-works/pi-coding-agent`). The native discovery and codemode behavior described here was verified on Pi 1.12.0.
- Node.js `>=20.6.0`
- No other plugin registering a conflicting `/pi` command

## Usage

- Run an ordinary request to get a prompt without Pi's built-in documentation guidance.
- Run `/pi <request>` to attach Pi's documentation guidance to that specific request:

```text
/pi explain how extensions are structured
```

`/pi` requires a non-empty request and an idle agent; otherwise it rejects without sending. When the guidance is actually included, the transcript records one `pi-docs` marker for the run.

- When the model needs a deferred optional tool, it calls `load_tools` with a tool name or substring, for example `ctx_stats`. Only available and matching optional tools from that set are added; `grep`, `find`, and `ls` are not part of it. `ctx_stats` is not discoverable through `tool_search` and remains subject to existing `tool-curfew` trimming; it is still rejected inside `codemode` scripts even while active.
- `grep`, `find`, and `ls` are activated for direct calls on demand by Pi's native `tool_search`.

## Configuration

Skill filtering and skill-list rendering read `<agent-dir>/pi-docs-slim/config.json`. `<agent-dir>` defaults to `~/.pi/agent` and honors `PI_CODING_AGENT_DIR`. The current config path keeps the `pi-docs-slim` directory name; config is loaded once on the session's first run (even outside Godot projects), and project-local config files are not read.

```json
{
  "filteredSkills": ["modern-web-guidance", "chrome-extensions"],
  "alwaysSkills": ["behavior-rule-skill"]
}
```

- If the file is absent or invalid, `filteredSkills` defaults to `modern-web-guidance` and `chrome-extensions`, and `alwaysSkills` defaults to empty.
- An empty array disables filtering (`{"filteredSkills": []}`) or keeps the existing compact rendering for every skill (`{"alwaysSkills": []}`).
- `alwaysSkills` keeps those skills' full description formatting; other visible skills use the compact one-line form. Each field is validated independently, so an invalid value in one list does not discard the other.
- `filteredSkills` applies only in Godot projects; `alwaysSkills` applies in every project.

## Upstream and fork changes

Upstream chain: [robzolkos/pi-slim](https://github.com/robzolkos/pi-slim) → [kunkun9527/pi-docs-slim](https://github.com/kunkun9527/pi-docs-slim) → [SHAWNSVAN/pi-resident-slim](https://github.com/SHAWNSVAN/pi-resident-slim).

This fork retains built-in docs stripping and the `/pi` command from that upstream chain, and combines them with the resident-surface and tool-output protections listed under Features. The compact skill-list format is adapted from [pi-cache-optimizer](https://github.com/jiangge/pi-cache-optimizer) (MIT).

## Development

Run the standard test suite:

```bash
npm test
# or
npm run check
```

The suite covers the integration gate, skill-list compression, wide-output guard, and batch/result-cap behavior. Integration coverage skips when a global Pi `>=1.12.0` or a supported `pi-context-view` (`0.6.0` or `0.8.x`–`0.10.x`) is unavailable.

Run the real-host end-to-end check against a Pi binary:

```bash
node tests/host-e2e.mjs <pi-binary> [extra pi args...]
```

## License

MIT. See [LICENSE](LICENSE). Original pi-slim © Rob Zolkos; lean fork © kunkun9527; skill-list format adapted from pi-cache-optimizer © jiangge.
