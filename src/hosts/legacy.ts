/**
 * Files older versions of graft wrote and this one never writes. Only
 * `uninstall` reads these lists, to find what an earlier install left behind.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { PlannedWrite } from './plan.js';

function dirExists(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/** The hook and status line scripts older versions put in a repo's `.claude/helpers/`. */
export function claudeShimTargets(repo: string): PlannedWrite[] {
  const t = (name: string, what: string): PlannedWrite =>
    ({ hostId: 'claude', id: 'claude', path: join(repo, '.claude', 'helpers', name), scope: 'repo', kind: 'hook', what });
  return [t('graft-statusline.cjs', 'statusline shim'), t('graft-hooks.cjs', 'hooks shim')];
}

/** The user-level Claude Code files older versions wrote. */
export function claudeGlobalTargets(home: string): PlannedWrite[] {
  const g = (id: string, path: string, kind: PlannedWrite['kind'], what: string): PlannedWrite =>
    ({ hostId: 'claude', id, path, scope: 'global', kind, what });
  return [
    g('claude-global-shim', join(home, '.claude', 'helpers', 'graft-hooks.cjs'), 'hook', 'hooks shim (user level)'),
    g('claude-global-hooks', join(home, '.claude', 'settings.json'), 'hook', 'SessionStart / UserPromptSubmit / PostToolUse / Stop'),
    g('claude-global-mcp', join(home, '.claude.json'), 'mcp', 'mcpServers.graft'),
  ];
}

/** The user-level Codex hook files. Empty when Codex was never installed. */
export function hookTargets(home: string): PlannedWrite[] {
  const base = join(home, '.codex');
  if (!dirExists(base)) return [];
  return [
    {
      hostId: 'agents', id: 'codex-hook-shim',
      path: join(base, 'hooks', 'graft', 'graft-hooks.cjs'),
      scope: 'global', kind: 'hook', what: 'post-edit hook shim',
    },
    {
      hostId: 'agents', id: 'codex-hooks',
      path: join(base, 'hooks.json'),
      scope: 'global', kind: 'hook', what: 'SessionStart / UserPromptSubmit / PostToolUse / Stop',
    },
  ];
}

/** Antigravity's shared skill, under the user's home. */
export function antigravitySkillTargets(home: string): PlannedWrite[] {
  return [
    {
      hostId: 'antigravity', id: 'antigravity-skill',
      path: join(home, '.gemini', 'skills', 'graft', 'SKILL.md'),
      scope: 'global', kind: 'skill', what: 'graft skill (shared)',
    },
  ];
}
