/**
 * Workspace federation — a "workspace" is a folder with no `.git` of its own and at
 * least two git repos below it, at any depth. Each repo keeps its OWN `graft/`,
 * identical to building that repo standalone; the folder holds only a marker,
 * `graft/workspace.json`:
 *
 *   { "version": 2 }
 *
 * The marker says "this is a workspace" and lists no repos: they are found by
 * scanning at query time, so a new or deleted checkout is noticed without a
 * command. Which of them a query searches is decided in `workspace-scope.ts`.
 *
 * `ask` fuses the repos' ranked hits with `fuseScopes`, reciprocal-rank fusion, so
 * the big repo can't drown the small one. Scopes INSIDE one repo no longer take that
 * path — they share corpus statistics and a normalization denominator, so they
 * are combined by score (see `ask/fuse.ts`). Separate repositories have
 * no such shared scale, which is exactly the case rank fusion is for.
 * `grep`/`map`/`check`/`callers`/`skeleton` run per repo and merge, always labeled
 * `<repo>/`.
 *
 * This module owns the marker, graph loading, and the federated command bodies that
 * return renderable data. The CLI print/exit wrappers and the per-repo build
 * orchestration live in `workspace-cli.ts`; `mcp/tools.ts` calls the federate*
 * functions directly.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CACHE_DIR, contextDirFor } from "../context/node-file.js";
import { INDEX_FILE, pruneCards } from "./cards.js";
import { checkGraph } from "./check.js";
import { loadGraphCached } from "./load.js";
import { buildRepoMap, formatRepoMap, type RepoMap } from "./map.js";
import { discoverWorkspaceChildren, pathUnderPrefix } from "./scopes.js";
import {
  callersSavings,
  headerOf,
  hitLine,
  looseNoteFor,
} from "./traverse-cli.js";
import { edgeWalk, resolveSymbol, type Direction, type EdgeHit } from "./traverse.js";
import { notBuilt, scopeNotes, workspaceRelative, type WorkspaceScope } from "./workspace-scope.js";
import { GRAPH_DIR, wiringPath } from "./write.js";
import type { GraphV1, NodeV1 } from "./types.js";
import {
  ask,
  skeleton,
  type AskHit,
  type AskRankingMetadata,
  type AskResult,
  type SkeletonResult,
} from "../ask/ask.js";
import {
  fileFirstRoundRobin,
  roundRobinQueues,
} from "../ask/file-selection.js";
import { fuseScopes, STRONG_FLOOR, HIGH_FLOOR, type ScopedDoc } from "../ask/fuse.js";
import { grepGraph, type GrepGroup, type GrepResult } from "../search/grep.js";
import { withUnindexed } from "../search/unindexed.js";
import { withSavings, type Savings } from "../context/savings.js";

/** The marker written to `<workspace>/graft/workspace.json`. */
export interface WorkspaceV2 {
  version: 2;
  /** `--only-dir` prefixes the build was narrowed to, when it was. Persisted so a
   * later plain `graft build` here rebuilds the same set instead of silently
   * discovering (and paying for) every other repo in the folder. */
  only?: string[];
}

const WORKSPACE_FILE = "workspace.json";

/** Absolute path to the workspace index for a parent root (`<dir>/graft/workspace.json`). */
export function workspacePath(root: string, override?: string): string {
  return join(contextDirFor(root, override), WORKSPACE_FILE);
}

/** Read the marker, or null when `root` has none (not a workspace, or
 * unparseable/foreign json — treated the same as absent). Version 1 also listed the
 * repos; that list is ignored. */
export function readWorkspace(root: string, override?: string): WorkspaceV2 | null {
  const path = workspacePath(root, override);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; only?: unknown };
    if (parsed.version !== 1 && parsed.version !== 2) return null;
    const only = Array.isArray(parsed.only) ? parsed.only.map(String) : undefined;
    return { version: 2, ...(only?.length ? { only } : {}) };
  } catch {
    return null;
  }
}

/** Write the marker, unless it already says this. Only `graft init` and
 * `graft build` call it, and only at a workspace root. */
