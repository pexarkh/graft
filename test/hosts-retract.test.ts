import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync, lstatSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { planRetract, runRetract, changed } from '../src/hosts/retract.js';
import { runInit } from '../src/hosts/init.js';
import { agentIds } from '../src/hosts/registry.js';
import { runCli } from './helpers.js';

function fresh(): string {
  return mkdtempSync(join(tmpdir(), 'graft-retract-'));
}

function write(dir: string, rel: string, body: string): string {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return path;
}

/** A retraction report keyed by path, for asserting one target at a time. */
function byPath(rs: ReturnType<typeof runRetract>): Map<string, string> {
  return new Map(rs.map((r) => [r.path, r.action]));
}

const BLOCK = '<!-- graft:start -->\n## Graft — old text\nstale guidance\n<!-- graft:end -->';

// --------------------------------------------------------------------------
// instruction files
// --------------------------------------------------------------------------

test('an owned instruction file is deleted outright', () => {
  const d = fresh();
  const rule = write(d, join('.cursor', 'rules', 'graft.mdc'), 'stale cursor rule\n');
  const r = byPath(runRetract(d, { apply: true, global: false }));
  assert.equal(r.get(rule), 'deleted');
  assert.ok(!existsSync(rule));
});

test('a fenced section is stripped and the user\'s prose survives intact', () => {
  const d = fresh();
  const agents = write(d, 'AGENTS.md', `# My repo\n\nUser notes here.\n\n${BLOCK}\n\nMore user notes.\n`);
  runRetract(d, { apply: true, global: false });
  assert.equal(readFileSync(agents, 'utf8'), '# My repo\n\nUser notes here.\n\nMore user notes.\n');
});

test('a file that held nothing but the graft block is deleted, not left blank', () => {
  const d = fresh();
  const gemini = write(d, 'GEMINI.md', `${BLOCK}\n`);
  const r = byPath(runRetract(d, { apply: true, global: false }));
  assert.equal(r.get(gemini), 'deleted');
  assert.ok(!existsSync(gemini), 'an empty GEMINI.md is residue too');
});

test('a shared file with no graft block is reported absent and never touched', () => {
  const d = fresh();
  const agents = write(d, 'AGENTS.md', '# Just my notes\n');
  const r = byPath(runRetract(d, { apply: true, global: false }));
  assert.equal(r.get(agents), 'absent');
  assert.equal(readFileSync(agents, 'utf8'), '# Just my notes\n');
});

// --------------------------------------------------------------------------
// JSON configs
// --------------------------------------------------------------------------

test('mcpServers.graft is removed and foreign servers are preserved', () => {
  const d = fresh();
  const mcp = write(d, '.mcp.json', JSON.stringify({
    mcpServers: { graft: { command: 'graft', args: ['mcp'] }, other: { command: 'x' } },
  }));
  runRetract(d, { apply: true, global: false });
  const root = JSON.parse(readFileSync(mcp, 'utf8'));
  assert.deepEqual(Object.keys(root.mcpServers), ['other']);
});

test('a JSON config holding only the graft server is deleted', () => {
  const d = fresh();
  const kiro = write(d, join('.kiro', 'settings', 'mcp.json'), JSON.stringify({ mcpServers: { graft: {} } }));
  const r = byPath(runRetract(d, { apply: true, global: false }));
  assert.equal(r.get(kiro), 'deleted');
  assert.ok(!existsSync(kiro), 'no orphan {} left behind');
});

test('unparseable JSON is reported and left byte-for-byte alone', () => {
  const d = fresh();
  const body = '{ "mcpServers": { "graft": }  // trailing junk\n';
  const mcp = write(d, '.mcp.json', body);
  const r = byPath(runRetract(d, { apply: true, global: false }));
  assert.equal(r.get(mcp), 'skipped-unparseable');
  assert.equal(readFileSync(mcp, 'utf8'), body);
});

