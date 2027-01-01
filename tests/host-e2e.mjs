// End-to-end check against a real Pi binary (npm Pi, Pi-Bolt, ...), whose docs wording may differ from
// any npm build. Runs the host in RPC mode with an isolated agent dir and a fake openai-completions server,
// and asserts on what the provider actually receives: ordinary -> /pi -> ordinary, plain and with an
// earlier extension that forces a prompt composed from Pi's native rendering.
// Usage: node tests/host-e2e.mjs <pi binary> [extra pi args...]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const [bin, ...extra] = process.argv.slice(2);
if (!bin) { console.error('Usage: node tests/host-e2e.mjs <pi binary> [extra pi args...]'); process.exit(2); }
const slim = resolve(dirname(fileURLToPath(import.meta.url)), '../extensions/remove-pi-docs.ts');
const DOCS_HEADER = 'Pi documentation (read only';

// Loaded before slim, like an extension that composes its own prompt from Pi's rendering.
const FORCE_EXTENSION = `export default function (pi) {
  pi.on('before_agent_start', event => ({ systemPrompt: event.systemPrompt + '\\n\\nFORCED_TAIL' }));
}\n`;

async function run(force) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = o => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'offline', ...o })}\n\n`);
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-slim-host-agent-'));
  const cwd = mkdtempSync(join(tmpdir(), 'pi-slim-host-cwd-'));
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fake: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'offline',
    models: [{ id: 'offline', name: 'offline', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 1024 }],
  } } }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
  const forceExt = join(agentDir, 'force-prompt.ts');
  writeFileSync(forceExt, FORCE_EXTENSION);
  const args = [...extra, '--mode', 'rpc', '--no-session', '--no-extensions', '-ns', '-np', '-nc', '--no-themes',
    ...(force ? ['-e', forceExt] : []), '-e', slim, '--provider', 'fake', '--model', 'offline'];
  const child = spawn(bin, args, { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => (stderr += d));
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', line => {
    let record; try { record = JSON.parse(line); } catch { return; }
    for (const w of [...waiters]) if (w.match(record)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(record); }
  });
  const waitFor = match => new Promise((resolve, reject) => {
    waiters.push({ match, resolve });
    setTimeout(() => reject(new Error(`host timed out; stderr:\n${stderr}`)), 30000).unref();
  });
  const sent = [];
  try {
    for (const [i, message] of ['ordinary one', '/pi explain extensions', 'ordinary two'].entries()) {
      const before = requests.length;
      const response = waitFor(r => r.type === 'response' && r.id === `p${i}`);
      const settled = waitFor(r => r.type === 'agent_settled'); // /pi is handled, then submits its own run
      child.stdin.write(JSON.stringify({ id: `p${i}`, type: 'prompt', message }) + '\n');
      const r = await response;
      assert.notEqual(r.success, false, `prompt failed: ${JSON.stringify(r)}`);
      await settled;
      sent.push({ message, requests: requests.slice(before).map(q => q.messages) });
    }
  } finally {
    child.kill();
    server.close();
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
  const label = force ? 'forced prompt' : 'plain';
  const userText = message => typeof message.content === 'string' ? message.content
    : (message.content ?? []).map(part => part.type === 'text' ? part.text : '').join('\n');
  for (const { message, requests: reqs } of sent) {
    assert.equal(reqs.length, 1, `${label}: ${message} sent ${reqs.length} requests`);
    const messages = reqs[0];
    const text = JSON.stringify(messages);
    const systemText = messages.filter(m => m.role === 'system').map(userText).join('\n');
    assert.ok(!systemText.includes(DOCS_HEADER), `${label}: docs leaked into system prompt for "${message}"`);
    if (message.startsWith('/pi ')) {
      assert.ok(messages.some(m => m.role === 'user' && userText(m).includes('<pi_docs>') && userText(m).includes(DOCS_HEADER)),
        `${label}: /pi guidance missing from "${message}"`);
    } else {
      const lastUser = [...messages].reverse().find(m => m.role === 'user');
      assert.ok(!userText(lastUser).includes('<pi_docs>'), `${label}: docs leaked into "${message}"`);
    }
    assert.ok(!text.includes('pi-slim:'), `${label}: internal marker leaked into "${message}"`);
    if (force) assert.ok(text.includes('FORCED_TAIL'), `${label}: forced prompt lost in "${message}"`);
  }
  console.log(`ok ${label}: ordinary clean, /pi keeps docs, next ordinary clean`);
}

async function runCodemode() {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const request = JSON.parse(body);
      requests.push(request);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = o => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'offline', ...o })}\n\n`);
      if (requests.length === 1) {
        const code = `const out = { grep: false, api: false, denied: '' };
const text = JSON.stringify(await tools.grep({ pattern: 'needle', path: ${JSON.stringify(cwd)} }));
out.grep = text.includes('needle');
out.api = (await api('grep')).includes('tools.grep');
try { await tools.bash({ command: 'echo host-denied' }); out.denied = 'EXECUTED'; }
catch (error) { out.denied = String(error && error.message ? error.message : error); }
return out;`;
        chunk({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'cm', type: 'function', function: { name: 'codemode', arguments: JSON.stringify({ code }) } }] }, finish_reason: null }] });
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      } else {
        chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] });
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-slim-codemode-agent-'));
  const cwd = mkdtempSync(join(tmpdir(), 'pi-slim-codemode-cwd-'));
  writeFileSync(join(cwd, 'sample.txt'), 'alpha\nneedle beta\n');
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fake: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'offline',
    models: [{ id: 'offline', name: 'offline', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 1024 }],
  } } }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    defaultTools: ['+tool_search', '+codemode'], codemode: { mode: 'on', inlineBudget: 0 },
    compaction: { enabled: false }, retry: { enabled: false },
  }));
  const lean = resolve(dirname(fileURLToPath(import.meta.url)), '../extensions/lean-tools.ts');
  const localExts = [join(homedir(), '.pi/agent/extensions/tool-curfew.ts'), join(homedir(), '.pi/agent/npm/node_modules/context-mode/pi/index.js')]
    .filter(path => existsSync(path)).flatMap(path => ['-e', path]);
  const args = [...extra, '--mode', 'rpc', '--no-session', '--no-extensions', '-ns', '-np', '-nc', '--no-themes',
    '-e', 'builtin:tool-search', '-e', 'builtin:codemode', '-e', lean, ...localExts,
    '--provider', 'fake', '--model', 'offline'];
  const child = spawn(bin, args, {
    cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_CURFEW_DEBUG: '1',
      CONTEXT_MODE_DATA_DIR: join(agentDir, 'context-mode') }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => (stderr += d));
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', line => {
    let record; try { record = JSON.parse(line); } catch { return; }
    for (const w of [...waiters]) if (w.match(record)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(record); }
  });
  const waitFor = match => new Promise((resolve, reject) => {
    waiters.push({ match, resolve });
    setTimeout(() => reject(new Error(`codemode host timed out; stderr:\n${stderr}`)), 30000).unref();
  });
  try {
    const response = waitFor(r => r.type === 'response' && r.id === 'p0');
    const settled = waitFor(r => r.type === 'agent_settled');
    child.stdin.write(JSON.stringify({ id: 'p0', type: 'prompt', message: 'run codemode' }) + '\n');
    const r = await response;
    assert.notEqual(r.success, false, `codemode prompt failed: ${JSON.stringify(r)}`);
    await settled;
  } finally {
    child.kill();
    server.close();
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
  assert.ok(!args.includes('--tools'), 'no --tools in argv');
  assert.equal(requests.length, 2, `expected 2 provider requests, got ${requests.length}`);
  const first = requests[0];
  const names = (first.tools ?? []).map(tool => tool.function?.name ?? tool.name);
  assert.ok(names.includes('codemode') && names.includes('tool_search'), 'codemode and tool_search declared');
  assert.ok(!names.includes('grep') && !names.includes('find') && !names.includes('ls'), 'three deferred before activation');
  assert.ok(!JSON.stringify(first).includes('Before first use'), 'no before-first-use wording reaches provider');  assert.ok(!JSON.stringify(first).includes('Before first use'), 'no before-first-use wording reaches provider');
  const resultText = (requests[1].messages ?? []).filter(m => m.role === 'tool').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
  assert.match(resultText, /Script completed/, `codemode script completed: ${resultText.slice(0, 300)}`);
  const jsonLine = resultText.split('\n').find(row => row.trim().startsWith('{') && row.trim().endsWith('}'));
  const parsed = JSON.parse(jsonLine);
  assert.equal(parsed.grep, true, 'grep nested call works before activation');
  assert.equal(parsed.api, true, 'api() names grep');
  assert.match(parsed.denied, /not allowed from a script/, `nested bash rejected: ${parsed.denied}`);
  console.log('ok codemode: outbound guidance, approved nested call, rejected nested bash');
}