export function writeWorkspace(root: string, only?: string[], override?: string): "created" | "updated" | "unchanged" {
  const path = workspacePath(root, override);
  const marker: WorkspaceV2 = { version: 2, ...(only?.length ? { only: [...only].sort() } : {}) };
  const text = JSON.stringify(marker, null, 2) + "\n";
  const existed = existsSync(path);
  if (existed && readFileSync(path, "utf8") === text) return "unchanged";
  mkdirSync(contextDirFor(root, override), { recursive: true });
  writeFileSync(path, text);
  return existed ? "updated" : "created";
}

/** A parent is a workspace BUILD target when it has no own `.git` and ≥2 git
 * children — or it was already split (a `workspace.json` is present). The
 * no-own-`.git` guard keeps a normal repo with git submodules from being
 * mistaken for a workspace. */
export function isWorkspaceBuildRoot(root: string, override?: string): boolean {
  if (readWorkspace(root, override)) return true;
  if (existsSync(join(root, ".git"))) return false;
  return discoverWorkspaceChildren(root).length >= 2;
}

/** True when the parent has a mega-graph from an older single-graph build
 * (`graft/.graph/wiring.json`) — the thing a workspace build migrates away. */
export function hasMegaGraph(root: string, override?: string): boolean {
  return existsSync(wiringPath(contextDirFor(root, override)));
}

/** Printed once, when a folder with an old combined graph is built as a workspace. */
export function migrationNote(children: string[]): string {
  return (
    `⚠ this folder contains ${children.length} separate git repos: each now gets its own graft/, ` +
    `and the combined graph here is removed.`
  );
}

/** Remove an old combined graph from the workspace's own `graft/`: the graph, its
 * caches, its cards and the index of them. Anything else there stays. */
export function clearMegaGraph(root: string, override?: string): void {
  const dir = contextDirFor(root, override);
  rmSync(join(dir, GRAPH_DIR), { recursive: true, force: true });
  rmSync(join(dir, CACHE_DIR), { recursive: true, force: true });
  rmSync(join(dir, INDEX_FILE), { force: true });
  pruneCards(dir);
}

export interface LoadedChild {
  child: string;
  graph: GraphV1;
}

export interface WorkspaceGraphs {
  /** Chosen repos that have a built graph, in sorted order. */
  loaded: LoadedChild[];
  /** Chosen repos with no built graph — surfaced, never silently skipped. */
  missing: string[];
}

/** Load the graphs of the chosen repos, and of no other. */
export function loadWorkspaceGraphs(root: string, chosen: readonly string[]): WorkspaceGraphs {
  const loaded: LoadedChild[] = [];
  const missing: string[] = [];
  for (const child of chosen) {
    const graph = loadGraphCached(contextDirFor(join(root, child)));
    if (graph) loaded.push({ child, graph });
    else missing.push(child);
  }
  return { loaded, missing };
}

/** {@link loadWorkspaceGraphs} for a query, which needs at least one graph. */
function loadForQuery(root: string, scope: WorkspaceScope): WorkspaceGraphs & { notes: string } {
  const wg = loadWorkspaceGraphs(root, scope.chosen);
  if (wg.loaded.length === 0) {
    throw new Error(scope.chosen.length > 0 ? notBuilt(wg.missing) : "this workspace has no repos to search");
  }
  return { ...wg, notes: scopeNotes(wg.missing, scope.skipped) };
}

/** Prefix a hit pointer with its child dir so a `path:span` (or concept path
 * list) opens correctly from the parent. Leaves free-text fragments alone. */
function prefixPointer(child: string, pointer: string): string {
  return pointer
    .split(",")
    .map((part) => {
      const t = part.trim();
      if (!t || t.includes(" ")) return part;
      return `${child}/${t}`;
    })
    .join(", ");
}

/** The exact child-relative file owning a lexical symbol hit. File nodes use a
 * bare path; definition hits append `:Lx-Ly`. */
function hitFile(pointer: string): string {
  return pointer.match(/^(.*):L\d+-L\d+$/)?.[1] ?? pointer;
}

