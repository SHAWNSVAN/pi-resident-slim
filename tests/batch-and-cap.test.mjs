import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  assert.match(BATCH_GUIDANCE, /只读 bash/);
  assert.match(BATCH_GUIDANCE, /codegraph_explore/);
  assert.match(BATCH_GUIDANCE, /edit/);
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
  const dir = mkdtempSync(join(tmpdir(), 'lean-passthrough-ctx-'));
  const old = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    const text = lines(300);
    assert.ok(bytes(text) > 5000);
    assert.equal(normalizeCommandOutput('ctx_execute', text), text);
    assert.equal(capWideResult('ctx_execute', text), null);
    assert.equal(capWideResult('ctx_execute', text, 1, true), null);
    let handler;
    leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; } });
    assert.ok(handler);
    const result = handler({ toolName: 'ctx_execute', content: [{ type: 'text', text }] });
    assert.equal(result, undefined);
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capped read does not write temp files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lean-no-temp-'));
  const old = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    const readOut = capWideResult('read', lines(300), 101);
    assert.ok(readOut !== null && bytes(readOut) <= 3800);
    assert.match(readOut, /续读中间部分：read offset=\d+ limit=80。/);
    assert.doesNotMatch(readOut, /完整输出已存|pi-ctx-/);
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('single huge line and CJK text stay under byte cap', () => {
  const huge = capWideResult('read', 'x'.repeat(20000));
  assert.ok(huge !== null && bytes(huge) <= 3800);
  const cjk = capWideResult('read', Array.from({ length: 200 }, (_, i) => `第${i + 1}行中文内容测试`).join('\n'));
  assert.ok(cjk !== null && bytes(cjk) <= 3800, `cjk capped to ${bytes(cjk ?? '')} bytes`);
});

const numberedLines = (out) =>
  out.split('\n').filter((l) => /^\d+\|/.test(l)).map((l) => parseInt(l, 10));

test('success geometry unchanged (pinned baseline)', () => {
  // Baseline at 07e21e2 for lines(300): read head 41 / tail 24.
  const read = numberedLines(capWideResult('read', lines(300)));
  assert.equal(read.filter((n) => n < 150).length, 41);
  assert.equal(read.filter((n) => n >= 150).length, 24);
});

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
    'src/a.ts:12: const x = 1\nsrc/b.ts:7: return y\n',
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
    'src/a.ts:12: const x = 1\nsrc/b.ts:7: return y\n',
  );
  // Mixed arbitrary output keeps grep-looking rows untouched (same guard as bash).
  const mixed = 'Error: boom\nsrc/a.ts:12:const x = 1\nsrc/a.ts-13-context row';
  assert.equal(normalizeCommandOutput('ctx_execute', mixed), mixed);
  assert.equal(normalizeCommandOutput('read', input), input);
});

test('tool_result seam normalizes bash/grep/ctx_execute and leaves read unchanged', () => {
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; } });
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
    input: { offset: 1 },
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
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; } });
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

test('wide single-file grep/ffgrep results do not rotate or cap', () => {
  const single = Array.from({ length: 200 }, (_, row) => `src/a.ts:${row + 1}: ${'x'.repeat(60)}`).join('\n');
  assert.ok(bytes(single) > 4096);
  assert.equal(capWideResult('grep', single), null);
  assert.equal(capWideResult('ffgrep', single), null);
});

test('untruncated multi-file grep/ffgrep results pass through', () => {
  const small = 'src/a.ts:1: alpha\nsrc/b.ts:2: beta';
  assert.equal(capWideResult('grep', small), null);
  assert.equal(capWideResult('ffgrep', small), null);
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; } });
  assert.equal(handler({ toolName: 'ffgrep', content: [{ type: 'text', text: small }] }), undefined);
});

test('falsey truncation details do not rotate small multi-file results', () => {
  const input = 'src/a.ts:1: one\nsrc/a.ts:2: two\nsrc/b.ts:1: three\nsrc/b.ts:2: four';
  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; } });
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

