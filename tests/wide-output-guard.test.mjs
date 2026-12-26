import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, '../extensions/lean-tools.ts');

// Same loader fallback as skill-compression.test.mjs.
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

const { wideOutputReason } = await loadEntry();
const fixture = mkdtempSync(join(tmpdir(), "wide-guard-fixture-"));
for (const file of [
  "ui/main.gd",
  "game/session.gd",
  "log.txt",
  "a.gd",
  "b.gd",
  "cyber-yaoi-love/ui/main.gd",
  "cyber-yaoi-love/project.godot",
]) {
  const target = join(fixture, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, "x\n".repeat(6000));
}
const blocked = (cmd) => assert.notEqual(wideOutputReason(cmd, fixture), null, cmd);
const allowed = (cmd) => assert.equal(wideOutputReason(cmd, fixture), null, cmd);

test('wide sed/awk ranges blocked, narrow allowed', () => {
  blocked("sed -n '1,200p' ui/main.gd");
  blocked('sed -n "240,400p" game/session.gd');
  blocked("awk 'NR>=1 && NR<=300' ui/main.gd");
  blocked("awk 'FNR>=1 && FNR<=300' ui/main.gd");
  blocked('sed -n 1,500p ui/main.gd'); // unquoted range
  blocked("sed -n '100,$p' ui/main.gd"); // to EOF
  blocked("sed '1,500!d' ui/main.gd");
  allowed("sed -n '240,300p' ui/main.gd");
  allowed("sed -n '1,80p' ui/main.gd");
  blocked("sed -n '1,81p' ui/main.gd");
  allowed("sed -n 's/foo/bar/p' ui/main.gd");
  allowed('sed -i "s/foo/bar/" ui/main.gd');
  blocked("sed 's/foo/bar/' ui/main.gd"); // whole transformed file
  blocked("awk '{print}' ui/main.gd");
  allowed("awk '/error/ {print}' log.txt");
  allowed("awk 'END {print NR}' ui/main.gd");
});

test('bare cat blocked; stderr redirect does not exempt', () => {
  blocked('cat ui/main.gd');
  blocked('cd cyber-yaoi-love && cat project.godot');
  blocked('cd cyber-yaoi-love\ncat ui/main.gd');
  blocked('cat ui/main.gd 2>/dev/null');
  blocked("sed -n '1,500p' ui/main.gd 2>&1");
  blocked('cat ui/main.gd >&2');
  blocked('cat -n ui/main.gd');
  blocked('cat -- ui/main.gd');
  blocked('nl ui/main.gd');
  allowed('cat a.gd b.gd > /tmp/out.txt');
  allowed('cat ui/main.gd > /tmp/out.txt 2>&1');
  allowed('cat <<EOF\nhello\nEOF');
  allowed("cat > /tmp/f.txt <<'EOF'\ncat ui/main.gd\nEOF\necho done");
});

test('pipeline: last limiter or filter decides', () => {
  allowed('cat ui/main.gd | head -50');
  allowed('cat ui/main.gd | wc -l');
  allowed('cat ui/main.gd | grep -n "func "');
  allowed("sed -n '1,500p' ui/main.gd | grep -n pickup");
  allowed("cat ui/main.gd | sed -n '1,10p'");
  blocked('cat ui/main.gd | head -500'); // reducer itself wide
  blocked("sed -n '1,500p' ui/main.gd | tail -n 400");
  blocked("cat ui/main.gd | sed 's/foo/bar/'");
  blocked('cat ui/main.gd | sort');
  blocked('cat a.gd | wc -l; cat b.gd'); // exemption is per segment
});

test('large head/tail blocked, small allowed', () => {
  blocked('head -n 500 ui/main.gd');
  blocked('tail -200 log.txt');
  blocked('head --lines=500 ui/main.gd');
  blocked('head -c 20000 ui/main.gd');
  blocked('tail -n +1 log.txt');
  blocked('head -n -5 ui/main.gd');
  allowed('head -n 50 ui/main.gd');
  allowed('tail -20 log.txt');
  allowed('head -c 2000 ui/main.gd');
});