export interface FederateAskOptions {
  limit?: number;
  source?: boolean;
  full?: boolean;
  graphRank?: boolean;
  /** @internal File-level child RRF plus an exact workspace baseline top lock. */
  fileTopLock?: boolean;
}

interface ChildRun {
  child: string;
  hits: AskHit[];
  /** The child's top-hit idf-weighted matched share over name+path+body — a
   * RAW, cross-child-comparable magnitude (NOT per-child normalized). */
  coverage: number;
  /** Same, but over name+path ONLY (body dropped) — the match-STRENGTH signal.
   * A body-only incidental collision has `coverageStrong === 0`. */
  coverageStrong: number;
  /** Exact baseline top-hit coverage used only to compute the workspace top lock. */
  baselineCoverage: number;
  baselineCoverageStrong: number;
  /** Present only for the internal file-aware path. */
  ranking?: AskRankingMetadata;
}

// STRONG_FLOOR / HIGH_FLOOR (a child federates if its top hit matched a
// query term in a NAME/PATH field ≥ STRONG_FLOOR, OR its overall name+path+
// body coverage is broad enough to be real even body-only, ≥ HIGH_FLOOR) are
// defined ONCE in `../ask/fuse.js` and imported here. This is now their only
// caller: a share-of-the-query threshold is the best available signal when the
// candidates carry no common score scale, which is the situation across child
// repositories. `rankScopesAndFuse` used to gate on them for the same reason
// and no longer needs to — within one repo the scores are comparable, so a
// weak scope is held back by scoring low rather than by a strength floor.

/**
 * Federated `ask` across a workspace: run each child's own ask pipeline, then
 * fuse ALL the children's scope lists with `fuseScopes` (reciprocal rank). Each
 * child contributes one fusion scope per intra-child scope, labeled
 * `<child>/<scope>` (or just `<child>` for a child's root scope), so a big repo
 * can't drown a small one — rank positions are comparable across repos where
 * raw scores are not.
 *
 * Rank fusion is still right HERE, and only here: each child was scored against
 * its own corpus, so cross-child scores share no scale. Within a single repo
 * that is no longer true — `rankScopesAndFuse` gives every scope the same
 * statistics and the same denominator and combines them by score.
 *
 * Returns a normal `AskResult`; `formatAsk` renders it unchanged, labeling each
 * hit `[<child>/…]` via the standard multi-scope path.
 */
