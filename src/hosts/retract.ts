/**
 * `graft uninstall`: remove everything graft ever wrote for a directory.
 *
 * Older versions wrote for more agents, installed hooks, and wrote to the home
 * directory. This version does none of that, so its own tables cannot say what to
 * remove: {@link REPO_FILES} and {@link HOME_FILES} list every file any version
 * wrote. When `init` stops writing a file, its entry here stays.
 *
 * Two rules:
 *   1. Never delete what graft did not write. Inside a file the user owns, only
 *      the marker-fenced region and graft-named keys are touched; other MCP
 *      servers, hooks and settings are preserved.
 *   2. Never leave an empty shell. A file that held nothing but graft's
 *      contribution is deleted. The exception is a symlink, which graft never
 *      creates: its target is emptied instead.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { isGraftAllowEntry, isGraftFooterRegex } from '../claude/settings-merge.js';
import { isGraftEntry, readJsonObject } from './config-write.js';
import { stripTomlSection } from './mcp-config.js';
import { ALL_MARKERS } from './sections.js';

/** What a retraction did to one target. */
export type RetractAction =
  /** graft's contribution was there and is now gone. */
  | 'removed'
  /** the whole file was graft's, so the file itself is gone. */
  | 'deleted'
  /** nothing of graft's here. */
  | 'absent'
  /** file exists but can't be parsed — left untouched rather than risk it. */
  | 'skipped-unparseable';

export interface Retraction {
  /** The agent this target belongs to, for grouping the report. */
  hostId: string;
  path: string;
  /** Short human label for what was removed from that file. */
  what: string;
  /** 'global' = in the home directory, so it affects every project. */
  scope: 'repo' | 'global';
  action: RetractAction;
}

export interface RetractOpts {
  home?: string;
  /** false → report only, touch nothing. */
  apply?: boolean;
  /** false → skip targets in the home directory. */
  global?: boolean;
  /** false → keep the graph in `graft/` and the build options in `.graft/`. */
  cache?: boolean;
}

/** How to take graft out of a file. */
type FileKind =
  /** graft owns the whole file. */
  | 'owned'
  /** a marker-fenced block. */
  | 'section'
  /** the `graft` key under `mcpServers` / under `mcp`. */
  | 'mcpServers' | 'mcp'
  /** the `[mcp_servers.graft]` table. */
  | 'toml'
  /** hook entries that call graft's hook script. */
  | 'hooks'
  /** Claude Code settings: hooks, status line, allowlist, footer regex. */
  | 'claude-settings';

type FileEntry = readonly [hostId: string, relPath: string, kind: FileKind];

/** Every file any version wrote inside the directory it was pointed at. */
const REPO_FILES: FileEntry[] = [
  ['claude', '.claude/settings.json', 'claude-settings'],
  ['claude', '.claude/helpers/graft-hooks.cjs', 'owned'],
  ['claude', '.claude/helpers/graft-statusline.cjs', 'owned'],
  ['claude', '.claude/skills/graft/SKILL.md', 'owned'],
  ['claude', '.mcp.json', 'mcpServers'],
  ['codex', 'AGENTS.md', 'section'],
  ['codex', '.codex/config.toml', 'toml'],
  ['opencode', 'opencode.json', 'mcp'],
  ['gemini', 'GEMINI.md', 'section'],
  ['gemini', '.gemini/settings.json', 'mcpServers'],
  ['antigravity', '.agents/skills/graft/SKILL.md', 'owned'],
  ['antigravity', '.agents/mcp_config.json', 'mcpServers'],
  ['adal', '.adal/skills/graft/SKILL.md', 'owned'],
  ['cursor', '.cursor/rules/graft.mdc', 'owned'],
  ['cursor', '.cursor/mcp.json', 'mcpServers'],
  ['cursor', '.cursor/hooks/graft-hooks.cjs', 'owned'],
  ['cursor', '.cursor/hooks.json', 'hooks'],
  ['grok', '.grok/skills/graft/SKILL.md', 'owned'],
  ['grok', '.grok/config.toml', 'toml'],
  ['copilot', '.github/copilot-instructions.md', 'section'],
  ['kiro', '.kiro/steering/graft.md', 'owned'],
  ['kiro', '.kiro/settings/mcp.json', 'mcpServers'],
  ['windsurf', '.windsurf/rules/graft.md', 'owned'],
];

