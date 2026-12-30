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
  hasDocsGuidance,
  injectDocsIntoUserMessage,
  isBuiltinDocs,
  learnNativeDocs,
  renderDocsBlock,
  stripPiDocs,
} = await loadEntry();

const userText = (message) => typeof message.content === 'string' ? message.content
  : message.content.map((part) => part.type === 'text' ? part.text : '').join('');

const nativeDocs = [
  'Pi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):',
  '- Main documentation: /opt/pi/docs',
  '- Additional docs: /opt/pi/examples',
  '- Examples: /opt/pi/examples/ (extensions, custom tools, SDK)',
  '- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory',
  '- When asked about: extensions (docs/extensions.md, examples/extensions/), themes, skills, MCP, codemode (docs/codemode.md), environment variables (docs/environment-variables.md)',
  '- When working on pi topics, read the docs and examples, and follow .md cross-references before implementing',
  '- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)',
].join('\n');
const docsBlock = () => `<docs>\n${nativeDocs}\n</docs>`;
const bootstrap = {};
learnNativeDocs(bootstrap, () => `<context>\n<docs>\n${bootstrap.sections?.docs ?? nativeDocs}\n</docs>\n</context>`);

test('stripPiDocs leaves docs-free text untouched, including tags and fences', () => {
  assert.equal(isBuiltinDocs(nativeDocs), true);
  for (const text of [
    'plain project rules\nwith <other>tags</other>',
    '```md\n' + docsBlock() + '\n```',
    'alpha\n\n' + 'x'.repeat(5000),
  ]) {
    assert.equal(stripPiDocs(text), text);
  }
  assert.equal(stripPiDocs(`${docsBlock()}\n\nKeep this`), 'Keep this');
});

test('cleanSystemMessage caches string cleaning and invalidates on content change', () => {
  const message = { role: 'system', content: `${docsBlock()}\n\nFirst rules` };
  const first = cleanSystemMessage(message);
  assert.equal(first.content, 'First rules');
  assert.equal(cleanSystemMessage(message).content, 'First rules');
  message.content = `${docsBlock()}\n\nSecond rules`;
  const second = cleanSystemMessage(message);
  assert.equal(second.content, 'Second rules');
  assert.notEqual(second, first);
});

test('cleanSystemMessage caches blocks and invalidates on text change', () => {
  const block = { type: 'text', text: `${docsBlock()}\n\nKeep block`, textSignature: 'sig' };
  const message = { role: 'system', content: [block] };
  const first = cleanSystemMessage(message);
  assert.equal(first.content[0].text, 'Keep block');
  assert.equal('textSignature' in first.content[0], false);
  const repeat = cleanSystemMessage(message);
  assert.equal(repeat.content[0].text, 'Keep block');
  block.text = `${docsBlock()}\n\nChanged block`;
  const changed = cleanSystemMessage(message);
  assert.equal(changed.content[0].text, 'Changed block');
});

test('cleanSystemMessage clones cached sections and follows mutations', () => {
  const sections = { docs: nativeDocs, other: 'keep' };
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

test('injectDocsIntoUserMessage is idempotent and preserves message content', () => {
  const block = renderDocsBlock('DOCS');
  const earlier = { role: 'user', content: [{ type: 'text', text: 'earlier explain themes' }], timestamp: 1 };
  const trigger = { role: 'user', content: [{ type: 'text', text: 'explain themes' }, { type: 'image', data: 'x', mimeType: 'image/png' }], timestamp: 2 };
  const reply = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 3 };
  const messages = [earlier, trigger, reply];

  const withDocs = injectDocsIntoUserMessage(trigger, block);
  assert.equal(hasDocsGuidance(messages, block), false);
  assert.deepEqual(withDocs.content[0], { type: 'text', text: block });
  assert.deepEqual(withDocs.content.slice(1), trigger.content);
  assert.equal(trigger.content.length, 2, 'the saved message must not grow');
  assert.equal(hasDocsGuidance([earlier, withDocs, reply], block), true);

  const same = injectDocsIntoUserMessage(withDocs, block);
  assert.equal(same, withDocs, 'a second pass must not duplicate the guidance');
  assert.equal(userText(withDocs).split(block).length - 1, 1);
  assert.equal(injectDocsIntoUserMessage({ role: 'user', content: 'plain question' }, block).content, `${block}\n\nplain question`);
  // Another transform may have changed whitespace around the block; still only once.
  const prefixed = { role: 'user', content: `AFFIX_PREFIX\n\n${block}\n\nquestion` };
  assert.equal(injectDocsIntoUserMessage(prefixed, block), prefixed);
});