export function federateAsk(
  root: string,
  scope: WorkspaceScope,
  query: string,
  opts: FederateAskOptions = {},
): AskResult {
  const wg = loadForQuery(root, scope);
  const limit = opts.limit ?? 8;
  const fileTopLock = opts.fileTopLock ?? true;
  const onlyChild = scope.chosen.length === 1;

  // Pass 1: run each child's ask; keep its hits + RAW top-hit coverage.
  const runs: ChildRun[] = [];
  for (const { child } of wg.loaded) {
    let r: AskResult;
    try {
      // Over-fetch per child so cross-child fusion has enough candidates to
      // rank before the final `limit` slice.
      r = ask(join(root, child), query, {
        limit: Math.max(limit * 4, 20),
        source: opts.source,
        full: opts.full,
        graphRank: opts.graphRank,
        in: scope.inner,
        // The parent owns the final cross-repo ranking. Selecting inside each
        // child would be undone by fusion and could truncate a hybrid list.
        fileFirst: false,
        fileComplement: fileTopLock,
        includeRankingMetadata: fileTopLock,
      });
    } catch (err) {
      if (onlyChild) throw err; // e.g. an `in` path with nothing indexed under it
      continue; // one corrupt repo must not take the others' answer down
    }
    if (r.hits.length === 0) continue;
    const topGroup = r.ranking?.groups[0];
    runs.push({
      child,
      hits: r.hits,
      coverage: topGroup?.coverage ?? r.coverage ?? 0,
      coverageStrong: topGroup?.coverageStrong ?? r.coverageStrong ?? 0,
      baselineCoverage: r.ranking?.baselineCoverage ?? r.coverage ?? 0,
      baselineCoverageStrong:
        r.ranking?.baselineCoverageStrong ?? r.coverageStrong ?? 0,
      ranking: r.ranking,
    });
  }

  // Cross-child participation gate on match STRENGTH, not a lenient ratio.
  // Per-child hit scores are each per-child-normalized (top ~1.0 everywhere),
  // so feeding them to fuseScopes makes its gate vacuous across repos — a junk
  // body-token collision would federate beside another repo's genuine hits.
  // Gate: a child federates iff its top hit matched a query term in a NAME/PATH
  // field (coverageStrong ≥ STRONG_FLOOR — not just an incidental body token)
  // OR its overall coverage is broad enough to be real (≥ HIGH_FLOOR). A
  // body-only collision has coverageStrong 0 and coverage ~0.3 → gated to
  // alsoMatched. Both floors are absolute + scale-invariant (see their docs).
  // The gate is a cross-child FAIRNESS mechanism: it stops a weak body-token
  // collision in one repo from federating beside another repo's genuine hits.
  // A search of one repo has no cross-child competition — the caller
  // has already chosen the scope — so the gate must NOT apply there, or the
  // `also matched: <child> — narrow with --in <child>` hint would lead to an
  // empty result for exactly the weak child it points at. With `onlyChild` set,
  // every run (there is at most one) survives, matching a standalone child ask.
  const gatedOut: { scope: string; bestId: string }[] = [];
  const survivors: ChildRun[] = [];
  const baselineSurvivors: ChildRun[] = [];
  for (const run of runs) {
    const baselineEligible =
      onlyChild ||
      run.baselineCoverageStrong >= STRONG_FLOOR ||
      run.baselineCoverage >= HIGH_FLOOR;
    const fileEligible =
      onlyChild ||
      run.coverageStrong >= STRONG_FLOOR ||
      run.coverage >= HIGH_FLOOR;
    if (baselineEligible) baselineSurvivors.push(run);
    // Distributed file evidence may admit a child, but the exact baseline
    // top lock must never resurrect a child that the final stream calls gated
    // out. The production survivor set is therefore the union of both gates;
    // baselineSurvivors remains the strict baseline subset used only to choose the
    // locked pointer.
    if (baselineEligible || fileEligible) survivors.push(run);
    else {
      const best = run.ranking?.groups[0]?.hits[0] ?? run.hits[0];
      gatedOut.push({ scope: run.child, bestId: prefixPointer(run.child, best.pointer) });
    }
  }

  if (fileTopLock) {
    type WorkspaceGroup = {
      key: string;
      child: string;
      hits: AskHit[];
      baselineHits: AskHit[];
    };
    const qualifyHit = (
      child: string,
      hit: AskHit,
      score = hit.score,
      scope = hit.scope ? `${child}/${hit.scope}` : child,
    ): AskHit => ({
      ...hit,
      score,
      scope,
      pointer: prefixPointer(child, hit.pointer),
    });
    const sameHit = (a: AskHit, b: AskHit): boolean =>
      a.kind === b.kind && a.pointer === b.pointer && a.title === b.title;

    // Baseline workspace stream: reproduce the all-span RRF exactly so the
    // final lock owns the same concrete pointer and fused score as the baseline.
    const baselineDocs: ScopedDoc[] = [];
    const baselineBack = new Map<
      string,
      { child: string; group: string; hit: AskHit }
    >();
    for (const run of baselineSurvivors) {
      const entries = run.ranking?.baseline ?? run.hits.map((hit, index) => ({
        group: `singleton:${index}`,
        hit,
      }));
      entries.forEach((entry, index) => {
        // Keep the legacy id shape so equal-score baseline ties remain exact.
        const id = `${run.child} ${index}`;
        const scope = entry.hit.scope
          ? `${run.child}/${entry.hit.scope}`
          : run.child;
        baselineDocs.push({ id, scope, score: entry.hit.score });
        baselineBack.set(id, {
          child: run.child,
          group: `${run.child}\0${entry.group}`,
          hit: entry.hit,
        });
      });
    }
    const baselineFused = fuseScopes(baselineDocs);
    const baselineTopRanked = baselineFused.ranked[0];
    const baselineTopBack = baselineTopRanked
      ? baselineBack.get(baselineTopRanked.id)
      : undefined;
    const baselineTop = baselineTopRanked && baselineTopBack
      ? qualifyHit(
          baselineTopBack.child,
          baselineTopBack.hit,
          baselineTopRanked.score,
          baselineTopRanked.scope,
        )
      : undefined;

    // File-aware workspace stream: exactly one leader per child/file (concepts stay
    // singleton groups) participates in RRF. Span queues remain in a side map
    // and cannot consume reciprocal-rank positions.
    const fileDocs: ScopedDoc[] = [];
    const fileBack = new Map<string, WorkspaceGroup>();
    for (const run of survivors) {
      const groups = run.ranking?.groups ?? run.hits.map((hit, index) => ({
        key: `singleton:${index}`,
        hits: [hit],
        baselineHits: [hit],
        coverage: 0,
        coverageStrong: 0,
      }));
      groups.forEach((group, index) => {
        const leader = group.hits[0];
        if (!leader) return;
        const id = `${run.child} file ${String(index).padStart(8, "0")}`;
        const scope = leader.scope ? `${run.child}/${leader.scope}` : run.child;
        const key = `${run.child}\0${group.key}`;
        fileDocs.push({ id, scope, score: leader.score });
        fileBack.set(id, {
          key,
          child: run.child,
          hits: group.hits,
          baselineHits: group.baselineHits ?? [leader],
        });
      });
    }
    const fileFused = fuseScopes(fileDocs);
    const rankedGroups: WorkspaceGroup[] = fileFused.ranked.flatMap((ranked) => {
      const group = fileBack.get(ranked.id);
      if (!group) return [];
      return [{
        ...group,
        // These spans are projections of one cross-child file document. Keep
        // their public score on that same RRF scale; child-local tail scores are
        // not comparable after workspace fusion and downstream re-sorting would
        // otherwise silently undo the file ordering.
        hits: group.hits.map((hit) =>
          qualifyHit(
            group.child,
            hit,
            ranked.score,
            hit.scope ? `${group.child}/${hit.scope}` : group.child,
          ),
        ),
        baselineHits: group.baselineHits.map((hit) => qualifyHit(group.child, hit)),
      }];
    });

    let projectedGroups = rankedGroups;
    if (baselineTop && baselineTopBack) {
      const key = baselineTopBack.group;
      const existing = rankedGroups.find((group) => group.key === key);
      const baselineQueue = existing?.baselineHits ?? [baselineTop];
      const projectedScore = existing?.hits[0]?.score ?? baselineTop.score;
      const locked: WorkspaceGroup = existing
        ? {
            ...existing,
            hits: [
              baselineTop,
              ...baselineQueue
                .filter((hit) => !sameHit(hit, baselineTop))
                .map((hit) => ({ ...hit, score: projectedScore })),
            ],
          }
        : {
            key,
            child: baselineTopBack.child,
            hits: [baselineTop],
            baselineHits: [baselineTop],
          };
      projectedGroups = [
        locked,
        ...rankedGroups.filter((group) => group.key !== key),
      ];
    }

    const hits = roundRobinQueues(
      projectedGroups.map((group) => group.hits),
      limit,
    );
    const unmatched = [...fileFused.alsoMatched, ...gatedOut];
    const note = wg.notes;
    const result: AskResult = {
      query,
      mode: hits.length ? "lexical" : "empty",
      hits,
    };
    if (hits.length) {
      const lockedScope = baselineTop?.scope;
      const federated = [
        ...new Set([
          ...(lockedScope ? [lockedScope] : []),
          ...fileFused.federated,
        ]),
      ];
      const federatedSet = new Set(federated);
      result.scopes = {
        federated,
        alsoMatched: unmatched.filter((match) => !federatedSet.has(match.scope)),
      };
    } else {
      result.note = `no matching nodes across ${wg.loaded.length} workspace repo(s) — try different words`;
    }
    if (note) result.note = result.note ? `${result.note}\n${note}` : note;
    return result;
  }

  // Fuse the survivors' scope lists (within-child fusion is left untouched —
  // each child already ran its own per-scope RRF).
  const docs: ScopedDoc[] = [];
  const back = new Map<string, { child: string; hit: AskHit }>();
  for (const { child, hits } of survivors) {
    hits.forEach((hit, i) => {
      const scope = hit.scope ? `${child}/${hit.scope}` : child;
      const id = `${child} ${i}`;
      docs.push({ id, scope, score: hit.score });
      back.set(id, { child, hit });
    });
  }

  const fused = fuseScopes(docs);
  const rankedHits = fused.ranked.map((rd) => {
    const { child, hit } = back.get(rd.id)!;
    const value: AskHit = {
      ...hit,
      score: rd.score,
      scope: rd.scope,
      pointer: prefixPointer(child, hit.pointer),
    };
    return {
      // Lexical symbols share a file queue. Concepts and structural neighbours
      // remain singleton partitions, so this lexical selection layer cannot
      // reorder `who calls` / `dependencies of` answers.
      group: hit.kind === "symbol"
        ? `file:${child}/${hitFile(hit.pointer)}`
        : `singleton:${child}:${rd.id}`,
      value,
    };
  });
  const hits = fileFirstRoundRobin(rankedHits, limit);

  const alsoMatched = [...fused.alsoMatched, ...gatedOut];
  const note = wg.notes;
  const result: AskResult = { query, mode: hits.length ? "lexical" : "empty", hits };
  if (hits.length) {
    const federated = fused.federated.length ? fused.federated : [...new Set(hits.map((h) => h.scope!))];
    result.scopes = { federated, alsoMatched };
  } else {
    result.note = `no matching nodes across ${wg.loaded.length} workspace repo(s) — try different words`;
  }
  if (note) result.note = result.note ? `${result.note}\n${note}` : note;
  return result;
}