// --------------------------------------------------------------------------
// TOML
// --------------------------------------------------------------------------

test('[mcp_servers.graft] is removed and the neighbouring table survives', () => {
  const d = fresh();
  const toml = write(d, join('.grok', 'config.toml'),
    '[mcp_servers.graft]\ncommand = "npx"\nargs = ["-y","@nanonets/graft","mcp"]\n\n[mcp_servers.keepme]\ncommand = "y"\n');
  runRetract(d, { apply: true, global: false });
  const text = readFileSync(toml, 'utf8');
  assert.ok(!text.includes('mcp_servers.graft'));
  assert.ok(text.includes('[mcp_servers.keepme]'));
  assert.ok(!text.startsWith('\n'), 'no leading blank line left behind');
});

// --------------------------------------------------------------------------
// .claude/settings.json — graft's fragments inside a file the user owns
// --------------------------------------------------------------------------

test('graft settings fragments are removed and the user\'s own settings kept', () => {
  const d = fresh();
  const settings = write(d, join('.claude', 'settings.json'), JSON.stringify({
    statusLine: { type: 'command', command: 'node ".claude/helpers/graft-statusline.cjs"' },
    hooks: {
      PostToolUse: [
        { matcher: 'Write', hooks: [{ type: 'command', command: 'node graft-hooks.cjs post-edit' }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] },
      ],
      Stop: [{ hooks: [{ type: 'command', command: 'node graft-hooks.cjs stop' }] }],
    },
    footerLinksRegexes: ['graft/[\\w./-]+\\.md', 'docs/.*'],
    permissions: { allow: ['Bash(graft:*)', 'Bash(ls:*)'] },
    model: 'opus',
  }));
  runRetract(d, { apply: true, global: false });
  const root = JSON.parse(readFileSync(settings, 'utf8'));

  assert.equal(root.statusLine, undefined, 'graft statusline gone');
  assert.equal(root.hooks.Stop, undefined, 'graft-only event dropped entirely');
  assert.equal(root.hooks.PostToolUse.length, 1);
  assert.equal(root.hooks.PostToolUse[0].hooks[0].command, 'my-own-hook.sh', 'foreign hook kept');
  assert.deepEqual(root.footerLinksRegexes, ['docs/.*']);
  assert.deepEqual(root.permissions.allow, ['Bash(ls:*)']);
  assert.equal(root.model, 'opus', 'unrelated settings untouched');
});

test('an older statusline shape is still recognized as graft\'s own', () => {
  const d = fresh();
  // A hypothetical v4 command: different wrapper, same shim path.
  const settings = write(d, join('.claude', 'settings.json'), JSON.stringify({
    statusLine: { type: 'command', command: 'sh -c \'node .claude/helpers/graft-statusline.cjs\'' },
  }));
  const r = byPath(runRetract(d, { apply: true, global: false }));
  assert.equal(r.get(settings), 'deleted', 'matched by shim path, not string equality');
});

test('a statusline the user actually wrote is left alone', () => {
  const d = fresh();
  const settings = write(d, join('.claude', 'settings.json'), JSON.stringify({
    statusLine: { type: 'command', command: 'my-prompt.sh' },
  }));
  runRetract(d, { apply: true, global: false });
  const root = JSON.parse(readFileSync(settings, 'utf8'));
  assert.equal(root.statusLine.command, 'my-prompt.sh');
});

// --------------------------------------------------------------------------
// the cache + ignore entries
// --------------------------------------------------------------------------

test('graft/ and its ignore entries go, and the user\'s ignores stay', () => {
  const d = fresh();
  write(d, join('graft', '.graph', 'wiring.json'), '{}');
  const gitignore = write(d, '.gitignore', 'node_modules/\ndist/\n\n# graft\'s local graph cache — regenerable, not committed (run `graft build`).\n/graft/\n');
  runRetract(d, { apply: true, global: false });
  assert.ok(!existsSync(join(d, 'graft')));
  assert.equal(readFileSync(gitignore, 'utf8'), 'node_modules/\ndist/\n');
});

