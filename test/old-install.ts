/** A machine as graft 0.21.1 left it, for the tests of what removes it. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const BLOCK = '<!-- graft:start -->\n## Graft — old text\nstale guidance\n<!-- graft:end -->';

export function write(dir: string, rel: string, body: string): string {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return path;
}


/**
 * Every file graft 0.21.1 wrote for `init --all-agents` and `build`, taken from a
 * real run of that version, with a user's own settings mixed in where `mine` is set.
 */
export function oldInstall(repo: string, home: string, mine: boolean): void {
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