/** Every file older versions wrote in the home directory. */
const HOME_FILES: FileEntry[] = [
  ['claude', '.claude/settings.json', 'claude-settings'],
  ['claude', '.claude/helpers/graft-hooks.cjs', 'owned'],
  ['claude', '.claude/helpers/graft-statusline.cjs', 'owned'],
  ['claude', '.claude/skills/graft/SKILL.md', 'owned'],
  ['claude', '.claude.json', 'mcpServers'],
  ['codex', '.codex/hooks.json', 'hooks'],
  ['codex', '.codex/hooks/graft/graft-hooks.cjs', 'owned'],
  ['codex', '.codex/config.toml', 'toml'],
  ['antigravity', '.gemini/config/mcp_config.json', 'mcpServers'],
  ['antigravity', '.gemini/skills/graft/SKILL.md', 'owned'],
  ['graft', '.graft/update-check.json', 'owned'],
  ['graft', '.graft/telemetry.json', 'owned'],
  ['graft', '.graft/telemetry-queue.ndjson', 'owned'],
];

const WHAT: Record<FileKind, string> = {
  owned: 'graft file',
  section: 'fenced graft section',
  mcpServers: 'mcpServers.graft',
  mcp: 'mcp.graft',
  toml: '[mcp_servers.graft]',
  hooks: 'graft hooks',
  'claude-settings': 'graft hooks, status line, allowlist and footer entries',
};

/** Caches only the removed hooks and background checks used. */
const STALE_CACHE = ['wiring-stamp.json', 'stats.json', 'session', 'brain-rules.json'];

/** The comments graft wrote above its ignore entries. Exact, so a comment the
 * user wrote about graft stays. */
const IGNORE_COMMENTS = new Set([
  "# graft's local graph cache — regenerable, not committed (run `graft build`).",
  "# graft's local repository settings — not committed.",
  "# graft's brain link — holds a read token, never commit it.",
  "# graft's cards are gitignored but should stay greppable: ripgrep reads",
  '# .ignore before .gitignore, so this re-admits the tree to search only.',
]);

// ---------------------------------------------------------------------------
// primitive operations. `base` is the repo or home directory a path is under.
// ---------------------------------------------------------------------------

function isSymlink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

/** Remove now-empty folders from `dir` upwards, never `base` itself. */
function pruneEmptyDirs(dir: string, base: string): void {
  for (let d = dir; d !== base && d.startsWith(base); d = dirname(d)) {
    try {
      if (readdirSync(d).length > 0) return;
      rmdirSync(d);
    } catch {
      return;
    }
  }
}

function removePath(path: string, base: string, apply: boolean): RetractAction {
  if (!existsSync(path)) return 'absent';
  if (apply) {
    rmSync(path, { recursive: true, force: true });
    pruneEmptyDirs(dirname(path), base);
  }
  return 'deleted';
}

/** Write a file back without graft's part, or delete it when `text` is null. */
function rewrite(path: string, base: string, text: string | null, empty: string, apply: boolean): RetractAction {
  if (text === null && !isSymlink(path)) return removePath(path, base, apply);
  if (apply) writeFileSync(path, text ?? empty);
  return 'removed';
}

/** Strip every marker-fenced graft block from a file the user owns, collapsing
 * the blank lines it leaves behind. */
