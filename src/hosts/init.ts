/**
 * `graft init`: write the files the named agents need, inside one directory.
 *
 * It only adds. Files of agents that were not named are left alone, and nothing
 * is ever written outside the directory; `uninstall` is what removes things.
 */
import { join } from 'node:path';
import { mergeGraftSettings } from '../claude/settings-merge.js';
import { skillTemplate } from '../claude/skill-template.js';
import { readJsonObject, writeOwned, type ConfigWrite } from './config-write.js';
import { instructionBody } from './instructions.js';
import { mergeJsonKey, SERVER_ENTRY, upsertMcpToml } from './mcp-config.js';
import { AGENTS, type AgentFile } from './registry.js';
import { upsertSection } from './sections.js';

export interface InitOptions {
  /** false → skip the MCP server entries. */
  mcp?: boolean;
}

/** The files `init` would write for these agents, each path once. */
export function initTargets(ids: string[], opts: InitOptions = {}): AgentFile[] {
  const byPath = new Map<string, AgentFile>();
  for (const agent of AGENTS) {
    if (!ids.includes(agent.id)) continue;
    for (const f of agent.files) {
      if (opts.mcp === false && f.kind.startsWith('mcp-')) continue;
      byPath.set(f.relPath, f);
    }
  }
  return [...byPath.values()];
}

function mergeAllowlist(path: string): ConfigWrite {
  const loaded = readJsonObject(path);
  if (loaded === 'unparseable') return { path, action: 'skipped-unparseable' };
  const merged = mergeGraftSettings(loaded.root);
  if (merged === null) return { path, action: 'skipped-unparseable' };
  if (JSON.stringify(merged) === JSON.stringify(loaded.root)) return { path, action: 'unchanged' };
  writeOwned(path, `${JSON.stringify(merged, null, 2)}\n`);
  return { path, action: loaded.existed ? 'updated' : 'created' };
}

function writeTarget(repo: string, file: AgentFile): ConfigWrite {
  const path = join(repo, file.relPath);
  switch (file.kind) {
    case 'skill': return writeOwned(path, skillTemplate());
    case 'section': return upsertSection(path, instructionBody());
    case 'mcp-json': return mergeJsonKey(path, 'mcpServers', SERVER_ENTRY);
    case 'mcp-toml': return upsertMcpToml(path);
    case 'allowlist': return mergeAllowlist(path);
  }
}

/** Write every target and report what happened to each. */
export function runInit(repo: string, ids: string[], opts: InitOptions = {}): ConfigWrite[] {
  return initTargets(ids, opts).map((f) => writeTarget(repo, f));
}