/** Merge every child's `GrepResult` into one, prefixing group paths with the
 * child dir and re-sorting by coupling (inDegree desc, path asc) across repos.
 * In-degree stays each child's own — it comes from that child's graph. */
export function federateGrep(
  root: string,
  scope: WorkspaceScope,
  pattern: string,
  opts: { ignoreCase?: boolean; fixed?: boolean } = {},
): { result: GrepResult; notes: string } {
  const wg = loadForQuery(root, scope);
  const groups: GrepGroup[] = [];
  let filesSearched = 0;
  let totalHits = 0;
  const truncated = { files: 0, hits: 0 };
  let savedFiles = 0;
  let savedChars = 0;

  for (const { child, graph } of wg.loaded) {
    const r = grepGraph(graph, join(root, child), pattern, {
      ignoreCase: opts.ignoreCase,
      fixed: opts.fixed,
      in: scope.inner,
    });
    filesSearched += r.filesSearched;
    totalHits += r.totalHits;
    truncated.files += r.truncated.files;
    truncated.hits += r.truncated.hits;
    if (r.saved) {
      savedFiles += r.saved.files;
      savedChars += r.saved.baselineChars;
    }
    for (const g of r.groups) {
      groups.push({
        ...g,
        path: `${child}/${g.path}`,
        symbol: g.symbol ? { ...g.symbol, path: `${child}/${g.symbol.path}` } : null,
      });
    }
  }

  groups.sort((a, b) => b.inDegree - a.inDegree || a.path.localeCompare(b.path));
  const saved: Savings | undefined = savedChars > 0 ? { files: savedFiles, baselineChars: savedChars } : undefined;
  const result = withUnindexed(
    { pattern, filesSearched, totalHits, groups, truncated, saved },
    wg.loaded.map(({ child, graph }) => {
      const dir = join(root, child);
      return { root: dir, graph, contextDir: contextDirFor(dir), label: `${child}/` };
    }),
    { ...opts, in: scope.inner },
  );
  return { result, notes: wg.notes };
}

