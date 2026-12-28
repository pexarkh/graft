import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { runRetract } from '../src/hosts/retract.js';
import { homeEnv, tmpRepo } from './helpers.js';
import { oldInstall, write } from './old-install.js';

function verify(home: string, ...dirs: string[]) {
  const r = spawnSync(process.execPath, ['scripts/verify-clean.mjs', ...dirs], { encoding: 'utf8', env: homeEnv(home) });
  return { status: r.status, out: r.stdout + r.stderr };
}

const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => statSync(join(dir, f)).isFile()).map((f) => f.replace(/\\/g, '/')).sort();

test('finds every trace of an old install, prints nothing else, and changes nothing', () => {
  const repo = tmpRepo('verify'); const home = tmpRepo('verify-home');
  oldInstall(repo, home, true);
  const before = [repo, home].map((d) => files(d).map((f) => [f, readFileSync(join(d, f), 'utf8')]));
  const { status, out } = verify(home, repo);
  assert.equal(status, 1);
  const graphFiles = /^graft\/(?!\.cache\/wiring-stamp)|^\.graft\/config\.json$/;
  for (const dir of [repo, home]) {
    for (const f of files(dir)) {
      if (graphFiles.test(f)) continue;
      const listed = out.split('\n').some((l) => l.startsWith('  ') && f.startsWith(l.trim().split('  ')[0]));
      assert.ok(listed, `${f} was not reported:\n${out}`);
    }
  }
  assert.doesNotMatch(out, /my-lint|theme|userID|node_modules|# Mine|snap/, "the user's own settings are not printed");
  assert.deepEqual([repo, home].map((d) => files(d).map((f) => [f, readFileSync(join(d, f), 'utf8')])), before);
});

test('is satisfied after `graft uninstall`, with or without the graph', () => {
  for (const cache of [true, false]) {
    const repo = tmpRepo('verify'); const home = tmpRepo('verify-home');
    oldInstall(repo, home, true);
    runRetract(repo, { home, cache });
    assert.deepEqual(verify(home, repo), { status: 0, out: 'clean: no graft setup found\n' });
  }
});

test('reports approvals the user granted, and server lists, but not a project whose folder is named graft', () => {
  const home = tmpRepo('verify-home');
  write(home, '.claude.json', JSON.stringify({
    projects: { '/work/graft': { allowedTools: ['mcp__graft__graft_find_code', 'Bash(ls)'], enabledMcpjsonServers: ['graft', 'other'] } },
    recent: ['graft'],
  }));
  const { status, out } = verify(home);
  assert.equal(status, 1);
  assert.match(out, /projects\["\/work\/graft"\]\.allowedTools\[0\]: mcp__graft__graft_find_code/);
  assert.match(out, /enabledMcpjsonServers\[0\]: graft/);
  assert.match(out, /\n2 graft entries found/);
});

test('a file it cannot parse is named, not quoted', () => {
  const home = tmpRepo('verify-home');
  write(home, '.claude/settings.json', '{ "secret": "hunter2", "x": "graft" ');
  const { status, out } = verify(home);
  assert.equal(status, 1);
  assert.match(out, /settings\.json {2}can't be parsed/);
  assert.doesNotMatch(out, /hunter2/);
});
