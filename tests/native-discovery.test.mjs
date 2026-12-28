import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const leanTools = resolve(here, '../extensions/lean-tools.ts');
const curfew = join(homedir(), '.pi/agent/extensions/tool-curfew.ts');
const contextModeExt = join(homedir(), '.pi/agent/npm/node_modules/context-mode/pi/index.js');

function findPi() {
  if (process.env.PI_BIN) return process.env.PI_BIN;
  try {
    return execFileSync(process.platform === 'win32' ? 'where' : 'which', ['pi'], { encoding: 'utf8' }).trim().split('\n')[0];
  } catch {
    return null;
  }
}
const piBin = findPi();

const CANDIDATES = ['grep', 'find', 'ls'];
const FIXTURE_EXTENSION = `import { appendFileSync } from 'node:fs';
export default function (pi) {
  for (const name of ['ctx_stats', 'ctx_batch', 'ctx_execute']) {
    pi.registerTool({
      name, label: name, description: name + ' fixture tool',
      parameters: { type: 'object', properties: {} },
      async execute() {
        appendFileSync(process.env.NS_FIXTURE_LOG, name + '\\n');
        return { content: [{ type: 'text', text: name + ' ok' }], details: {} };
      },
    });
  }
}
`;

const stopChunk = res => {
  res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'offline',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
  res.end('data: [DONE]\n\n');
};
const textResponse = (res, text) => {
  res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'offline',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  stopChunk(res);
};
const toolResponse = (res, calls) => {
  res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'offline',
    choices: [{ index: 0, delta: { role: 'assistant', tool_calls: calls.map((call, index) => ({
      index, id: call.id ?? `call_${index}`, type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
    })) }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'offline',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
  res.end('data: [DONE]\n\n');
};

const toolNames = request => (request.tools ?? []).map(tool => tool.function?.name ?? tool.name);
const toolDef = (request, name) => (request.tools ?? []).find(tool => (tool.function?.name ?? tool.name) === name)?.function ??
  (request.tools ?? []).find(tool => (tool.function?.name ?? tool.name) === name);
const messagesText = request => JSON.stringify(request.messages ?? []);

async function harness(t, respond, { contextMode = false } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const request = JSON.parse(body);
      requests.push(request);
      respond(request, requests.length - 1, res);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const agentDir = mkdtempSync(join(tmpdir(), 'ns-agent-'));
  const cwd = mkdtempSync(join(tmpdir(), 'ns-cwd-'));
  const fixtureExt = join(agentDir, 'fixture.ts');
  const log = join(agentDir, 'fixture.log');
  writeFileSync(fixtureExt, FIXTURE_EXTENSION);
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fake: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'offline',
    models: [{ id: 'offline', name: 'offline', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 1024 }],
  } } }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    defaultTools: ['+tool_search'], compaction: { enabled: false }, retry: { enabled: false },
  }));
  const baseEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, NS_FIXTURE_LOG: log, PI_CURFEW_DEBUG: '1',
    ...(contextMode ? { CONTEXT_MODE_DATA_DIR: join(agentDir, 'context-mode') } : {}) };
  mkdirSync(join(cwd, 'sub'), { recursive: true });
  writeFileSync(join(cwd, 'sample.txt'), 'alpha\nneedle beta\ngamma\n');
  const children = [];

  const start = async (extraArgs = []) => {
    const args = ['--mode', 'rpc', '--no-extensions', '--no-skills', '--no-prompt-templates',
      '--no-context-files', '--no-themes', '-e', 'builtin:tool-search', '-e', leanTools,
      ...(existsSync(curfew) ? ['-e', curfew] : []),
      ...(contextMode ? ['-e', contextModeExt] : ['-e', fixtureExt]),
      '--provider', 'fake', '--model', 'offline', ...extraArgs];
    const child = spawn(piBin, args, { cwd, env: baseEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    const waiters = [];
    createInterface({ input: child.stdout }).on('line', line => {
      let record; try { record = JSON.parse(line); } catch { return; }
      for (const w of [...waiters]) if (w.match(record)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(record); }
    });
    const waitFor = (match, timeout = 30000) => new Promise((resolve, reject) => {
      waiters.push({ match, resolve });
      setTimeout(() => reject(new Error(`host timed out; stderr:\n${stderr}`)), timeout).unref();
    });
    let id = 0;
    const command = async (record) => {
      const current = `c${++id}`;
      const response = waitFor(r => r.type === 'response' && r.id === current);
      child.stdin.write(JSON.stringify({ ...record, id: current }) + '\n');
      const result = await response;
      assert.notEqual(result.success, false, `command failed: ${JSON.stringify(result)}`);
      return result;
    };
    const prompt = async (message) => {
      const settled = waitFor(r => r.type === 'agent_settled');
      const result = await command({ type: 'prompt', message });
      if (result.data?.disposition === 'handled') return { handled: true };
      await settled;
      return result;
    };
    const state = async () => (await command({ type: 'get_state' })).data;
    const messages = async () => (await command({ type: 'get_messages' })).data.messages;
    const close = async () => {
      child.kill();
      await new Promise(resolve => child.once('exit', resolve));
    };
    return { child, command, prompt, state, messages, waitFor, close, stderr: () => stderr };
  };

  t.after(async () => {
    for (const child of children) if (child.exitCode === null) child.kill();
    server.close();
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  return { requests, start, cwd, agentDir, log, fixtureLog: () => existsSync(log) ? readFileSync(log, 'utf8') : '' };
}

test('native discovery: cold start, tool_search, direct call, next turn, resume and branch', { skip: !piBin && 'pi binary not found' }, async (t) => {
  let phase = 'cold';
  const h = await harness(t, (request, _i, res) => {
    const tools = toolNames(request);
    if (phase === 'cold') {
      phase = 'search';
      toolResponse(res, [{ id: 'ts1', name: 'tool_search', arguments: { query: 'grep' } }]);
      return;
    }
    if (phase === 'search') {
      phase = 'direct';
      toolResponse(res, [{ id: 'g1', name: 'grep', arguments: { pattern: 'needle', path: h.cwd } }]);
      return;
    }
    if (phase === 'direct') {
      phase = 'next-turn';
      textResponse(res, 'found');
      return;
    }
    textResponse(res, `turn2:${tools.filter(n => CANDIDATES.includes(n)).join(',')}`);
  });

  const pi = await h.start();
  const state = await pi.state();
  await pi.prompt('find needle');
  assert.equal(h.requests.length, 3, 'search -> direct call -> final turn');
  const first = h.requests[0];
  for (const name of CANDIDATES) assert.ok(!toolNames(first).includes(name), `cold start must not declare ${name}`);
  assert.ok(toolNames(first).includes('tool_search'), 'native tool_search is declared');
  assert.ok(toolNames(first).includes('read') && toolNames(first).includes('bash'));
  assert.ok(!toolNames(first).includes('ctx_stats'), 'ctx_stats still trimmed from first turn');
  assert.ok(!toolNames(first).includes('ctx_batch'), 'optional fixture tool still trimmed from first turn');
  assert.ok(toolNames(first).includes('ctx_execute'), 'non-optional fixture tool survives');

  const second = h.requests[1];
  assert.ok(toolNames(second).includes('grep'), 'grep declared after tool_search');
  assert.ok(!toolNames(second).includes('find') && !toolNames(second).includes('ls'), `only matched tool activated: ${toolNames(second).join(',')}`);
  const third = h.requests[2];
  assert.ok(toolNames(third).includes('grep'), 'grep stays declared for the direct call result turn');
  const grepResult = JSON.stringify(third.messages.at(-1));
  assert.match(grepResult, /needle/, 'grep executed with its schema and returned a match');
  assert.deepEqual(Object.keys(toolDef(third, 'grep').parameters.properties).sort(),
    ['context', 'glob', 'ignoreCase', 'limit', 'literal', 'path', 'pattern'], 'official grep schema preserved');

  // Next turn keeps the activated tool and curfew never hides it.
  await pi.prompt('second turn');
  assert.equal(h.requests.length, 4);
  assert.ok(toolNames(h.requests[3]).includes('grep'), 'grep remains declared on the next turn');
  assert.match(pi.stderr(), /\[tool-curfew:/, 'curfew actually ran in the isolated profile');
  assert.match(pi.stderr(), /\(hid [^)]*ctx_stats/, 'curfew hides ctx_stats but not the three tools');
  for (const line of pi.stderr().split('\n').filter(l => l.startsWith('[tool-curfew:'))) {
    const hid = line.match(/\(hid ([^)]*)\)/)?.[1] ?? '';
    assert.ok(!/\b(grep|find|ls)\b/.test(hid), `curfew must not hide the three tools: ${line}`);
  }

  const sessionFile = state.sessionFile;
  assert.ok(sessionFile && existsSync(sessionFile), 'session recorded for restore');
  await pi.close();

  // Resume: grep restored active, find/ls still deferred.
  phase = 'resumed';
  const resumed = await h.start(['--session', sessionFile]);
  await resumed.prompt('after resume');
  const resumedReq = h.requests.at(-1);
  assert.ok(toolNames(resumedReq).includes('grep'), 'resume restores activated grep');
  assert.ok(!toolNames(resumedReq).includes('find') && !toolNames(resumedReq).includes('ls'));
  assert.ok(!toolNames(resumedReq).includes('ctx_stats'), 'ctx_stats remains trimmed after resume');
});

test('native discovery: empty, unmatched, repeated and direct-registered queries keep native handling', { skip: !piBin && 'pi binary not found' }, async (t) => {
  let step = 0;
  const noCandidates = (tools, index) => {
    for (const name of CANDIDATES) assert.ok(!tools.includes(name), `request ${index} must not declare ${name}`);
  };
  const h = await harness(t, (request, _i, res) => {
    const index = step++;
    const tools = toolNames(request);
    const msgs = messagesText(request);
    switch (index) {
      case 0:
        noCandidates(tools, index);
        toolResponse(res, [{ id: 'load', name: 'load_tools', arguments: { query: 'grep' } }]);
        return;
      case 1:
        assert.match(msgs, /No deferred tool matches \\"grep\\"\./, 'load_tools no longer discovers grep');
        noCandidates(tools, index);
        toolResponse(res, [{ id: 'empty', name: 'tool_search', arguments: { query: '   ' } }]);
        return;
      case 2:
        assert.match(msgs, /query must not be empty/, 'empty query keeps native error');
        noCandidates(tools, index);
        toolResponse(res, [{ id: 'none', name: 'tool_search', arguments: { query: 'zzz_unregistered' } }]);
        return;
      case 3:
        assert.match(msgs, /No matching tools found/, 'unmatched query native result');
        noCandidates(tools, index);
        toolResponse(res, [{ id: 'direct', name: 'tool_search', arguments: { query: 'ctx_stats' } }]);
        return;
      case 4:
        assert.match(msgs, /No matching tools found/, 'direct ctx_stats is not natively discoverable');
        assert.ok(!tools.includes('ctx_stats'), 'ctx_stats stays trimmed');
        toolResponse(res, [{ id: 'find', name: 'tool_search', arguments: { query: 'find' } }]);
        return;
      case 5:
        assert.ok(tools.includes('find'), 'find activated after search');
        assert.ok(!tools.includes('ls') && !tools.includes('grep'), 'find search only activates find');
        assert.deepEqual(Object.keys(toolDef(request, 'find').parameters.properties).sort(), ['limit', 'path', 'pattern']);
        toolResponse(res, [{ id: 'f1', name: 'find', arguments: { pattern: '*.txt', path: h.cwd } }]);
        return;
      case 6:
        assert.ok(tools.includes('find'), 'find stays declared');
        assert.match(msgs, /sample\.txt/, 'find executor returned fixture path');
        toolResponse(res, [{ id: 'lsq', name: 'tool_search', arguments: { query: 'ls' } }]);
        return;
      case 7:
        assert.ok(tools.includes('find') && tools.includes('ls'), 'ls activated alongside active find');
        assert.ok(!tools.includes('grep'), 'ls search does not activate grep');
        assert.deepEqual(Object.keys(toolDef(request, 'ls').parameters.properties).sort(), ['limit', 'path']);
        toolResponse(res, [{ id: 'l1', name: 'ls', arguments: { path: h.cwd } }]);
        return;
      case 8:
        assert.ok(tools.includes('ls') && tools.includes('find'));
        assert.match(msgs, /sample\.txt/, 'ls executor returned fixture entry');
        toolResponse(res, [{ id: 'repeat', name: 'tool_search', arguments: { query: 'ls' } }]);
        return;
      case 9:
        assert.match(msgs, /No matching tools found/, 'repeat search for active ls finds no new match');
        assert.deepEqual(tools.filter(n => CANDIDATES.includes(n)).sort(), ['find', 'ls'], 'no other tool activated');
        textResponse(res, 'done');
        return;
      default:
        throw new Error(`unexpected request ${index}`);
    }
  });

  const pi = await h.start();
  await pi.prompt('probe native discovery states');
  assert.equal(h.requests.length, 10);
  const loadDesc = toolDef(h.requests[0], 'load_tools').description;
  assert.ok(!/\bgrep\b|\bfind\b|\bls\b/.test(loadDesc), 'load_tools no longer advertises the three tools');
  await pi.close();
});

test('native discovery: fork and session switch follow branch loadout', { skip: !piBin && 'pi binary not found' }, async (t) => {
  let phase = 'before';
  const h = await harness(t, (request, _i, res) => {
    if (phase === 'before') { phase = 'search'; textResponse(res, 'before'); return; }
    if (phase === 'search') { phase = 'result'; toolResponse(res, [{ id: 'ts', name: 'tool_search', arguments: { query: 'grep' } }]); return; }
    if (phase === 'result') { phase = 'after'; textResponse(res, 'searched'); return; }
    textResponse(res, 'ok');
  });

  const pi = await h.start();
  await pi.prompt('before');
  await pi.prompt('search');
  assert.ok(toolNames(h.requests.at(-1)).includes('grep'), 'grep active on original branch');
  const originalFile = (await pi.state()).sessionFile;
  const forkMessages = (await pi.command({ type: 'get_fork_messages' })).data.messages;
  const target = forkMessages.find(m => m.text === 'search') ?? forkMessages.at(-1);
  const forked = await pi.command({ type: 'fork', entryId: target.entryId });
  assert.equal(forked.data.cancelled, false);
  await pi.prompt('on fork branch');
  const forkRequest = h.requests.at(-1);
  assert.ok(!toolNames(forkRequest).includes('grep'), 'fork before activation restores prior loadout without grep');
  assert.ok(toolNames(forkRequest).includes('tool_search'));

  const switched = await pi.command({ type: 'switch_session', sessionPath: originalFile });
  assert.equal(switched.data.cancelled, false);
  await pi.prompt('back on original');
  const switchedRequest = h.requests.at(-1);
  assert.ok(toolNames(switchedRequest).includes('grep'), 'switching back restores branch with active grep');
  await pi.close();
});

test('ctx_stats keeps context-mode registration and curfew trimming, outside native discovery',
  { skip: (!piBin && 'pi binary not found') || (!existsSync(contextModeExt) || !existsSync(curfew) ? 'context-mode or curfew not installed' : false) }, async (t) => {
    let step = 0;
    const h = await harness(t, (request, _i, res) => {
      const index = step++;
      const tools = toolNames(request);
      const msgs = messagesText(request);
      switch (index) {
        case 0:
          for (const name of CANDIDATES) assert.ok(!tools.includes(name), `ctx query cold start must not declare ${name}`);
          assert.ok(!tools.includes('ctx_stats'), 'ctx_stats absent from first turn');
          assert.ok(!tools.includes('ctx_batch'), 'ctx_batch trimmed from first turn');
          assert.ok(tools.includes('ctx_execute') && tools.includes('ctx_search'), 'non-optional ctx tools survive');
          toolResponse(res, [{ id: 'ts', name: 'tool_search', arguments: { query: 'ctx_stats' } }]);
          return;
        case 1:
          assert.match(msgs, /No matching tools found/, 'ctx_stats is not discoverable by tool_search');
          assert.ok(!tools.includes('ctx_stats'), 'ctx_stats still trimmed');
          toolResponse(res, [{ id: 'lt', name: 'load_tools', arguments: { query: 'ctx_stats' } }]);
          return;
        case 2:
          assert.ok(tools.includes('ctx_stats'), 'existing load_tools still loads ctx_stats');
          textResponse(res, 'loaded');
          return;
        case 3:
          assert.ok(!tools.includes('ctx_stats'), 'curfew trims ctx_stats on the next turn');
          assert.ok(tools.includes('ctx_execute') && tools.includes('ctx_search'), 'other ctx tools stay declared');
          for (const name of CANDIDATES) assert.ok(!tools.includes(name));
          textResponse(res, 'done');
          return;
        default:
          throw new Error(`unexpected request ${index}`);
      }
    }, { contextMode: true });

    const pi = await h.start();
    await pi.prompt('context tools');
    await pi.prompt('next turn');
    assert.equal(h.requests.length, 4);
    assert.match(pi.stderr(), /\(hid [^)]*ctx_stats/, 'curfew hides ctx_stats in session/turn guard');
    for (const line of pi.stderr().split('\n').filter(l => l.startsWith('[tool-curfew:'))) {
      const hid = line.match(/\(hid ([^)]*)\)/)?.[1] ?? '';
      assert.ok(!/\b(grep|find|ls)\b/.test(hid), `curfew must not hide the three tools: ${line}`);
    }
    await pi.close();
  });
