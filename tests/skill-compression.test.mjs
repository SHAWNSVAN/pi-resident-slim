import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, '../extensions/lean-tools.ts');

// Node >= 22.18 strips types natively; older hosts load extensions through
// Pi's bundled jiti, so fall back to that (same resolution as integration.mjs).
async function loadEntry() {
  try {
    return await import(pathToFileURL(entry));
  } catch {
    const npmEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_(?:prefix|global_prefix|local_prefix)$/i.test(key)));
    const root = process.env.PI_CODING_AGENT_DIR || join(execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'],
      { encoding: 'utf8', shell: process.platform === 'win32', env: npmEnv },
    ).trim(), '@earendil-works/pi-coding-agent');
    const { createJiti } = createRequire(join(root, 'package.json'))('jiti');
    return createJiti(import.meta.url, { moduleCache: false, fsCache: false }).import(entry);
  }
}
const { compressSkillList, formatSkillsCompressed, formatSkillsVerbose, loadSkillConfig, DEFAULT_FILTERED_SKILLS, default: leanTools } = await loadEntry();

async function loadBuildSystemPrompt() {
  try {
    const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    return await import(pathToFileURL(resolve(dirname(entry), 'core/system-prompt.js')));
  } catch {
    return undefined;
  }
}
const piSystemPrompt = await loadBuildSystemPrompt();

const skill = (name, root = '/home/u/.pi/agent/skills', description = `Does ${name} things.`) =>
  ({ name, description, filePath: `${root}/${name}/SKILL.md` });
const four = () => [skill('alpha'), skill('beta'), skill('gamma'), skill('delta')];
const options = (overrides = {}) => ({
  cwd: '/tmp/project',
  selectedTools: ['read', 'bash', 'edit', 'write'],
  hiddenTools: [],
  sections: {},
  skills: four(),
  ...overrides,
});
const agentConfigPath = (agentDir) => join(agentDir, 'pi-docs-slim', 'config.json');
function writeSkillConfig(agentDir, content) {
  const file = agentConfigPath(agentDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}
function withAgentDir(fn) {
  const agentDir = mkdtempSync(join(tmpdir(), 'lean-tools-agent-'));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return fn(agentDir);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(agentDir, { recursive: true, force: true });
  }
}
function registerBeforeStart(piOverrides = {}) {
  let handler;
  const activeCalls = [];
  leanTools({
    on: (event, fn) => { if (event === 'before_agent_start') handler = fn; },
    registerTool: () => {},
    getActiveTools: () => ['read', 'bash'],
    setActiveTools: (tools) => activeCalls.push(tools),
    getAllTools: () => ['read', 'bash', 'mcp', 'ctx_stats'].map((name) => ({ name })),
    ...piOverrides,
  });
  return {
    handler: (event, ctx) => handler(event, {
      sessionManager: { getBranch: () => [] },
      ...ctx,
    }),
    activeCalls,
  };
}

test('grouped rendering: root stated once, every name and description kept, sorted', () => {
  const out = formatSkillsCompressed([skill('beta'), skill('alpha'), skill('gamma'), skill('delta')], 'read');
  assert.match(out, /## Skills in \/home\/u\/\.pi\/agent\/skills\//);
  assert.match(out, /Each skill file is at \/home\/u\/\.pi\/agent\/skills\/<name>\/SKILL\.md/);
  assert.ok(!out.includes('<available_skills>'));
  const order = ['alpha', 'beta', 'delta', 'gamma'].map((name) => out.indexOf(`- ${name}:`));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'entries sorted by name');
  for (const name of ['alpha', 'beta', 'gamma', 'delta']) assert.ok(out.includes(`Does ${name} things.`));
  assert.ok(out.length < formatSkillsVerbose(four(), 'read').length);
});

