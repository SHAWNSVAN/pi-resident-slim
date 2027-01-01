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
  const emit = (event, payload = {}, ctx = {}) => handlers.get(event)?.(payload, ctx);
  return { loader, handlers, emit, getActive: () => active, setCalls };
}

function beforeAgentStartContext(branch = []) {
  return {
    cwd: '/tmp',
    model: undefined,
    sessionManager: { getBranch: () => branch },
  };
}

const beforeAgentStartEvent = {
  systemPromptOptions: {
    systemPrompt: '',
    sections: {},
    skills: [],
    selectedTools: ['read', 'bash'],
  },
};

test('loaded deferred tools stay active across 20 turns, agent_settled, and compaction', async () => {
  const h = harness();
  const loaded = await h.loader.execute('id', { query: 'ctx_stats' });
  assert.match(loaded.content[0].text, /Loaded: ctx_stats/);
  assert.ok(h.getActive().includes('ctx_stats'));
  assert.equal(h.setCalls.length, 1);

  for (let turn = 0; turn <= 25; turn += 1) {
    h.emit('turn_start', { turnIndex: turn });
  }
  h.emit('tool_result', { toolName: 'ctx_stats', content: [] });
  h.emit('agent_settled');
  h.emit('session_compact');
  assert.deepEqual(h.getActive(), ['read', 'bash', 'load_tools', 'ctx_stats']);
  assert.equal(h.setCalls.length, 1);

  const reloaded = await h.loader.execute('id', { query: 'ctx_stats' });
  assert.match(reloaded.content[0].text, /Loaded: ctx_stats/);
  assert.equal(h.setCalls.length, 1, 'already active tool does not rewrite the active set');
});

test('new sessions trim optional defaults; resume/fork keep transcript-declared tools only', () => {
  const fresh = harness(['read', 'bash', 'load_tools', 'ctx_stats', 'mcp']);
  fresh.emit('before_agent_start', beforeAgentStartEvent, beforeAgentStartContext());
  assert.deepEqual(fresh.getActive(), ['read', 'bash', 'load_tools']);
  assert.equal(fresh.setCalls.length, 1);

  const resumed = harness(['read', 'bash', 'load_tools', 'ctx_stats', 'mcp']);
  resumed.emit('before_agent_start', beforeAgentStartEvent, beforeAgentStartContext([
    { type: 'message', message: { role: 'system', toolsAdded: [{ name: 'load_tools' }] } },
    { type: 'message', message: { role: 'system', toolsAdded: [{ name: 'ctx_stats' }] } },
  ]));
  assert.deepEqual(resumed.getActive(), ['read', 'bash', 'load_tools', 'ctx_stats']);

  const removed = harness(['read', 'bash', 'load_tools', 'ctx_stats']);
  removed.emit('before_agent_start', beforeAgentStartEvent, beforeAgentStartContext([
    { type: 'message', message: { role: 'system', toolsAdded: [{ name: 'ctx_stats' }] } },
    { type: 'message', message: { role: 'system', toolsRemoved: [{ name: 'ctx_stats' }] } },
  ]));
  assert.deepEqual(removed.getActive(), ['read', 'bash', 'load_tools']);
});