const SESSION_FIXTURE = `export default function (pi) {
  pi.registerTool({
    name: 'ctx_stats', label: 'ctx_stats', description: 'ctx_stats fixture',
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: 'ctx_stats ok' }], details: {} }; },
  });
  pi.registerCommand('test-reload', {
    description: 'reload runtime',
    handler: async (_args, ctx) => { await ctx.reload(); },
  });
}\n`;

function launchRpc(args, cwd, agentDir, env = {}) {
  const child = spawn(bin, args, {
    cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => (stderr += d));
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', line => {
    let record; try { record = JSON.parse(line); } catch { return; }
    for (const w of [...waiters]) if (w.match(record)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(record); }
  });
  const waitFor = match => new Promise((resolve, reject) => {
    waiters.push({ match, resolve });
    setTimeout(() => reject(new Error(`session host timed out; stderr:\n${stderr}`)), 30000).unref();
  });
  let seq = 0;
  const command = async record => {
    const id = `c${++seq}`;
    const response = waitFor(r => r.type === 'response' && r.id === id);
    child.stdin.write(JSON.stringify({ ...record, id }) + '\n');
    const result = await response;
    assert.notEqual(result.success, false, `command failed: ${JSON.stringify(result)}`);
    return result;
  };
  const prompt = async message => {
    const id = `p${++seq}`;
    const response = waitFor(r => r.type === 'response' && r.id === id);
    const settled = waitFor(r => r.type === 'agent_settled');
    child.stdin.write(JSON.stringify({ id, type: 'prompt', message }) + '\n');
    const result = await response;
    assert.notEqual(result.success, false, `prompt failed: ${JSON.stringify(result)}`);
    if (result.data?.disposition !== 'handled') await settled;
    return result;
  };
  const close = async () => {
    if (child.exitCode !== null) return;
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
  };
  return { command, prompt, close, state: async () => (await command({ type: 'get_state' })).data, stderr: () => stderr };
}