/** Each chosen repo's own map, with the directory budget split evenly. */
export function federateMap(
  root: string,
  scope: WorkspaceScope,
  opts: { maxDirs?: number } = {},
): { maps: { repo: string; map: RepoMap }[]; notes: string } {
  const wg = loadForQuery(root, scope);
  const maxDirs = opts.maxDirs !== undefined ? Math.max(1, Math.floor(opts.maxDirs / wg.loaded.length)) : undefined;
  return {
    maps: wg.loaded.map(({ child, graph }) => ({ repo: child, map: buildRepoMap(graph, { maxDirs, in: scope.inner }) })),
    notes: wg.notes,
  };
}

export function formatWorkspaceMap({ maps, notes }: ReturnType<typeof federateMap>): string {
  const sections = maps.map(({ repo, map }) => `## ${repo}/\n${formatRepoMap(map).trimEnd()}`);
  const parts = [`workspace map — ${maps.length} repo(s)`, ...sections];
  if (notes) parts.push(notes);
  return parts.join("\n\n") + "\n";
}

/** Signatures of one file. `file` may be relative to the workspace, relative to the
 * chosen repo, or a bare name to look for in every chosen repo. */
export function federateSkeleton(root: string, scope: WorkspaceScope, file: string): SkeletonResult {
  const wg = loadForQuery(root, scope);
  const wanted = workspaceRelative(root, file);
  const found: { child: string; r: SkeletonResult }[] = [];
  for (const { child } of wg.loaded) {
    const inside = wanted.startsWith(`${child}/`) ? wanted.slice(child.length + 1) : wanted;
    const under = scope.inner && !inside.startsWith(`${scope.inner}/`) ? [`${scope.inner}/${inside}`, inside] : [inside];
    const results = under.map((f) => skeleton(join(root, child), f));
    const r = results.find((x) => x.entries.length > 0) ?? results.find((x) => x.ambiguous);
    if (r) found.push({ child, r });
  }
  const paths = found.flatMap(({ child, r }) => (r.ambiguous ?? [r.file]).map((f) => `${child}/${f}`));
  const withNotes = (note: string): string => (wg.notes ? `${note}\n${wg.notes}` : note);
  if (paths.length > 1) return { file, entries: [], ambiguous: paths, note: withNotes(`ambiguous — matches: ${paths.sort().join(", ")}`) };
  if (found.length === 0) return { file, entries: [], note: withNotes("no definitions indexed for this file") };
  return { ...found[0].r, file: paths[0] };
}

