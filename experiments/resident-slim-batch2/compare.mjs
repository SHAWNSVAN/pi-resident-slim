import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(new URL("../..", import.meta.url).pathname);
const work = resolve(root, ".tmp/batch2-e2e");
const fixtures = resolve(work, "fixtures");
mkdirSync(fixtures, { recursive: true });
const baseCommit = "c8eea13aa37b98e724d06a7df779c0866cd0e791";
const baselineFile = resolve(work, "baseline-lean-tools.ts");
if (!existsSync(baselineFile)) {
  writeFileSync(
    baselineFile,
    execFileSync("git", ["show", `${baseCommit}:extensions/lean-tools.ts`], { cwd: root, encoding: "utf8" }),
  );
}

const piRoot = "/Users/svan/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent";
const { createReadToolDefinition } = await import(pathToFileURL(resolve(piRoot, "dist/core/tools/read.js")));
const { createGrepToolDefinition } = await import(pathToFileURL(resolve(piRoot, "dist/core/tools/grep.js")));
const { createJiti } = await import(pathToFileURL(resolve(piRoot, "../../jiti/lib/jiti.mjs")));

const jiti = createJiti(import.meta.url, { moduleCache: false });
const baseline = await jiti.import(baselineFile);
const candidate = await jiti.import(resolve(root, "extensions/lean-tools.ts"));

const bytes = (s) => Buffer.byteLength(s, "utf8");
const install = (mod) => {
  let handler;
  mod.default({ on: (name, fn) => { if (name === "tool_result") handler = fn; }, registerTool() {} });
  return handler;
};
const baseHandler = install(baseline);
const candHandler = install(candidate);
const readTool = createReadToolDefinition(root);
const grepTool = createGrepToolDefinition(root);

const runRead = async (params) => {
  const result = await readTool.execute("compare", params, undefined, () => {}, { cwd: root });
  return { content: result.content, details: result.details };
};
const runGrep = async (params) => {
  const result = await grepTool.execute("compare", params, undefined, () => {}, { cwd: root });
  return { content: result.content, details: result.details };
};
const apply = (handler, toolName, input, result) => {
  const out = handler({
    toolName,
    input,
    content: result.content,
    details: result.details,
    isError: false,
  });
  return out?.content?.[0]?.text ?? result.content[0].text;
};

const previewLine = `第1行超长内容：${"中文分页".repeat(900)} END-PREVIEW`;
writeFileSync(resolve(fixtures, "preview-huge.txt"), previewLine);
const nativeLine = `第1行原生超限：${"原生分页".repeat(5000)} END-NATIVE`;
writeFileSync(resolve(fixtures, "native-huge.txt"), nativeLine);
const denseLines = Array.from({ length: 166 }, (_, i) => `第${i + 1}行：分页读取样本 ${"x".repeat(18)} item${i + 1}`);
writeFileSync(resolve(fixtures, "dense-lines.txt"), denseLines.join("\n"));
const grepLines = Array.from({ length: 300 }, (_, i) => `match row ${i + 1} ${"x".repeat(60)}`);
writeFileSync(resolve(fixtures, "grep-single.txt"), grepLines.join("\n"));
const ctxDir = resolve(fixtures, "ctx");
mkdirSync(ctxDir, { recursive: true });
for (const file of ["a", "b"]) {
  const rows = Array.from({ length: 80 }, (_, i) => `top ${i}\nneedle ${file}-${i} ${"x".repeat(50)}\nbottom ${i}`);
  writeFileSync(resolve(ctxDir, `${file}.txt`), rows.join("\n"));
}

const followCandidateLine = (text, lineNo, source) => {
  const get = (t) => {
    const row = t.split("\n").find((line) => line.startsWith(`${lineNo}|`));
    if (!row) return "";
    const body = row.slice(String(lineNo).length + 1);
    return body.endsWith("…") ? body.slice(0, -1) : body;
  };
  const chunks = [get(text)];
  let current = text;
  let pages = 1;
  let maxBytes = bytes(text);
  for (let guard = 0; guard < 60; guard++) {
    const command = /续读该行余文：bash: ([^。]+)。/.exec(current)?.[1];
    if (!command) break;
    const blocked = candidate.wideOutputReason(command, root);
    if (blocked) throw new Error(`candidate continuation command blocked: ${blocked}`);
    const raw = execFileSync("bash", ["-c", command], { cwd: root, encoding: "utf8" });
    const out = candHandler({
      toolName: "bash",
      input: { command },
      content: [{ type: "text", text: raw }],
      isError: false,
    });
    current = out?.content?.[0]?.text ?? raw;
    pages++;
    maxBytes = Math.max(maxBytes, bytes(current));
    chunks.push(get(current));
  }
  return { exact: chunks.join("") === source, pages, maxBytes, lastHeader: current.split("\n")[0].slice(0, 80) };
};