function sessionProfile(agentDir, cwd, port) {
  writeFileSync(join(cwd, 'sample.txt'), 'needle\n');
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fake: {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'offline',
    models: [{ id: 'offline', name: 'offline', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 1024 }],
  } } }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    compaction: { enabled: false, keepRecentTokens: 0 }, retry: { enabled: false },
  }));
  const fixture = join(agentDir, 'session-fixture.ts');
  writeFileSync(fixture, SESSION_FIXTURE);
  const lean = resolve(dirname(fileURLToPath(import.meta.url)), '../extensions/lean-tools.ts');
  return ['--mode', 'rpc', '--no-extensions', '-ns', '-np', '-nc', '--no-themes',
    '-e', lean, '-e', fixture, '--provider', 'fake', '--model', 'offline'];
}

function sessionProvider(handle) {
  const requests = [];
  let failure;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const request = JSON.parse(body);
      requests.push(request);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = o => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'offline', ...o })}\n\n`);
      const text = content => {
        chunk({ choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] });
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        res.end('data: [DONE]\n\n');
      };
      const toolCall = (id, name, args) => {
        chunk({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] });
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        res.end('data: [DONE]\n\n');
      };
      try {
        handle(request, { text, toolCall });
      } catch (error) {
        failure ??= error;
        text('HANDLER FAILED');
      }
    });
  });
  return { server, requests, getFailure: () => failure, checkFailure: () => { if (failure) throw failure; } };
}

const toolNames = request => (request.tools ?? []).map(tool => tool.function?.name ?? tool.name);
const lastToolResults = request => (request.messages ?? [])
  .filter(m => m.role === 'tool' || m.role === 'toolResult')
  .map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
  .join('\n');

async function runSessionRetention() {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-slim-retention-cwd-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-slim-retention-agent-'));
  let compacting = false;
  let summaryRequests = 0;
  let index = 0;
  const provider = sessionProvider((request, reply) => {
    if (compacting) {
      summaryRequests += 1;
      reply.text('COMPACT SUMMARY');
      return;
    }
    const i = index++;
    const names = toolNames(request);
    const declared = names.includes('ctx_stats');
    const sample = join(cwd, 'sample.txt');
    if (i === 0) {
      assert.equal(declared, false, 'cold session hides ctx_stats');
      reply.toolCall('l0', 'load_tools', { query: 'ctx_stats' });
      return;
    }
    if (i <= 20) {
      assert.equal(declared, true, `turn ${i}: ctx_stats still declared`);
      if (i === 20) reply.text('settled');
      else reply.toolCall(`r${i}`, 'read', { path: sample });
      return;
    }
    if (i === 21) {
      assert.equal(declared, true, 'after agent_settled ctx_stats still declared');
      reply.toolCall('u0', 'ctx_stats', {});
      return;
    }
    if (i === 22) {
      assert.equal(declared, true, 'direct ctx_stats call declared');
      assert.match(lastToolResults(request), /ctx_stats ok/, 'direct ctx_stats call succeeds after settle');
      reply.text('after settle ok');
      return;
    }
    if (i === 23) {
      assert.equal(declared, true, 'first request after compaction declares ctx_stats');
      reply.toolCall('u1', 'ctx_stats', {});
      return;
    }
    if (i === 24) {
      assert.equal(declared, true, 'direct ctx_stats call declared after compaction');
      assert.match(lastToolResults(request), /ctx_stats ok/, 'direct ctx_stats call succeeds after compaction');
      reply.text('after compaction ok');
      return;
    }
    if (i === 25) {
      assert.equal(declared, false, 'new_session restores default tools');
      assert.ok(names.includes('load_tools'), 'default resident load_tools present after new_session');
      reply.text('new session ok');
      return;
    }
    throw new Error(`unexpected provider request ${i}`);
  });
  await new Promise(r => provider.server.listen(0, '127.0.0.1', r));
  const args = sessionProfile(agentDir, cwd, provider.server.address().port);
  const client = launchRpc(args, cwd, agentDir);
  try {
    await client.prompt('load');
    provider.checkFailure();
    await client.prompt('after settle');
    provider.checkFailure();
    compacting = true;
    await client.command({ type: 'compact' });
    compacting = false;
    assert.ok(summaryRequests > 0, 'manual compaction used the provider summarizer');
    await client.prompt('after compact');
    provider.checkFailure();
    await client.command({ type: 'new_session' });
    await client.prompt('new session');
    provider.checkFailure();
    assert.equal(index, 26, `expected 26 normal provider requests, got ${index}`);
  } finally {
    await client.close();
    provider.server.close();
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
  console.log('ok session retention: 20+ turns, settle, compaction, and new_session');
}

async function runSessionState() {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-slim-state-cwd-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-slim-state-agent-'));
  let index = 0;
  const provider = sessionProvider((request, reply) => {
    const i = index++;
    const names = toolNames(request);
    const declared = names.includes('ctx_stats');
    if (i === 0) {
      assert.equal(declared, false, 'cold startup hides ctx_stats');
      reply.text('cold ok');
      return;
    }
    if (i === 1) {
      assert.equal(declared, false, 'before load ctx_stats hidden');
      reply.toolCall('l0', 'load_tools', { query: 'ctx_stats' });
      return;
    }
    if (i === 2) {
      assert.equal(declared, true, 'load activates ctx_stats');
      reply.text('loaded');
      return;
    }
    if (i === 3) {
      assert.equal(declared, true, 'reload keeps ctx_stats declared');
      reply.text('reloaded');
      return;
    }
    if (i === 4) {
      assert.equal(declared, true, 'fork after activation inherits ctx_stats');
      reply.toolCall('u0', 'ctx_stats', {});
      return;
    }
    if (i === 5) {
      assert.equal(declared, true, 'fork after activation can call ctx_stats');
      assert.match(lastToolResults(request), /ctx_stats ok/, 'fork after activation direct call succeeds');
      reply.text('fork after ok');
      return;
    }
    if (i === 6) {
      assert.equal(declared, false, 'fork before activation does not inherit ctx_stats');
      reply.text('fork before ok');
      return;
    }
    if (i === 7) {
      assert.equal(declared, true, 'resume restores ctx_stats from transcript');
      reply.toolCall('u1', 'ctx_stats', {});
      return;
    }
    if (i === 8) {
      assert.equal(declared, true, 'resumed session can call ctx_stats');
      assert.match(lastToolResults(request), /ctx_stats ok/, 'resume direct call succeeds');
      reply.text('resume ok');
      return;
    }
    throw new Error(`unexpected provider request ${i}`);
  });
  await new Promise(r => provider.server.listen(0, '127.0.0.1', r));
  const args = sessionProfile(agentDir, cwd, provider.server.address().port);
  const first = launchRpc(args, cwd, agentDir);
  let sessionFile;
  try {
    await first.prompt('cold');
    provider.checkFailure();
    await first.prompt('load');
    provider.checkFailure();
    sessionFile = (await first.state()).sessionFile;
    assert.ok(sessionFile && existsSync(sessionFile), `session file persisted: ${sessionFile}`);
    await first.prompt('/test-reload');
    await first.prompt('after reload');
    provider.checkFailure();
    const forkMessages = (await first.command({ type: 'get_fork_messages' })).data.messages;
    const afterLoad = forkMessages.find(m => m.text === 'after reload');
    assert.ok(afterLoad, 'after-reload fork target present');
    await first.command({ type: 'fork', entryId: afterLoad.entryId });
    await first.prompt('fork after');
    provider.checkFailure();
    await first.command({ type: 'switch_session', sessionPath: sessionFile });
    const beforeForkMessages = (await first.command({ type: 'get_fork_messages' })).data.messages;
    const coldEntry = beforeForkMessages.find(m => m.text === 'cold');
    assert.ok(coldEntry, 'cold fork target present');
    await first.command({ type: 'fork', entryId: coldEntry.entryId });
    await first.prompt('fork before');
    provider.checkFailure();
  } finally {
    await first.close();
  }
  const resumed = launchRpc([...args, '--session', sessionFile], cwd, agentDir);
  try {
    await resumed.prompt('resume');
    provider.checkFailure();
    assert.equal(index, 9, `expected 9 provider requests, got ${index}`);
  } finally {
    await resumed.close();
    provider.server.close();
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
  console.log('ok session state: reload, fork after/before activation, resume');
}

await run(false);
await run(true);
await runCodemode();
await runSessionRetention();
await runSessionState();
