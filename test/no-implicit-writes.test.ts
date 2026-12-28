/**
 * Graft writes only when someone runs `init`, `build` or `uninstall`. Queries and
 * the MCP server must leave the home directory alone and start nothing behind the
 * user's back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildGraph } from '../src/graph/build.js';

const CLI = resolve('src/cli.ts');
const TSX = import.meta.resolve('tsx');

function fresh(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** An empty home and none of the switches that turn features off, so an empty home
 * afterwards proves the behavior, not an opt-out. */
function cleanEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home };
}

function graft(home: string, cwd: string, args: string[]) {
  return spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd, env: cleanEnv(home), encoding: 'utf8' });
}

/** Start `graft mcp`, wait for the answer to a tool call, then stop it. */
function mcpToolCall(home: string, cwd: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--import', TSX, CLI, 'mcp'], { cwd, env: cleanEnv(home), stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('"id":2')) child.stdin.end();
    });
    child.on('error', fail);
    child.on('exit', () => done(out));
    child.stdin.write([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'graft_find_code', arguments: { query: 'add' } } },
    ].map((m) => `${JSON.stringify(m)}\n`).join(''));
  });
}

test('queries and `graft mcp` write nothing to the home directory', async () => {
  const home = fresh('graft-home-');
  const repo = fresh('graft-repo-');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'math.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
  await buildGraph(repo, {});

  for (const args of [['ask', 'add'], ['grep', 'add'], ['callers', 'add'], ['map'], ['stats'], ['version']]) {
    const r = graft(home, repo, args);
    assert.equal(r.status, 0, `graft ${args.join(' ')}: ${r.stderr}`);
    assert.deepEqual(readdirSync(home), [], `graft ${args.join(' ')} wrote to the home directory`);
  }

  assert.match(await mcpToolCall(home, repo), /math\.ts/);
  assert.deepEqual(readdirSync(home), [], '`graft mcp` wrote to the home directory');
});

test('`graft version` prints the local version only', () => {
  const home = fresh('graft-home-');
  const r = graft(home, home, ['version']);
  assert.match(r.stdout, /^graft \d+\.\d+\.\d+\n$/);
});

test('`graft ask` looks for the graph where GRAFT_DIR made `graft build` put it', () => {
  const home = fresh('graft-home-');
  const repo = fresh('graft-repo-');
  const elsewhere = join(fresh('graft-dir-'), 'g');
  writeFileSync(join(repo, 'math.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
  for (const args of [['build'], ['ask', 'add']]) {
    const r = spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd: repo, env: { ...cleanEnv(home), GRAFT_DIR: elsewhere }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    if (args[0] === 'ask') assert.match(r.stdout, /math\.ts/);
  }
});