const report = {};

// #28 ordinary preview single huge UTF-8 line
{
  const rel = ".tmp/batch2-e2e/fixtures/preview-huge.txt";
  const input = { path: rel };
  const result = await runRead(input);
  const baseText = apply(baseHandler, "read", input, result);
  const candText = apply(candHandler, "read", input, result);
  const baseFollow = /续读中间部分：read offset=(\d+)/.exec(baseText);
  let baseNextError = null;
  if (baseFollow) {
    try {
      await runRead({ path: rel, offset: Number(baseFollow[1]), limit: 80 });
    } catch (error) {
      baseNextError = String(error.message ?? error).slice(0, 100);
    }
  }
  report.previewRead = {
    baseline: {
      bytes: bytes(baseText),
      explicitLineFragment: /仅返回该行片段|单行截断/.test(baseText),
      hint: /续读中间部分：read offset=(\d+)/.exec(baseText)?.[0] ?? "",
      remainderRecovered: false,
      nextReadError: baseNextError,
    },
    candidate: {
      bytes: bytes(candText),
      explicitLineFragment: /仅返回该行片段|单行截断/.test(candText),
      hint: /续读该行余文：bash: ([^。]+)。/.exec(candText)?.[1] ?? "",
      follow: followCandidateLine(candText, 1, previewLine),
    },
  };
}

// #28 Pi native read already truncated its huge first line
{
  const rel = ".tmp/batch2-e2e/fixtures/native-huge.txt";
  const input = { path: rel };
  const result = await runRead(input);
  const nativeText = result.content[0].text;
  const baseText = apply(baseHandler, "read", input, result);
  const candText = apply(candHandler, "read", input, result);
  const nativeCommand = /Use bash: ([^\]]+)\]/.exec(nativeText)?.[1] ?? "";
  report.nativeHugeRead = {
    nativeBytes: bytes(nativeText),
    nativeIsLimitNotice: /exceeds 50\.0KB limit/.test(nativeText),
    baseline: {
      bytes: bytes(baseText),
      preservedNativeNotice: baseText.includes("Use bash:"),
      continuationAllowedByGuard: nativeCommand ? baseline.wideOutputReason(nativeCommand, root) === null : null,
    },
    candidate: {
      bytes: bytes(candText),
      explicitLineFragment: /单行截断/.test(candText),
      hintCommand: /续读该行余文：bash: ([^。]+)。/.exec(candText)?.[1] ?? "",
      continuationAllowedByGuard: (() => {
        const command = /续读该行余文：bash: ([^。]+)。/.exec(candText)?.[1];
        return command ? candidate.wideOutputReason(command, root) === null : null;
      })(),
      follow: followCandidateLine(candText, 1, nativeLine),
    },
  };
}

// #28 file URL + spaces path resolution (actual Pi read tool + shell continuation)
{
  const pathReport = {};
  for (const [label, repeats] of [["shortPreview", 500], ["nativeLimit", 5000]]) {
    const line = `${label}：${"空格路径".repeat(repeats)} END-${label}`;
    const file = resolve(fixtures, `${label} file with spaces.txt`);
    writeFileSync(file, line);
    const url = pathToFileURL(file).href;
    const input = { path: url };
    const result = await runRead(input);
    const rawText = result.content[0].text;
    const text = apply(candHandler, "read", input, result);
    const hint = /续读该行余文：bash: ([^。]+)。/.exec(text)?.[1] ?? "";
    pathReport[label] = {
      nativeLimitNotice: /exceeds 50\.0KB limit/.test(rawText),
      nativeBytes: bytes(rawText),
      candidateBytes: bytes(text),
      explicitLineFragment: /仅返回该行片段|单行截断/.test(text),
      urlResolvedInHint: !hint.includes("file://"),
      hint,
      follow: followCandidateLine(text, 1, line),
    };
  }
  report.pathResolution = pathReport;
}

