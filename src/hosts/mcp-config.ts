/**
 * Register the graft MCP server in an agent's config. JSON configs get a keyed
 * merge (other servers preserved; unparseable files are never rewritten). TOML
 * configs get one table, replaced in place of an older one.
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { readJsonObject, type ConfigWrite } from './config-write.js';

/**
 * How agents launch the server. A bare command name, never an absolute path:
 * these files get committed and shared between machines.
 */
export const SERVER_ENTRY = { command: 'graft', args: ['mcp'] };

/** Is there a `graft` command agents could launch? */
export function graftOnPath(path = process.env.PATH ?? ''): boolean {
  const names = process.platform === 'win32' ? ['graft.cmd', 'graft.exe'] : ['graft'];
  return path.split(delimiter).some((dir) => dir !== '' && names.some((name) => {
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  }));
}

export function mergeJsonKey(path: string, topKey: string, entry: object): ConfigWrite {
  const loaded = readJsonObject(path);
  if (loaded === 'unparseable') return { path, action: 'skipped-unparseable' };
  const { root, existed } = loaded;
  const bucket = (root[topKey] ??= {});
  if (typeof bucket !== 'object' || bucket === null || Array.isArray(bucket)) {
    return { path, action: 'skipped-unparseable' };
  }
  if (JSON.stringify(bucket.graft) === JSON.stringify(entry)) return { path, action: 'unchanged' };
  bucket.graft = entry;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(root, null, 2)}\n`);
  return { path, action: existed ? 'updated' : 'created' };
}

const TOML_HEADER = '[mcp_servers.graft]';
const TOML_SECTION = `${TOML_HEADER}\ncommand = ${JSON.stringify(SERVER_ENTRY.command)}\nargs = [${SERVER_ENTRY.args.map((a) => JSON.stringify(a)).join(', ')}]\n`;

/**
 * Remove the `[mcp_servers.graft]` table from a TOML config, returning the rest.
 *
 * Line-based on purpose: a real parse-and-reserialize would reformat the user's
 * whole file. A table runs from its header to the next `[`-header or EOF.
 *
 * `subtables` also removes `[mcp_servers.graft.…]`, where Codex keeps per-tool
 * approvals. Uninstall needs that: a leftover subtable still declares a `graft`
 * server, one with no command, and Codex rejects the config.
 */
export function stripTomlSection(
  text: string,
  opts: { subtables?: boolean } = {},
): { rest: string; section: string; found: boolean } {
  const kept: string[] = [];
  const cut: string[] = [];
  let table: string[] = [];
  // Comments and blank lines after the last setting belong to what follows, not to graft.
  const closeTable = (): void => {
    let end = table.length;
    while (end > 0 && /^\s*(#|$)/.test(table[end - 1])) end--;
    cut.push(...table.slice(0, end));
    const after = table.slice(end);
    if (kept.length === 0 || kept[kept.length - 1].trim() === '') {
      while (after.length > 0 && after[0].trim() === '') after.shift();
    }
    kept.push(...after);
    table = [];
  };
  let inside = false;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (t.startsWith('[')) {
      if (inside) closeTable();
      inside = t === TOML_HEADER || (opts.subtables === true && t.startsWith('[mcp_servers.graft.'));
    }
    (inside ? table : kept).push(line);
  }
  if (inside) closeTable();
  if (cut.length === 0) return { rest: text, section: '', found: false };
  const rest = kept.join('\n');
  return { rest: rest === '' || rest.endsWith('\n') ? rest : `${rest}\n`, section: cut.join('\n'), found: true };
}

/** Register graft in a TOML config, replacing a table an older version left. */
export function upsertMcpToml(path: string): ConfigWrite {
  const existed = existsSync(path);
  const { rest, section } = stripTomlSection(existed ? readFileSync(path, 'utf8') : '');
  if (section.trim() === TOML_SECTION.trim()) return { path, action: 'unchanged' };
  mkdirSync(dirname(path), { recursive: true });
  const sep = rest.trim() === '' ? '' : rest.endsWith('\n\n') ? '' : rest.endsWith('\n') ? '\n' : '\n\n';
  writeFileSync(path, `${rest.trim() === '' ? '' : rest}${sep}${TOML_SECTION}`);
  return { path, action: existed ? 'updated' : 'created' };
}
