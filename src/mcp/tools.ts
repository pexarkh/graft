/**
 * The MCP tools, as pure functions over the existing engine.
 * `callTool` never throws — hosts get soft errors as isError content.
 */
import { resolveConfig } from '../ai/providers.js';
import { Graft } from '../engine.js';
import { formatAsk, skeleton, formatSkeleton } from '../ask/ask.js';
import { formatCheckReport } from '../context/check.js';
import { formatGraphCheckReport } from '../graph/check.js';
import { loadGraphCached } from '../graph/load.js';
import { prepareQuery } from '../graph/query.js';
import { contextDirFor } from '../context/node-file.js';
import { resolveSymbol, edgeWalk, type Direction, type EdgeHit } from '../graph/traverse.js';
import { callersSavings, headerOf, hitLine, looseNoteFor } from '../graph/traverse-cli.js';
import { withSavings } from '../context/savings.js';
import { grepGraph } from '../search/grep.js';
import { formatGrep } from '../search/grep-cli.js';
import { withUnindexed } from '../search/unindexed.js';
import { buildRepoMap, formatRepoMap } from '../graph/map.js';
import {
  federateAsk,
  federateCallers,
  federateCheck,
  federateGrep,
  federateMap,
  federateSkeleton,
  formatWorkspaceCallers,
  formatWorkspaceMap,
} from '../graph/workspace.js';
import type { WorkspaceScope } from '../graph/workspace-scope.js';
import type { NodeV1 } from '../graph/types.js';
import { IN_EXAMPLE, TOOL_USE } from '../hosts/guidance.js';
import { canonicalToolName } from './tool-names.js';

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: object;
}

const IN_DESCRIPTION = `in a workspace of several repos: the folder of the repo or worktree to search, e.g. "${IN_EXAMPLE}"; in a single repo: a path to narrow to, e.g. "server/src"`;

const NO_GRAPH = 'no graph found — run `graft build` first';

function unknownSymbolText(query: string): string {
  return `no symbol "${query}" in the graph — check spelling or run \`graft build\``;
}

const text = (description: string) => ({ type: 'string', description });
const flag = (description: string) => ({ type: 'boolean', description });
const IN = text(IN_DESCRIPTION);

export const TOOLS: ToolDef[] = [
  {
    name: 'graft_find_code',
    description: `${TOOL_USE.find_code} Returns the best matches with file:line and their source inlined. Ranked, so not a complete list.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: text('what you want to understand, in plain words'),
        limit: { type: 'number', description: 'max results (default 5)' },
        full: flag('inline whole definitions instead of excerpts of up to 8 lines'),
        in: IN,
      },
      required: ['query'],
    },
  },
  {
    name: 'graft_file_api',
    description: `${TOOL_USE.file_api} Signatures and line spans only, much shorter than the file.`,
    inputSchema: {
      type: 'object',
      properties: { file: text('path of the file, or its name if that is unique'), in: IN },
      required: ['file'],
    },
  },
  {
    name: 'graft_check_freshness',
    description: 'Report whether the graph matches the code on disk. Not needed before a search: searches update the graph first.',
    inputSchema: { type: 'object', properties: { in: text('in a workspace: the repo, worktree or folder to check') } },
  },
  {
    name: 'graft_trace_calls',
    description: `${TOOL_USE.trace_calls} Direct callers by default; direction "out" gives what it calls, and depth follows the chain further.`,
    inputSchema: {
      type: 'object',
      properties: {
        symbol: text('bare name, qualified (Class.method), or package-qualified (pkg.Fn); a file path also works'),
        direction: { type: 'string', enum: ['in', 'out'], description: '"in" (default) = who uses it; "out" = what it uses' },
        depth: { description: 'how many steps to follow (default 1), or "all" for everything connected' },
        in: IN,
      },
      required: ['symbol'],
    },
  },
  {
    name: 'graft_find_all',
    description: `${TOOL_USE.find_all} Matches are grouped by the function or class they are in. If the index has no match, the repo's other files are searched as plain text and labeled.`,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: text('JavaScript regex, or a literal string with fixed: true'),
        in: IN,
        ignore_case: flag('case-insensitive match'),
        fixed: flag('treat pattern as a literal string, not a regex'),
      },
      required: ['pattern'],
    },
  },
  {
    name: 'graft_repo_map',
    description: `${TOOL_USE.repo_map} Lists the main folders and the most used functions in each.`,
    inputSchema: {
      type: 'object',
      properties: { max_dirs: { type: 'number', description: 'max folders shown (default 16)' }, in: IN },
    },
  },
];

