import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { runInit } from '../src/hosts/init.js';
import { agentIds } from '../src/hosts/registry.js';
import { toPosixPath } from '../src/util/paths.js';
import { runCli, tmpRepo } from './helpers.js';

const fresh = (): string => tmpRepo('init');

/** Every file under `dir`, relative and sorted. */
function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => !statSync(join(dir, f)).isDirectory())
    .map(toPosixPath)
    .sort();
}

/** A PATH that starts with a folder holding a `graft` command. */
function pathWithGraft(): string {
  const bin = fresh();
  for (const name of ['graft', 'graft.cmd']) {
    writeFileSync(join(bin, name), '');
    chmodSync(join(bin, name), 0o755);
  }
  return [bin, process.env.PATH].join(delimiter);
}

function init(repo: string, args: string[], env: NodeJS.ProcessEnv = { PATH: pathWithGraft() }) {
  const home = fresh();
  const r = runCli(['init', repo, ...args], { home, env });
  assert.deepEqual(readdirSync(home), [], 'init must not write to the home directory');
  return r;
}

const EXPECTED: Record<string, string[]> = {
  claude: ['.claude/settings.json', '.claude/skills/graft/SKILL.md', '.mcp.json'],
  codex: ['.codex/config.toml', 'AGENTS.md'],
  gemini: ['.gemini/settings.json', 'GEMINI.md'],
  antigravity: ['.agents/mcp_config.json', '.agents/skills/graft/SKILL.md', 'AGENTS.md'],
};

test('the supported agents are claude, codex, gemini and antigravity', () => {
  assert.deepEqual(agentIds(), Object.keys(EXPECTED));
});

test('no agent named: lists the four, exits 1, writes nothing', () => {
  const repo = fresh();
  const r = init(repo, []);
  assert.equal(r.status, 1, r.describe());
  for (const id of agentIds()) assert.match(r.stderr, new RegExp(`^  ${id} `, 'm'));
  assert.match(r.stderr, /graft init \. --agents claude/);
  assert.deepEqual(readdirSync(repo), []);
});

test('an unknown agent stops everything, even beside a valid one', () => {
  const repo = fresh();
  const r = init(repo, ['--agents', 'claude', 'nope']);
  assert.equal(r.status, 1, r.describe());
  assert.match(r.stderr, /unknown agent: nope/);
  assert.deepEqual(readdirSync(repo), []);
});

test('no graft command on PATH: exits 1 and writes nothing, unless --no-mcp', () => {
  const repo = fresh();
  const r = init(repo, ['--agents', 'claude'], { PATH: fresh() });
  assert.equal(r.status, 1, r.describe());
  assert.match(r.stderr, /no `graft` command on your PATH/);
  assert.deepEqual(readdirSync(repo), []);

  const skipped = init(repo, ['--agents', 'claude', '--no-mcp'], { PATH: fresh() });
  assert.equal(skipped.status, 0, skipped.describe());
  assert.deepEqual(files(repo), ['.claude/settings.json', '.claude/skills/graft/SKILL.md']);
});

for (const [id, expected] of Object.entries(EXPECTED)) {
  test(`--agents ${id} writes exactly its files, and a second run changes nothing`, () => {
    const repo = fresh();
    const r = init(repo, ['--agents', id]);
    assert.equal(r.status, 0, r.describe());
    assert.deepEqual(files(repo), expected);
    assert.match(r.stderr, /next: run graft build/);

    const before = expected.map((f) => readFileSync(join(repo, f), 'utf8'));
    assert.deepEqual(runInit(repo, [id]).map((w) => w.action), expected.map(() => 'unchanged'));
    assert.deepEqual(expected.map((f) => readFileSync(join(repo, f), 'utf8')), before);
  });
}

test('codex: init says the project has to be trusted', () => {
  assert.match(init(fresh(), ['--agents', 'codex']).stderr, /trusted/);
});

test('--dry-run prints the files and writes nothing', () => {
  const repo = fresh();
  const r = init(repo, ['--agents', 'claude', 'codex', '--dry-run']);
  assert.equal(r.status, 0, r.describe());
  for (const f of [...EXPECTED.claude, ...EXPECTED.codex]) assert.ok(toPosixPath(r.stderr).includes(`  ${f}\n`), f);
  assert.deepEqual(readdirSync(repo), []);
});

test("naming one agent leaves another agent's files alone", () => {
  const repo = fresh();
  runInit(repo, ['claude', 'gemini']);
  const gemini = readFileSync(join(repo, 'GEMINI.md'), 'utf8');
  runInit(repo, ['codex']);
  assert.equal(readFileSync(join(repo, 'GEMINI.md'), 'utf8'), gemini);
  assert.ok(existsSync(join(repo, '.claude', 'skills', 'graft', 'SKILL.md')));
});

test('agents that share AGENTS.md get one block in it, beside the text the user wrote', () => {
  const repo = fresh();
  writeFileSync(join(repo, 'AGENTS.md'), '# House rules\n');
  runInit(repo, ['codex', 'antigravity']);
  const text = readFileSync(join(repo, 'AGENTS.md'), 'utf8');
  assert.ok(text.startsWith('# House rules\n'));
  assert.equal(text.match(/graft:start/g)!.length, 1);
});

test('init leaves hooks and the status line in settings.json as they are', () => {
  const repo = fresh();
  const mine = { model: 'x', statusLine: { command: 'mine' }, hooks: { Stop: [{ hooks: [{ command: 'mine.sh' }] }] } };
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify(mine));
  runInit(repo, ['claude']);
  const { permissions, ...rest } = JSON.parse(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'));
  assert.ok(permissions.allow.length > 0);
  assert.deepEqual(rest, mine);
});

test('a settings file that does not parse is left alone and reported', () => {
  const repo = fresh();
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.claude', 'settings.json'), '{ "model": "x", // comment\n}');
  const r = init(repo, ['--agents', 'claude']);
  assert.equal(r.status, 1, r.describe());
  assert.match(toPosixPath(r.stderr), /⚠ \.claude\/settings\.json/);
  assert.equal(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'), '{ "model": "x", // comment\n}');
  assert.ok(existsSync(join(repo, '.mcp.json')), 'the other files are still written');
});

test('a symlinked settings file stays a symlink; its target is updated', { skip: process.platform === 'win32' }, () => {
  const repo = fresh(); const dotfiles = fresh();
  writeFileSync(join(dotfiles, 'settings.json'), '{"model":"x"}');
  mkdirSync(join(repo, '.claude'));
  symlinkSync(join(dotfiles, 'settings.json'), join(repo, '.claude', 'settings.json'));
  runInit(repo, ['claude']);
  assert.ok(lstatSync(join(repo, '.claude', 'settings.json')).isSymbolicLink());
  const target = JSON.parse(readFileSync(join(dotfiles, 'settings.json'), 'utf8'));
  assert.equal(target.model, 'x');
  assert.ok(target.permissions.allow.includes('mcp__graft__*'));
});

test('removed flags are errors, not silent no-ops', () => {
  const repo = fresh();
  for (const flag of ['--no-build', '--no-global', '--no-agents', '--all-agents', '--list-agents', '--no-hooks', '--no-statusline', '--yes', '--trail', '--verbose']) {
    const r = runCli(['init', repo, '--agents', 'claude', flag], { home: fresh() });
    assert.equal(r.status, 1, `${flag}: ${r.describe()}`);
    assert.match(r.stderr, /unknown option/, flag);
  }
  assert.deepEqual(readdirSync(repo), []);
});
