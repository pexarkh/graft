/**
 * Google Antigravity host (#62): AGENTS.md instructions, and no writes to the home
 * directory, where older versions put its MCP entry and skill. Detection
 * keys off Antigravity-specific markers so a plain Gemini-CLI user isn't dragged in.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectHosts } from '../src/hosts/registry.js';
import { mcpTargets } from '../src/hosts/mcp-config.js';
import { antigravitySkillTargets } from '../src/hosts/legacy.js';
import { runHostsInit } from '../src/hosts/init.js';

function fresh(): string { return mkdtempSync(join(tmpdir(), 'graft-agy-')); }
const probe = (home: string, repo: string, dirs: string[]) => ({
  home, repo, dirExists: (p: string) => dirs.some((d) => p === join(home, d) || p === join(repo, d)),
});

test("Antigravity detects on its own markers, not bare ~/.gemini", () => {
  const home = fresh(), repo = fresh();
  const ids = (dirs: string[]) => detectHosts(probe(home, repo, dirs)).map((h) => h.id);
  // Antigravity's global config dir → antigravity (Gemini CLI needs bare ~/.gemini)
  assert.ok(ids([join('.gemini', 'config')]).includes('antigravity'), 'config dir → antigravity');
  // a workspace .agents dir → antigravity
  assert.ok(ids(['.agents']).includes('antigravity'), '.agents → antigravity');
  // bare ~/.gemini alone is Gemini CLI, NOT Antigravity
  const bare = ids(['.gemini']);
  assert.ok(bare.includes('gemini') && !bare.includes('antigravity'), 'bare ~/.gemini is gemini only');
});

test("the old user-level Antigravity files stay listed, so uninstall can find them", () => {
  const home = fresh();
  const [t] = mcpTargets('/repo', ['antigravity'], { home });
  assert.equal(t.path, join(home, '.gemini', 'config', 'mcp_config.json'));
  assert.equal(t.scope, 'global');
  assert.equal(antigravitySkillTargets(home)[0].path, join(home, '.gemini', 'skills', 'graft', 'SKILL.md'));
});

test("init --agents antigravity writes AGENTS.md and nothing in the home directory", () => {
  const home = fresh(), repo = fresh();
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  const r = runHostsInit(repo, { agents: ['antigravity'], home });
  assert.deepEqual(r.written.map((w) => w.id), ['antigravity']);
  assert.ok(readFileSync(join(repo, 'AGENTS.md'), 'utf8').includes('graft ask'), 'AGENTS.md written');
  assert.deepEqual(r.mcp, []);
  assert.deepEqual(readdirSync(join(home, '.gemini', 'config')), []);
  assert.deepEqual(readdirSync(join(home, '.gemini')), ['config']);
});
