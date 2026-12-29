import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const leanTools = resolve(here, '../extensions/lean-tools.ts');
const curfew = join(homedir(), '.pi/agent/extensions/tool-curfew.ts');
const contextModeExt = join(homedir(), '.pi/agent/npm/node_modules/context-mode/pi/index.js');

async function loadEntry() {
  try {
    return await import(pathToFileURL(leanTools));
  } catch {
    const npmEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_(?:prefix|global_prefix|local_prefix)$/i.test(key)));
    const root = process.env.PI_CODING_AGENT_DIR || join(execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], { encoding: 'utf8', env: npmEnv },
    ).trim(), '@earendil-works/pi-coding-agent');
    const { createJiti } = await import(pathToFileURL(join(root, 'node_modules/jiti/lib/jiti.mjs')));
    return createJiti(import.meta.url, { moduleCache: false }).import(leanTools);
  }
}

const { reviseCodemodeGuidance, rewriteCodemodePayload, CODEMODE_SCRIPT_TOOLS } = await loadEntry();

function findPi() {
  if (process.env.PI_BIN) return process.env.PI_BIN;
  try {
    return execFileSync(process.platform === 'win32' ? 'where' : 'which', ['pi'], { encoding: 'utf8' }).trim().split('\n')[0];
  } catch {
    return null;
  }
}
const piBin = findPi();
const hostSkip = (!piBin && 'pi binary not found') ||
  (!existsSync(contextModeExt) || !existsSync(curfew) ? 'context-mode or curfew not installed' : false);

