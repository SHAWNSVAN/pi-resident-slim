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
  const desc = (first.tools ?? []).find(tool => (tool.function?.name ?? tool.name) === 'codemode').function.description;
  assert.match(desc, /Scripts may call only `grep`, `find`, and `ls`/, 'outbound guidance states script tool allowlist');
  assert.match(desc, /call `read`, `bash`, and other normal tools outside the script/, 'outbound guidance directs normal tools outside scripts');
  assert.match(desc, /already have directly/, 'outbound guidance allows direct known signatures');
  assert.match(desc, /look up what you are missing/, 'outbound guidance keeps api discovery');
  assert.ok(!JSON.stringify(first).includes('Before first use'), 'no before-first-use wording reaches provider');
  const resultText = (requests[1].messages ?? []).filter(m => m.role === 'tool').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
  assert.match(resultText, /Script completed/, `codemode script completed: ${resultText.slice(0, 300)}`);
  const jsonLine = resultText.split('\n').find(row => row.trim().startsWith('{') && row.trim().endsWith('}'));
  const parsed = JSON.parse(jsonLine);
  assert.equal(parsed.grep, true, 'grep nested call works before activation');
  assert.equal(parsed.api, true, 'api() names grep');
  assert.match(parsed.denied, /not allowed from a script/, `nested bash rejected: ${parsed.denied}`);
  console.log('ok codemode: outbound guidance, approved nested call, rejected nested bash');
}

await run(false);
await run(true);
await runCodemode();