function stripSection(path: string, base: string, apply: boolean): RetractAction {
  if (!existsSync(path)) return 'absent';
  const text = readFileSync(path, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const out: string[] = [];
  let closing: string | null = null;
  let found = false;
  for (const line of text.split(/\r\n|\n/)) {
    const t = line.trim();
    if (closing !== null) {
      if (t === closing) closing = null;
      continue;
    }
    const open = ALL_MARKERS.find((m) => m.start === t);
    if (open) { closing = open.end; found = true; continue; }
    out.push(line);
  }
  if (!found) return 'absent';
  // An unclosed block has no end to cut at, and what follows may be the user's.
  if (closing !== null) return 'skipped-unparseable';
  const kept = out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '\n');
  return rewrite(path, base, kept.trim() === '' ? null : kept.replace(/\n/g, eol), '', apply);
}

function stripToml(path: string, base: string, apply: boolean): RetractAction {
  if (!existsSync(path)) return 'absent';
  const { rest, found } = stripTomlSection(readFileSync(path, 'utf8'), { subtables: true });
  if (!found) return 'absent';
  return rewrite(path, base, rest.trim() === '' ? null : rest, '', apply);
}

/** Edit a JSON config in place. An unparseable file is reported and left alone. */
function stripJson(path: string, base: string, apply: boolean, edit: (root: Record<string, any>) => void): RetractAction {
  if (!existsSync(path)) return 'absent';
  const loaded = readJsonObject(path);
  if (loaded === 'unparseable') return 'skipped-unparseable';
  const { root } = loaded;
  const before = JSON.stringify(root);
  edit(root);
  if (JSON.stringify(root) === before) return 'absent';
  const empty = Object.keys(root).length === 0;
  return rewrite(path, base, empty ? null : `${JSON.stringify(root, null, 2)}\n`, '{}\n', apply);
}

function dropServer(root: Record<string, any>, topKey: string): void {
  const bucket = root[topKey];
  if (typeof bucket !== 'object' || bucket === null || Array.isArray(bucket) || !('graft' in bucket)) return;
  delete bucket.graft;
  if (Object.keys(bucket).length === 0) delete root[topKey];
}

/** Drop the commands that call graft's hook script, one by one: a user's command
 * in the same block stays, and only a block left with no commands goes. */
function dropHooks(root: Record<string, any>): void {
  const hooks = root.hooks;
  if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) return;
  let dropped = false;
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event]) || !hooks[event].some(isGraftEntry)) continue;
    dropped = true;
    const kept = hooks[event].flatMap((block: any) => {
      if (!isGraftEntry(block)) return [block];
      if (!Array.isArray(block?.hooks)) return [];
      const commands = block.hooks.filter((h: unknown) => !isGraftEntry(h));
      return commands.length > 0 ? [{ ...block, hooks: commands }] : [];
    });
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (!dropped || Object.keys(hooks).length > 0) return;
  delete root.hooks;
  // Cursor's file also carries a schema version, which graft wrote with the hooks.
  if (Object.keys(root).join() === 'version') delete root.version;
}

function dropClaudeSettings(root: Record<string, any>): void {
  for (const key of ['statusLine', 'subagentStatusLine']) {
    if (JSON.stringify(root[key] ?? '').includes('graft-statusline.cjs')) delete root[key];
  }
  dropHooks(root);
  const filter = (owner: Record<string, any>, key: string, isOurs: (v: unknown) => boolean): void => {
    if (!Array.isArray(owner[key]) || !owner[key].some(isOurs)) return;
    owner[key] = owner[key].filter((v: unknown) => !isOurs(v));
    if (owner[key].length === 0) delete owner[key];
  };
  filter(root, 'footerLinksRegexes', isGraftFooterRegex);
  if (typeof root.permissions === 'object' && root.permissions !== null) {
    const had = Object.keys(root.permissions).length;
    filter(root.permissions, 'allow', isGraftAllowEntry);
    if (had > 0 && Object.keys(root.permissions).length === 0) delete root.permissions;
  }
}

/** Drop graft's lines from `.gitignore` / `.ignore`, with the blank line graft
 * put above them. Every other line keeps its place. */