test('explicit paths: non-conventional locations keep their full file path', () => {
  const odd = { name: 'routed', description: 'Via Magpie.', filePath: '/home/u/.config/magpie/skill-router/abc123-slash/routed.md' };
  const out = formatSkillsCompressed([...four(), odd], 'read');
  assert.match(out, /## Skills with explicit file paths/);
  assert.ok(out.includes(`- routed (file: ${odd.filePath}): Via Magpie.`));
});

test('duplicate names under different roots both survive, grouped apart', () => {
  const out = formatSkillsCompressed([
    skill('shared', '/a/skills'), skill('shared', '/b/skills'), skill('alpha'), skill('beta'),
  ], 'read');
  assert.equal(out.match(/- shared:/g).length, 2);
  assert.match(out, /## Skills in \/a\/skills\//);
  assert.match(out, /## Skills in \/b\/skills\//);
});

test('description whitespace collapses to one bullet line', () => {
  const folded = skill('alpha', '/r', 'First line\n  second line\tthird.');
  const out = formatSkillsCompressed([folded, skill('beta'), skill('gamma'), skill('delta')], 'read');
  assert.ok(out.includes('- alpha: First line second line third.'));
});

test('alwaysSkills keeps full descriptions; other skills keep the compact form', () => {
  const rule = skill('alpha', '/r', 'First  line\r\n  second\tline.');
  const utility = skill('beta', '/r', 'First  line\r\n  second\tline.');
  const skills = [rule, utility, skill('gamma', '/r'), skill('delta', '/r')];
  const out = formatSkillsCompressed(skills, 'read', new Set(['alpha']));
  assert.ok(out.includes('- alpha: First  line\n  second\tline.'));
  assert.ok(out.includes('- beta: First line second line.'));
  assert.ok(!out.includes('\r'), 'CRLF must be normalized');
  const defaultOut = formatSkillsCompressed(skills, 'read');
  assert.equal(formatSkillsCompressed(skills, 'read', new Set()), defaultOut, 'an empty always list keeps the current format');
  assert.ok(defaultOut.includes('- alpha: First line second line.'));
});

test('skill rendering is byte-deterministic across order, line endings, and unrelated entries', () => {
  const base = [skill('beta'), skill('alpha'), skill('gamma'), skill('delta')];
  const first = formatSkillsCompressed(base, 'read');
  assert.equal(formatSkillsCompressed([...base].reverse(), 'read'), first, 'traversal order changed the bytes');
  const ruleLf = skill('rule', '/r', 'Line one\nLine two');
  const ruleCrlf = { ...ruleLf, description: 'Line one\r\nLine two', mtime: 123 };
  const others = [skill('beta', '/r'), skill('gamma', '/r'), skill('delta', '/r')];
  assert.equal(
    formatSkillsCompressed([ruleCrlf, ...others], 'read', new Set(['rule'])),
    formatSkillsCompressed([...others].reverse().concat(ruleLf), 'read', new Set(['rule'])),
    'line endings or input order changed always-skill bytes',
  );
  const duplicateA = { ...skill('dup', '/r'), description: 'AAA' };
  const duplicateB = { ...skill('dup', '/r'), description: 'BBB' };
  assert.equal(
    formatSkillsCompressed([duplicateA, duplicateB], 'read'),
    formatSkillsCompressed([duplicateB, duplicateA], 'read'),
    'equal sort keys kept input order',
  );
  const withNewEntry = formatSkillsCompressed([...base, skill('aaa-new')], 'read');
  const withRemovedEntry = formatSkillsCompressed(base.filter((item) => item.name !== 'gamma'), 'read');
  for (const skillName of ['alpha', 'beta', 'delta']) {
    const line = first.split('\n').find((row) => row.startsWith(`- ${skillName}:`));
    assert.ok(withNewEntry.split('\n').includes(line), 'adding an entry rewrote an unchanged skill');
  }
  for (const skillName of ['alpha', 'delta']) {
    const line = first.split('\n').find((row) => row.startsWith(`- ${skillName}:`));
    assert.ok(withRemovedEntry.split('\n').includes(line), 'removing an entry rewrote an unchanged skill');
  }
});

test('compression cache invalidates when alwaysSkills membership changes', () => {
  const roles = [skill('alpha', '/r', 'Line one\nLine two'), skill('beta', '/r'), skill('gamma', '/r'), skill('delta', '/r')];
  const withAlways = options({ skills: roles });
  assert.equal(compressSkillList(withAlways, 'openai-completions', new Set(['alpha'])), true);
  assert.ok(withAlways.sections.skills.includes('- alpha: Line one\nLine two'));
  const compact = options({ skills: roles });
  assert.equal(compressSkillList(compact, 'openai-completions'), true);
  assert.ok(compact.sections.skills.includes('- alpha: Line one Line two'));
  const reordered = options({ skills: [...roles].reverse() });
  assert.equal(compressSkillList(reordered, 'openai-completions', new Set(['alpha'])), true);
  assert.equal(reordered.sections.skills, withAlways.sections.skills, 'cache or order changed the bytes');
});

test('reader wording follows the available tools', () => {
  assert.match(formatSkillsCompressed(four(), 'bash'), /Use bash to load/);
  assert.match(formatSkillsCompressed(four(), 'indirect'), /^Load a skill's file/m);
  const hidden = options({ hiddenTools: ['read'] });
  assert.equal(compressSkillList(hidden), true);
  assert.match(hidden.sections.skills, /Use bash to load/);
  const indirect = options({ hiddenTools: ['read', 'bash'] });
  assert.equal(compressSkillList(indirect), true);
  assert.doesNotMatch(indirect.sections.skills, /Use (the read tool|bash) to load/);
});

test('guards leave the prompt untouched', () => {
  const cases = [
    ['codex transport', options(), 'openai-codex-responses'],
    ['forced prompt', options({ forceSystemPrompt: 'FORCED' })],
    ['customPrompt already lists skills', options({ customPrompt: 'PARENT\n<available_skills>\n…\n</available_skills>' })],
    ['skills section already owned', options({ sections: { skills: 'PROJECT_SKILLS' } })],
    ['no sections object', options({ sections: undefined })],
    ['fewer than four visible skills', options({ skills: four().slice(0, 3) })],
    ['no reader tool', options({ selectedTools: ['edit', 'write'] })],
  ];
  for (const [label, opts, api] of cases) {
    const before = structuredClone(opts);
    assert.equal(compressSkillList(opts, api), false, label);
    assert.deepEqual(opts, before, label);
  }
});

test('disableModelInvocation skills neither count nor render', () => {
  const hidden = { ...skill('secret'), disableModelInvocation: true };
  const opts = options({ skills: [...four().slice(0, 3), hidden] });
  assert.equal(compressSkillList(opts), false, 'only three visible skills');
  const enough = options({ skills: [...four(), hidden] });
  assert.equal(compressSkillList(enough), true);
  assert.ok(!enough.sections.skills.includes('secret'));
});

test('compression that would not shorten the list is not written', () => {
  // Four skills in four distinct long roots: a group header per skill costs
  // more than the XML it replaces.
  const scattered = ['a', 'b', 'c', 'd'].map((name) =>
    skill(name, `/very/long/path/to/some/deeply/nested/skills/root/that/keeps/going/${name}`));
  const opts = options({ skills: scattered });
  assert.ok(formatSkillsCompressed(scattered, 'read').length >= formatSkillsVerbose(scattered, 'read').length);
  assert.equal(compressSkillList(opts), false);
  assert.deepEqual(opts.sections, {});
});

test('handler: Godot filtering runs before compression, optional tools trimmed once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lean-tools-test-'));
  try {
    writeFileSync(join(dir, 'project.godot'), '');
    withAgentDir(() => {
      const { handler, activeCalls } = registerBeforeStart({
        getActiveTools: () => ['read', 'bash', 'mcp', 'ctx_stats'],
      });
      const skills = [...four(), skill('modern-web-guidance'), skill('chrome-extensions')];
      const opts = options({ cwd: dir, skills });
      handler({ systemPromptOptions: opts }, { cwd: dir, model: { api: 'openai-completions' } });
      assert.deepEqual(opts.skills.map((s) => s.name), ['alpha', 'beta', 'gamma', 'delta']);
      assert.match(opts.sections.skills, /- alpha:/);
      assert.ok(!opts.sections.skills.includes('modern-web-guidance'));
      assert.deepEqual(activeCalls, [['read', 'bash']]);
      // Second run: compression still applies, tool trimming does not repeat.
      const again = options({ cwd: dir, skills: four() });
      handler({ systemPromptOptions: again }, { cwd: dir, model: { api: 'openai-completions' } });
      assert.match(again.sections.skills, /- alpha:/);
      assert.equal(activeCalls.length, 1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skill filter config: absent or invalid falls back to defaults', () => {
  withAgentDir((agentDir) => {
    const expected = [...DEFAULT_FILTERED_SKILLS].sort();
    assert.deepEqual([...loadSkillConfig().filteredSkills].sort(), expected);
    for (const bad of [
      '{', 'null', '[]', '["modern-web-guidance"]',
      '{"filteredSkills":"modern-web-guidance"}', '{"filteredSkills":[1]}',
      '{"filteredSkills":[""]}', '{"filteredSkills":["  "]}',
    ]) {
      writeSkillConfig(agentDir, bad);
      assert.deepEqual([...loadSkillConfig().filteredSkills].sort(), expected, bad);
    }
  });
});

test('skill filter config: valid file overrides defaults, empty array disables', () => {
  withAgentDir((agentDir) => {
    writeSkillConfig(agentDir, { filteredSkills: [' custom-skill ', 'modern-web-guidance'] });
    assert.deepEqual([...loadSkillConfig().filteredSkills], ['custom-skill', 'modern-web-guidance']);
    writeSkillConfig(agentDir, { filteredSkills: [] });
    assert.equal(loadSkillConfig().filteredSkills.size, 0);
  });
});

test('skill config: alwaysSkills defaults empty, validates independently, and keeps filteredSkills compatibility', () => {
  withAgentDir((agentDir) => {
    assert.deepEqual([...loadSkillConfig().alwaysSkills], []);
    writeSkillConfig(agentDir, { filteredSkills: [' custom-skill '], alwaysSkills: [' alpha ', 'rule'] });
    const both = loadSkillConfig();
    assert.deepEqual([...both.filteredSkills], ['custom-skill']);
    assert.deepEqual([...both.alwaysSkills], ['alpha', 'rule']);
    writeSkillConfig(agentDir, { filteredSkills: ['custom-skill'], alwaysSkills: ['alpha', ''] });
    const invalidAlways = loadSkillConfig();
    assert.deepEqual([...invalidAlways.filteredSkills], ['custom-skill'], 'invalid alwaysSkills must not discard filteredSkills');
    assert.equal(invalidAlways.alwaysSkills.size, 0);
    writeSkillConfig(agentDir, { filteredSkills: [1], alwaysSkills: ['alpha'] });
    const invalidFilter = loadSkillConfig();
    assert.deepEqual([...invalidFilter.filteredSkills].sort(), [...DEFAULT_FILTERED_SKILLS].sort());
    assert.deepEqual([...invalidFilter.alwaysSkills], ['alpha'], 'invalid filteredSkills must not discard alwaysSkills');
  });
});

test('handler: alwaysSkills config preserves behavior descriptions while filteredSkills still removes skills', () => {
  const plain = mkdtempSync(join(tmpdir(), 'lean-tools-always-plain-'));
  const godot = mkdtempSync(join(tmpdir(), 'lean-tools-always-godot-'));
  try {
    writeFileSync(join(godot, 'project.godot'), '');
    withAgentDir((agentDir) => {
      writeSkillConfig(agentDir, { filteredSkills: ['beta'], alwaysSkills: ['alpha'] });
      const { handler } = registerBeforeStart();
      const rule = skill('alpha', '/r', 'Rule  one\r\n  Rule two');
      const skills = [rule, skill('beta', '/r'), skill('gamma', '/r'), skill('delta', '/r'), skill('epsilon', '/r')];
      const nonGodot = options({ cwd: plain, skills });
      handler({ systemPromptOptions: nonGodot }, { cwd: plain, model: undefined });
      assert.ok(nonGodot.sections.skills.includes('- alpha: Rule  one\n  Rule two'));
      assert.ok(nonGodot.sections.skills.includes('- beta: Does beta things.'));
      const godotOpts = options({ cwd: godot, skills });
      handler({ systemPromptOptions: godotOpts }, { cwd: godot, model: undefined });
      assert.ok(!godotOpts.skills.some((item) => item.name === 'beta'));
      assert.ok(!godotOpts.sections.skills.includes('- beta:'));
      assert.ok(godotOpts.sections.skills.includes('- alpha: Rule  one\n  Rule two'));
    });
  } finally {
    rmSync(plain, { recursive: true, force: true });
    rmSync(godot, { recursive: true, force: true });
  }
});

test('handler: configured Godot filter replaces defaults and ignores project files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lean-tools-configured-'));
  try {
    writeFileSync(join(dir, 'project.godot'), '');
    writeFileSync(join(dir, 'AGENTS.md'), 'filteredSkills: beta');
    mkdirSync(join(dir, '.pi', 'pi-docs-slim'), { recursive: true });
    writeFileSync(join(dir, '.pi', 'pi-docs-slim', 'config.json'), JSON.stringify({ filteredSkills: ['beta'] }));
    withAgentDir((agentDir) => {
      writeSkillConfig(agentDir, { filteredSkills: ['alpha'] });
      const { handler } = registerBeforeStart();
      const skills = [...four(), skill('modern-web-guidance'), skill('chrome-extensions')];
      const opts = options({ cwd: dir, skills });
      handler({ systemPromptOptions: opts }, { cwd: dir, model: { api: 'openai-completions' } });
      assert.deepEqual(opts.skills.map((s) => s.name), [
        'beta', 'gamma', 'delta', 'modern-web-guidance', 'chrome-extensions',
      ]);
      assert.match(opts.sections.skills, /- modern-web-guidance:/);
      assert.ok(!opts.sections.skills.includes('- alpha:'));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handler: invalid Godot config falls back to default filter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lean-tools-invalid-'));
  try {
    writeFileSync(join(dir, 'project.godot'), '');
    withAgentDir((agentDir) => {
      writeSkillConfig(agentDir, '{not json');
      const { handler } = registerBeforeStart();
      const opts = options({
        cwd: dir,
        skills: [...four(), skill('modern-web-guidance'), skill('chrome-extensions')],
      });
      handler({ systemPromptOptions: opts }, { cwd: dir, model: { api: 'openai-completions' } });
      assert.deepEqual(opts.skills.map((s) => s.name), ['alpha', 'beta', 'gamma', 'delta']);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handler: works from an empty directory without project documents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lean-tools-empty-'));
  try {
    withAgentDir(() => {
      const { handler } = registerBeforeStart();
      const skills = [...four(), skill('modern-web-guidance'), skill('chrome-extensions')];
      const opts = options({ cwd: dir, skills });
      handler({ systemPromptOptions: opts }, { cwd: dir, model: { api: 'openai-completions' } });
      assert.deepEqual(opts.skills.map((s) => s.name), skills.map((s) => s.name));
      assert.match(opts.sections.skills, /- modern-web-guidance:/);
      assert.match(opts.sections.skills, /- chrome-extensions:/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handler: Godot project cache is keyed by cwd', () => {
  const godot = mkdtempSync(join(tmpdir(), 'lean-tools-godot-cache-'));
  const plain = mkdtempSync(join(tmpdir(), 'lean-tools-plain-cache-'));
  try {
    writeFileSync(join(godot, 'project.godot'), '');
    withAgentDir(() => {
      const { handler } = registerBeforeStart();
      const webSkills = () => [...four(), skill('modern-web-guidance')];
      const godotOpts = options({ cwd: godot, skills: webSkills() });
      handler({ systemPromptOptions: godotOpts }, { cwd: godot, model: undefined });
      assert.deepEqual(godotOpts.skills.map((s) => s.name), ['alpha', 'beta', 'gamma', 'delta']);
      const plainOpts = options({ cwd: plain, skills: webSkills() });
      handler({ systemPromptOptions: plainOpts }, { cwd: plain, model: undefined });
      assert.ok(plainOpts.skills.some((s) => s.name === 'modern-web-guidance'));
      const godotAgain = options({ cwd: godot, skills: webSkills() });
      handler({ systemPromptOptions: godotAgain }, { cwd: godot, model: undefined });
      assert.deepEqual(godotAgain.skills.map((s) => s.name), ['alpha', 'beta', 'gamma', 'delta']);
    });
  } finally {
    rmSync(godot, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  }
});

test('handler: skill compression cache invalidates on options or skill changes', () => {
  const { handler } = registerBeforeStart();
  const skills = four();
  const first = options({ skills });
  handler({ systemPromptOptions: first }, { cwd: '/tmp/not-godot', model: { api: 'openai-completions' } });
  assert.match(first.sections.skills, /Use the read tool to load/);
  const bashOnly = options({ skills, hiddenTools: ['read'] });
  handler({ systemPromptOptions: bashOnly }, { cwd: '/tmp/not-godot', model: { api: 'openai-completions' } });
  assert.match(bashOnly.sections.skills, /Use bash to load/);
  skills[0].description = 'Changed description.';
  const changed = options({ skills });
  handler({ systemPromptOptions: changed }, { cwd: '/tmp/not-godot', model: { api: 'openai-completions' } });
  assert.match(changed.sections.skills, /- alpha: Changed description\./);
  const codex = options({ skills });
  handler({ systemPromptOptions: codex }, { cwd: '/tmp/not-godot', model: { api: 'openai-codex-responses' } });
  assert.equal(codex.sections.skills, undefined);
});

test('handler: deferred trimming is a no-op when no optional tools are active', () => {
  withAgentDir(() => {
    const { handler, activeCalls } = registerBeforeStart();
    handler(
      { systemPromptOptions: options({ skills: four() }) },
      { cwd: '/tmp/not-godot', model: undefined },
    );
    assert.deepEqual(activeCalls, []);
  });
});

test('handler: non-Godot projects keep web skills, compressed', () => {
  let handler;
  leanTools({
    on: (_event, fn) => { handler = fn; },
    registerTool: () => {},
    getActiveTools: () => ['read'],
    setActiveTools: () => {},
    getAllTools: () => [],
  });
  const opts = options({ skills: [...four(), skill('modern-web-guidance')] });
  handler({ systemPromptOptions: opts }, { cwd: '/tmp/not-godot', model: undefined, sessionManager: { getBranch: () => [] } });
  assert.ok(opts.sections.skills.includes('- modern-web-guidance:'));
});

test('compressed skills survive Pi buildSystemPrompt with appendSystemPrompt and contextFiles', { skip: !piSystemPrompt }, () => {
  const rule = skill('alpha', '/r', 'Rule one\nRule two');
  const opts = options({
    cwd: '/tmp/project',
    skills: [rule, skill('beta', '/r'), skill('gamma', '/r'), skill('delta', '/r')],
    appendSystemPrompt: 'APPEND_KEEP',
    contextFiles: [{ path: '/tmp/project/AGENTS.md', content: 'CONTEXT_KEEP' }],
  });
  assert.equal(compressSkillList(opts, undefined, new Set(['alpha'])), true);
  const rendered = piSystemPrompt.buildSystemPrompt(opts);
  const sections = piSystemPrompt.buildSystemPromptSections(opts);
  assert.equal(sections.skills, `<skills>\n${opts.sections.skills}\n</skills>`);
  assert.ok(rendered.includes(sections.skills));
  assert.ok(rendered.includes('- alpha: Rule one\nRule two'));
  assert.ok(rendered.includes('APPEND_KEEP'));
  assert.ok(rendered.includes('CONTEXT_KEEP'));
  assert.ok(!rendered.includes('<available_skills>'), 'Pi re-appended its verbose skills list');
  assert.equal(rendered.match(/## Skills in/g)?.length, 1, 'the skills section was rolled back or duplicated');
});