test('ignore files keep the user\'s own spacing, and their own comments about graft', () => {
  const d = fresh();
  const own = 'a\n\n\n\nb\n# we keep graft out of CI\n';
  const gitignore = write(d, '.gitignore', own);
  assert.equal(byPath(runRetract(d, { global: false })).get(gitignore), 'absent');
  writeFileSync(gitignore, `${own}\n/graft/\n`);
  runRetract(d, { global: false });
  assert.equal(readFileSync(gitignore, 'utf8'), own);
});

test('a folder named graft that holds no graph is the user\'s, and stays', () => {
  const d = fresh();
  const own = write(d, join('graft', 'notes.txt'), 'mine\n');
  runRetract(d, { global: false });
  assert.ok(existsSync(own));
});

test('--keep-cache keeps the graph and build options, and still cleans the ignore files and old hook data', () => {
  const d = fresh();
  const kept = [
    write(d, join('graft', '.graph', 'wiring.json'), '{}'),
    write(d, join('graft', '.cache', 'ask-index.json'), '{}'),
    write(d, join('graft', 'INDEX.md'), '# index\n'),
    write(d, join('.graft', 'config.json'), '{}'),
  ];
  const gone = [
    write(d, join('graft', '.cache', 'wiring-stamp.json'), '{}'),
    write(d, join('graft', '.cache', 'stats.json'), '{}'),
    write(d, join('graft', '.cache', 'session', 'a.json'), '{}'),
    write(d, '.gitignore', '/graft/\n'),
    write(d, '.ignore', '!graft/\ngraft/.cache/\ngraft/.graph/\n'),
  ];
  runRetract(d, { global: false, cache: false });
  for (const p of kept) assert.ok(existsSync(p), `${p} should be kept`);
  for (const p of gone) assert.ok(!existsSync(p), `${p} should be gone`);
});

// --------------------------------------------------------------------------
// contract-level properties
// --------------------------------------------------------------------------

test('planRetract is pure — it reports without touching anything', () => {
  const d = fresh();
  const rule = write(d, join('.cursor', 'rules', 'graft.mdc'), 'stale\n');
  const agents = write(d, 'AGENTS.md', `notes\n\n${BLOCK}\n`);
  const plan = planRetract(d, { global: false });

  assert.ok(existsSync(rule), 'plan did not delete');
  assert.equal(readFileSync(agents, 'utf8'), `notes\n\n${BLOCK}\n`);
  const p = new Map(plan.map((r) => [r.path, r.action]));
  assert.equal(p.get(rule), 'deleted');
  assert.equal(p.get(agents), 'removed');
});

test('a full init is fully retractable, and retraction is idempotent', () => {
  const d = fresh();
  runInit(d, agentIds());
  assert.ok(readdirSync(d).length > 0);
  runRetract(d, { global: false });
  assert.deepEqual(readdirSync(d), []);
  assert.deepEqual(changed(runRetract(d, { global: false })), [], 'a second sweep finds nothing');
});

test('--no-global never reaches outside the repo', () => {
  const d = fresh();
  const home = fresh();
  // A machine-level Codex install with graft's hook shim in it.
  write(home, join('.codex', 'hooks', 'graft', 'graft-hooks.cjs'), 'shim\n');
  const rs = runRetract(d, { apply: true, home, global: false });
  assert.equal(rs.filter((r) => r.scope === 'global').length, 0, 'no global targets even considered');
  assert.ok(existsSync(join(home, '.codex', 'hooks', 'graft', 'graft-hooks.cjs')));
});