function stripIgnoreEntries(path: string, base: string, entries: RegExp[], apply: boolean): RetractAction {
  if (!existsSync(path)) return 'absent';
  const out: string[] = [];
  let found = false;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const t = line.trim();
    if (IGNORE_COMMENTS.has(t) || entries.some((re) => re.test(t))) {
      if (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
      found = true;
      continue;
    }
    out.push(line);
  }
  if (!found) return 'absent';
  const kept = out.join('\n');
  return rewrite(path, base, kept.trim() === '' ? null : kept.endsWith('\n') ? kept : `${kept}\n`, '', apply);
}

/** Does this `graft/` folder hold a graph, rather than a user's own files? */
function isGraphDir(dir: string): boolean {
  return ['.graph', '.cache', 'workspace.json'].some((name) => existsSync(join(dir, name)));
}

// ---------------------------------------------------------------------------
// the target list
// ---------------------------------------------------------------------------

interface Target extends Omit<Retraction, 'action'> {
  run(apply: boolean): RetractAction;
}

function runFile(path: string, base: string, kind: FileKind, apply: boolean): RetractAction {
  switch (kind) {
    case 'owned': return removePath(path, base, apply);
    case 'section': return stripSection(path, base, apply);
    case 'toml': return stripToml(path, base, apply);
    case 'mcpServers':
    case 'mcp': return stripJson(path, base, apply, (root) => dropServer(root, kind));
    case 'hooks': return stripJson(path, base, apply, dropHooks);
    case 'claude-settings': return stripJson(path, base, apply, dropClaudeSettings);
  }
}

function targets(repo: string, opts: RetractOpts): Target[] {
  const home = opts.home ?? homedir();
  // By path, so uninstalling the home directory itself lists each file once.
  const byPath = new Map<string, Target>();
  const add = (t: Target): void => { if (!byPath.has(t.path)) byPath.set(t.path, t); };
  const addFiles = (files: FileEntry[], base: string, scope: Retraction['scope']): void => {
    for (const [hostId, relPath, kind] of files) {
      const path = join(base, relPath);
      add({ hostId, path, what: WHAT[kind], scope, run: (apply) => runFile(path, base, kind, apply) });
    }
  };
  addFiles(REPO_FILES, repo, 'repo');
  if (opts.global !== false) addFiles(HOME_FILES, home, 'global');

  const graph = (relPath: string, what: string, run: (path: string, apply: boolean) => RetractAction): void => {
    const path = join(repo, relPath);
    add({ hostId: 'graph', path, what, scope: 'repo', run: (apply) => run(path, apply) });
  };
  const remove = (path: string, apply: boolean): RetractAction => removePath(path, repo, apply);
  for (const name of ['trail-push.json', 'trail-push.log']) graph(join('.graft', name), 'old background-task file', remove);
  if (opts.cache === false) {
    for (const name of STALE_CACHE) graph(join('graft', '.cache', name), 'old hook data', remove);
  } else {
    graph(join('.graft', 'config.json'), 'saved build options', remove);
    graph('graft', 'graph and cards', (path, apply) => (isGraphDir(path) ? remove(path, apply) : 'absent'));
  }
  graph('.gitignore', 'graft ignore entries', (path, apply) =>
    stripIgnoreEntries(path, repo, [/^\/?\.?graft\/?$/], apply));
  graph('.ignore', 'graft search entries', (path, apply) =>
    stripIgnoreEntries(path, repo, [/^!?\/?graft\/?$/, /^\/?graft\/\.(cache|graph)\/?$/], apply));
  return [...byPath.values()];
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

/** What a retraction *would* remove. Pure — touches nothing. */
export function planRetract(repo: string, opts: RetractOpts = {}): Retraction[] {
  return targets(repo, opts).map(({ run, ...t }) => ({ ...t, action: run(false) }));
}

/** Remove graft's contribution from every target. Reports every target it
 * considered, including the ones that were already clean. */
export function runRetract(repo: string, opts: RetractOpts = {}): Retraction[] {
  const apply = opts.apply !== false;
  return targets(repo, opts).map(({ run, ...t }) => ({ ...t, action: run(apply) }));
}

/** The subset worth showing a user: targets that had something to remove. */
export function changed(retractions: Retraction[]): Retraction[] {
  return retractions.filter((r) => r.action !== 'absent');
}