/** Render every resolved match's header + edge report (or the loud zero-edge
 * note), one block per match, joined with a blank line — the same grouping
 * `graft callers` uses for multi-match symbols. `showDepth` tags each hit with
 * its BFS depth (for transitive `depth>1` walks). */
function renderMatches(
  direction: Direction,
  showDepth: boolean,
  matches: NodeV1[],
  hitsFor: (n: NodeV1) => EdgeHit[],
): string {
  return matches
    .map((m) => {
      const hits = hitsFor(m);
      const lines = [headerOf(m)];
      if (hits.length === 0) lines.push(looseNoteFor(direction, m.name, matches.length));
      else for (const h of hits) lines.push(hitLine(direction, h, showDepth));
      return lines.join('\n');
    })
    .join('\n\n');
}

type ToolResult = { text: string; isError: boolean };

/** A non-empty string argument, or undefined. */
function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function positive(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** `depth: "all"` walks the full transitive closure — every connected source —
 * terminating when no new node is reached. */
function depthOf(args: Record<string, unknown>): number {
  if (args.depth === 'all' || args.depth === 'full') return Number.POSITIVE_INFINITY;
  return Math.max(1, Math.floor(positive(args, 'depth') ?? 1));
}

function grepOptions(args: Record<string, unknown>): { ignoreCase: boolean; fixed: boolean } {
  return { ignoreCase: args.ignore_case === true, fixed: args.fixed === true };
}

/** Every tool, answered from the chosen repos of a workspace — identical to the CLI. */
async function callWorkspaceTool(
  root: string,
  scope: WorkspaceScope,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const withNotes = (text: string, notes: string): string => (notes ? `${text}\n${notes}` : text);
  switch (name) {
    case 'graft_find_code': {
      const query = str(args, 'query');
      if (!query) return { text: 'graft_find_code requires a query', isError: true };
      const r = federateAsk(root, scope, query, { limit: positive(args, 'limit') ?? 5, source: true, full: args.full === true });
      return { text: formatAsk(r), isError: false };
    }
    case 'graft_file_api': {
      const file = str(args, 'file');
      if (!file) return { text: 'graft_file_api requires a file', isError: true };
      const r = federateSkeleton(root, scope, file);
      return { text: formatSkeleton(r), isError: r.entries.length === 0 };
    }
    case 'graft_trace_calls': {
      const symbol = str(args, 'symbol') ?? str(args, 'file');
      if (!symbol) return { text: 'graft_trace_calls requires a symbol', isError: true };
      const opts = { direction: args.direction === 'out' ? 'out' : 'in', depth: depthOf(args) } as const;
      const r = federateCallers(root, scope, symbol, opts);
      return { text: formatWorkspaceCallers(symbol, r, opts), isError: r.repos.length === 0 };
    }
    case 'graft_find_all': {
      const pattern = str(args, 'pattern');
      if (!pattern) return { text: 'graft_find_all requires a pattern', isError: true };
      const { result, notes } = federateGrep(root, scope, pattern, grepOptions(args));
      return { text: withNotes(formatGrep(result).trimEnd(), notes), isError: false };
    }
    case 'graft_repo_map':
      return { text: formatWorkspaceMap(federateMap(root, scope, { maxDirs: positive(args, 'max_dirs') })), isError: false };
    case 'graft_check_freshness':
      return { text: (await federateCheck(root, scope)).text, isError: false };
    default:
      return { text: `unknown tool: ${name}`, isError: true };
  }
}

/** Tools whose whole job is to REPORT drift. Rebuilding first would make
 * `graft_check_freshness` answer about a graph it just fixed, i.e. always "OK". */
const NO_REFRESH_TOOLS = new Set(['graft_check_freshness']);

/**
 * The pre-0.8.1 tool names, still accepted, live in the dependency-free
 * `tool-names.ts`. The names were the
 * reason for renaming: when a host defers graft's schemas it shows the model the
 * *names alone* — no descriptions — so `graft_ask` had to compete with `Grep` on
 * 9 characters. The new names say what they do; the aliases keep old callers
 * (skills, saved prompts, notes) from 404-ing. Re-exported here so existing
 * importers of `canonicalToolName` from this module keep working.
 */
export { canonicalToolName };

/** `startDir` is where the server was started: inside a repo of a workspace, that
 * repo is what an unscoped call means. */
export async function callTool(
  root: string,
  requestedName: string,
  args: Record<string, unknown>,
  dirOverride?: string,
  startDir?: string,
): Promise<ToolResult> {
  try {
    const name = canonicalToolName(requestedName);
    // Freshness first: an answer that cites file:line has to be about the code as
    // it is right now, including edits nobody has committed (or even saved through
    // this agent). ~3ms when nothing moved; a structural, $0 rebuild when it did.
    const { scope, note } = await prepareQuery(root, {
      in: str(args, 'in'),
      file: name === 'graft_file_api' ? str(args, 'file') : undefined,
      startDir,
      contextDir: dirOverride,
      refresh: !NO_REFRESH_TOOLS.has(name),
    });
    const res = scope
      ? await callWorkspaceTool(root, scope, name, args)
      : await callSingleTool(root, name, args, dirOverride);
    return note ? { ...res, text: `${note}\n${res.text}` } : res;
  } catch (err) {
    return { text: err instanceof Error ? err.message : String(err), isError: true };
  }
}

/** The single-graph path: every tool, answered from one repo's graph. */
async function callSingleTool(
  root: string,
  name: string,
  args: Record<string, unknown>,
  dirOverride?: string,
): Promise<ToolResult> {
  const engine = new Graft({ contextDir: dirOverride });
  if (name === 'graft_check_freshness') {
    const r = engine.check(root);
    const g = await engine.checkGraph(root);
    const parts = [formatCheckReport(r)];
    if (!g.missing) parts.push(formatGraphCheckReport(g));
    return { text: parts.join('\n\n'), isError: false };
  }
  const inPath = str(args, 'in');
  const w = loadGraphCached(contextDirFor(root, dirOverride));
  switch (name) {
    case 'graft_find_code': {
      const query = str(args, 'query');
      if (!query) return { text: 'graft_find_code requires a query', isError: true };
      // The engine also honors GRAFT_DIR, so look where it will.
      if (!loadGraphCached(contextDirFor(root, resolveConfig({ contextDir: dirOverride }).contextDir))) return { text: NO_GRAPH, isError: true };
      const r = engine.ask(root, query, { limit: positive(args, 'limit') ?? 5, source: true, full: args.full === true, in: inPath });
      return { text: formatAsk(r), isError: false };
    }
    case 'graft_file_api': {
      const file = str(args, 'file');
      if (!file) return { text: 'graft_file_api requires a file', isError: true };
      const r = skeleton(root, file, { contextDir: dirOverride, in: inPath });
      return { text: formatSkeleton(r), isError: !r.entries.length && !!r.note };
    }
    case 'graft_trace_calls': {
      // One tool covers callers (direction:in, the default), callees
      // (direction:out), and everything affected (depth>1). For a file at depth>1
      // edgeWalk walks the file node AND every symbol defined in it, so dependents
      // that call into a symbol (targeting the SYMBOL id, never the FILE id)
      // aren't silently dropped.
      const symbol = str(args, 'symbol') ?? str(args, 'file');
      if (!symbol) return { text: 'graft_trace_calls requires a symbol', isError: true };
      if (!w) return { text: NO_GRAPH, isError: true };
      const matches = resolveSymbol(w, symbol, inPath ? { in: inPath } : {});
      if (matches.length === 0) return { text: unknownSymbolText(symbol), isError: true };
      const direction: Direction = args.direction === 'out' ? 'out' : 'in';
      const depth = depthOf(args);
      const results = matches.map((m) => ({ symbol: m, hits: edgeWalk(w, m, direction, depth) }));
      const byId = new Map(results.map((r) => [r.symbol.id, r.hits]));
      const body = renderMatches(direction, depth > 1, matches, (m) => byId.get(m.id) ?? []);
      return { text: withSavings(body, callersSavings(w, results)), isError: false };
    }
    case 'graft_find_all': {
      const pattern = str(args, 'pattern');
      if (!pattern) return { text: 'graft_find_all requires a pattern', isError: true };
      if (!w) return { text: NO_GRAPH, isError: true };
      const opts = { ...grepOptions(args), in: inPath };
      const repo = { root, graph: w, contextDir: contextDirFor(root, dirOverride) };
      return { text: formatGrep(withUnindexed(grepGraph(w, root, pattern, opts), [repo], opts)), isError: false };
    }
    case 'graft_repo_map':
      if (!w) return { text: NO_GRAPH, isError: true };
      return { text: formatRepoMap(buildRepoMap(w, { maxDirs: positive(args, 'max_dirs'), in: inPath })), isError: false };
    default:
      return { text: `unknown tool: ${name}`, isError: true };
  }
}
