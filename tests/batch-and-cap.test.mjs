import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, '../extensions/lean-tools.ts');

// Same loader fallback as skill-compression.test.mjs.
async function loadEntry() {
  try {
    return await import(pathToFileURL(entry));
  } catch {
    const npmEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_(?:prefix|global_prefix|local_prefix)$/i.test(key)));
    const root = process.env.PI_CODING_AGENT_DIR || join(execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['root', '-g'],
      { encoding: 'utf8', env: npmEnv },
    ).trim(), '@earendil-works/pi-coding-agent');
    const jitiPath = join(root, 'node_modules/jiti/lib/jiti.mjs');
    if (!existsSync(jitiPath)) throw new Error('jiti not found');
    const { createJiti } = await import(pathToFileURL(jitiPath));
    return createJiti(import.meta.url, { moduleCache: false }).import(entry);
  }
}

const { BATCH_GUIDANCE, injectBatchGuidance, capWideResult, normalizeCommandOutput, default: leanTools } = await loadEntry();
const bytes = (s) => new TextEncoder().encode(s).length;
const lines = (n, prefix = 'line') =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1} ${'x'.repeat(40)}`).join('\n');

test('batch guidance injected once, guards respected', () => {
  const options = { sections: {}, selectedTools: ['read', 'bash', 'edit', 'write'] };
  assert.equal(injectBatchGuidance(options), true);
  assert.equal(options.sections.tool_batching, BATCH_GUIDANCE);
  assert.equal(injectBatchGuidance(options), false); // no clobber / no duplicate
  assert.equal(injectBatchGuidance({ sections: {}, forceSystemPrompt: 'x' }), false);
  assert.equal(injectBatchGuidance({ selectedTools: ['read'] }), false); // no sections
  assert.equal(injectBatchGuidance({ sections: {}, selectedTools: ['edit'] }), false);
});

test('small results and other tools pass through', () => {
  assert.equal(capWideResult('read', lines(10)), null);
  assert.equal(capWideResult('bash', lines(500)), null);
  assert.equal(capWideResult('ctx_search', lines(500)), null);
});

test('cap trigger stays at 4,096 bytes and capped output stays under 3,800', () => {
  assert.equal(capWideResult('read', 'x'.repeat(4096)), null);
  const out = capWideResult('read', 'x'.repeat(4097));
  assert.ok(out !== null);
  assert.ok(bytes(out) <= 3800);
});

test('wide read capped under context-mode cut with line numbers and hint', () => {
  const out = capWideResult('read', lines(300), 101);
  assert.ok(out !== null);
  assert.ok(bytes(out) <= 3800, `capped to ${bytes(out)} bytes`);
  assert.match(out, /300 行/);
  assert.match(out, /^101\|line 1 /m); // startLine offset applied
  assert.match(out, /省略 \d+ 行/);
  assert.match(out, /read offset=\d+ limit=80/);
  assert.match(out, /400\|line 300 /); // tail keeps last line, numbered
  // retained lines byte-exact after prefix
  assert.match(out, /^102\|line 2 x{40}$/m);
});

test('wide ctx_execute result passes through byte-exact with no cap or temp file', () => {
  const text = lines(300);
  assert.ok(bytes(text) > 5000);
  assert.equal(normalizeCommandOutput('ctx_execute', text), text);
  assert.equal(capWideResult('ctx_execute', text), null);
  assert.equal(capWideResult('ctx_execute', text, 1, true), null);
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  assert.ok(handler);
  const result = handler({ toolName: 'ctx_execute', content: [{ type: 'text', text }] });
  assert.equal(result, undefined);
});

test('single huge line and CJK text stay under byte cap', () => {
  const huge = capWideResult('read', 'x'.repeat(20000));
  assert.ok(huge !== null && bytes(huge) <= 3800);
  const cjk = capWideResult('read', Array.from({ length: 200 }, (_, i) => `第${i + 1}行中文内容测试`).join('\n'));
  assert.ok(cjk !== null && bytes(cjk) <= 3800, `cjk capped to ${bytes(cjk ?? '')} bytes`);
});

const numberedLines = (out) =>
  out.split('\n').filter((l) => /^\d+\|/.test(l)).map((l) => parseInt(l, 10));

test('error results capped tail-heavy, diagnostics survive', () => {
  const text = lines(299) + '\nError: boom at expedition_bench.gd:1234 exit=1';
  const out = capWideResult('read', text, 1, true);
  assert.ok(out !== null, 'read error should be capped, not passed through');
  assert.ok(bytes(out) <= 3800, `read error capped to ${bytes(out)} bytes`);
  assert.match(out, /失败结果/);
  assert.match(out, /尾部加权/);
  assert.match(out, /Error: boom at expedition_bench\.gd:1234 exit=1/);
  const nums = numberedLines(out);
  const head = nums.filter((n) => n < 150).length;
  const tail = nums.filter((n) => n >= 150).length;
  assert.ok(tail > head * 2, `read error tail ${tail} should dominate head ${head}`);
  // Tail share of retained body bytes is at least a third of the whole cap.
  const tailBytes = out.split('\n')
    .filter((l) => /^\d+\|/.test(l) && parseInt(l, 10) >= 150)
    .reduce((sum, l) => sum + bytes(l) + 1, 0);
  assert.ok(tailBytes >= 3800 / 3, `read error tail bytes ${tailBytes} < cap/3`);
});

test('error geometry beats success tail share for read', () => {
  const ok = numberedLines(capWideResult('read', lines(300)));
  const err = numberedLines(capWideResult('read', lines(300), 1, true));
  assert.ok(err.filter((n) => n >= 150).length > ok.filter((n) => n >= 150).length);
  assert.ok(err.filter((n) => n < 150).length < ok.filter((n) => n < 150).length);
});

test('small errors and other tools still pass through', () => {
  assert.equal(capWideResult('read', lines(10), 1, true), null);
  assert.equal(capWideResult('ctx_execute', 'Error: short', 1, true), null);
  assert.equal(capWideResult('bash', lines(500), 1, true), null);
});

test('error single huge line keeps its end under cap', () => {
  const text = 'x'.repeat(20000) + ' FINAL-DIAGNOSTIC';
  const out = capWideResult('read', text, 1, true);
  assert.ok(out !== null && bytes(out) <= 3800, `capped to ${bytes(out ?? '')} bytes`);
  assert.match(out, /FINAL-DIAGNOSTIC/);
});

test('command output removes ANSI sequences', () => {
  const input = '\x1b[31mError\x1b[0m: \x1b[1mbold\x1b[22m\x1b]0;title\x07 done';
  assert.equal(normalizeCommandOutput('bash', input), 'Error: bold done');
});

test('command output keeps only the final progress row', () => {
  assert.equal(normalizeCommandOutput('bash', '10%\r50%\r100%'), '100%');
  assert.equal(
    normalizeCommandOutput('bash', 'start\nstep 1\rstep 2\rstep 3\nend'),
    'start\nstep 3\nend',
  );
  assert.equal(normalizeCommandOutput('grep', '\x1b[2K\rdone\r\r'), 'done');
});

test('command output folds adjacent duplicate rows', () => {
  assert.equal(
    normalizeCommandOutput('bash', 'same\nsame\nsame\nother\nsame\nsame'),
    'same (3x)\nother\nsame (2x)',
  );
  assert.equal(normalizeCommandOutput('bash', 'single\n\nsingle'), 'single\n\nsingle');
});

test('grep rows emit canonical path:line: text format', () => {
  const input = 'src/a.ts:12:const x = 1\nsrc/a.ts-13-context row\nsrc/b.ts:7:return y\n';
  assert.equal(
    normalizeCommandOutput('grep', input),
    'src/a.ts:12: const x = 1\nsrc/a.ts-13-context row\nsrc/b.ts:7: return y\n',
  );
  assert.equal(
    normalizeCommandOutput('bash', 'src/a.ts:12:const x = 1\nsrc/b.ts:3:y'),
    'src/a.ts:12: const x = 1\nsrc/b.ts:3: y',
  );
  const malformed = 'Error: boom\nsrc/a.ts:12:const x = 1';
  assert.equal(normalizeCommandOutput('bash', malformed), malformed);
  assert.equal(normalizeCommandOutput('bash', ''), '');
});

test('ctx_execute normalizes ANSI, progress, duplicates, and grep context', () => {
  const input = '\x1b[31mError\x1b[0m: \x1b[1mbold\x1b[22m\n10%\r50%\r100%\nsame\nsame\nsame';
  assert.equal(normalizeCommandOutput('ctx_execute', input), 'Error: bold\n100%\nsame (3x)');
  const grepInput = '\x1b[32msrc/a.ts:12:const x = 1\x1b[0m\nsrc/a.ts-13-context row\nsrc/b.ts:7:return y\n';
  assert.equal(
    normalizeCommandOutput('ctx_execute', grepInput),
    'src/a.ts:12: const x = 1\nsrc/a.ts-13-context row\nsrc/b.ts:7: return y\n',
  );
  // Mixed arbitrary output keeps grep-looking rows untouched (same guard as bash).
  const mixed = 'Error: boom\nsrc/a.ts:12:const x = 1\nsrc/a.ts-13-context row';
  assert.equal(normalizeCommandOutput('ctx_execute', mixed), mixed);
  assert.equal(normalizeCommandOutput('read', input), input);
});

const stripPiReadNote = (text) =>
  text.replace(
    /\n\n\[(?:(?:Showing lines \d+-\d+ of \d+(?: \([^)]*\))?|\d+ more lines in file)\. Use offset=\d+ to continue\.)\]$/,
    '',
  );

const nativeRead = (source, offset = 1, limit = source.length) => {
  const start = Math.max(0, offset - 1);
  const selected = source.slice(start, start + limit);
  let text = selected.join('\n');
  const consumed = start + selected.length;
  if (limit !== source.length && consumed < source.length) {
    const remaining = source.length - consumed;
    text += `\n\n[${remaining} more lines in file. Use offset=${consumed + 1} to continue.]`;
  }
  return text;
};

const parseHint = (text) => {
  const match = /续读：read\s+(\S+)\s+offset=(\d+)\s+limit=(\d+)。/.exec(text);
  assert.ok(match, `missing continuation hint in: ${text.split('\n')[0]}`);
  return { path: match[1], offset: Number(match[2]), limit: Number(match[3]) };
};

const followBashContinuation = (handler, command, sourceLine) => {
  const match = /^sed -n '(\d+)p' (.+) \| tail -c \+(\d+) \| head -c (\d+)$/.exec(command);
  assert.ok(match, `bad bash continuation: ${command}`);
  const start = Number(match[3]) - 1;
  const request = Number(match[4]);
  const raw = Buffer.from(sourceLine, 'utf8').subarray(start, start + request).toString('utf8') + '\n';
  return handler({
    toolName: 'bash',
    input: { command },
    content: [{ type: 'text', text: raw }],
    isError: false,
  });
};

const followActualBashContinuation = (handler, command) => {
  const raw = execFileSync('bash', ['-c', command], { encoding: 'utf8' });
  return handler({
    toolName: 'bash',
    input: { command },
    content: [{ type: 'text', text: raw }],
    isError: false,
  });
};

const collectContinuedLine = (handler, initialText, expectedLine, lineNo = 1) => {
  const chunks = [];
  let text = initialText;
  for (let guard = 0; guard < 60; guard++) {
    assert.ok(bytes(text) <= 3800, `continued page ${bytes(text)} bytes`);
    assert.doesNotMatch(text, /\uFFFD/);
    const row = text.split('\n').find((line) => line.startsWith(`${lineNo}|`));
    if (row) {
      const body = row.slice(String(lineNo).length + 1);
      chunks.push(body.endsWith('…') ? body.slice(0, -1) : body);
    }
    const command = /续读该行余文：bash: ([^。]+)。/.exec(text)?.[1];
    if (!command) break;
    const next = followActualBashContinuation(handler, command);
    assert.ok(next);
    text = next.content[0].text;
  }
  assert.equal(chunks.join(''), expectedLine);
  return chunks.length;
};

test('paginated read caps to contiguous prefix and follows hints across UTF-8 dense pages', () => {
  const source = Array.from({ length: 166 }, (_, i) =>
    `第${i + 1}行：分页读取回归样本内容 ${'x'.repeat(18)} item${i + 1}`,
  );
  const total = source.reduce((sum, line) => sum + bytes(line) + 1, 0);
  assert.ok(total > 10000 && total < 14000, `fixture bytes ${total}`);
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  const path = 'fixtures/dense-sample.md';
  const pages = [];
  const joined = [];
  let offset = 1;
  let limit = 80;
  for (let guard = 0; guard < 12; guard++) {
    const raw = nativeRead(source, offset, limit);
    const result = handler({
      toolName: 'read',
      content: [{ type: 'text', text: raw }],
      input: { path, offset, limit },
    });
    const text = result?.content?.[0]?.text ?? raw;
    const capped = result !== undefined;
    let rows;
    let next = null;
    if (capped) {
      assert.ok(bytes(text) <= 3800, `capped page ${bytes(text)} bytes`);
      assert.match(text, /^\[lean-tools: read /);
      rows = text.split('\n').flatMap((row) => {
        const match = /^(\d+)\|(.*)$/.exec(row);
        return match ? [{ line: Number(match[1]), text: match[2] }] : [];
      });
      next = parseHint(text);
      assert.equal(next.path, path);
      assert.equal(next.offset, rows[rows.length - 1].line + 1);
    } else {
      rows = stripPiReadNote(text).split('\n').map((line, i) => ({ line: offset + i, text: line }));
    }
    assert.equal(rows[0].line, offset);
    for (let i = 1; i < rows.length; i++) {
      assert.equal(rows[i].line, rows[i - 1].line + 1, 'page rows must be contiguous');
    }
    pages.push({
      offset,
      limit,
      bytes: bytes(text),
      from: rows[0].line,
      to: rows[rows.length - 1].line,
      next,
      capped,
    });
    joined.push(...rows.map((row) => row.text));
    if (!next) break;
    offset = next.offset;
    limit = next.limit;
  }
  assert.ok(pages.length >= 2, JSON.stringify(pages));
  assert.ok(pages.some((page) => page.capped));
  assert.ok(pages.some((page) => !page.capped));
  assert.deepEqual(joined, source);
});

test('paginated read accepts limit-only and offset-only inputs', () => {
  const source = Array.from({ length: 166 }, (_, i) =>
    `第${i + 1}行：分页读取回归样本内容 ${'x'.repeat(18)} item${i + 1}`,
  );
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  const path = 'fixtures/params.md';
  const limitOnly = handler({
    toolName: 'read',
    content: [{ type: 'text', text: nativeRead(source, 1, 80) }],
    input: { path, limit: 80 },
  });
  assert.ok(limitOnly);
  const limitHint = parseHint(limitOnly.content[0].text);
  assert.equal(limitHint.path, path);
  assert.equal(limitHint.offset, 1 + limitOnly.content[0].text.split('\n')
    .filter((row) => /^\d+\|/.test(row)).length);
  assert.equal(limitHint.limit, 80);
  const offsetOnly = handler({
    toolName: 'read',
    content: [{ type: 'text', text: nativeRead(source, 1, source.length) }],
    input: { path, offset: 1 },
  });
  assert.ok(offsetOnly);
  const offsetHint = parseHint(offsetOnly.content[0].text);
  assert.equal(offsetHint.path, path);
  assert.ok(offsetHint.offset > 1);
  assert.equal(offsetHint.limit, 80);
});

test('paginated read fragments an over-budget single line and continues its remainder', () => {
  const huge = `第1行超长内容：${'中'.repeat(2400)} END-OF-HUGE-LINE`;
  const tail = Array.from({ length: 10 }, (_, i) =>
    `普通行 ${i + 2} ${'y'.repeat(40)}`,
  );
  const source = [huge, ...tail];
  assert.ok(bytes(huge) > 3800);
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  const path = 'fixtures/huge-line.txt';
  const raw = nativeRead(source, 1, source.length);
  const result = handler({
    toolName: 'read',
    content: [{ type: 'text', text: raw }],
    input: { path, offset: 1, limit: 80 },
  });
  assert.ok(result);
  let text = result.content[0].text;
  assert.ok(bytes(text) <= 3800, `fragment page ${bytes(text)} bytes`);
  assert.match(text, /第 1 行超出整页预算，仅返回该行片段/);
  assert.match(text, /单行截断/);
  assert.match(text, /^1\|/m);
  assert.match(text, /…$/m);
  assert.doesNotMatch(text, /END-OF-HUGE-LINE/);
  const chunks = [];
  for (let guard = 0; guard < 20; guard++) {
    assert.match(text, /^1\|/m);
    assert.ok(bytes(text) <= 3800, `fragment page ${bytes(text)} bytes`);
    assert.doesNotMatch(text, /\uFFFD/);
    const row = text.split('\n').find((line) => line.startsWith('1|'));
    assert.ok(row);
    const body = row.slice(2);
    chunks.push(body.endsWith('…') ? body.slice(0, -1) : body);
    const command = /续读该行余文：bash: ([^。]+)。/.exec(text)?.[1];
    if (!command) break;
    const next = followBashContinuation(handler, command, huge);
    assert.ok(next);
    text = next.content[0].text;
  }
  assert.equal(chunks.join(''), huge);
  const nextRaw = nativeRead(source, 2, 80);
  const second = handler({
    toolName: 'read',
    content: [{ type: 'text', text: nextRaw }],
    input: { path, offset: 2, limit: 80 },
  });
  assert.equal(second?.content?.[0]?.text ?? nextRaw, tail.join('\n'));
});

test('ordinary read preview marks single-line truncation and follows remainder across UTF-8 chunks', () => {
  const huge = `开头：${'长'.repeat(1800)}${'文'.repeat(900)} END-PREVIEW-LINE`;
  const tail = ['after-1', 'after-2'];
  const source = [huge, ...tail];
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  const path = 'fixtures/preview-huge.txt';
  const result = handler({
    toolName: 'read',
    content: [{ type: 'text', text: source.join('\n') }],
    input: { path },
  });
  assert.ok(result);
  let text = result.content[0].text;
  assert.ok(bytes(text) <= 3800, `preview ${bytes(text)} bytes`);
  assert.match(text, /第 1 行超出整页预算，仅返回该行片段/);
  assert.match(text, /单行截断/);
  assert.match(text, /续读该行余文：bash: sed -n '1p'/);
  assert.doesNotMatch(text, /END-PREVIEW-LINE/);
  assert.match(text, /^2\|after-1$/m);
  assert.match(text, /^3\|after-2$/m);
  const chunks = [];
  for (let guard = 0; guard < 20; guard++) {
    assert.ok(bytes(text) <= 3800, `page ${bytes(text)} bytes`);
    assert.doesNotMatch(text, /\uFFFD/);
    const row = text.split('\n').find((line) => line.startsWith('1|'));
    assert.ok(row);
    const body = row.slice(2);
    chunks.push(body.endsWith('…') ? body.slice(0, -1) : body);
    const command = /续读该行余文：bash: ([^。]+)。/.exec(text)?.[1];
    if (!command) break;
    const next = followBashContinuation(handler, command, huge);
    assert.ok(next);
    text = next.content[0].text;
  }
  assert.equal(chunks.join(''), huge);
});

test('read continuation resolves file URLs and tilde paths with spaces', () => {
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  const dir = mkdtempSync(join(tmpdir(), 'pi-resident-path-'));
  const homeDir = mkdtempSync(join(homedir(), '.pi-resident-tilde-'));
  try {
    const huge = `开头：${'中'.repeat(1400)} END-SPACE-FILE`;
    const file = join(dir, 'huge file name.txt');
    writeFileSync(file, huge);
    const url = pathToFileURL(file).href;
    const preview = handler({
      toolName: 'read',
      content: [{ type: 'text', text: huge }],
      input: { path: url },
    });
    assert.ok(preview);
    const previewText = preview.content[0].text;
    assert.match(previewText, /续读该行余文：bash: sed -n '1p'/);
    assert.doesNotMatch(previewText, /file:\/\//);
    assert.match(previewText, /'[^']*huge file name\.txt'/);
    assert.ok(collectContinuedLine(handler, previewText, huge) > 1);

    const nativeLine = `原生：${'密'.repeat(20000)} END-NATIVE-SPACE`;
    const nativeFile = join(dir, 'native huge file.txt');
    writeFileSync(nativeFile, nativeLine);
    const nativeUrl = pathToFileURL(nativeFile).href;
    const notice = `[Line 1 is 60.0KB, exceeds 50.0KB limit. Use bash: sed -n '1p' ${nativeUrl} | head -c 51200]`;
    const nativeFirst = handler({
      toolName: 'read',
      content: [{ type: 'text', text: notice }],
      input: { path: nativeUrl },
    });
    assert.ok(nativeFirst);
    const nativeText = nativeFirst.content[0].text;
    assert.match(nativeText, /续读该行余文：bash: sed -n '1p'/);
    assert.doesNotMatch(nativeText, /file:\/\//);
    assert.match(nativeText, /'[^']*native huge file\.txt'/);
    assert.ok(collectContinuedLine(handler, nativeText, nativeLine) > 1);

    const tildeLine = `波浪号：${'文'.repeat(1400)} END-TILDE`;
    const tildeFile = join(homeDir, 'tilde huge file.txt');
    writeFileSync(tildeFile, tildeLine);
    const tildePath = tildeFile.replace(homedir(), '~');
    const tildePreview = handler({
      toolName: 'read',
      content: [{ type: 'text', text: tildeLine }],
      input: { path: tildePath },
    });
    assert.ok(tildePreview);
    const tildeText = tildePreview.content[0].text;
    assert.doesNotMatch(tildeText, /~\//);
    assert.match(tildeText, /'[^']*tilde huge file\.txt'/);
    assert.ok(collectContinuedLine(handler, tildeText, tildeLine) > 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('native read limit notice turns into a budgeted single-line continuation', () => {
  const huge = `第1行原生超限：${'密'.repeat(20000)} END-NATIVE-LINE`;
  assert.ok(bytes(huge) > 50 * 1024);
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  const path = 'fixtures/native-huge.txt';
  const notice = `[Line 1 is 60.0KB, exceeds 50.0KB limit. Use bash: sed -n '1p' ${path} | head -c 51200]`;
  const first = handler({
    toolName: 'read',
    content: [{ type: 'text', text: notice }],
    input: { path },
  });
  assert.ok(first);
  let text = first.content[0].text;
  assert.ok(bytes(text) <= 3800, `native notice ${bytes(text)} bytes`);
  assert.match(text, /单行截断/);
  assert.match(text, /bash: sed -n '1p'/);
  const chunks = [];
  for (let guard = 0; guard < 30; guard++) {
    assert.ok(bytes(text) <= 3800, `native chunk ${bytes(text)} bytes`);
    assert.doesNotMatch(text, /\uFFFD/);
    const row = text.split('\n').find((line) => line.startsWith('1|'));
    if (row) {
      const body = row.slice(2);
      chunks.push(body.endsWith('…') ? body.slice(0, -1) : body);
    }
    const command = /续读该行余文：bash: ([^。]+)。/.exec(text)?.[1];
    if (!command) break;
    const next = followBashContinuation(handler, command, huge);
    assert.ok(next);
    text = next.content[0].text;
  }
  assert.equal(chunks.join(''), huge);
});

test('tool_result seam normalizes bash/grep/ctx_execute and leaves read unchanged', () => {
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  assert.ok(handler);
  const bash = handler({
    toolName: 'bash',
    content: [{ type: 'text', text: '\x1b[32mok\x1b[0m\r\nok\nok' }],
  });
  assert.equal(bash.content[0].text, 'ok (3x)');
  const grep = handler({
    toolName: 'grep',
    content: [{ type: 'text', text: 'src/a.ts:1:foo\nsrc/a.ts:2:bar' }],
  });
  assert.equal(grep.content[0].text, 'src/a.ts:1: foo\nsrc/a.ts:2: bar');
  const raw = '\x1b[31mkeep\x1b[0m\nsame\nsame\n10%\r100%';
  // read: byte-exact, same input never normalized, only existing cap applies.
  const readSmall = handler({
    toolName: 'read',
    content: [{ type: 'text', text: raw }],
    input: { offset: 1 },
  });
  assert.equal(readSmall, undefined);
  const readWideRaw = raw + '\n' + lines(300);
  const readWide = handler({
    toolName: 'read',
    content: [{ type: 'text', text: readWideRaw }],
  });
  assert.equal(readWide.content[0].text, capWideResult('read', readWideRaw, 1, false));
  assert.equal(
    handler({ toolName: 'ctx_execute', content: [{ type: 'text', text: raw }] }).content[0].text,
    'keep\nsame (2x)\n100%',
  );
  // Multi-block ctx_execute results stay untouched.
  const multi = handler({
    toolName: 'ctx_execute',
    content: [{ type: 'text', text: raw }, { type: 'text', text: 'second' }],
  });
  assert.equal(multi, undefined);
});

test('normalized wide ctx_execute is delivered untruncated without cap header', () => {
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  const raw = '\x1b[32mstart\x1b[0m\n' + lines(300) + '\nsrc/a.ts:1:foo\nsrc/a.ts-2-context\nsrc/b.ts:3:bar\nrepeat\nrepeat';
  const normalized = normalizeCommandOutput('ctx_execute', raw);
  assert.notEqual(normalized, raw);
  assert.ok(bytes(normalized) > 5000);
  const wide = handler({ toolName: 'ctx_execute', content: [{ type: 'text', text: raw }] });
  assert.equal(wide.content[0].text, normalized);
  assert.doesNotMatch(wide.content[0].text, /\[lean-tools:/);
});

test('wide multi-file grep rotates matches across files before dropping', () => {
  const input = Array.from({ length: 4 }, (_, file) =>
    Array.from({ length: 40 }, (_, row) => `src/f${file}.ts:${row + 1}: ${'x'.repeat(60)}`).join('\n')
  ).join('\n');
  assert.ok(bytes(input) > 4096);
  const out = capWideResult('grep', input);
  assert.ok(out !== null);
  assert.ok(bytes(out) <= 3800, `capped to ${bytes(out)} bytes`);
  assert.match(out, /^\[lean-tools: grep 结果 /);
  assert.match(out, /省略 \d+ 个文件/);
  assert.match(out, /省略 \d+ 行/);
  const rows = out.split('\n').filter((line) => /^src\/f\d\.ts:\d+: /.test(line));
  assert.ok(rows.length > 0);
  assert.deepEqual(
    rows.slice(0, 4).map((line) => line.split(':')[0]),
    ['src/f0.ts', 'src/f1.ts', 'src/f2.ts', 'src/f3.ts'],
  );
  assert.match(rows[4] ?? '', /^src\/f0\.ts:2: /);
  assert.match(out, new RegExp(`省略 ${160 - rows.length} 行`));
});

test('wide single-file grep results share the same budget and keep diagnostics', () => {
  const single = Array.from({ length: 200 }, (_, row) => `src/a.ts:${row + 1}: ${'x'.repeat(60)}`).join('\n') +
    '\nrg: src/secret.ts: Permission denied\n[200 matches limit reached. Use limit=400 for more]';
  assert.ok(bytes(single) > 4096);
  const out = capWideResult('grep', single);
  assert.ok(out !== null);
  assert.ok(bytes(out) <= 3800, `capped to ${bytes(out)} bytes`);
  assert.match(out, /^\[lean-tools: grep 结果 /);
  assert.match(out, /^src\/a\.ts:1: /m);
  assert.match(out, /省略 \d+ 行/);
  assert.match(out, /rg: src\/secret\.ts: Permission denied/);
  assert.match(out, /\[200 matches limit reached\. Use limit=400 for more\]/);
  assert.equal(capWideResult('grep', 'src/a.ts:1: small'), null);
});

test('untruncated multi-file grep results pass through', () => {
  const small = 'src/a.ts:1: alpha\nsrc/b.ts:2: beta';
  assert.equal(capWideResult('grep', small), null);
});

test('falsey truncation details do not rotate small multi-file results', () => {
  const input = 'src/a.ts:1: one\nsrc/a.ts:2: two\nsrc/b.ts:1: three\nsrc/b.ts:2: four';
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  for (const details of [
    false,
    null,
    { matchLimitReached: 0 },
    { matchLimitReached: false },
    { truncation: null },
    { truncation: { truncated: false } },
    { linesTruncated: false },
  ]) {
    assert.equal(
      handler({ toolName: 'grep', content: [{ type: 'text', text: input }], details }),
      undefined,
      JSON.stringify(details),
    );
  }
});

test('truncation triggers rotate small multi-file grep results without dropping rows', () => {
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  const limited = handler({
    toolName: 'grep',
    content: [{ type: 'text', text: 'src/a.ts:1: one\nsrc/a.ts:2: two\nsrc/b.ts:1: three\nsrc/b.ts:2: four' }],
    details: { matchLimitReached: 2 },
  });
  assert.ok(limited?.content?.[0]?.text);
  assert.deepEqual(limited.content[0].text.split('\n'), [
    'src/a.ts:1: one',
    'src/b.ts:1: three',
    'src/a.ts:2: two',
    'src/b.ts:2: four',
  ]);
});

test('grep rotation stays under budget for CJK and handles empty/unparsed input', () => {
  const cjk = Array.from({ length: 3 }, (_, file) =>
    Array.from({ length: 60 }, (_, row) => `文档/文件${file}.md:${row + 1}: 第${row}行中文内容测试`).join('\n')
  ).join('\n');
  const out = capWideResult('grep', cjk);
  assert.ok(out !== null);
  assert.ok(bytes(out) <= 3800, `capped to ${bytes(out)} bytes`);
  assert.doesNotMatch(out, /\uFFFD/);
  assert.equal(capWideResult('grep', ''), null);
  assert.equal(capWideResult('grep', 'No matches found'), null);
  assert.equal(capWideResult('grep', 'arbitrary\nwithout\npath rows'), null);
});

test('explicit -A/-B/-C context rows survive normalization and count toward grep budget', () => {
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; }, registerTool: () => {} });
  for (const flag of ['-A 1', '-B 1', '-C 1']) {
    const input = `src/a.ts:10:needle one\nsrc/a.ts-11- after row\nsrc/b.ts:4:needle two\nsrc/b.ts-3- before row`;
    const result = handler({
      toolName: 'bash',
      input: { command: `grep ${flag} needle src/a.ts src/b.ts` },
      content: [{ type: 'text', text: input }],
    });
    assert.ok(result, flag);
    assert.match(result.content[0].text, /^src\/a\.ts:10: needle one$/m, flag);
    assert.match(result.content[0].text, /^src\/a\.ts-11- after row$/m, flag);
    assert.match(result.content[0].text, /^src\/b\.ts-3- before row$/m, flag);
  }
  const largeSingle = Array.from({ length: 120 }, (_, i) =>
    `src/a.ts:${i * 3 + 2}: match ${i} ${'x'.repeat(40)}\n` +
    `src/a.ts-${i * 3 + 1}- before ${i}\n` +
    `src/a.ts-${i * 3 + 3}- after ${i}`,
  ).join('\n');
  assert.ok(bytes(largeSingle) > 4096);
  const singleOut = capWideResult('grep', largeSingle);
  assert.ok(singleOut !== null);
  assert.ok(bytes(singleOut) <= 3800, `single context grep ${bytes(singleOut)} bytes`);
  assert.match(singleOut, /^src\/a\.ts-1- before 0$/m);
  assert.match(singleOut, /^src\/a\.ts:2: match 0 /m);
  assert.match(singleOut, /^src\/a\.ts-3- after 0$/m);
  assert.match(singleOut, /省略 \d+ 行/);
  const largeMulti = Array.from({ length: 3 }, (_, file) =>
    Array.from({ length: 40 }, (_, i) =>
      `src/f${file}.ts:${i * 3 + 2}: match f${file}-${i}\n` +
      `src/f${file}.ts-${i * 3 + 1}- before f${file}-${i}\n` +
      `src/f${file}.ts-${i * 3 + 3}- after f${file}-${i}`,
    ).join('\n'),
  ).join('\n');
  const multiOut = capWideResult('grep', largeMulti);
  assert.ok(multiOut !== null);
  assert.ok(bytes(multiOut) <= 3800, `multi context grep ${bytes(multiOut)} bytes`);
  assert.match(multiOut, /^src\/f0\.ts-1- before f0-0$/m);
  assert.match(multiOut, /^src\/f0\.ts:2: match f0-0$/m);
  assert.match(multiOut, /^src\/f0\.ts-3- after f0-0$/m);
  assert.match(multiOut, /^src\/f2\.ts-1- before f2-0$/m);
});

test('load_tools defers optional tools until the model loads them', async () => {
  let loader;
  let active = ['read', 'bash', 'ctx_execute', 'ctx_search'];
  leanTools({
    on: () => {},
    registerTool: (tool) => { if (tool.name === 'load_tools') loader = tool; },
    getActiveTools: () => active,
    setActiveTools: (tools) => { active = tools; },
    getAllTools: () => ['read', 'bash', 'ctx_execute', 'ctx_search', 'ctx_stats', 'ctx_resume', 'ctx_batch_execute', 'mcp', 'web_access', 'grep']
      .map((name) => ({ name })),
  });
  assert.ok(loader, 'loader registered');
  const empty = await loader.execute('id', { query: '' });
  assert.match(empty.content[0].text, /No deferred tool matches/);
  assert.ok(!active.includes('ctx_stats'), 'empty query loads nothing');
  const res = await loader.execute('id', { query: 'ctx_stats' });
  assert.ok(active.includes('ctx_stats'));
  assert.ok(!active.includes('ctx_resume'), 'unmatched stay deferred');
  assert.ok(!active.includes('web_access'), 'web_access deferred until loaded');
  const again = await loader.execute('id', { query: 'ctx' });
  assert.match(again.content[0].text, /ctx_resume/);
  assert.ok(active.includes('ctx_batch_execute'));
});

test('load_tools only loads tools that are actually available', async () => {
  let loader;
  let active = ['read', 'bash'];
  leanTools({
    on: () => {},
    registerTool: (tool) => { if (tool.name === 'load_tools') loader = tool; },
    getActiveTools: () => active,
    setActiveTools: (tools) => { active = tools; },
    getAllTools: () => ['read', 'bash', 'ctx_stats'].map((name) => ({ name })),
  });
  const absent = await loader.execute('id', { query: 'ctx_resume' });
  assert.deepEqual(active, ['read', 'bash']);
  const res = await loader.execute('id', { query: 'ctx' });
  assert.deepEqual(active, ['read', 'bash', 'ctx_stats']);
});
