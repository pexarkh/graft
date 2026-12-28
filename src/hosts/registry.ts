/**
 * The agents `graft init` can set up, and the files it writes for each. Every
 * path is relative to the directory `init` was given; there are no others.
 */
import { join } from 'node:path';

export type AgentFileKind =
  /** graft's skill: graft owns the whole file. */
  | 'skill'
  /** a fenced block in an instruction file the user owns. */
  | 'section'
  /** `mcpServers.graft` in a JSON config. */
  | 'mcp-json'
  /** the `[mcp_servers.graft]` table in a TOML config. */
  | 'mcp-toml'
  /** graft's entries in Claude Code's permission allowlist. */
  | 'allowlist';

export interface AgentFile {
  relPath: string;
  kind: AgentFileKind;
}

export interface Agent {
  id: string;
  name: string;
  files: AgentFile[];
  /** Something the user has to do before the files take effect. */
  note?: string;
}

export const AGENTS: Agent[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    files: [
      { relPath: join('.claude', 'skills', 'graft', 'SKILL.md'), kind: 'skill' },
      { relPath: join('.claude', 'settings.json'), kind: 'allowlist' },
      { relPath: '.mcp.json', kind: 'mcp-json' },
    ],
  },
  {
    id: 'codex',
    name: 'OpenAI Codex',
    files: [
      { relPath: 'AGENTS.md', kind: 'section' },
      { relPath: join('.codex', 'config.toml'), kind: 'mcp-toml' },
    ],
    note: 'Codex reads a project\'s .codex/config.toml only if you have marked the project as trusted',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    files: [
      { relPath: 'GEMINI.md', kind: 'section' },
      { relPath: join('.gemini', 'settings.json'), kind: 'mcp-json' },
    ],
  },
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    files: [
      { relPath: 'AGENTS.md', kind: 'section' },
      { relPath: join('.agents', 'skills', 'graft', 'SKILL.md'), kind: 'skill' },
      { relPath: join('.agents', 'mcp_config.json'), kind: 'mcp-json' },
    ],
  },
];

export function agentIds(): string[] {
  return AGENTS.map((a) => a.id);
}