/** Per-child drift status. `ok` is false when any BUILT child is stale — an
 * unbuilt child is surfaced (coverage), never a failure. */
export async function federateCheck(
  root: string,
  scope: WorkspaceScope,
): Promise<{ text: string; ok: boolean }> {
  const wg = loadWorkspaceGraphs(root, scope.chosen);
  const lines = [`workspace check — ${wg.loaded.length + wg.missing.length} repo(s)`, ""];
  let ok = true;
  for (const { child } of wg.loaded) {
    const g = await checkGraph(join(root, child));
    if (g.ok) {
      lines.push(`${child}/: OK`);
    } else {
      ok = false;
      const bits: string[] = [];
      if (g.added.length) bits.push(`${g.added.length} added`);
      if (g.removed.length) bits.push(`${g.removed.length} removed`);
      if (g.changed.length) bits.push(`${g.changed.length} changed`);
      if (g.stale.length) bits.push(`${g.stale.length} stale`);
      lines.push(`${child}/: STALE (${bits.join(", ")})`);
    }
  }
  for (const child of wg.missing) lines.push(`${child}/: not built (run graft build)`);
  const notes = scopeNotes([], scope.skipped);
  if (notes) lines.push("", notes);
  return { text: lines.join("\n") + "\n", ok };
}

/** One repo's matches for a symbol, with their edges. */
export interface RepoCallers {
  repo: string;
  graph: GraphV1;
  results: { symbol: NodeV1; hits: EdgeHit[] }[];
}