const FIXTURE_EXTENSION = `import { appendFileSync } from 'node:fs';
export default function (pi) {
  const make = (name, extra = {}) => ({
    name, label: name, description: name + ' fixture tool',
    parameters: { type: 'object', properties: {} },
    async execute() {
      appendFileSync(process.env.CM_FIXTURE_LOG, name + '\\n');
      return { content: [{ type: 'text', text: name + ' ok' }], details: {} };
    },
    ...extra,
  });
  pi.registerTool(make('fixture_dynamic', { exposure: 'codemode' }));
  pi.registerTool(make('fixture_ns__secret', {
    exposure: 'codemode',
    namespace: { name: 'fixture_ns', description: 'Fixture namespace' },
  }));
  pi.on('session_start', () => {
    pi.registerTool(make('fixture_late', { exposure: 'codemode' }));
  });
  let forcedOnce = false;
  pi.on('turn_start', () => {
    if (process.env.CM_FORCE_CTX_STATS !== '1' || forcedOnce) return;
    forcedOnce = true;
    const active = pi.getActiveTools();
    if (!active.includes('ctx_stats')) pi.setActiveTools([...active, 'ctx_stats']);
  });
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
const messageText = message => typeof message?.content === 'string' ? message.content
  : (message?.content ?? []).map(part => part?.type === 'text' ? part.text : '').join('\n');
const messagesText = request => (request.messages ?? []).map(message => JSON.stringify(message)).join('\n');
const toolResultText = request => {
  const text = (request.messages ?? []).filter(message => message.role === 'tool').map(messageText).join('\n');
  const line = text.split('\n').find(row => row.trim().startsWith('{') && row.trim().endsWith('}'));
  return { text, json: line ? JSON.parse(line) : null };
};

async function harness(t, respond, options = {}) {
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
  const agentDir = mkdtempSync(join(tmpdir(), 'cm-agent-'));
  const cwd = mkdtempSync(join(tmpdir(), 'cm-cwd-'));
  const fixtureExt = join(agentDir, 'fixture.ts');
  const fixtureLog = join(agentDir, 'fixture.log');
  writeFileSync(fixtureExt, FIXTURE_EXTENSION);
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fake: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'offline',
    models: [{ id: 'offline', name: 'offline', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 1024 }],
  } } }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    defaultTools: ['+tool_search', '+codemode'], codemode: { mode: 'on', inlineBudget: 0 },
    compaction: { enabled: false }, retry: { enabled: false },
  }));
  const args = ['--mode', 'rpc', '--no-extensions', '--no-skills', '--no-prompt-templates',
    '--no-context-files', '--no-themes', '-e', 'builtin:tool-search', '-e', 'builtin:codemode',
    '-e', leanTools, '-e', curfew, '-e', contextModeExt, '-e', fixtureExt,
    '--provider', 'fake', '--model', 'offline'];
  const child = spawn(piBin, args, {
    cwd,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, CM_FIXTURE_LOG: fixtureLog,
      PI_CURFEW_DEBUG: '1', CONTEXT_MODE_DATA_DIR: join(agentDir, 'context-mode'), ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    server.close();
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', line => {
    let record; try { record = JSON.parse(line); } catch { return; }
    for (const waiter of [...waiters]) if (waiter.match(record)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(record); }
  });
  const waitFor = (match, timeout = 30000) => new Promise((resolve, reject) => {
    waiters.push({ match, resolve });
    setTimeout(() => reject(new Error(`host timed out; stderr:\n${stderr}`)), timeout).unref();
  });
  let id = 0;
  const command = async record => {
    const current = `c${++id}`;
    const response = waitFor(r => r.type === 'response' && r.id === current);
    child.stdin.write(JSON.stringify({ ...record, id: current }) + '\n');
    const result = await response;
    assert.notEqual(result.success, false, `command failed: ${JSON.stringify(result)}`);
    return result;
  };
  const prompt = async message => {
    const settled = waitFor(r => r.type === 'agent_settled');
    const result = await command({ type: 'prompt', message });
    if (result.data?.disposition === 'handled') return;
    await settled;
  };
  const close = async () => {
    if (child.exitCode !== null) return;
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
  };
  return { requests, start: async () => ({ prompt, close, stderr: () => stderr }), cwd, fixtureLog, argv: args };
}

test('codemode guidance rewrite replaces before-first-use wording in both provider tool shapes', () => {
  assert.deepEqual(CODEMODE_SCRIPT_TOOLS, ['grep', 'find', 'ls']);
  const original = 'Run JavaScript.\nBefore first use, `return await api(...)` shows APIs: a namespace, tools by name, or a query. Ask for everything you need in one call; "…" marks text cut short.\nAlso: store().';
  const revised = reviseCodemodeGuidance(original);
  assert.ok(!revised.includes('Before first use'), 'original before-first-use requirement removed');
  assert.match(revised, /Scripts may call only `grep`, `find`, and `ls`/, 'script tool allowlist stated');
  assert.match(revised, /call `read`, `bash`, and other normal tools outside the script/, 'non-script tools directed outside');
  assert.match(revised, /already have directly/);
  assert.match(revised, /look up what you are missing/);
  assert.ok(revised.includes('a namespace, tools by name, or a query'), 'rest of discovery sentence kept');
  assert.ok(revised.includes('Also: store().'), 'neighboring guidance kept');
  assert.equal(reviseCodemodeGuidance(revised), revised, 'idempotent');
  const other = 'Read file.';
  assert.equal(reviseCodemodeGuidance(other), other, 'unrelated descriptions untouched');

  const openai = { tools: [
    { type: 'function', function: { name: 'codemode', description: original } },
    { type: 'function', function: { name: 'read', description: other } },
  ] };
  const patchedOpenai = rewriteCodemodePayload(openai);
  assert.equal(patchedOpenai.tools[0].function.description, revised);
  assert.equal(patchedOpenai.tools[1].function.description, other);
  assert.equal(rewriteCodemodePayload(patchedOpenai), undefined, 'already-revised payload is not replaced again');

  const anthropic = { tools: [{ name: 'codemode', description: original }, { name: 'read', description: other }] };
  const patchedAnthropic = rewriteCodemodePayload(anthropic);
  assert.equal(patchedAnthropic.tools[0].description, revised);
  assert.equal(patchedAnthropic.tools[1].description, other);
  assert.equal(rewriteCodemodePayload({ messages: [] }), undefined);
  assert.equal(rewriteCodemodePayload({ tools: [{ function: { name: 'codemode', description: other } }] }), undefined);
});

test('codemode: scripts call only grep/find/ls, reject others before execution, keep direct and grep contracts',
  { skip: hostSkip }, async t => {
    let directWrite = '';
    let nestedBashMarker = '';
    let nestedWriteMarker = '';
    const h = await harness(t, (request, index, res) => {
      if (index === 0) {
        const tools = toolNames(request);
        for (const name of ['grep', 'find', 'ls']) assert.ok(!tools.includes(name), `cold start must not declare ${name}`);
        assert.ok(!tools.includes('ctx_stats'), 'ctx_stats trimmed from first turn');
        assert.ok(!tools.includes('ctx_batch'), 'ctx_batch trimmed from first turn');
        assert.ok(tools.includes('ctx_execute') && tools.includes('ctx_search'), 'non-optional ctx tools survive trim');
        assert.ok(tools.includes('codemode') && tools.includes('tool_search'), 'native discovery and codemode declared');
        for (const name of ['read', 'bash', 'edit', 'write', 'load_tools']) assert.ok(tools.includes(name), `${name} declared`);
        for (const name of ['fixture_dynamic', 'fixture_ns__secret', 'fixture_late']) {
          assert.ok(!tools.includes(name), `${name} stays out of direct declarations`);
        }
        const codemode = toolDef(request, 'codemode');
        assert.ok(codemode, 'codemode tool declared');
        assert.match(codemode.description, /Scripts may call only `grep`, `find`, and `ls`/, 'outbound guidance states script tool allowlist');
        assert.match(codemode.description, /call `read`, `bash`, and other normal tools outside the script/, 'outbound guidance directs normal tools outside scripts');
        assert.match(codemode.description, /already have directly/, 'outbound guidance allows direct known-signature calls');
        assert.match(codemode.description, /look up what you are missing/, 'missing info still uses api()');
        assert.ok(!codemode.description.includes('Before first use'), 'no conflicting before-first-use instruction');
        assert.ok(!messagesText(request).includes('Before first use'), 'no other outbound copy asks to query first');
        assert.match(messagesText(request), /独立的只读探索在同一条消息里批量发出/, 'first-turn batch guidance kept');
        const loadDesc = toolDef(request, 'load_tools').description;
        assert.ok(!/\bgrep\b|\bfind\b|\bls\b/.test(loadDesc), 'load_tools does not advertise the three');
        const script = `
