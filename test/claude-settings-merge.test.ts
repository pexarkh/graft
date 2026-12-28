import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeGraftSettings } from '../src/claude/settings-merge.js';

test('only the permission allowlist is written', () => {
  assert.deepEqual(Object.keys(mergeGraftSettings({})!), ['permissions']);
});

test('hooks, status line and footer links already in the file are left as they are', () => {
  const existing = {
    statusLine: { type: 'command', command: 'my-bar.sh' },
    hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine.sh' }] }] },
    footerLinksRegexes: ['docs/.*'],
  };
  const { permissions, ...rest } = mergeGraftSettings(existing)!;
  assert.ok(permissions);
  assert.deepEqual(rest, existing);
});

const OURS = [
  'Bash(graft ask:*)', 'Bash(graft grep:*)', 'Bash(graft callers:*)', 'Bash(graft skeleton:*)',
  'Bash(graft map:*)', 'Bash(graft check:*)', 'Bash(graft stats:*)', 'Bash(graft status:*)', 'mcp__graft__*',
];

test('the allowlist covers read-only commands and the MCP tools, not the ones that write', () => {
  const allow = mergeGraftSettings({})!.permissions.allow;
  assert.deepEqual(allow, OURS);
  assert.ok(!allow.some((e: string) => /build|init|uninstall|graft:\*/.test(e)));
});

test('foreign keys, rules and permission lists survive', () => {
  const merged = mergeGraftSettings({ model: 'x', permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm:*)'] } })!;
  assert.equal(merged.model, 'x');
  assert.deepEqual(merged.permissions, { allow: ['Bash(ls)', ...OURS], deny: ['Bash(rm:*)'] });
});

test("older graft entries are replaced; the user's own graft rules stay", () => {
  const merged = mergeGraftSettings({
    permissions: { allow: ['Bash(graft:*)', 'Bash(npx graft:*)', 'Bash(graft-dev:*)', 'Bash(node dist/cli.js:*)', 'Bash(graft-mytool:*)', 'Bash(graft build:*)'] },
  })!;
  assert.deepEqual(merged.permissions.allow, ['Bash(graft-mytool:*)', 'Bash(graft build:*)', ...OURS]);
});

test('merging twice changes nothing', () => {
  const once = mergeGraftSettings({ permissions: { allow: ['Bash(ls)'] } })!;
  assert.deepEqual(mergeGraftSettings(structuredClone(once)), once);
});

test('a permissions value of the wrong shape is refused, not replaced', () => {
  assert.equal(mergeGraftSettings({ permissions: 'all' }), null);
  assert.equal(mergeGraftSettings({ permissions: { allow: 'Bash(ls)' } }), null);
});
