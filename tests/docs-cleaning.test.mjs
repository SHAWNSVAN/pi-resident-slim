import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, '../extensions/docs.ts');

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

const {
  OMIT_DOCS,
  cleanRequestMessages,
  cleanSystemMessage,
  isBuiltinDocs,
  prependDocsToRunPrompt,
  renderDocsBlock,
  stripPiDocs,
} = await loadEntry();

const legacyDocs = () => [
  'Pi documentation (read only when the user asks about pi itself, its SDK, extensions, themes, skills, or TUI):',
  '- Main documentation: /opt/pi/docs',
  '- Additional docs: /opt/pi/examples',
  '- Examples: /opt/pi/examples/ (extensions, custom tools, SDK)',
  '- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory',
  '- When asked about: extensions (docs/extensions.md, examples/extensions/), themes, skills, environment variables (docs/environment-variables.md)',
  '- When working on pi topics, read the docs and examples, and follow .md cross-references before implementing',
  '- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)',
].join('\n');

test('stripPiDocs leaves docs-free text untouched, including tags and fences', () => {
  assert.equal(isBuiltinDocs(legacyDocs()), true);
  for (const text of [
    'plain project rules\nwith <other>tags</other>',
    '```md\n' + legacyDocs() + '\n```',
    'alpha\n\n' + 'x'.repeat(5000),
  ]) {
    assert.equal(stripPiDocs(text), text);
  }
  assert.equal(stripPiDocs(`${legacyDocs()}\n\nKeep this`), 'Keep this');
});

test('cleanSystemMessage caches string cleaning and invalidates on content change', () => {
  const message = { role: 'system', content: `${legacyDocs()}\n\nFirst rules` };
  const first = cleanSystemMessage(message);
  assert.equal(first.content, 'First rules');
  assert.equal(cleanSystemMessage(message).content, 'First rules');
  message.content = `${legacyDocs()}\n\nSecond rules`;
  const second = cleanSystemMessage(message);
  assert.equal(second.content, 'Second rules');
  assert.notEqual(second, first);
});

test('cleanSystemMessage caches blocks and invalidates on text change', () => {
  const block = { type: 'text', text: `${legacyDocs()}\n\nKeep block`, textSignature: 'sig' };
  const message = { role: 'system', content: [block] };
  const first = cleanSystemMessage(message);
  assert.equal(first.content[0].text, 'Keep block');
  assert.equal('textSignature' in first.content[0], false);
  const repeat = cleanSystemMessage(message);
  assert.equal(repeat.content[0].text, 'Keep block');
  block.text = `${legacyDocs()}\n\nChanged block`;
  const changed = cleanSystemMessage(message);
  assert.equal(changed.content[0].text, 'Changed block');
});

test('cleanSystemMessage clones cached sections and follows mutations', () => {
  const sections = { docs: legacyDocs(), other: 'keep' };
  const message = { role: 'system', content: '', sections };
  const first = cleanSystemMessage(message);
  assert.equal(first.sections.docs, null);
  assert.equal(first.sections.other, 'keep');
  first.sections.docs = 'corrupted';
  first.sections.other = 'corrupted';
  const repeat = cleanSystemMessage(message);
  assert.equal(repeat.sections.docs, null);
  assert.equal(repeat.sections.other, 'keep');
  sections.docs = 'project docs';
  const custom = cleanSystemMessage(message);
  assert.equal(custom.sections.docs, 'project docs');
  sections.other = 'changed';
  const changed = cleanSystemMessage(message);
  assert.equal(changed.sections.other, 'changed');
  const marker = { role: 'system', content: '', sections: { docs: `<docs>\n${OMIT_DOCS}\n</docs>` } };
  assert.equal(cleanSystemMessage(marker).sections.docs, marker.sections.docs);
});

test('cleanRequestMessages keeps cached sections isolated across calls', () => {
  const marker = { role: 'system', content: '', sections: { docs: OMIT_DOCS } };
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'system', content: '', sections: { docs: 'project docs' } },
    marker,
  ];
  const first = cleanRequestMessages(messages);
  assert.deepEqual(first[2].sections, { docs: null });
  assert.equal(marker.sections.docs, OMIT_DOCS);
  const second = cleanRequestMessages(messages);
  assert.deepEqual(second, first);
  assert.equal(messages[0], first[0]);
});

test('prependDocsToRunPrompt uses timestamp rank when a steering message shares the timestamp', () => {
  const block = renderDocsBlock('DOCS');
  const user = (text, timestamp) => ({ role: 'user', content: `AFFIX_PREFIX\n\n${text}`, timestamp });
  const reply = { role: 'assistant', content: 'ok', timestamp: 3 };
  const run = { prompt: 'explain tools', timestamp: 2, rank: 0 };
  const messages = [user('explain tools', 2), reply, user('explain tools in more depth', 2)];
  const once = prependDocsToRunPrompt(messages, run, block);
  assert.ok(once[0].content.startsWith(block), 'the /pi message must carry the guidance');
  assert.ok(!once[2].content.startsWith(block), 'the steering message must not take the guidance');
  const twice = prependDocsToRunPrompt(messages, run, block);
  assert.ok(twice[0].content.startsWith(block));
  assert.ok(!twice[2].content.startsWith(block));
});