test('global sweep strips graft hook entries from Codex hooks.json, keeping foreign ones', () => {
  const d = fresh();
  const home = fresh();
  mkdirSync(join(home, '.codex'), { recursive: true });
  const cfg = write(home, join('.codex', 'hooks.json'), JSON.stringify({
    hooks: {
      PostToolUse: [
        { hooks: [{ type: 'command', command: 'node "/x/graft-hooks.cjs" post-edit' }] },
        { hooks: [{ type: 'command', command: 'their-hook.sh' }] },
      ],
    },
  }));
  runRetract(d, { apply: true, home, global: true });
  const root = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.equal(root.hooks.PostToolUse.length, 1);
  assert.equal(root.hooks.PostToolUse[0].hooks[0].command, 'their-hook.sh');
});

test('emptied directories are pruned, not left hollow', () => {
  const d = fresh();
  write(d, join('.claude', 'skills', 'graft', 'SKILL.md'), 'skill\n');
  runRetract(d, { apply: true, global: false });
  assert.ok(!existsSync(join(d, '.claude', 'skills', 'graft')), 'graft/ skill dir pruned');
  assert.ok(!existsSync(join(d, '.claude', 'skills')), 'now-empty skills/ pruned too');
});

// --------------------------------------------------------------------------
// everything version 0.21.1 wrote
// --------------------------------------------------------------------------

/** All files below `dir`, relative, with `/`. */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => !statSync(join(dir, f)).isDirectory())
    .map((f) => f.replace(/\\/g, '/'))
    .sort();
}

/**
 * Every file graft 0.21.1 wrote for `init --all-agents` and `build`, taken from a
 * real run of that version, with a user's own settings mixed in where `mine` is set.
 */