// #27 preserved cross-line pagination
{
  const rel = ".tmp/batch2-e2e/fixtures/dense-lines.txt";
  // handler seam is sync; read tool is async, so replicate with awaited helper
  const traverseAsync = async (handler) => {
    const rows = [];
    let offset = 1;
    let limit = 80;
    let pages = 0;
    for (let guard = 0; guard < 20; guard++) {
      const input = { path: rel, offset, limit };
      const result = await runRead(input);
      const text = apply(handler, "read", input, result);
      pages++;
      const cappedRows = text.split("\n").flatMap((line) => {
        const match = /^(\d+)\|(.*)$/.exec(line);
        return match ? [{ line: Number(match[1]), text: match[2] }] : [];
      });
      if (cappedRows.length > 0 && /^\[lean-tools:/.test(text)) rows.push(...cappedRows);
      else {
        const plain = text.replace(/\n\n\[[^\n]*Use offset=\d+ to continue\.\]$/, "");
        plain.split("\n").forEach((line, i) => rows.push({ line: offset + i, text: line }));
      }
      const next = /offset=(\d+)/.exec(text)?.[1];
      if (!next || Number(next) <= offset) break;
      offset = Number(next);
    }
    return { pages, rows, exact: rows.length === denseLines.length && rows.every((row, i) => row.line === i + 1 && row.text === denseLines[i]) };
  };
  const basePages = await traverseAsync(baseHandler);
  const candPages = await traverseAsync(candHandler);
  report.crossLinePagination = {
    baseline: { pages: basePages.pages, exact: basePages.exact },
    candidate: { pages: candPages.pages, exact: candPages.exact },
  };
}

// #29 single-file grep budget + diagnostics
{
  const rel = ".tmp/batch2-e2e/fixtures/grep-single.txt";
  const input = { pattern: "match", path: rel, limit: 300 };
  const result = await runGrep(input);
  const baseText = apply(baseHandler, "grep", input, result);
  const candText = apply(candHandler, "grep", input, result);
  const synthetic = `${grepLines.map((line, i) => `src/a.ts:${i + 1}: ${line}`).join("\n")}\nrg: src/secret.ts: Permission denied\n[300 matches limit reached. Use limit=600 for more]`;
  const baseDiag = baseline.capWideResult("grep", synthetic) ?? synthetic;
  const candDiag = candidate.capWideResult("grep", synthetic) ?? synthetic;
  report.grepBudget = {
    singleFile: {
      nativeBytes: bytes(result.content[0].text),
      baseline: { bytes: bytes(baseText), capped: /^\[lean-tools:/.test(baseText) },
      candidate: { bytes: bytes(candText), capped: /^\[lean-tools:/.test(candText), rowsPreserved: candText.includes(":1: match row 1 ") },
    },
    diagnostics: {
      baseline: { bytes: bytes(baseDiag), keptFailure: baseDiag.includes("Permission denied"), keptLimitNotice: baseDiag.includes("matches limit reached") },
      candidate: { bytes: bytes(candDiag), keptFailure: candDiag.includes("Permission denied"), keptLimitNotice: candDiag.includes("matches limit reached") },
    },
  };
}

// #26 explicit -A/-B/-C context rows preserved and budgeted
{
  const ctxRel = ".tmp/batch2-e2e/fixtures/ctx";
  const contextInput = { pattern: "needle", path: ctxRel, context: 1, limit: 200 };
  const contextResult = await runGrep(contextInput);
  const baseCtxText = apply(baseHandler, "grep", contextInput, contextResult);
  const candCtxText = apply(candHandler, "grep", contextInput, contextResult);
  const countContextRows = (text) => text.split("\n").filter((line) => /(?:^|\/)[ab]\.txt-\d+- ?/.test(line)).length;
  const countBashContextRows = (text) => text.split("\n").filter((line) => /(?:^|\/)[ab]\.txt-\d+- ?/.test(line)).length;
  const flags = {};
  for (const flag of ["-A 1", "-B 1", "-C 1"]) {
    const command = `grep -n ${flag} 'needle a-0' .tmp/batch2-e2e/fixtures/ctx/a.txt .tmp/batch2-e2e/fixtures/ctx/b.txt`;
    const raw = execFileSync("bash", ["-c", command], { cwd: root, encoding: "utf8" });
    const input = { command };
    const baseNorm = apply(baseHandler, "bash", input, { content: [{ type: "text", text: raw }] });
    const candNorm = apply(candHandler, "bash", input, { content: [{ type: "text", text: raw }] });
    flags[flag] = {
      rawContextRows: countBashContextRows(raw),
      baselineContextRows: countBashContextRows(baseNorm),
      candidateContextRows: countBashContextRows(candNorm),
    };
  }
  report.grepContext = {
    grepToolLarge: {
      nativeBytes: bytes(contextResult.content[0].text),
      baseline: { bytes: bytes(baseCtxText), contextRows: countContextRows(baseCtxText), capped: /^\[lean-tools:/.test(baseCtxText) },
      candidate: { bytes: bytes(candCtxText), contextRows: countContextRows(candCtxText), capped: /^\[lean-tools:/.test(candCtxText) },
    },
    bashFlags: flags,
  };
}

console.log(JSON.stringify(report, null, 2));
