import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  type BuildSystemPromptOptions,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Resident-surface trimming, merged from the standalone lean-tools extension:
// optional/admin tools stay out of the active tool list (their schemas are
// per-request cost), web-only skills stay out of Godot projects, and the
// skill list itself is rendered compactly instead of Pi's verbose XML.
// Deferred, not deleted: trimmed from the active list at session start, the
// model loads them back on demand via the load_tools loader below (Pi's
// dynamic tool loading: additive setActiveTools during loader execution).
const optionalTools = new Set([
  "mcp",
  // Low-frequency / bash-covered: web_access facade (~153 tok resident,
  // rarely used). grep/find/ls are deferred in Pi's native tool_search.
  "web_access",
  "ctx_batch", "ctx_batch_execute", "ctx_execute_file", "ctx_fetch_and_index",
  "ctx_index", "ctx_resume", "ctx_stats", "ctx_doctor", "ctx_upgrade",
  "ctx_purge", "ctx_insight",
]);

const nativeDeferredTools = [
  { name: "grep", create: createGrepToolDefinition },
  { name: "find", create: createFindToolDefinition },
  { name: "ls", create: createLsToolDefinition },
] as const;

const CODEMODE_SCRIPT_TOOLS = nativeDeferredTools.map((tool) => tool.name);
const scriptAllowedTools = new Set<string>(CODEMODE_SCRIPT_TOOLS);

const PI_CODEMODE_DISCOVERY_PREFIX = "Before first use, `return await api(...)` shows APIs:";
const CODEMODE_DISCOVERY_PREFIX =
  "Use `codemode` for JavaScript that calls script tools (`grep`, `find`, `ls`) and applies logic; use `ctx_execute` for shell batches. " +
  "Scripts may call only `grep`, `find`, and `ls`; call `read`, `bash`, and other normal tools outside the script. " +
  "Call tools whose script name and signature you already have directly. " +
  "Use `return await api(...)` to look up what you are missing:";

export function reviseCodemodeGuidance(description: string): string {
  if (!description.includes(PI_CODEMODE_DISCOVERY_PREFIX)) return description;
  return description.replace(PI_CODEMODE_DISCOVERY_PREFIX, CODEMODE_DISCOVERY_PREFIX);
}

export function rewriteCodemodePayload(payload: unknown): unknown | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.tools)) return undefined;
  let changed = false;
  const tools = record.tools.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const tool = entry as Record<string, unknown>;
    const fn = tool.function;
    if (fn && typeof fn === "object") {
      const call = fn as Record<string, unknown>;
      if (call.name === "codemode" && typeof call.description === "string") {
        const description = reviseCodemodeGuidance(call.description);
        if (description !== call.description) {
          changed = true;
          return { ...tool, function: { ...call, description } };
        }
        return entry;
      }
    }
    if (tool.name === "codemode" && typeof tool.description === "string") {
      const description = reviseCodemodeGuidance(tool.description);
      if (description !== tool.description) {
        changed = true;
        return { ...tool, description };
      }
    }
    return entry;
  });
  return changed ? { ...record, tools } : undefined;
}

export const DEFAULT_FILTERED_SKILLS = ["modern-web-guidance", "chrome-extensions"] as const;
const SKILL_FILTER_CONFIG_DIR = "pi-docs-slim";
const SKILL_FILTER_CONFIG_FILE = "config.json";

interface SkillConfig {
  filteredSkills: Set<string>;
  alwaysSkills: Set<string>;
}

function parseSkillNames(value: unknown): Set<string> | undefined {
  if (!Array.isArray(value) || !value.every((name) => typeof name === "string" && name.trim() !== "")) {
    return undefined;
  }
  return new Set(value.map((name) => name.trim()));
}

export function loadSkillConfig(): SkillConfig {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const file = join(agentDir, SKILL_FILTER_CONFIG_DIR, SKILL_FILTER_CONFIG_FILE);
  const fallback: SkillConfig = {
    filteredSkills: new Set<string>(DEFAULT_FILTERED_SKILLS),
    alwaysSkills: new Set<string>(),
  };
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
  try {
    const parsed = JSON.parse(raw) as { filteredSkills?: unknown; alwaysSkills?: unknown } | null;
    const object = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
    return {
      filteredSkills: parseSkillNames(object?.filteredSkills) ?? fallback.filteredSkills,
      alwaysSkills: parseSkillNames(object?.alwaysSkills) ?? fallback.alwaysSkills,
    };
  } catch {
    return fallback;
  }
}

function isGodotProject(directory: string): boolean {
  for (let root = directory; root !== dirname(root); root = dirname(root)) {
    if (existsSync(join(root, "project.godot"))) return true;
    if (existsSync(join(root, ".git"))) break;
  }
  return false;
}

// --- Skill list compression -------------------------------------------------
// Format adapted from pi-cache-optimizer (jiangge, MIT): keep every skill's
// name and full description, drop the XML envelope and repeated paths.
// Skills following <root>/<name>/SKILL.md are grouped by root with the path
// rule stated once; anything else keeps its explicit file path. Unlike
// upstream, this writes the structured `skills` section directly (Pi lets a
// custom section override the generated one in place) instead of matching
// and replacing text in the rendered prompt, so a Pi format change can only
// skew the length comparison below, never corrupt the prompt.

type Skill = NonNullable<BuildSystemPromptOptions["skills"]>[number];
type SkillFileReadTool = "read" | "bash" | "indirect";

// Below this many visible skills the verbose block is small enough that
// compression is not worth the format change.
const SKILL_COMPRESSION_MIN_COUNT = 4;

function skillFileReadTool(options: BuildSystemPromptOptions): SkillFileReadTool | undefined {
  const selected = options.selectedTools;
  const hidden = options.hiddenTools;
  const declared = selected.filter((name) => !hidden.includes(name));
  const readers = ["read", "bash"] as const;
  // A hidden reader is still reachable through another tool, so skills stay
  // but the hint names no tool (same rule Pi's own prompt builder uses).
  return readers.find((tool) => declared.includes(tool))
    ?? (readers.some((tool) => selected.includes(tool)) ? "indirect" : undefined);
}

