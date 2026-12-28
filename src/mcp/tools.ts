/**
 * The MCP tools, as pure functions over the existing engine.
 * `callTool` never throws — hosts get soft errors as isError content.
 */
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
import { formatGrepResult, zeroHitNote } from '../search/grep-cli.js';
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
import { canonicalToolName } from './tool-names.js';

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: object;
}

const IN_DESCRIPTION =
  'in a workspace of several repos: the folder of the repo or worktree to search, e.g. "service_worktrees/my-branch"; in a single repo: a path to narrow to, e.g. "server/src"';

const NO_GRAPH = 'no graph found — run `graft build` first';

function unknownSymbolText(query: string): string {
  return `no symbol "${query}" in the graph — check spelling or run \`graft build\``;
}

export const TOOLS: ToolDef[] = [
  {
    name: 'graft_find_code',
    description:
      'Query the repo context graph in plain words. Returns ranked nodes with exact file:line spans and the relevant source inlined — usually the full answer, no file reads needed.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'what you want to understand, in plain words' },
        limit: { type: 'number', description: 'max results (default 5)' },
        full: {
          type: 'boolean',
          description: 'inline whole definition spans instead of the default ≤8-line crux excerpts',
        },
        in: { type: 'string', description: IN_DESCRIPTION },
      },
      required: ['query'],
    },
  },
  {
    name: 'graft_file_api',
    description:
      "Signatures-only view of one file — every definition's signature + line span, ~10× cheaper than reading the file ($0, no LLM).",
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'repo-relative path (or unique basename) of the file' },
        in: { type: 'string', description: IN_DESCRIPTION },
      },
      required: ['file'],
    },
  },
  {
    name: 'graft_check_freshness',
    description: 'Report whether the committed graph is in sync with the code (drift check).',
    inputSchema: { type: 'object', properties: { in: { type: 'string', description: 'in a workspace: the repo, worktree or folder to check' } } },
  },
  {
    name: 'graft_trace_calls',
    description:
      'Structural edges for a symbol, over call/reference/import/implements/extends ($0, no LLM). Defaults to direct callers (who depends on it). Set direction:"out" for callees (what it calls); set depth>1 (or depth:"all" for the full closure) to walk transitively for the full blast radius — every source that breaks if it changes. Run before a multi-file refactor to find ALL affected files.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'bare name, qualified (Class.method), or package-qualified (pkg.Fn); a file path also works' },
        direction: {
          type: 'string',
          enum: ['in', 'out'],
          description: '"in" (default) = callers/dependents; "out" = callees/dependencies',
        },
        depth: { description: 'transitive walk depth for blast radius (default 1 = direct edges only); pass "all" for the full connected closure — every source that would be affected' },
        in: { type: 'string', description: IN_DESCRIPTION },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'graft_find_all',
    description:
      'Regex search over the graph\'s indexed files, hits grouped by innermost enclosing symbol and ranked by incoming-edge count (coupling) — which hit matters, not just where it is.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'regex pattern (or literal string with fixed: true)' },
        in: { type: 'string', description: IN_DESCRIPTION },
        ignore_case: { type: 'boolean', description: 'case-insensitive match' },
        fixed: { type: 'boolean', description: 'treat pattern as a literal string, not a regex' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'graft_repo_map',
    description:
      'Token-budgeted repo orientation — directory clusters, per-directory hubs, and global hotspots computed purely from the wiring graph ($0, no LLM). Use this to get oriented in an unfamiliar repo before diving into files.',
    inputSchema: {
      type: 'object',
      properties: {
        max_dirs: { type: 'number', description: 'max directory entries shown, rest counted into dropped (default 16)' },
        in: { type: 'string', description: IN_DESCRIPTION },
      },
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
      return { text: withNotes(result.totalHits === 0 ? zeroHitNote(result) : formatGrepResult(result), notes), isError: false };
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
 * `tool-names.ts` (shared with the engine-free session hooks). The names were the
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
      if (!w) return { text: NO_GRAPH, isError: true };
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
      const result = grepGraph(w, root, pattern, { ...grepOptions(args), in: inPath });
      return { text: result.totalHits === 0 ? zeroHitNote(result) : formatGrepResult(result), isError: false };
    }
    case 'graft_repo_map':
      if (!w) return { text: NO_GRAPH, isError: true };
      return { text: formatRepoMap(buildRepoMap(w, { maxDirs: positive(args, 'max_dirs'), in: inPath })), isError: false };
    default:
      return { text: `unknown tool: ${name}`, isError: true };
  }
}
