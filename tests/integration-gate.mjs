// Gate for integration-suite.mjs: it needs a global Pi install (>=0.87.1,
// with its bundled deps) and pi-context-view (0.6.0 or 0.8.x-0.10.x). When a
// prerequisite is missing the suite registers as skipped with the reason
// instead of failing; unit tests still cover the logic. All checks are
// synchronous and run before anything from Pi is loaded, so a missing
// pi-context-view no longer requires loading Pi first.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

function piRoot() {
  if (process.env.PI_CODING_AGENT_DIR) return process.env.PI_CODING_AGENT_DIR;
  // npm --prefix ... test exports that local prefix; do not mistake it for the global installation.
  const npmEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_(?:prefix|global_prefix|local_prefix)$/i.test(key)));
  const globalRoot = execFileSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'],
    { encoding: 'utf8', shell: process.platform === 'win32', env: npmEnv },
  ).trim();
  return join(globalRoot, '@earendil-works/pi-coding-agent');
}

function missingPrerequisite() {
  let root;
  try {
    root = piRoot();
  } catch {
    return 'could not locate the global npm root (is npm installed?)';
  }
  if (!existsSync(join(root, 'package.json'))) return `Pi not found at ${root}`;
  const req = createRequire(join(root, 'package.json'));
  if (!existsSync(join(root, 'dist/index.js'))) return `Pi dist not found at ${join(root, 'dist/index.js')}`;
  try {
    req.resolve('jiti');
  } catch {
    return `jiti not resolvable from ${root}`;
  }
  // Pi's own packages sit under pi-coding-agent/node_modules (npm -g) or beside it (hoisted installs such as Pi's releases).
  for (const name of ['@earendil-works/pi-ai', '@earendil-works/pi-tui', '@earendil-works/pi-agent-core']) {
    const dir = [join(root, 'node_modules', name), join(root, '../..', name)]
      .find((candidate) => existsSync(join(candidate, 'package.json')));
    if (!dir || !existsSync(join(dir, 'dist/index.js'))) return `${name} dist not found under ${root}`;
  }
  const viewDir = process.env.PI_CONTEXT_VIEW_DIR || join(homedir(), '.pi/agent/npm/node_modules/pi-context-view');
  if (!existsSync(join(viewDir, 'package.json'))) return `pi-context-view not found at ${viewDir}`;
  const viewVersion = createRequire(join(viewDir, 'package.json'))('./package.json').version ?? '';
  if (!(viewVersion === '0.6.0' || /^0\.(8|9|10)\.\d+$/.test(viewVersion))) {
    return `this suite targets pi-context-view 0.6.0 or 0.8.x-0.10.x, found ${viewVersion || 'unknown'}`;
  }
  return null;
}

const missing = missingPrerequisite();
if (missing) {
  test('integration prerequisites', { skip: missing }, () => {});
} else {
  await import('./integration-suite.mjs');
}