test('ffgrep grouped output rotates when wide and formats canonical rows', () => {
  const grouped = Array.from({ length: 3 }, (_, file) =>
    `src/g${file}.gd\n` + Array.from({ length: 40 }, (_, row) => ` ${row + 1}: ${'y'.repeat(60)}`).join('\n')
  ).join('\n\n') + '\n[Continue with cursor="abc"]';
  assert.ok(bytes(grouped) > 4096);
  const out = capWideResult('ffgrep', grouped);
  assert.ok(out !== null);
  assert.ok(bytes(out) <= 3800, `capped to ${bytes(out)} bytes`);
  assert.match(out, /^\[lean-tools: ffgrep 结果 /);
  assert.match(out, /省略 \d+ 个文件/);
  const rows = out.split('\n').filter((line) => /^src\/g\d\.gd:\d+: y/.test(line));
  assert.deepEqual(
    rows.slice(0, 3).map((line) => line.split(':')[0]),
    ['src/g0.gd', 'src/g1.gd', 'src/g2.gd'],
  );
  assert.match(rows[3] ?? '', /^src\/g0\.gd:2: y/);
});

test('truncation triggers rotate small multi-file results without dropping rows', () => {
  const cursor = 'src/a.gd\n 1: alpha\n 2: beta\nsrc/b.gd\n 1: gamma\n 2: delta\n[Continue with cursor="next"]';
  const rotated = capWideResult('ffgrep', cursor);
  assert.ok(rotated !== null);
  const lines = rotated.split('\n');
  assert.deepEqual(lines.slice(0, 4), [
    'src/a.gd:1: alpha',
    'src/b.gd:1: gamma',
    'src/a.gd:2: beta',
    'src/b.gd:2: delta',
  ]);
  assert.match(rotated, /Continue with cursor="next"/);

  let handler;
  leanTools({ on: (name, fn) => { if (name === 'tool_result') handler = fn; } });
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

test('unchanged grep output with extras stays under cap', () => {
  const filePaths = ['src/alpha.ts', 'src/beta.ts'];
  const rounds = 11;
  const rowsFor = (fill) => {
    const rows = [];
    for (let round = 0; round < rounds; round++) {
      for (const path of filePaths) rows.push(`${path}:${round + 1}: ${'x'.repeat(fill)}`);
    }
    return rows;
  };
  let fill = 1;
  while (bytes(rowsFor(fill + 1).join('\n')) <= 3800) fill++;
  const baseMarker = '[Continue with cursor="next"]';
  const marker = `[Continue with cursor="next${'c'.repeat(60 - bytes(baseMarker))}"]`;
  const allRowsText = rowsFor(fill).join('\n');
  const unchanged = `${allRowsText}\n${marker}`;
  assert.ok(bytes(allRowsText) <= 3800, `rows ${bytes(allRowsText)} bytes`);
  assert.ok(bytes(unchanged) > 3800, `unchanged ${bytes(unchanged)} bytes`);
  const grouped = filePaths.map((path) =>
    `${path}\n` + Array.from({ length: rounds }, (_, i) => ` ${i + 1}: ${'x'.repeat(fill)}`).join('\n')
  ).join('\n') + `\n${marker}`;
  assert.ok(bytes(grouped) <= 4096, `input ${bytes(grouped)} bytes`);
  const out = capWideResult('ffgrep', grouped);
  assert.ok(out !== null);
  assert.ok(bytes(out) <= 3800, `capped to ${bytes(out)} bytes`);
  assert.match(out, /^\[lean-tools: ffgrep 结果 /);
  assert.notEqual(out, unchanged);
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
  assert.equal(capWideResult('ffgrep', ''), null);
  assert.equal(capWideResult('grep', 'No matches found'), null);
  assert.equal(capWideResult('grep', 'arbitrary\nwithout\npath rows'), null);
  assert.equal(capWideResult('ffgrep', 'only header\n 1: no second file'), null);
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
  assert.match(res.content[0].text, /Loaded: ctx_stats/);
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
  assert.match(absent.content[0].text, /No deferred tool matches/);
  assert.deepEqual(active, ['read', 'bash']);
  const res = await loader.execute('id', { query: 'ctx' });
  assert.match(res.content[0].text, /Loaded: ctx_stats/);
  assert.deepEqual(active, ['read', 'bash', 'ctx_stats']);
});