test('ordinary commands untouched', () => {
  allowed('grep -rn "battle_attack" . --include=*.gd');
  allowed('git diff --stat');
  allowed('git log --oneline -5');
  allowed('echo "a; cat ui/main.gd"');
  allowed(undefined);
  allowed(42);
});

test('rtk-rewritten reads are judged like cat/head', () => {
  blocked('rtk read ui/main.gd');
  blocked('rtk read ui/main.gd --head-lines 500');
  allowed('rtk read ui/main.gd --head-lines 20');
  allowed('rtk read ui/main.gd --tail-lines 20');
  allowed('rtk read ui/main.gd --tail-lines=20');
  allowed('rtk read ui/main.gd --max-lines 40');
  allowed('rtk read ui/main.gd -m 40');
  blocked('rtk read ui/main.gd --tail-lines 500');
  blocked('rtk read ui/main.gd --max-lines 500');
  allowed('rtk read ui/main.gd --head-lines 20 --tail-lines 20');
  allowed('rtk git status');
  allowed('rtk grep battle_attack ui/main.gd');
});

test("small-file cat in compound command is exempt, large still blocked", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "wide-guard-"));
  writeFileSync(join(dir, "governance.json"), '{"a":1}\n');
  writeFileSync(join(dir, "big.txt"), "x".repeat(9000));
  assert.equal(wideOutputReason(`cd ${dir} && git status --short && cat governance.json 2>/dev/null || true`, dir), null);
  assert.notEqual(wideOutputReason(`cat ${join(dir, "big.txt")}`, dir), null);
  assert.match(wideOutputReason(`cat ${join(dir, "big.txt")}`, dir), /被拦的片段/);
});

test("sed/grep/head on small files exempt, on large still blocked", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "wide-guard2-"));
  writeFileSync(join(dir, "small.json"), '{"a":1}\n'.repeat(20));
  writeFileSync(join(dir, "big.txt"), "x\n".repeat(6000));
  assert.equal(wideOutputReason(`sed -n '1,200p' small.json`, dir), null);
  assert.equal(wideOutputReason(`grep -n a small.json`, dir), null);
  assert.equal(wideOutputReason(`head -500 small.json`, dir), null);
  assert.notEqual(wideOutputReason(`sed -n '1,200p' big.txt`, dir), null);
  assert.notEqual(wideOutputReason(`head -500 big.txt`, dir), null);
});

test('explicit missing paths pass as short errors, globs stay blocked', async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "wide-guard3-"));
  writeFileSync(join(dir, "big.txt"), "x".repeat(9000));
  assert.equal(wideOutputReason("cat missing.txt", dir), null);
  assert.equal(wideOutputReason("rtk read missing/dir/file.gd 2>/dev/null", dir), null);
  assert.notEqual(wideOutputReason("cat big.txt missing.txt", dir), null);
  assert.notEqual(wideOutputReason("sed -n '1,200p' *.txt", dir), null);
});

test('exact single-file prints allow 4,096 bytes; transforms keep 3,500', async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "wide-guard4-"));
  writeFileSync(join(dir, "exact.txt"), "x".repeat(4096));
  writeFileSync(join(dir, "over.txt"), "x".repeat(4097));
  writeFileSync(join(dir, "mid.txt"), "x".repeat(3800));
  assert.equal(wideOutputReason("cat exact.txt", dir), null);
  assert.equal(wideOutputReason("sed -n '1,200p' exact.txt", dir), null);
  assert.notEqual(wideOutputReason("cat over.txt", dir), null);
  assert.notEqual(wideOutputReason("sed -n '1,200p' over.txt", dir), null);
  assert.equal(wideOutputReason("cat mid.txt", dir), null);
  assert.notEqual(wideOutputReason("cat -n mid.txt", dir), null);
  assert.notEqual(wideOutputReason("nl -ba mid.txt", dir), null);
  assert.notEqual(wideOutputReason("rtk read -n mid.txt", dir), null);
});