function skillPreamble(readTool: SkillFileReadTool): string[] {
  return [
    "The following skills provide specialized instructions for specific tasks.",
    readTool === "read"
      ? "Use the read tool to load a skill's file when the task matches its description."
      : readTool === "bash"
        ? "Use bash to load a skill's file when the task matches its description."
        : "Load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
  ];
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Pi's verbose rendering, reproduced only to decide whether compressing actually shortens the list. */
export function formatSkillsVerbose(skills: Skill[], readTool: SkillFileReadTool): string {
  const lines = [...skillPreamble(readTool), "", "<available_skills>"];
  for (const skill of skills) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

const EMPTY_SKILLS: ReadonlySet<string> = new Set();
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function skillDescription(skill: Skill, alwaysSkills: ReadonlySet<string>): string {
  const raw = skill.description.replace(/\r\n?/g, "\n").trim();
  return alwaysSkills.has(skill.name) ? raw : raw.replace(/\s+/g, " ");
}

export function formatSkillsCompressed(
  skills: Skill[],
  readTool: SkillFileReadTool,
  alwaysSkills: ReadonlySet<string> = EMPTY_SKILLS,
): string {
  const byRoot = new Map<string, Array<{ name: string; description: string }>>();
  const explicit: Array<{ name: string; description: string; filePath: string }> = [];
  for (const skill of skills) {
    const description = skillDescription(skill, alwaysSkills);
    const skillDir = dirname(skill.filePath);
    const conventional = !skill.filePath.includes("\\")
      && basename(skill.filePath) === "SKILL.md"
      && basename(skillDir) === skill.name;
    if (!conventional) {
      explicit.push({ name: skill.name, description, filePath: skill.filePath });
      continue;
    }
    const root = dirname(skillDir);
    const list = byRoot.get(root) ?? [];
    list.push({ name: skill.name, description });
    byRoot.set(root, list);
  }

  const lines = skillPreamble(readTool);
  for (const [root, entries] of [...byRoot.entries()].sort(([a], [b]) => compare(a, b))) {
    lines.push("", `## Skills in ${root}/`, `Each skill file is at ${root}/<name>/SKILL.md`, "");
    for (const entry of entries.sort((a, b) =>
      compare(a.name, b.name) || compare(a.description, b.description))) {
      lines.push(`- ${entry.name}: ${entry.description}`);
    }
  }
  if (explicit.length > 0) {
    lines.push("", "## Skills with explicit file paths", "");
    for (const entry of explicit.sort((a, b) =>
      compare(a.filePath, b.filePath) || compare(a.name, b.name) || compare(a.description, b.description))) {
      lines.push(`- ${entry.name} (file: ${entry.filePath}): ${entry.description}`);
    }
  }
  return lines.join("\n");
}

const skillIds = new WeakMap<object, number>();
let nextSkillId = 1;
const skillRenderCache = new Map<string, { fields: string[]; compressed: string; shortens: boolean }>();
const SKILL_RENDER_CACHE_LIMIT = 16;

function skillId(skill: Skill): number {
  let id = skillIds.get(skill);
  if (id === undefined) {
    id = nextSkillId++;
    skillIds.set(skill, id);
  }
  return id;
}

function sameFields(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Replace Pi's generated skills section with the compressed rendering.
 * Returns whether the section was written; every guard leaves the prompt
 * exactly as Pi built it.
 */
export function compressSkillList(
  options: BuildSystemPromptOptions,
  modelApi?: string,
  alwaysSkills: ReadonlySet<string> = EMPTY_SKILLS,
): boolean {
  // Upstream measured GPT (Codex transport) taking longer tool trajectories
  // with the compressed list, for higher total task cost; keep native XML there.
  if (modelApi === "openai-codex-responses") return false;
  // A forced prompt bypasses sections entirely.
  if (options.forceSystemPrompt !== undefined) return false;
  // A parent-rendered prompt (pi-subagents customPrompt) may already carry a
  // skill list; adding a second one would cost more than it saves.
  if (options.customPrompt?.includes("<available_skills>")) return false;
  const sections = options.sections;
  if (!sections || typeof sections !== "object") return false;
  // Someone else already owns the skills section; do not clobber it.
  if ("skills" in sections) return false;
  const visible = options.skills.filter((skill) => !skill.disableModelInvocation);
  if (visible.length < SKILL_COMPRESSION_MIN_COUNT) return false;
  // Without a reader Pi renders no skill list; writing the section would add one.
  const readTool = skillFileReadTool(options);
  if (!readTool) return false;
  const ordered = [...visible].sort((a, b) =>
    compare(a.filePath, b.filePath) || compare(a.name, b.name)
    || compare(a.description, b.description) || Number(alwaysSkills.has(a.name)) - Number(alwaysSkills.has(b.name)));
  const fields: string[] = [];
  const ids: number[] = [];
  for (const skill of ordered) {
    ids.push(skillId(skill));
    fields.push(skill.name, skill.description, skill.filePath, alwaysSkills.has(skill.name) ? "always" : "compact");
  }
  const cacheKey = `${readTool}|${ids.join(",")}`;
  const cached = skillRenderCache.get(cacheKey);
  let compressed: string;
  let shortens: boolean;
  if (cached && sameFields(cached.fields, fields)) {
    compressed = cached.compressed;
    shortens = cached.shortens;
  } else {
    compressed = formatSkillsCompressed(ordered, readTool, alwaysSkills);
    shortens = compressed.length < formatSkillsVerbose(visible, readTool).length;
    if (skillRenderCache.size >= SKILL_RENDER_CACHE_LIMIT) {
      const oldest = skillRenderCache.keys().next().value;
      if (oldest !== undefined) skillRenderCache.delete(oldest);
    }
    skillRenderCache.set(cacheKey, { fields, compressed, shortens });
  }
  if (!shortens) return false;
  sections.skills = compressed;
  return true;
}

// --- Wide-output guard ------------------------------------------------------
// context-mode replaces any tool result over 4,096 bytes with a stub plus a
// ctx_search pointer (fixed threshold, no config). A wide sed/cat therefore
// costs a round trip: the model sees a stub, then re-reads narrower. Block
// the wide forms up front and teach the narrow ones; ctx_execute is exempt
// (only what it prints returns, capped at 16,384) and is the escape hatch
// for genuinely large output. Zero resident cost: a tool_call hook only.
// This catches accidental wide forms, not a determined bypass (python -c
// printing a file still works); the block reason is the teaching.
const WIDE_LINE_LIMIT = 80;
const WIDE_REASON =
  "输出大概率超过 4,096 字节，会被 context-mode 切成 stub 白跑一轮。" +
  "改用 read 带 offset/limit 分段读（先 grep -n 定位），或 ctx_execute 只打印需要的结论。";

// Split on &&, ||, ; and newlines outside quotes, so awk ranges and quoted
// text stay intact. Heredoc bodies are data, not commands: drop them.
function splitSegments(command: string): string[] {
  let cmd = command;
  const heredoc = /(?<!<)<<-?(?!<)\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?(?=[\s;|&)]|$)/;
  let m: RegExpMatchArray | null;
  while ((m = cmd.match(heredoc))) {
    const start = cmd.indexOf("\n", m.index);
    if (start === -1) break;
    const end = new RegExp(`^\\s*${m[1]}\\s*$`, "m").exec(cmd.slice(start + 1));
    if (!end) break;
    cmd = cmd.slice(0, start) + cmd.slice(start + 1 + end.index + end[0].length);
  }
  const segments = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === quote && cmd[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === ";" || ch === "\n") { segments.push(cur); cur = ""; continue; }
    if ((ch === "&" && cmd[i + 1] === "&") || (ch === "|" && cmd[i + 1] === "|")) {
      segments.push(cur); cur = ""; i++; continue;
    }
    cur += ch;
  }
  segments.push(cur);
  return segments;
}

// >file / >>file / &>file send stdout to a file; 2>file, 2>&1, >&2 do not.
function stdoutRedirected(segment: string): boolean {
  const s = segment
    .replace(/>=|<=/g, "")
    .replace(/\d+>{1,2}\s*&?\d*/g, "")
    .replace(/>&\d+/g, "");
  const m = s.match(/(?:^|[^0-9&])>>?\s*([^\s|;&]+)/) || s.match(/&>>?\s*([^\s|;&]+)/);
  const target = m?.[1] ?? "";
  if (!target || target.startsWith("(")) return false;
  return !/^\/dev\/(stdout|stderr|tty)$/.test(target.replace(/^['"]|['"]$/g, ""));
}

// head/tail output size: true = wide, false = narrow, null = not head/tail.
function headTailWide(stage: string): boolean | null {
  if (!/^(?:head|tail)\b/.test(stage)) return null;
  const bytes = stage.match(/(?:--bytes[= ]|\s-c\s*)([+-]?\d+)/);
  if (bytes) return bytes[1].startsWith("+") || Number(bytes[1]) > 4096;
  const lines = stage.match(/(?:--lines[= ]|\s-n\s*|\s-)([+-]?\d+)\b/);
  if (!lines) return false; // default 10 lines
  if (lines[1].startsWith("+") || lines[1].startsWith("-")) return true; // to-EOF / all-but-last
  return Number(lines[1]) > WIDE_LINE_LIMIT;
}

function stripPrefix(stage: string): string {
  return stage.trim().replace(/^(?:(?:then|do|else|command|builtin|exec|time|sudo|!)\s+|[\w]+=\S+\s+)+/, "");
}

function stageWide(stage: string): boolean {
  const cmd = stripPrefix(stage);
  // rtk (user extension, runs before packages) rewrites cat/head into
  // `rtk read <file> [--head-lines N]`; bare rtk read is a whole-file dump.
  const rtkRead = cmd.match(/^rtk\s+read\b(.*)$/);
  if (rtkRead) {
    const limits = [...(rtkRead[1] ?? "").matchAll(
      /(?:--head-lines|--tail-lines|--max-lines|(?:^|\s)-m)(?:=|\s+)(\d+)/g,
    )].map((match) => Number(match[1]));
    // Any explicit line cap bounds the read; without one it is a whole-file dump.
    return limits.length === 0 || Math.min(...limits) > WIDE_LINE_LIMIT;
  }
  const ht = headTailWide(cmd);
  if (ht !== null) return ht;
  // cat-like whole-file dumps (flags or -- do not make them narrow)
  const catLike = cmd.match(/^(?:cat|nl|tac|less|more|bat)\b(.*)$/);
  if (catLike) {
    const args = (catLike[1] ?? "").replace(/<<-?\s*\S+/g, "").split(/\s+/).filter(Boolean);
    let afterDashDash = false;
    for (const a of args) {
      if (a === "--") { afterDashDash = true; continue; }
      if (afterDashDash || (a !== "-" && !a.startsWith("-"))) return true;
    }
    return false;
  }
  if (/^sed\b/.test(cmd)) {
    const range = cmd.match(/['"]?(\d+)\s*,\s*(\d+|\$)\s*(?:p|!d)\b/);
    if (range) return range[2] === "$" || Number(range[2]) - Number(range[1]) + 1 > WIDE_LINE_LIMIT;
    // No -n and no -i: prints the whole transformed file.
    if (!/\s-[a-zA-Z]*n/.test(cmd) && !/\s-[a-zA-Z]*i/.test(cmd) && !/--in-place/.test(cmd)) {
      const tokens = cmd.split(/\s+/).filter(Boolean);
      return tokens.length > 2; // sed + script + file
    }
    return false;
  }
  if (/^awk\b/.test(cmd)) {
    const range = cmd.match(/(?:NR|FNR)\s*>=?\s*(\d+)\s*&&\s*(?:NR|FNR)\s*<=?\s*(\d+)/);
    if (range) return Number(range[2]) - Number(range[1]) + 1 > WIDE_LINE_LIMIT;
    // Unconditional print over a file is a column-wise cat.
    if (/['"]\s*\{[^}]*\bprint\b/.test(cmd) && !/\b(?:NR|FNR|END)\b/.test(cmd)) {
      const tokens = cmd.split(/\s+/).filter(Boolean);
      return tokens.length > 2;
    }
    return false;
  }
  return false;
}

// A cat-like read of provably small files cannot trip the stub: stat the
// targets (honoring cd segments and ~) and exempt totals under the output
// cap. Exact/shrinking single-file prints get the full 4,096-byte budget;
// transforming commands (nl, awk, grep, unquiet sed, cat -n, head -v) keep a
// 3,500-byte margin for line-number/separator prefixes. Explicit path-like
// missing targets produce only a short shell error, so they count as empty.
const SMALL_CAT_BYTES = 3500;
const SMALL_EXACT_BYTES = 4096;

function exactSinglePrint(command: string, flags: string[]): boolean {
  const has = (pattern: RegExp) => flags.some((flag) => pattern.test(flag));
  return (
    (command === "cat" && flags.length === 0) ||
    (command === "tac" && flags.length === 0) ||
    ((command === "head" || command === "tail") && !has(/^(?:-v|--verbose)$/)) ||
    (command === "sed" && has(/^(?:-[A-Za-z]*n|--quiet|--silent)$/)) ||
    (command === "rtk read" && !has(/^(?:-[A-Za-z]*n|--line-numbers)$/))
  );
}

function pathLike(token: string): boolean {
  return token.includes("/") || token === "." || token === ".." || /\.[A-Za-z0-9][A-Za-z0-9_-]*$/.test(token);
}

function catTargetsSmall(stage: string, cwd: string): boolean {
  const cmd = stripPrefix(stage);
  const m = cmd.match(/^(cat|nl|tac|bat|sed|awk|grep|head|tail|rtk\s+read)\b(.*)$/);
  if (!m) return false;
  const command = m[1] ?? "";
  const rawTokens = (m[2] ?? "").replace(/<<-?\s*\S+/g, "").split(/\s+/).filter(Boolean);
  const flags = rawTokens.filter((a) => a.startsWith("-"));
  const args = rawTokens
    .filter((a) => a !== "--" && !a.startsWith("-") && !/^\d*[<>]/.test(a) && !a.includes(">"));
  if (args.length === 0) return false;
  let total = 0;
  let files = 0;
  for (const a of args) {
    const p = a.replace(/^['"]|['"]$/g, "").replace(/^~(?=\/|$)/, homedir());
    if (/[$*?`\[\]()]/.test(p)) continue; // script/pattern/glob: not a stat-able file
    try {
      const st = statSync(isAbsolute(p) ? p : resolve(cwd, p));
      if (!st.isFile()) continue;
      total += st.size; files++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && pathLike(p)) {
        files++;
        continue;
      }
      continue; // pattern or unparsed script arg: output bounded by real files only
    }
    if (total > SMALL_EXACT_BYTES) return false;
  }
  if (files === 0) return false;
  if (files === 1 && exactSinglePrint(command, flags)) return total <= SMALL_EXACT_BYTES;
  return total < SMALL_CAT_BYTES;
}

export function wideOutputReason(command: unknown, cwd: string = process.cwd()): string | null {
  if (typeof command !== "string") return null;
  let dir = cwd;
  for (const segment of splitSegments(command)) {
    const cd = stripPrefix(segment).match(/^cd\s+(\S+)\s*$/);
    if (cd) { dir = resolve(dir, (cd[1] ?? "").replace(/^['"]|['"]$/g, "").replace(/^~(?=\/|$)/, homedir())); continue; }
    if (!segment.trim() || stdoutRedirected(segment)) continue;
    const stages = segment.split("|").map((s) => s.trim()).filter(Boolean);
    if (stages.length === 0) continue;
    // Scan from the end: the last width limiter (head/tail, sed/awk range,
    // wc, grep -c) decides the output size; a filter (grep pattern) before
    // any limiter means the upstream width does not reach context.
    let decided: boolean | null = null;
    for (let i = stages.length - 1; i >= 0 && decided === null; i--) {
      const stage = stripPrefix(stages[i] ?? "");
      const ht = headTailWide(stage);
      if (ht !== null) { decided = ht; break; }
      if (/^(?:wc|grep\s+(?:-[a-zA-Z]*c|--count))\b/.test(stage)) { decided = false; break; }
      if (/^grep\b/.test(stage)) { decided = false; break; }
      const range = stage.match(/^(?:sed|awk)\b[^|]*?(?:['"]?(\d+)\s*,\s*(\d+|\$)\s*(?:p|!d)\b|(?:NR|FNR)\s*>=?\s*(\d+)\s*&&\s*(?:NR|FNR)\s*<=?\s*(\d+))/);
      if (range) {
        const end = range[2] ?? range[4];
        const start = range[1] ?? range[3];
        decided = end === "$" || Number(end) - Number(start) + 1 > WIDE_LINE_LIMIT;
        break;
      }
      if (!/^(?:sed|awk|tr|sort|uniq|cat|tac|nl|rev|cut|rtk)\b/.test(stage)) break;
    }
    if (decided === null) decided = stageWide(stages[0] ?? "");
    if (decided && catTargetsSmall(stages[0] ?? "", dir)) decided = false;
    if (decided) return `被拦的片段：${segment.trim().slice(0, 120)}。${WIDE_REASON}`;
  }
  return null;
}

// --- Batch guidance + wide-result cap ---------------------------------------
// Measured on 14d of real sessions (17.7k tool turns): the model emits one
// tool call per turn ~89% of the time, yet consecutive single read-only turns
// (read/grep plus read-only bash: git status/diff, grep, ls, cat, wc) cap at
// 13% of all tool turns. Pi executes a multi-call message in parallel, so a
// short resident section teaching batching buys back whole turns (and their
// reasoning). Read results over context-mode's 4,096-byte cut are 60% of that
// tool's result tokens; capping them here, in a tool_result handler that runs
// before context-mode's (package order), turns a stub plus re-read round trip
// into head+tail with line numbers in one result. The cap stays under 4,096
// bytes including header and markers so context-mode does not cut the capped
// result again.
export const BATCH_GUIDANCE = [
  "独立的只读探索在同一条消息里批量发出，不要一轮一个：read、只读 bash（grep、git status/diff/log、ls、cat、wc 等）互不依赖时同批发完。例：bash grep 定位 + read 两个文件 + git status，一条消息四个调用。已索引项目（有 codegraph_explore）广域探索先用它，已知精确目标的 bash grep/read 再同批。",
  "有依赖的调用（要看上一个结果才决定下一个）和写操作（edit/write/改状态的 bash）保持顺序，不要为了凑批而猜参数。",
  "改已有文件的小范围修改用 edit，不要整文件 write 覆盖。",
].join("\n");

export function injectBatchGuidance(options: BuildSystemPromptOptions): boolean {
  if (options.forceSystemPrompt !== undefined) return false;
  const sections = options.sections;
  if (!sections || typeof sections !== "object") return false;
  if ("tool_batching" in sections) return false;
  const selected = options.selectedTools;
  if (!selected.includes("bash") && !selected.includes("read")) return false;
  sections.tool_batching = BATCH_GUIDANCE;
  return true;
}

const RESULT_CAP_BYTES = 3800; // under context-mode's 4,096 cut, header included
const RESULT_CAP_TRIGGER = 4096;
const byteLen = (s: string): number => Buffer.byteLength(s, "utf8");
const READ_LINE_CHUNK_MAX = 3000;
const READ_LINE_CONTINUATION_COMMAND = /^sed -n '(\d+)p' (.+) \| tail -c \+(\d+) \| head -c (\d+)$/;

function shellQuoteToken(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function resolveReadHintPath(path: string): string {
  let value = path;
  if (value === "~") return homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    value = join(homedir(), value.slice(2));
  }
  if (/^file:\/\//.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      return value;
    }
  }
  return value;
}

function readPathToken(path: string): string {
  return path ? shellQuoteToken(resolveReadHintPath(path)) : "<path>";
}

function lineChunkBudget(pathToken: string): number {
  return Math.max(64, Math.min(READ_LINE_CHUNK_MAX, RESULT_CAP_BYTES - 600 - byteLen(pathToken)));
}

function lineContinuationHint(
  lineNo: number,
  pathToken: string,
  nextByteOffset: number,
  chunkBudget: number,
): string {
  return `续读该行余文：bash: sed -n '${lineNo}p' ${pathToken} | tail -c +${nextByteOffset + 1} | head -c ${chunkBudget + 4}。`;
}

function renderReadLineFragment(params: {
  totalBytes: number;
  totalLines: number;
  lineNo: number;
  pathToken: string;
  line: string;
  before?: string[];
  after?: string[];
}): string {
  const before = params.before ?? [];
  const after = params.after ?? [];
  let chunkBudget = lineChunkBudget(params.pathToken);
  let out = "";
  for (let attempt = 0; attempt < 24; attempt++) {
    const chunk = sliceBytes(params.line, chunkBudget);
    const chunkBytes = byteLen(chunk);
    if (chunkBytes === 0 && params.line.length > 0) break;
    const hint = lineContinuationHint(params.lineNo, params.pathToken, chunkBytes, chunkBudget);
    const header =
      `[lean-tools: read 结果 ${params.totalBytes} 字节 / ${params.totalLines} 行，` +
      `第 ${params.lineNo} 行超出整页预算，仅返回该行片段，单行截断（行号|原文，edit 时勿带行号前缀）。${hint}]`;
    const fragment = `${params.lineNo}|${chunk}…`;
    out = [header, ...before, fragment, ...after].join("\n");
    if (byteLen(out) <= RESULT_CAP_BYTES) return out;
    const shrink = byteLen(out) - RESULT_CAP_BYTES + 8;
    if (chunkBudget <= 4) break;
    chunkBudget = Math.max(4, chunkBudget - shrink);
  }
  return sliceBytes(out, RESULT_CAP_BYTES);
}

function continueReadLineFromBash(command: string, output: string): string | undefined {
  const match = READ_LINE_CONTINUATION_COMMAND.exec(command.trim());
  if (!match) return undefined;
  const lineNo = Number(match[1]);
  const pathToken = match[2] ?? "<path>";
  const startOffset1 = Number(match[3]);
  const requestBytes = Number(match[4]);
  const rawBudget = requestBytes - 4;
  if (!Number.isFinite(lineNo) || !Number.isFinite(startOffset1) || !Number.isFinite(rawBudget) || rawBudget <= 0) {
    return undefined;
  }
  const startOffset = startOffset1 - 1;
  const stripped = output.endsWith("\n") ? output.slice(0, -1) : output;
  const strippedBytes = byteLen(stripped);
  const moreRaw = strippedBytes > rawBudget;
  let chunkBudget = rawBudget;
  let result = "";
  for (let attempt = 0; attempt < 24; attempt++) {
    const chunk = moreRaw ? sliceBytes(stripped, chunkBudget) : stripped;
    const chunkBytes = byteLen(chunk);
    if (moreRaw && chunkBytes === 0) break;
    const nextOffset = startOffset + chunkBytes;
    const more = moreRaw && chunkBytes < strippedBytes;
    const header = more
      ? `[lean-tools: read 第 ${lineNo} 行续读，单行截断，仅返回该行片段（字节 ${startOffset + 1}–${nextOffset}）。` +
        `${lineContinuationHint(lineNo, pathToken, nextOffset, chunkBudget)}]`
      : `[lean-tools: read 第 ${lineNo} 行余文已返回完（字节 ${startOffset + 1}–${nextOffset}）。]`;
    result = `${header}\n${lineNo}|${chunk}${more ? "…" : ""}`;
    if (byteLen(result) <= RESULT_CAP_BYTES) return result;
    const shrink = byteLen(result) - RESULT_CAP_BYTES + 8;
    if (chunkBudget <= 4) break;
    chunkBudget = Math.max(4, chunkBudget - shrink);
  }
  return sliceBytes(result, RESULT_CAP_BYTES);
}

function sliceBytes(s: string, maxBytes: number): string {
  const bytes = Buffer.from(s, "utf8");
  if (bytes.length <= maxBytes) return s;
  let end = Math.max(0, maxBytes);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

function sliceBytesTail(s: string, maxBytes: number): string {
  const bytes = Buffer.from(s, "utf8");
  if (bytes.length <= maxBytes) return s;
  let start = Math.max(0, bytes.length - maxBytes);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

/**
 * Cap a wide read result to head+tail with `123|` line numbers.
 * Returns null when the result should pass through untouched. Retained lines
 * are byte-exact after the number prefix. startLine is the file line of the
 * first result line (read offset), so numbers and the continuation hint are
 * directly usable.
 */
const ANSI_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const GREP_MATCH_ROW = /^(.+?):(\d+): ?(.*)$/;
const GREP_CONTEXT_ROW = /^(.+?)-(\d+)- ?(.*)$/;

function formatGrepMatch(path: string, line: number | string, text: string): string {
  return `${path}:${line}: ${text}`;
}

function normalizeGrepOutput(text: string, toolName: string): string {
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline ? text.slice(0, -1) : text;
  const kept: string[] = [];
  let sawRow = false;
  let sawMatch = false;
  let unparsed = false;
  for (const raw of body.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const match = GREP_MATCH_ROW.exec(line);
    if (match) {
      sawRow = true;
      sawMatch = true;
      kept.push(formatGrepMatch(match[1] ?? "", match[2] ?? "", match[3] ?? ""));
      continue;
    }
    if (GREP_CONTEXT_ROW.test(line)) {
      sawRow = true;
      kept.push(line);
      continue;
    }
    if (line.trim().length > 0) unparsed = true;
    kept.push(line);
  }
  if (!sawRow) return text;
  if (toolName !== "grep" && (unparsed || !sawMatch)) return text;
  return kept.join("\n") + (trailingNewline ? "\n" : "");
}

function stripProgressRows(text: string): string {
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline ? text.slice(0, -1) : text;
  const rows = body.split("\n").map((row) => {
    if (!row.includes("\r")) return row;
    const parts = row.split("\r").filter((part) => part.length > 0);
    return parts[parts.length - 1] ?? "";
  });
  return rows.join("\n") + (trailingNewline ? "\n" : "");
}

function foldAdjacentDuplicates(text: string): string {
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline ? text.slice(0, -1) : text;
  const rows: string[] = [];
  let previous: string | undefined;
  let count = 0;
  const flush = () => {
    if (previous === undefined) return;
    rows.push(count > 1 ? `${previous} (${count}x)` : previous);
  };
  for (const row of body.split("\n")) {
    if (row === previous) {
      count++;
      continue;
    }
    flush();
    previous = row;
    count = 1;
  }
  flush();
  return rows.join("\n") + (trailingNewline ? "\n" : "");
}

export function normalizeCommandOutput(toolName: string, text: string): string {
  if (toolName !== "bash" && toolName !== "grep" && toolName !== "ctx_execute") return text;
  if (text.length === 0) return text;
  const withoutAnsi = text.replace(ANSI_SEQUENCE, "");
  const withoutProgress = stripProgressRows(withoutAnsi);
  const grepNormalized = normalizeGrepOutput(withoutProgress, toolName);
  return foldAdjacentDuplicates(grepNormalized);
}

type GrepRow = { path: string; formatted: string; context: boolean };

function parseGrepRows(text: string): { rows: GrepRow[]; extras: string[] } | null {
  const lines = text.split("\n").map((raw) => raw.replace(ANSI_SEQUENCE, "").replace(/\r$/, ""));
  const rows: GrepRow[] = [];
  const extras: string[] = [];
  for (const line of lines) {
    if (line.length === 0 || line.trim() === "--") continue;
    const match = GREP_MATCH_ROW.exec(line);
    if (match) {
      rows.push({
        path: match[1] ?? "",
        formatted: formatGrepMatch(match[1] ?? "", match[2] ?? "", match[3] ?? ""),
        context: false,
      });
      continue;
    }
    const context = GREP_CONTEXT_ROW.exec(line);
    if (context) {
      rows.push({ path: context[1] ?? "", formatted: line, context: true });
      continue;
    }
    extras.push(line);
  }
  if (rows.length > 0) return { rows, extras };
  return null;
}

function hasGrepTruncationMarker(text: string): boolean {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("[") || !line.endsWith("]")) continue;
    if (/limit reached|lines? truncated/i.test(line)) return true;
  }
  return false;
}

function splitGrepBlocks(rows: GrepRow[]): GrepRow[][] {
  const blocks: GrepRow[][] = [];
  let pending: GrepRow[] = [];
  let current: GrepRow[] | null = null;
  for (const row of rows) {
    if (row.context) {
      if (current) current.push(row);
      else pending.push(row);
      continue;
    }
    current = [...pending, row];
    pending = [];
    blocks.push(current);
  }
  if (pending.length > 0) blocks.push(pending);
  return blocks;
}

function grepDiagnostics(extras: string[], budget: number): string {
  if (extras.length === 0 || budget <= 0) return "";
  const full = extras.join("\n");
  if (byteLen(full) <= budget) return full;
  return sliceBytesTail(full, budget);
}

function capGrepResult(toolName: string, text: string, truncated: boolean): string | null {
  if (text.length === 0) return null;
  const totalBytes = byteLen(text);
  const parsed = parseGrepRows(text);
  if (!parsed) return null;
  const rows = parsed.rows;
  if (rows.length === 0) return null;
  const groups = new Map<string, GrepRow[]>();
  for (const row of rows) {
    const group = groups.get(row.path);
    if (group) group.push(row);
    else groups.set(row.path, [row]);
  }
  const triggered = truncated || totalBytes > RESULT_CAP_TRIGGER || hasGrepTruncationMarker(text);
  if (!triggered) return null;
  if (groups.size === 1) {
    const unchangedOut = [rows.map((row) => row.formatted).join("\n"), ...parsed.extras].join("\n");
    if (byteLen(unchangedOut) <= RESULT_CAP_BYTES && totalBytes <= RESULT_CAP_TRIGGER) return null;
    const totalRows = rows.length;
    const header = `[lean-tools: ${toolName} 结果 ${totalBytes} 字节 / ${totalRows} 行，已截断为连续前缀。]`;
    const maxMarker = `[…省略 ${totalRows} 行…]`;
    const maxDiag = Math.max(
      0,
      RESULT_CAP_BYTES - byteLen(header) - byteLen(maxMarker) - 200 - 4,
    );
    const diagnostics = grepDiagnostics(parsed.extras, maxDiag);
    const rowBudget = RESULT_CAP_BYTES - byteLen(header) - byteLen(maxMarker) -
      (diagnostics ? byteLen(diagnostics) + 1 : 0) - 3;
    let keepCount = 0;
    let used = 0;
    for (const row of rows) {
      const cost = byteLen(row.formatted) + 1;
      if (used + cost > rowBudget) break;
      used += cost;
      keepCount++;
    }
    let keptRowsText = rows.slice(0, keepCount).map((row) => row.formatted).join("\n");
    if (keepCount === 0 && rowBudget > 0) {
      keptRowsText = sliceBytes(rows[0]?.formatted ?? "", rowBudget);
      keepCount = 1;
    }
    const omittedRows = totalRows - keepCount;
    const marker = omittedRows > 0 ? `[…省略 ${omittedRows} 行…]` : "";
    const out = [
      header,
      ...(keptRowsText ? [keptRowsText] : []),
      ...(marker ? [marker] : []),
      ...(diagnostics ? [diagnostics] : []),
    ].join("\n");
    return byteLen(out) <= RESULT_CAP_BYTES ? out : sliceBytes(out, RESULT_CAP_BYTES);
  }

  const blocksByPath = [...groups.values()].map((group) => splitGrepBlocks(group));
  const roundRobinBlocks: GrepRow[][] = [];
  for (let round = 0; ; round++) {
    let added = false;
    for (const blocks of blocksByPath) {
      const block = blocks[round];
      if (block) {
        roundRobinBlocks.push(block);
        added = true;
      }
    }
    if (!added) break;
  }
  const roundRobin = roundRobinBlocks.flat();
  const trailingNewline = text.endsWith("\n");
  const allRowsText = roundRobin.map((row) => row.formatted).join("\n");
  const extra = parsed.extras;
  const unchangedOut = [allRowsText, ...extra].join("\n") + (trailingNewline ? "\n" : "");
  const unchangedBudget = byteLen(unchangedOut) <= RESULT_CAP_BYTES && totalBytes <= RESULT_CAP_TRIGGER;
  if (unchangedBudget) return unchangedOut;

  const totalRows = rows.length;
  const header = `[lean-tools: ${toolName} 结果 ${totalBytes} 字节 / ${totalRows} 行，多文件截断已按文件轮流保留。]`;
  const maxMarker = `[…省略 ${groups.size} 个文件，省略 ${totalRows} 行…]`;
  const maxDiag = Math.max(
    0,
    RESULT_CAP_BYTES - byteLen(header) - byteLen(maxMarker) - 200 - 4,
  );
  const diagnostics = grepDiagnostics(parsed.extras, maxDiag);
  const rowBudget = RESULT_CAP_BYTES - byteLen(header) - byteLen(maxMarker) -
    (diagnostics ? byteLen(diagnostics) + 1 : 0) - 4;
  let keepCount = 0;
  let used = 0;
  for (const row of roundRobin) {
    const cost = byteLen(row.formatted) + 1;
    if (used + cost > rowBudget) break;
    used += cost;
    keepCount++;
  }
  let keptRowsText = roundRobin.slice(0, keepCount).map((row) => row.formatted).join("\n");
  if (keepCount === 0 && rowBudget > 0 && roundRobin.length > 0) {
    keptRowsText = sliceBytes(roundRobin[0]?.formatted ?? "", rowBudget);
    keepCount = 1;
  }
  const keptByPath = new Map<string, number>();
  for (let i = 0; i < keepCount; i++) {
    const path = roundRobin[i]?.path ?? "";
    keptByPath.set(path, (keptByPath.get(path) ?? 0) + 1);
  }
  let omittedFiles = 0;
  for (const [path, group] of groups) {
    if ((keptByPath.get(path) ?? 0) < group.length) omittedFiles++;
  }
  const omittedRows = totalRows - keepCount;
  const marker = omittedRows > 0 ? `[…省略 ${omittedFiles} 个文件，省略 ${omittedRows} 行…]` : "";
  const out = [
    header,
    ...(keptRowsText ? [keptRowsText] : []),
    ...(marker ? [marker] : []),
    ...(diagnostics ? [diagnostics] : []),
  ].join("\n");
  return byteLen(out) <= RESULT_CAP_BYTES ? out : sliceBytes(out, RESULT_CAP_BYTES);
}

function stripPiReadPaginationNote(text: string): string {
  return text.replace(
    /\n\n\[(?:(?:Showing lines \d+-\d+ of \d+(?: \([^)]*\))?|\d+ more lines in file)\. Use offset=\d+ to continue\.)\]$/,
    "",
  );
}

function parseNativeReadLimitNotice(text: string): { lineNo: number; size: string; limit: string } | null {
  const match = /^\[Line (\d+) is ([^,]+), exceeds ([^ ]+) limit\. Use bash: sed -n '\d+p' .+ \| head -c \d+\]$/.exec(text.trim());
  if (!match) return null;
  return { lineNo: Number(match[1]), size: match[2] ?? "", limit: match[3] ?? "" };
}

function capPaginatedReadResult(
  text: string,
  totalBytes: number,
  startLine: number,
  path: string,
  pageLimit: number,
): string {
  const normalized = text.replace(/\n$/, "");
  const lines = stripPiReadPaginationNote(normalized).split("\n");
  const pathToken = readPathToken(path);
  const readArg = path
    ? (/[\s\"'`]/.test(path) ? JSON.stringify(path) : path)
    : "";
  const readCommand = readArg ? `read ${readArg}` : "read";
  const continuation = (nextLine: number): string =>
    `续读：${readCommand} offset=${nextLine} limit=${pageLimit}。`;
  const prefixHeader = (nextLine: number): string =>
    `[lean-tools: read 结果 ${totalBytes} 字节 / ${lines.length} 行，` +
    `从第 ${startLine} 行起返回连续前缀（行号|原文，edit 时勿带行号前缀）。${continuation(nextLine)}]`;
  const lineCost = (index: number): number =>
    byteLen(`${startLine + index}|${lines[index] ?? ""}`) + 1;
  const maxHeaderBytes = byteLen(prefixHeader(startLine + lines.length));
  const bodyBudget = RESULT_CAP_BYTES - maxHeaderBytes;
  let completeCount = 0;
  let completeBytes = 0;
  for (let i = 0; i < lines.length; i++) {
    const cost = lineCost(i);
    if (completeBytes + cost > bodyBudget) break;
    completeBytes += cost;
    completeCount++;
  }
  const prefixOutput = (count: number, header: string): string =>
    [header, ...lines.slice(0, count).map((line, i) => `${startLine + i}|${line}`)].join("\n");
  if (completeCount === lines.length) {
    const nextLine = startLine + completeCount;
    const out = prefixOutput(completeCount, prefixHeader(nextLine));
    return byteLen(out) <= RESULT_CAP_BYTES ? out : sliceBytes(out, RESULT_CAP_BYTES);
  }
  if (completeCount === 0) {
    const line = lines[0] ?? "";
    const fullHeader = prefixHeader(startLine + 1);
    const oneLine = `${fullHeader}\n${startLine}|${line}`;
    if (byteLen(oneLine) <= RESULT_CAP_BYTES) return oneLine;
    return renderReadLineFragment({
      totalBytes,
      totalLines: lines.length,
      lineNo: startLine,
      pathToken,
      line,
    });
  }
  const nextIndex = completeCount;
  if (lineCost(nextIndex) > bodyBudget) {
    const lineNo = startLine + nextIndex;
    const complete = lines.slice(0, completeCount).map((line, i) => `${startLine + i}|${line}`);
    const room = RESULT_CAP_BYTES - 360 - byteLen(pathToken) - 120 - completeBytes;
    if (room > 16) {
      return renderReadLineFragment({
        totalBytes,
        totalLines: lines.length,
        lineNo,
        pathToken,
        line: lines[nextIndex] ?? "",
        before: complete,
      });
    }
  }
  const nextLine = startLine + completeCount;
  const out = prefixOutput(completeCount, prefixHeader(nextLine));
  return byteLen(out) <= RESULT_CAP_BYTES ? out : sliceBytes(out, RESULT_CAP_BYTES);
}

export function capWideResult(
  toolName: string,
  text: string,
  startLine = 1,
  isError = false,
  truncated = false,
  readOptions?: { paginated?: boolean; path?: string; pageLimit?: number },
): string | null {
  if (toolName === "grep") {
    return capGrepResult(toolName, text, truncated);
  }
  if (toolName !== "read") return null;
  const totalBytes = byteLen(text);
  if (!isError) {
    const nativeNotice = parseNativeReadLimitNotice(text);
    if (nativeNotice) {
      const pathToken = readPathToken(typeof readOptions?.path === "string" ? readOptions.path : "");
      const rawBudget = lineChunkBudget(pathToken);
      const hint = lineContinuationHint(nativeNotice.lineNo, pathToken, 0, rawBudget);
      const header =
        `[lean-tools: read 结果 ${totalBytes} 字节 / 1 行，` +
        `第 ${nativeNotice.lineNo} 行超过 Pi 原生上限（${nativeNotice.size} > ${nativeNotice.limit}），` +
        `已单行截断且未返回内容。${hint}]`;
      return byteLen(header) <= RESULT_CAP_BYTES ? header : sliceBytes(header, RESULT_CAP_BYTES);
    }
  }
  if (totalBytes <= RESULT_CAP_TRIGGER) return null;
  if (readOptions?.paginated && !isError) {
    const pageLimit = typeof readOptions.pageLimit === "number" && readOptions.pageLimit > 0
      ? Math.floor(readOptions.pageLimit)
      : 80;
    return capPaginatedReadResult(
      text,
      totalBytes,
      startLine,
      typeof readOptions.path === "string" ? readOptions.path : "",
      pageLimit,
    );
  }
  const body = stripPiReadPaginationNote(text.replace(/\n$/, ""));
  const lines = body.split("\n");
  const pathToken = readPathToken(typeof readOptions?.path === "string" ? readOptions.path : "");
  if (!isError && lines.length === 1) {
    return renderReadLineFragment({
      totalBytes,
      totalLines: lines.length,
      lineNo: startLine,
      pathToken,
      line: lines[0] ?? "",
    });
  }
  const numbered = lines.map((line, i) => `${startLine + i}|${line}`);
  const numberedBytes: Array<number | undefined> = new Array(numbered.length);
  const lineBytes = (index: number): number => {
    let length = numberedBytes[index];
    if (length === undefined) {
      length = byteLen(numbered[index] ?? "");
      numberedBytes[index] = length;
    }
    return length;
  };
  // Reserve room for header + elision marker; read favors head. A failed
  // result's answer is at its end — diagnostic, stack, exit status — so errors
  // flip to tail-heavy (tail = 75% of body, well over a third of the whole cap)
  // instead of passing through uncapped.
  const bodyBudget = RESULT_CAP_BYTES - 360;
  const headRatio = isError ? 0.25 : 0.62;
  const headBudget = Math.floor(bodyBudget * headRatio);
  if (isError && lines.length === 1) {
    // One huge line: head selection would swallow it whole and leave no
    // tail. Keep the line's head and, tail-heavy, its end.
    const hint = `续读中间部分：read offset=${startLine} limit=80。`;
    const header =
      `[lean-tools: read 失败结果 ${totalBytes} 字节 / 1 行，` +
      `已截断为头尾两段（尾部加权）（行号|原文，edit 时勿带行号前缀）。${hint}]`;
    const headPart = sliceBytes(numbered[0] ?? "", headBudget);
    const tailPart = sliceBytesTail(body, bodyBudget - headBudget);
    let out = `${header}\n${headPart}…\n…${tailPart}`;
    if (byteLen(out) > RESULT_CAP_BYTES) out = sliceBytes(out, RESULT_CAP_BYTES);
    return out;
  }
  const tailBudget = bodyBudget - headBudget;
  let headCount = 0;
  let used = 0;
  while (headCount < numbered.length) {
    const cost = lineBytes(headCount) + 1;
    if (used + cost > headBudget && headCount > 0) break;
    used += cost;
    headCount++;
    if (used > headBudget) break; // single huge line: sliced below
  }
  let tailCount = 0;
  used = 0;
  while (tailCount < numbered.length - headCount) {
    const cost = lineBytes(numbered.length - 1 - tailCount) + 1;
    if (used + cost > tailBudget && tailCount > 0) break;
    used += cost;
    tailCount++;
    if (used > tailBudget) break;
  }
  const head = numbered.slice(0, headCount);
  const headBytes = head.map((_, i) => lineBytes(i));
  const tail = tailCount > 0 ? numbered.slice(numbered.length - tailCount) : [];
  const tailBytes = tail.map((_, i) => lineBytes(numbered.length - tailCount + i));
  const headSliced = head.length === 1 && (headBytes[0] ?? 0) > headBudget;
  const tailSliced = tail.length === 1 && (tailBytes[0] ?? 0) > tailBudget;
  if (!isError && (headSliced || tailSliced)) {
    if (headSliced) {
      const tailNumbered = tailSliced ? [] : tail;
      const omitted = lines.length - 1 - tailNumbered.length;
      const headEnd = startLine;
      const tailStart = startLine + lines.length - tailNumbered.length;
      const marker = omitted > 0
        ? `[…省略 ${omitted} 行（${headEnd + 1}–${tailStart - 1}）…]`
        : "";
      return renderReadLineFragment({
        totalBytes,
        totalLines: lines.length,
        lineNo: startLine,
        pathToken,
        line: lines[0] ?? "",
        after: [...(marker ? [marker] : []), ...tailNumbered],
      });
    }
    const lineNo = startLine + lines.length - 1;
    const omitted = lines.length - head.length - 1;
    const marker = omitted > 0
      ? `[…省略 ${omitted} 行（${startLine + head.length}–${lineNo - 1}）…]`
      : "";
    return renderReadLineFragment({
      totalBytes,
      totalLines: lines.length,
      lineNo,
      pathToken,
      line: lines[lines.length - 1] ?? "",
      before: [...head, ...(marker ? [marker] : [])],
    });
  }
  if (head.length === 1 && (headBytes[0] ?? 0) > headBudget) {
    head[0] = sliceBytes(head[0] ?? "", headBudget) + "…";
    headBytes[0] = byteLen(head[0] ?? "");
  }
  if (tail.length === 1 && (tailBytes[0] ?? 0) > tailBudget) {
    // Error diagnostics sit at the very end of the line too; keep its tail.
    tail[0] = "…" + (isError
      ? sliceBytesTail(tail[0] ?? "", tailBudget)
      : sliceBytes(tail[0] ?? "", tailBudget));
    tailBytes[0] = byteLen(tail[0] ?? "");
  }
  const omitted = lines.length - headCount - tailCount;
  const headEnd = startLine + headCount - 1;
  const tailStart = startLine + lines.length - tailCount;
  const hint = `续读中间部分：read offset=${headEnd + 1} limit=80。`;
  const header =
    `[lean-tools: read ${isError ? "失败" : ""}结果 ${totalBytes} 字节 / ${lines.length} 行，` +
    `已截断为头尾两段${isError ? "（尾部加权）" : ""}（行号|原文，edit 时勿带行号前缀）。${hint}]`;
  const marker = omitted > 0
    ? `[…省略 ${omitted} 行（${headEnd + 1}–${tailStart - 1}）…]`
    : "";
  const parts = 1 + head.length + (marker ? 1 : 0) + tail.length;
  let outBytes = byteLen(header) + (marker ? byteLen(marker) : 0) + parts - 1;
  for (const n of headBytes) outBytes += n;
  for (const n of tailBytes) outBytes += n;
  // Header length varies with the numbers; trim lines until under cap.
  // Errors trim head first so the diagnostic tail survives; successes trim
  // tail first as before.
  while (outBytes > RESULT_CAP_BYTES && (isError ? head.length > 1 : tail.length > 1)) {
    if (isError) {
      head.pop();
      outBytes -= (headBytes.pop() ?? 0) + 1;
    } else {
      tail.shift();
      outBytes -= (tailBytes.shift() ?? 0) + 1;
    }
  }
  while (outBytes > RESULT_CAP_BYTES && tail.length > 1) {
    tail.shift();
    outBytes -= (tailBytes.shift() ?? 0) + 1;
  }
  let out = [header, ...head, ...(marker ? [marker] : []), ...tail].join("\n");
  if (outBytes > RESULT_CAP_BYTES) out = sliceBytes(out, RESULT_CAP_BYTES);
  return out;
}

export default function leanTools(pi: ExtensionAPI) {
  const explicitTools = process.argv.some(
    (arg) => arg === "--tools" || arg.startsWith("--tools="),
  );
  const godotCache = new Map<string, boolean>();
  const cachedIsGodot = (directory: string): boolean => {
    const cached = godotCache.get(directory);
    if (cached !== undefined) return cached;
    const result = isGodotProject(directory);
    if (godotCache.size >= 64) godotCache.clear();
    godotCache.set(directory, result);
    return result;
  };
  let initialized = false;
  let skillConfig: SkillConfig | undefined;
  // Deferred-tool loader: one small resident schema instead of the whole
  // optional set. Loaded tools stay active for the rest of the session.
  pi.registerTool({
    name: "load_tools",
    label: "load_tools",
    description:
      "Load deferred optional tools by name or keyword: mcp, web_access, " +
      "ctx_batch, " +
      "ctx_batch_execute, ctx_execute_file, ctx_fetch_and_index, ctx_index, " +
      "ctx_resume, ctx_stats, ctx_doctor, ctx_upgrade, ctx_purge, ctx_insight. " +
      "Call only when one of these is actually needed; loaded tools stay active " +
      "for the rest of the session.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Tool name or keyword, e.g. ctx_stats" },
      },
      required: ["query"],
    },
    async execute(_toolCallId, params) {
      const query = String(params?.query ?? "").trim().toLowerCase();
      const active = pi.getActiveTools();
      const available = pi.getAllTools().map((tool) => tool.name);
      // Empty query must match nothing: "".includes-style substring matching
      // would otherwise load the whole deferred set in one call.
      const matches = query === "" ? [] : [...optionalTools].filter(
        (name) => available.includes(name) && name.toLowerCase().includes(query),
      );
      const added = matches.filter((name) => !active.includes(name));
      if (added.length > 0) pi.setActiveTools([...active, ...added]);
      const text = matches.length === 0
        ? `No deferred tool matches "${query}".`
        : `Loaded: ${matches.join(", ")}. Call them directly now.`;
      return { content: [{ type: "text", text }], details: { loaded: matches } };
    },
  });
  pi.on("session_start", (_event, ctx) => {
    for (const { create } of nativeDeferredTools) {
      pi.registerTool({ ...create(ctx.cwd), exposure: "deferred" });
    }
  });
  pi.on("before_provider_request", (event) => rewriteCodemodePayload(event.payload));
  pi.on("tool_call", (event, ctx) => {
    if (event.parentToolCallId !== undefined && !scriptAllowedTools.has(event.toolName)) {
      return {
        block: true,
        reason: `Codemode scripts may call only ${CODEMODE_SCRIPT_TOOLS.join(", ")}; ${event.toolName} is not allowed from a script.`,
      };
    }
    if (event.toolName !== "bash") return;
    const reason = wideOutputReason(event.input?.command, ctx?.cwd);
    if (reason) return { block: true, reason };
  });
  pi.on("tool_result", (event) => {
    const normalize = event.toolName === "bash" || event.toolName === "grep" || event.toolName === "ctx_execute";
    const grepLike = event.toolName === "grep";
    if (!normalize && !grepLike && event.toolName !== "read") return;
    if (!Array.isArray(event.content) || event.content.length !== 1) return;
    const block = event.content[0] as { type?: string; text?: string };
    if (block?.type !== "text" || typeof block.text !== "string") return;
    const input = event.input as {
      path?: unknown;
      offset?: unknown;
      limit?: unknown;
      command?: unknown;
    } | undefined;
    if (event.toolName === "bash" && event.isError !== true && typeof input?.command === "string") {
      const continued = continueReadLineFromBash(input.command, block.text);
      if (continued !== undefined) return { content: [{ type: "text", text: continued }] };
    }
    const text = normalize
      ? normalizeCommandOutput(event.toolName, block.text)
      : block.text;
    const offset = input?.offset;
    const startLine = event.toolName === "read" && typeof offset === "number" && offset > 0
      ? Math.floor(offset)
      : 1;
    const paginated = event.toolName === "read" && (input?.offset !== undefined || input?.limit !== undefined);
    const pageLimit = typeof input?.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
      ? Math.floor(input.limit)
      : 80;
    const details = (event as { details?: Record<string, unknown> }).details;
    const detailsTruncated = grepLike && (
      ((details?.matchLimitReached as number | undefined) ?? 0) > 0 ||
      (details?.truncation as { truncated?: unknown } | undefined)?.truncated === true ||
      details?.linesTruncated === true
    );
    const capped = capWideResult(
      event.toolName,
      text,
      startLine,
      event.isError === true,
      detailsTruncated,
      {
        paginated,
        path: typeof input?.path === "string" ? input.path : "",
        pageLimit,
      },
    );
    if (capped !== null) return { content: [{ type: "text", text: capped }] };
    if (normalize && text !== block.text) return { content: [{ type: "text", text }] };
  });
  pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions;
    injectBatchGuidance(options);
    const config = skillConfig ??= loadSkillConfig();
    if (cachedIsGodot(ctx.cwd)) {
      options.skills = options.skills.filter(
        (skill) => !config.filteredSkills.has(skill.name),
      );
    }
    compressSkillList(options, ctx.model?.api, config.alwaysSkills);
    if (initialized || explicitTools) return;
    const transcriptTools = new Set<string>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "message" || entry.message.role !== "system") continue;
      for (const tool of entry.message.toolsRemoved ?? []) transcriptTools.delete(tool.name);
      for (const tool of entry.message.toolsAdded ?? []) transcriptTools.add(tool.name);
    }
    const active = pi.getActiveTools();
    const available = new Set(pi.getAllTools().map((tool) => tool.name));
    // Pi restores the transcript loadout on resume/fork/reload, activates unmentioned
    // extension tools on registration, and starts new sessions with all tools active.
    // Keep optional tools the transcript declares active; trim the rest.
    const trimmed = active.filter(
      (name) => !(
        optionalTools.has(name) &&
        available.has(name) &&
        !transcriptTools.has(name)
      ),
    );
    if (trimmed.length !== active.length) pi.setActiveTools(trimmed);
    initialized = true;
  });
}