const out = { allowed: {}, rejected: {}, visible: {} };
const cwd = ${JSON.stringify(h.cwd)};
out.allowed.grep = await tools.grep({ pattern: "needle", path: cwd });
out.allowed.find = await tools.find({ pattern: "*.txt", path: cwd });
out.allowed.ls = await tools.ls({ path: cwd });
const wide = await tools.grep({ pattern: "hit", path: cwd + "/grepdir" });
out.wideGrep = {
  header: wide.slice(0, 80),
  omitted: wide.includes("省略"),
  g0: wide.includes("g0.txt"),
  g3: wide.includes("g3.txt"),
  length: wide.length
};
for (const name of ["grep", "find", "ls", "bash", "ctx_stats", "fixture_dynamic", "fixture_ns__secret", "fixture_late"]) {
  const doc = await api(name);
  out.visible[name] = typeof doc === "string" && doc.includes("tools." + name);
}
const attempts = {
  bash: () => tools.bash({ command: "touch " + ${JSON.stringify(nestedBashMarker)} }),
  edit: () => tools.edit({ path: ${JSON.stringify(join(h.cwd, 'sample.txt'))}, oldText: "alpha", newText: "ALPHA" }),
  write: () => tools.write({ path: ${JSON.stringify(nestedWriteMarker)}, content: "bad" }),
  fixture_dynamic: () => tools.fixture_dynamic({}),
  fixture_ns__secret: () => tools.fixture_ns__secret({}),
  fixture_late: () => tools.fixture_late({}),
  ctx_stats: () => tools.ctx_stats({})
};
for (const [name, run] of Object.entries(attempts)) {
  try { await run(); out.rejected[name] = "EXECUTED"; }
  catch (error) { out.rejected[name] = String(error && error.message ? error.message : error); }
}
return out;
`;
        toolResponse(res, [{ id: 'cm1', name: 'codemode', arguments: { code: script } }]);
        return;
      }
      if (index === 1) {
        const { text, json } = toolResultText(request);
        assert.ok(text.includes('Script completed'), `script completed: ${text.slice(0, 200)}`);
        assert.ok(json, `script returned JSON object: ${text.slice(0, 300)}`);
        assert.match(json.allowed.grep, /needle/, 'nested grep returned match');
        assert.match(json.allowed.find, /sample\.txt/, 'nested find returned entry');
        assert.match(json.allowed.ls, /sample\.txt/, 'nested ls returned entry');
        assert.match(json.wideGrep.header, /^\[lean-tools: grep 结果 /, 'nested wide grep has lean-tools header');
        assert.equal(json.wideGrep.omitted, true, 'nested wide grep rotated with omission marker');
        assert.equal(json.wideGrep.g0, true);
        assert.equal(json.wideGrep.g3, true);
        assert.ok(json.wideGrep.length <= 3800, `nested grep stayed under cap (${json.wideGrep.length})`);
        for (const name of ['grep', 'find', 'ls', 'bash', 'fixture_dynamic', 'fixture_ns__secret', 'fixture_late']) {
          assert.equal(json.visible[name], true, `api() shows callable tool ${name}`);
        }
        assert.equal(json.visible.ctx_stats, false, 'trimmed inactive ctx_stats is not callable from scripts');
        for (const name of ['bash', 'edit', 'write', 'fixture_dynamic', 'fixture_ns__secret', 'fixture_late']) {
          assert.notEqual(json.rejected[name], 'EXECUTED', `${name} must be rejected`);
          assert.match(json.rejected[name], /may call only grep, find, ls|not allowed from a script/, `${name}: ${json.rejected[name]}`);
        }
        assert.notEqual(json.rejected.ctx_stats, 'EXECUTED', 'trimmed ctx_stats is not callable');
        assert.match(json.rejected.ctx_stats, /does not exist|not allowed from a script/, json.rejected.ctx_stats);
        assert.equal(existsSync(h.fixtureLog) ? readFileSync(h.fixtureLog, 'utf8') : '', '', 'fixture executors ran zero times');
        assert.ok(!existsSync(nestedBashMarker), 'nested bash did not execute');
        assert.ok(!existsSync(nestedWriteMarker), 'nested write did not execute');
        assert.equal(readFileSync(join(h.cwd, 'sample.txt'), 'utf8'), 'alpha\nneedle beta\ngamma\n', 'nested edit did not execute');
        directWrite = join(h.cwd, 'direct-write.txt');
        toolResponse(res, [
          { id: 'b1', name: 'bash', arguments: { command: 'echo direct-ok' } },
          { id: 'b2', name: 'bash', arguments: { command: `cat ${join(h.cwd, 'big.txt')}` } },
          { id: 'w1', name: 'write', arguments: { path: directWrite, content: 'direct write ok' } },
        ]);
        return;
      }
      if (index === 2) {
        const text = messagesText(request);
        assert.match(text, /direct-ok/, 'direct bash still executes');
        assert.match(text, /被拦的片段/, 'direct wide bash guard still blocks');
        assert.equal(readFileSync(directWrite, 'utf8'), 'direct write ok', 'direct write still executes');
        textResponse(res, 'direct done');
        return;
      }
      throw new Error(`unexpected request ${index}`);
    });
    writeFileSync(join(h.cwd, 'sample.txt'), 'alpha\nneedle beta\ngamma\n');
    mkdirSync(join(h.cwd, 'grepdir'), { recursive: true });
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(h.cwd, 'grepdir', `g${i}.txt`),
        Array.from({ length: 20 }, (_, line) => `hit ${i}-${line + 1} ${'z'.repeat(80)}`).join('\n'));
    }
    writeFileSync(join(h.cwd, 'big.txt'), 'wide\n'.repeat(2000));
    nestedBashMarker = join(h.cwd, 'nested-bash-marker');
    nestedWriteMarker = join(h.cwd, 'nested-write-marker');
    const pi = await h.start();
    assert.ok(!h.argv.includes('--tools'), 'argv has no --tools');
    await pi.prompt('run codemode checks');
    assert.equal(h.requests.length, 3);
    await pi.close();
  });

test('codemode: active ctx_stats is visible to api() but still rejected by the script whitelist', { skip: hostSkip }, async t => {
  let step = 0;
  const h = await harness(t, (request, _i, res) => {
    const index = step++;
    const tools = toolNames(request);
    switch (index) {
      case 0:
        assert.ok(tools.includes('codemode'), 'codemode declared');
        toolResponse(res, [{ id: 'cm', name: 'codemode', arguments: { code: `
