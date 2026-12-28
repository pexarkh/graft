import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { graftOnPath, mergeJsonKey, SERVER_ENTRY, stripTomlSection, upsertMcpToml } from '../src/hosts/mcp-config.js';
import { tmpRepo } from './helpers.js';

const fresh = (): string => tmpRepo('mcpcfg');
const TABLE = '[mcp_servers.graft]\ncommand = "graft"\nargs = ["mcp"]\n';

test('the server entry is always `graft mcp`', () => {
  assert.deepEqual(SERVER_ENTRY, { command: 'graft', args: ['mcp'] });
});

test('JSON: other servers are preserved; a re-run is unchanged', () => {
  const p = join(fresh(), '.mcp.json');
  writeFileSync(p, JSON.stringify({ mcpServers: { other: { command: 'x' }, graft: { command: 'npx', args: ['old'] } } }));
  assert.equal(mergeJsonKey(p, 'mcpServers', SERVER_ENTRY).action, 'updated');
  assert.deepEqual(JSON.parse(readFileSync(p, 'utf8')), { mcpServers: { other: { command: 'x' }, graft: SERVER_ENTRY } });
  assert.equal(mergeJsonKey(p, 'mcpServers', SERVER_ENTRY).action, 'unchanged');
});

test('JSON that does not parse, or has the wrong shape, is never rewritten', () => {
  for (const body of ['{ not json', '[]', '{"mcpServers": "not-an-object"}']) {
    const p = join(fresh(), '.mcp.json');
    writeFileSync(p, body);
    assert.equal(mergeJsonKey(p, 'mcpServers', SERVER_ENTRY).action, 'skipped-unparseable');
    assert.equal(readFileSync(p, 'utf8'), body);
  }
});

test('TOML: created with one table, unchanged on a re-run', () => {
  const p = join(fresh(), '.codex', 'config.toml');
  assert.equal(upsertMcpToml(p).action, 'created');
  assert.equal(readFileSync(p, 'utf8'), TABLE);
  assert.equal(upsertMcpToml(p).action, 'unchanged');
});

test('TOML: an old table is replaced and the rest of the file is kept', () => {
  const p = join(fresh(), 'config.toml');
  writeFileSync(p, 'model = "o3"\n\n[mcp_servers.graft]\ncommand = "OLD"\nargs = ["stale"]\n\n# mine\n[mcp_servers.other]\ncommand = "y"\n');
  assert.equal(upsertMcpToml(p).action, 'updated');
  const text = readFileSync(p, 'utf8');
  assert.equal(text, `model = "o3"\n\n# mine\n[mcp_servers.other]\ncommand = "y"\n\n${TABLE}`);
  assert.equal(upsertMcpToml(p).action, 'unchanged');
});

test("TOML: Codex's per-tool approvals survive init and go with uninstall", () => {
  const approvals = '[mcp_servers.graft.tools.graft_find_code]\napproval_mode = "approve"\n';
  const text = `${TABLE}\n${approvals}`;
  assert.equal(stripTomlSection(text).rest, approvals);
  assert.equal(stripTomlSection(text, { subtables: true }).rest, '');
});

test('graftOnPath looks for an executable file named graft', () => {
  const empty = fresh(); const dir = fresh(); const bin = fresh();
  mkdirSync(join(dir, 'graft'));
  const file = join(bin, process.platform === 'win32' ? 'graft.cmd' : 'graft');
  writeFileSync(file, '');
  chmodSync(file, 0o755);
  assert.equal(graftOnPath([empty, dir].join(delimiter)), false);
  assert.equal(graftOnPath([empty, bin].join(delimiter)), true);
  assert.equal(graftOnPath(''), false);
});