/** Resolve a symbol in every chosen repo. Empty `repos` means no repo has it. */
export function federateCallers(
  root: string,
  scope: WorkspaceScope,
  symbol: string,
  opts: { direction?: Direction; depth?: number } = {},
): { repos: RepoCallers[]; notes: string } {
  const wg = loadForQuery(root, scope);
  const repos: RepoCallers[] = [];
  for (const { child, graph } of wg.loaded) {
    const matches = resolveSymbol(graph, symbol, scope.inner ? { in: scope.inner } : {});
    if (matches.length === 0) continue;
    const results = matches.map((m) => ({ symbol: m, hits: edgeWalk(graph, m, opts.direction ?? "in", opts.depth ?? 1) }));
    repos.push({ repo: child, graph, results });
  }
  return { repos, notes: wg.notes };
}

/** Grouped per repo. Reuses the shared traverse-cli formatters so each block reads
 * exactly like `graft callers`. */
export function formatWorkspaceCallers(
  symbol: string,
  { repos, notes }: ReturnType<typeof federateCallers>,
  opts: { direction?: Direction; depth?: number } = {},
): string {
  const direction = opts.direction ?? "in";
  const parts = repos.map(({ repo, graph, results }) => {
    const lines = [`## ${repo}/`];
    for (const { symbol: sym, hits } of results) {
      lines.push(headerOf(sym));
      if (hits.length === 0) lines.push(looseNoteFor(direction, sym.name, results.length));
      else for (const h of hits) lines.push(hitLine(direction, h, (opts.depth ?? 1) > 1));
    }
    return withSavings(lines.join("\n"), callersSavings(graph, results));
  });
  if (repos.length === 0) parts.push(`no symbol "${symbol}" in the repos searched — check the spelling`);
  if (notes) parts.push(notes);
  return parts.join("\n\n");
}

/**
 * Split a parent into a workspace: build each git child (via the supplied
 * `buildChild` callback, so this stays free of any engine/LLM dependency),
 * then write the marker, replacing an old combined graph if there is one. `onStart`
 * fires once — before any child is built — carrying whether this build is a
 * mega-graph migration, so the caller can print the one-time split warning
 * first, exactly as the spec requires.
 *
 * The child build writes into `<child>/graft/` and is byte-identical to
 * building that child standalone (`buildChild` is just `buildGraph(childDir)`),
 * because nothing about the parent path enters the child's build.
 */
/** Build order: main checkouts (`.git` is a directory) before linked worktrees
 * (`.git` is a file), lexicographic within each group. A worktree seeds its graph
 * from its main checkout only if that checkout is already built (see `seed.ts`);
 * plain lexicographic order built `<user>--*` worktrees before `<repo>_git` and
 * paid a full build for each one instead of just the lines that differ. */
export function orderChildrenForBuild(root: string, children: readonly string[]): string[] {
  const rank = (child: string): number => {
    try {
      return statSync(join(root, child, ".git")).isDirectory() ? 0 : 1;
    } catch {
      return 1;
    }
  };
  return [...children].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Narrow discovered children to those at or under an `--only-dir` prefix
 * (`a_wtr` keeps every repo inside it; `a_wtr/main_git` keeps one). Throws when
 * nothing matches: a typo must not silently build zero repos. */
export function filterChildren(children: readonly string[], only: readonly string[] | undefined): string[] {
  if (!only?.length) return [...children];
  const kept = children.filter((c) => only.some((p) => pathUnderPrefix(c, p)));
  if (kept.length === 0) {
    throw new Error(`--only-dir matched no workspace repo (${only.join(", ")}) — repos: ${children.join(", ")}`);
  }
  return kept;
}

export async function splitWorkspace(
  root: string,
  override: string | undefined,
  buildChild: (childDir: string, childName: string) => Promise<void>,
  onStart?: (info: { children: string[]; migrated: boolean }) => void,
  only?: string[],
): Promise<{ children: string[]; migrated: boolean }> {
  // An explicit --only-dir wins; otherwise the filter a previous build persisted.
  const filter = only?.length ? only : readWorkspace(root, override)?.only;
  const children = orderChildrenForBuild(root, filterChildren(discoverWorkspaceChildren(root), filter));
  const migrated = hasMegaGraph(root, override);
  onStart?.({ children, migrated });
  for (const child of children) await buildChild(join(root, child), child);
  if (migrated) clearMegaGraph(root, override);
  writeWorkspace(root, filter, override);
  return { children, migrated };
}
