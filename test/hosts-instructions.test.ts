/** What graft tells agents: the AGENTS.md block, the skill, and the MCP texts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skillTemplate } from '../src/claude/skill-template.js';
import { instructionBody } from '../src/hosts/instructions.js';
import { mcpInstructions, toolSearchQuery } from '../src/mcp/instructions.js';
import { TOOLS } from '../src/mcp/tools.js';

const TEXTS: Record<string, string> = {
  'AGENTS.md block': instructionBody(),
  skill: skillTemplate(),
  'MCP instructions': mcpInstructions(),
};
const oneLine = (s: string): string => s.replace(/\s+/g, ' ');

for (const [name, text] of Object.entries(TEXTS)) {
  test(`${name}: says what graft is good at, what it does not index, and how to pick a repo`, () => {
    const t = oneLine(text);
    assert.match(t, /finding code by meaning, finding who calls a symbol, and showing what a file defines/);
    assert.match(t, /not shell scripts, YAML, config or docs\. Use plain `grep` for those/);
    assert.match(t, /pass `in` with the folder of the repo or worktree you are working on, for example in: "service_worktrees\/my-branch"/);
    assert.match(t, /Graft knows folders, not branches/);
    assert.match(t, /include uncommitted edits, with no rebuild needed/);
  });
}

test('the skill and the AGENTS.md block name every command, and say cards can lag', () => {
  for (const text of [TEXTS.skill, TEXTS['AGENTS.md block']]) {
    for (const c of ['ask', 'grep', 'callers', 'skeleton', 'map']) assert.match(text, new RegExp(`graft ${c}\\b`), c);
    assert.match(oneLine(text), /cards under `graft\/` are only as new as the last `graft build`/);
    assert.match(text, /not built/);
  }
});

test('the skill is a well-formed SKILL.md', () => {
  assert.match(TEXTS.skill, /^---\nname: graft\ndescription: \S[^]*?\n---\n\n# graft\n/);
});

test('the MCP instructions load every search tool in one lookup, within the size limit', () => {
  const text = TEXTS['MCP instructions'];
  assert.ok(text.includes(toolSearchQuery()));
  for (const t of TOOLS) if (t.name !== 'graft_check_freshness') assert.ok(toolSearchQuery().includes(`mcp__graft__${t.name}`), t.name);
  assert.ok(text.length < 1000, `${text.length} characters`);
});

test('nothing mentions removed features or overclaims', () => {
  const all = [...Object.values(TEXTS), JSON.stringify(TOOLS)];
  for (const text of all) {
    assert.doesNotMatch(text, /\bhooks?\b|status ?line|tokens? saved|savings|\btrail\b|\bblast\b|\bviz\b|telemetry/i);
    assert.doesNotMatch(text, /for any task|under a second/i);
  }
});

test('every tool that searches takes `in`', () => {
  for (const t of TOOLS) assert.ok('in' in (t.inputSchema as { properties: object }).properties, t.name);
});
