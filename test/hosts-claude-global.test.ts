/**
 * The user-level Claude Code files. Older versions of graft wrote them; this one
 * must never write them, and `uninstall` must still remove them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeGlobalTargets } from '../src/hosts/legacy.js';
import { planInit } from '../src/hosts/plan.js';
import { planRetract, runRetract } from '../src/hosts/retract.js';
import { tmpRepo } from './helpers.js';

const settingsOf = (home: string): string => join(home, '.claude', 'settings.json');
const shimOf = (home: string): string => join(home, '.claude', 'helpers', 'graft-hooks.cjs');
const userMcpOf = (home: string): string => join(home, '.claude.json');
const readJson = (p: string): Record<string, any> => JSON.parse(readFileSync(p, 'utf8'));

/** A home directory as graft 0.21.1 left it, beside the user's own settings. */
function oldHome(): string {
  const home = tmpRepo('cghome');
  mkdirSync(join(home, '.claude', 'helpers'), { recursive: true });
  writeFileSync(shimOf(home), '// shim\n');
  const hook = (sub: string) => [{ hooks: [{ type: 'command', command: `node "${shimOf(home)}" ${sub}`, timeout: 8000 }] }];
  writeFileSync(settingsOf(home), JSON.stringify({
    theme: 'light',
    hooks: { SessionStart: hook('session-start'), Stop: hook('stop') },
  }));
  writeFileSync(userMcpOf(home), JSON.stringify({
    mcpServers: { paper: { command: 'paper' }, graft: { command: 'graft', args: ['mcp'] } },
  }));
  return home;
}

test('init plans no write outside the repo, for any agent', () => {
  const home = tmpRepo('cgplan');
  mkdirSync(join(home, '.codex'), { recursive: true });
  const repo = tmpRepo('cgplanrepo');
  const writes = planInit(repo, { home }).flatMap((p) => p.writes);
  assert.ok(writes.length > 0);
  assert.deepEqual(writes.filter((w) => w.scope === 'global' || !w.path.startsWith(repo)), []);
  assert.deepEqual(readdirSync(home), ['.codex']);
});

test('uninstall removes the user-level files an older version wrote, and nothing else', () => {
  const home = oldHome();
  const repo = tmpRepo('cgretractrepo');
  const planned = planRetract(repo, { home }).map((r) => r.path);
  for (const t of claudeGlobalTargets(home)) assert.ok(planned.includes(t.path), t.path);

  runRetract(repo, { home, apply: true });

  assert.equal(existsSync(shimOf(home)), false, 'shim gone');
  assert.deepEqual(readJson(settingsOf(home)), { theme: 'light' });
  assert.deepEqual(readJson(userMcpOf(home)), { mcpServers: { paper: { command: 'paper' } } });
});

test('--no-global uninstall leaves the user-level files in place', () => {
  const home = oldHome();
  runRetract(tmpRepo('cgretractkeeprepo'), { home, global: false, apply: true });
  assert.ok(existsSync(shimOf(home)));
  assert.ok(readJson(settingsOf(home)).hooks?.SessionStart);
});