function oldInstall(repo: string, home: string, mine: boolean): void {
  const json = (dir: string, rel: string, value: object): string => write(dir, rel, `${JSON.stringify(value, null, 2)}\n`);
  const hook = (shim: string, sub: string) => ({ type: 'command', command: `node "${shim}" ${sub}`, timeout: 8000 });
  const claudeHooks = (shim: string) => ({
    // One block holding both a user's command and graft's.
    PostToolUse: [{ matcher: 'Write|Edit', hooks: [...(mine ? [{ type: 'command', command: 'my-lint.sh' }] : []), hook(shim, 'post-edit')] }],
    UserPromptSubmit: [{ hooks: [hook(shim, 'prompt')] }],
    SessionStart: [{ hooks: [hook(shim, 'session-start')] }],
    Stop: [{ hooks: [hook(shim, 'stop')] }],
  });
  const server = { command: 'graft', args: ['mcp'] };
  const servers = { mcpServers: { ...(mine ? { mine: { command: 'mine' } } : {}), graft: server } };
  const toml = `${mine ? '[mcp_servers.mine]\ncommand = "mine"\n\n' : ''}[mcp_servers.graft]\ncommand = "graft"\nargs = ["mcp"]\n`;
  const section = `${mine ? '# Mine\n\n' : ''}${BLOCK}\n`;
  const statusLine = { type: 'command', command: 'node "${CLAUDE_PROJECT_DIR:-.}/.claude/helpers/graft-statusline.cjs"' };

  json(repo, '.claude/settings.json', {
    ...(mine ? { model: 'mine' } : {}),
    statusLine,
    subagentStatusLine: statusLine,
    hooks: claudeHooks('${CLAUDE_PROJECT_DIR:-.}/.claude/helpers/graft-hooks.cjs'),
    footerLinksRegexes: ['graft/[\\w./-]+\\.md'],
    permissions: { allow: [...(mine ? ['Bash(ls:*)'] : []), 'Bash(graft:*)', 'Bash(npx graft:*)', 'Bash(graft-dev:*)', 'Bash(node dist/cli.js:*)'] },
  });
  for (const rel of ['.mcp.json', '.cursor/mcp.json', '.gemini/settings.json', '.kiro/settings/mcp.json']) json(repo, rel, servers);
  json(repo, 'opencode.json', { mcp: { ...(mine ? { mine: {} } : {}), graft: { type: 'local', command: ['graft', 'mcp'], enabled: true } } });
  const cursorShim = join(repo, '.cursor', 'hooks', 'graft-hooks.cjs');
  json(repo, '.cursor/hooks.json', {
    version: 1,
    hooks: {
      postToolUse: [...(mine ? [{ command: 'mine.sh' }] : []), { matcher: 'Read|Grep', command: `node "${cursorShim}" cursor-post-tool` }],
      afterMCPExecution: [{ command: `node "${cursorShim}" cursor-mcp` }],
      sessionEnd: [{ command: `node "${cursorShim}" cursor-session-end` }],
    },
  });
  write(repo, '.grok/config.toml', toml);
  for (const rel of ['AGENTS.md', 'GEMINI.md', '.github/copilot-instructions.md']) write(repo, rel, section);
  for (const rel of [
    '.claude/helpers/graft-hooks.cjs', '.claude/helpers/graft-statusline.cjs', '.claude/skills/graft/SKILL.md',
    '.adal/skills/graft/SKILL.md', '.cursor/rules/graft.mdc', '.cursor/hooks/graft-hooks.cjs', '.grok/skills/graft/SKILL.md',
    '.kiro/steering/graft.md', '.windsurf/rules/graft.md', '.graft/config.json',
    'graft/.cache/ask-index.json', 'graft/.cache/wiring-stamp.json', 'graft/.graph/wiring.json', 'graft/INDEX.md', 'graft/src/math.md',
  ]) write(repo, rel, 'graft\n');
  write(repo, '.gitignore', `${mine ? 'node_modules/\n\n' : ''}# graft's local repository settings — not committed.\n/.graft/\n\n# graft's local graph cache — regenerable, not committed (run \`graft build\`).\n/graft/\n`);
  write(repo, '.ignore', `${mine ? '*.snap\n\n' : ''}# graft's cards are gitignored but should stay greppable: ripgrep reads\n# .ignore before .gitignore, so this re-admits the tree to search only.\n!graft/\ngraft/.cache/\ngraft/.graph/\n`);

  const homeShim = join(home, '.claude', 'helpers', 'graft-hooks.cjs');
  json(home, '.claude/settings.json', { ...(mine ? { theme: 'mine' } : {}), hooks: claudeHooks(homeShim) });
  json(home, '.claude.json', { ...(mine ? { userID: 'mine' } : {}), ...servers });
  json(home, '.codex/hooks.json', { hooks: claudeHooks(join(home, '.codex', 'hooks', 'graft', 'graft-hooks.cjs')) });
  write(home, '.codex/config.toml', toml);
  json(home, '.gemini/config/mcp_config.json', servers);
  for (const rel of [
    // The last two are there when the home directory itself was once set up as a repo.
    '.claude/helpers/graft-hooks.cjs', '.codex/hooks/graft/graft-hooks.cjs', '.gemini/skills/graft/SKILL.md',
    '.graft/update-check.json', '.graft/telemetry.json', '.graft/telemetry-queue.ndjson',
    '.claude/helpers/graft-statusline.cjs', '.claude/skills/graft/SKILL.md',
  ]) write(home, rel, 'graft\n');
}

test('uninstall removes every file version 0.21.1 wrote', () => {
  const repo = fresh(); const home = fresh();
  oldInstall(repo, home, false);
  runRetract(repo, { home });
  assert.deepEqual(readdirSync(repo), []);
  assert.deepEqual(readdirSync(home), []);
});

