import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const leanToolsPath = resolve(here, '../extensions/lean-tools.ts');

async function loadLeanTools() {
  try {
    return await import(pathToFileURL(leanToolsPath));
  } catch {
    const root = process.env.PI_CODING_AGENT_DIR || join(execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], { encoding: 'utf8' },
    ).trim(), '@earendil-works/pi-coding-agent');
    const { createJiti } = await import(pathToFileURL(join(root, 'node_modules/jiti/lib/jiti.mjs')));
    return createJiti(import.meta.url, { moduleCache: false }).import(leanToolsPath);
  }
}

const { default: leanTools } = await loadLeanTools();

function harness(initialActive = ['read', 'bash', 'load_tools']) {
  const handlers = new Map();
  let loader;
  let active = [...initialActive];
  const setCalls = [];
  leanTools({
    on: (event, handler) => { handlers.set(event, handler); },
    registerTool: (tool) => { if (tool.name === 'load_tools') loader = tool; },
    getActiveTools: () => active,
    setActiveTools: (tools) => { setCalls.push([...tools]); active = [...tools]; },
    getAllTools: () => [
      'read', 'bash', 'load_tools', 'ctx_stats', 'ctx_resume',
      'ctx_batch_execute', 'mcp', 'web_access', 'grep',
    ].map((name) => ({ name })),
  });
  const emit = (event, payload = {}) => {
    const handler = handlers.get(event);
    assert.ok(handler, `missing ${event} handler`);
    return handler(payload);
  };
  return { loader, handlers, emit, getActive: () => active, setCalls };
}

test('loaded deferred tool stays until 20 idle turns and is evicted in one batch', async () => {
  const h = harness();
  h.emit('turn_start', { turnIndex: 0 });
  const loaded = await h.loader.execute('id', { query: 'ctx_stats' });
  assert.match(loaded.content[0].text, /Loaded: ctx_stats/);
  assert.ok(h.getActive().includes('ctx_stats'));

  h.emit('turn_start', { turnIndex: 19 });
  h.emit('tool_result', { toolName: 'ctx_stats', content: [] });
  h.emit('turn_start', { turnIndex: 20 });
  h.emit('agent_settled');
  assert.ok(h.getActive().includes('ctx_stats'), 'still fresh after last use');

  h.emit('turn_start', { turnIndex: 38 });
  h.emit('agent_settled');
  assert.ok(h.getActive().includes('ctx_stats'), '19 turns after last use is not enough');

  h.emit('turn_start', { turnIndex: 39 });
  h.emit('agent_settled');
  assert.ok(!h.getActive().includes('ctx_stats'), '20 idle turns evicts');
  assert.ok(h.getActive().includes('read'));

  await h.loader.execute('id', { query: 'ctx_stats' });
  assert.ok(h.getActive().includes('ctx_stats'), 'can reload after eviction');
});

test('unused loaded tool expires after 20 turns; compaction evicts immediately', async () => {
  const h = harness();
  h.emit('turn_start', { turnIndex: 5 });
  await h.loader.execute('id', { query: 'ctx_resume' });
  h.emit('turn_start', { turnIndex: 24 });
  h.emit('agent_settled');
  assert.ok(h.getActive().includes('ctx_resume'));
  h.emit('turn_start', { turnIndex: 25 });
  h.emit('agent_settled');
  assert.ok(!h.getActive().includes('ctx_resume'), 'unused after 20 turns evicted');

  await h.loader.execute('id', { query: 'mcp' });
  assert.ok(h.getActive().includes('mcp'));
  h.emit('session_compact');
  assert.ok(!h.getActive().includes('mcp'), 'compaction clears loaded tools immediately');
  assert.ok(h.getActive().includes('read'));
});

test('bulk load and eviction use a single active-tool update', async () => {
  const h = harness();
  h.emit('turn_start', { turnIndex: 0 });
  await h.loader.execute('id', { query: 'ctx' });
  assert.equal(h.setCalls.length, 1, 'bulk load updates active tools once');
  assert.ok(h.getActive().includes('ctx_stats'));
  assert.ok(h.getActive().includes('ctx_resume'));
  assert.ok(h.getActive().includes('ctx_batch_execute'));
  const before = h.getActive().length;
  h.emit('session_compact');
  assert.equal(h.setCalls.length, 2, 'compaction evicts in one update');
  assert.ok(h.getActive().length < before);
  assert.ok(h.getActive().includes('read') && h.getActive().includes('bash'));
});