const out = { visible: false, error: "" };
const doc = await api("ctx_stats");
out.visible = typeof doc === "string" && doc.includes("tools.ctx_stats");
try { await tools.ctx_stats({}); out.error = "EXECUTED"; }
catch (error) { out.error = String(error && error.message ? error.message : error); }
return out;
` } }]);
        return;
      case 1: {
        const { json, text } = toolResultText(request);
        assert.ok(text.includes('Script completed'), text);
        assert.equal(json.visible, true, 'api() shows active ctx_stats');
        assert.notEqual(json.error, 'EXECUTED', 'ctx_stats script call rejected');
        assert.match(json.error, /may call only grep, find, ls|ctx_stats is not allowed/, json.error);
        textResponse(res, 'checked');
        return;
      }
      case 2:
        assert.ok(!tools.includes('ctx_stats'), 'curfew still trims ctx_stats on next turn');
        textResponse(res, 'done');
        return;
      default:
        throw new Error(`unexpected request ${index}`);
    }
  }, { env: { CM_FORCE_CTX_STATS: '1' } });
  const pi = await h.start();
  await pi.prompt('check active ctx stats');
  await pi.prompt('next turn');
  assert.equal(h.requests.length, 3);
  assert.match(pi.stderr(), /\(hid [^)]*ctx_stats/, 'curfew hides ctx_stats');
  await pi.close();
});