test("uninstall keeps everything of the user's in those files, down to one command in a shared hook block", () => {
  const repo = fresh(); const home = fresh();
  oldInstall(repo, home, true);
  runRetract(repo, { home });

  assert.deepEqual(tree(repo), [
    '.claude/settings.json', '.cursor/hooks.json', '.cursor/mcp.json', '.gemini/settings.json', '.github/copilot-instructions.md',
    '.gitignore', '.grok/config.toml', '.ignore', '.kiro/settings/mcp.json', '.mcp.json', 'AGENTS.md', 'GEMINI.md', 'opencode.json',
  ]);
  assert.deepEqual(tree(home), ['.claude.json', '.claude/settings.json', '.codex/config.toml', '.codex/hooks.json', '.gemini/config/mcp_config.json']);
  for (const [dir, files] of [[repo, tree(repo)], [home, tree(home)]] as const) {
    for (const f of files) assert.doesNotMatch(readFileSync(join(dir, f), 'utf8'), /graft/i, f);
  }

  const lint = { PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'my-lint.sh' }] }] };
  const read = (dir: string, rel: string) => JSON.parse(readFileSync(join(dir, rel), 'utf8'));
  assert.deepEqual(read(repo, '.claude/settings.json'), { model: 'mine', hooks: lint, permissions: { allow: ['Bash(ls:*)'] } });
  assert.deepEqual(read(home, '.claude/settings.json'), { theme: 'mine', hooks: lint });
  assert.deepEqual(read(home, '.claude.json'), { userID: 'mine', mcpServers: { mine: { command: 'mine' } } });
  assert.deepEqual(read(repo, '.cursor/hooks.json'), { version: 1, hooks: { postToolUse: [{ command: 'mine.sh' }] } });
  assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), '# Mine\n');
  assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), 'node_modules/\n');
  assert.equal(readFileSync(join(repo, '.ignore'), 'utf8'), '*.snap\n');
  assert.equal(readFileSync(join(home, '.codex/config.toml'), 'utf8'), '[mcp_servers.mine]\ncommand = "mine"\n');
});

test('uninstalling the home directory itself reports each file once and leaves nothing', () => {
  const home = fresh();
  oldInstall(home, home, false);
  const paths = runRetract(home, { home }).map((r) => r.path);
  assert.equal(new Set(paths).size, paths.length);
  assert.deepEqual(readdirSync(home), []);
});

test('--no-global leaves the home directory as it was', () => {
  const repo = fresh(); const home = fresh();
  oldInstall(repo, home, false);
  const before = tree(home).map((f) => [f, readFileSync(join(home, f), 'utf8')]);
  runRetract(repo, { home, global: false });
  assert.deepEqual(tree(home).map((f) => [f, readFileSync(join(home, f), 'utf8')]), before);
});

test('CLI: without -y it is a dry run', () => {
  const repo = fresh(); const home = fresh();
  oldInstall(repo, home, false);
  const before = [tree(repo), tree(home)];
  const r = runCli(['uninstall', repo], { home });
  assert.equal(r.status, 0, r.describe());
  assert.match(r.stderr, /Dry run/);
  assert.deepEqual([tree(repo), tree(home)], before);
  assert.equal(runCli(['uninstall', repo, '-y'], { home }).status, 0);
  assert.deepEqual([tree(repo), tree(home)], [[], []]);
});

test('a symlinked config is emptied, not unlinked', { skip: process.platform === 'win32' }, () => {
  const repo = fresh(); const dotfiles = fresh();
  const target = write(dotfiles, 'mcp.json', JSON.stringify({ mcpServers: { graft: {} } }));
  symlinkSync(target, join(repo, '.mcp.json'));
  runRetract(repo, { global: false });
  assert.ok(lstatSync(join(repo, '.mcp.json')).isSymbolicLink());
  assert.equal(readFileSync(target, 'utf8'), '{}\n');
});

test('a graft block with no end marker is reported, not cut to the end of the file', () => {
  const repo = fresh();
  const text = '# Mine\n<!-- graft:start -->\nstale\n\nmore of mine\n';
  const agents = write(repo, 'AGENTS.md', text);
  assert.equal(byPath(runRetract(repo, { global: false })).get(agents), 'skipped-unparseable');
  assert.equal(readFileSync(agents, 'utf8'), text);
});
