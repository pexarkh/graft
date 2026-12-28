/**
 * Which repos of a workspace a query searches.
 *
 * Every query command and MCP tool goes through {@link resolveScope}, so they all
 * agree, and only the repos it returns are checked for changes and loaded.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { normalizePathPrefix, relPosix } from "../util/paths.js";
import { discoverWorkspaceChildren, pathUnderPrefix } from "./scopes.js";
import { mainWorktreeRoot } from "./seed.js";

export interface WorkspaceScope {
  /** Repos to search, as sorted paths relative to the workspace root. */
  chosen: string[];
  /** A path inside the one chosen repo to narrow to. */
  inner?: string;
  /** Linked worktrees left out because nobody asked for them. */
  skipped: string[];
}

export interface ScopeRequest {
  /** The `--in` / `in` argument. */
  in?: string;
  /** A file the query is about. Naming one inside a repo selects that repo. */
  file?: string;
  /** Where the command was started. Inside a repo, it selects that repo. */
  startDir?: string;
  /** The `--only-dir` prefixes saved in the workspace marker. */
  only?: string[];
}

function real(path: string): string {
  try { return realpathSync.native(path); } catch { return path; }
}

/** `path` relative to the workspace root, whether it came in absolute or not. */
export function workspaceRelative(root: string, path: string): string {
  if (!isAbsolute(path)) return normalizePathPrefix(path);
  const rel = relPosix(real(root), real(path));
  return rel.startsWith("..") ? normalizePathPrefix(relative(root, path)) : rel;
}

/** The repo that is, or contains, `path`. Repos never nest: discovery stops at each. */
export function repoContaining(repos: readonly string[], path: string): string | undefined {
  return repos.find((r) => pathUnderPrefix(path, r));
}

/** Repos under `root`, sorted, narrowed to the marker's `only` prefixes. */
export function workspaceRepos(root: string, only?: readonly string[]): string[] {
  const all = discoverWorkspaceChildren(root).sort();
  return only?.length ? all.filter((r) => only.some((p) => pathUnderPrefix(r, p))) : all;
}

/** Split repos into those to search and the linked worktrees `isExtra` drops. */
function withoutWorktrees(root: string, repos: string[], isExtra: (main: string) => boolean): WorkspaceScope {
  const chosen: string[] = [];
  const skipped: string[] = [];
  for (const repo of repos) {
    const main = mainWorktreeRoot(join(root, repo));
    (main !== null && isExtra(real(main)) ? skipped : chosen).push(repo);
  }
  return { chosen, skipped };
}

export function resolveScope(root: string, req: ScopeRequest): WorkspaceScope {
  const repos = workspaceRepos(root, req.only);
  const wanted = req.in ? workspaceRelative(root, req.in) : "";
  if (!wanted) {
    const file = req.file ? repoContaining(repos, workspaceRelative(root, req.file)) : undefined;
    if (file) return { chosen: [file], skipped: [] };
    if (req.startDir) {
      // Without `only`: a repo the marker leaves out is still the one being worked in.
      const here = repoContaining(workspaceRepos(root), workspaceRelative(root, req.startDir));
      if (here) return { chosen: [here], skipped: [] };
    }
    const mains = new Set(repos.map((r) => real(join(root, r))));
    return withoutWorktrees(root, repos, (main) => mains.has(main));
  }
  const repo = repoContaining(repos, wanted);
  if (repo) return { chosen: [repo], skipped: [], ...(wanted === repo ? {} : { inner: wanted.slice(repo.length + 1) }) };
  const below = repos.filter((r) => pathUnderPrefix(r, wanted));
  if (below.length > 0) {
    const mains = withoutWorktrees(root, below, () => true);
    return mains.chosen.length > 0 ? mains : { chosen: below, skipped: [] };
  }
  const named = repos.filter((r) => lastSegment(r) === wanted);
  if (named.length === 1) return { chosen: named, skipped: [] };
  if (named.length > 1) throw new Error(`"${wanted}" names ${named.length} repos: ${someOf(named)}. Pass the full path`);
  throw new Error(`no repo or folder "${wanted}" in this workspace${closest(repos, wanted)}`);
}

function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The first few names, and how many more there are. */
function someOf(names: readonly string[], max = 5): string {
  const shown = names.slice(0, max).join(", ");
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length];
}

function closest(repos: readonly string[], wanted: string): string {
  const w = wanted.toLowerCase();
  const near = repos
    .map((repo) => {
      const name = lastSegment(repo).toLowerCase();
      const d = Math.min(distance(name, w), distance(repo.toLowerCase(), w));
      return { repo, score: repo.toLowerCase().includes(w) ? 0 : d, ok: repo.toLowerCase().includes(w) || d <= Math.max(2, w.length / 2) };
    })
    .filter((c) => c.ok)
    .sort((a, b) => a.score - b.score || a.repo.localeCompare(b.repo));
  return near.length > 0 ? `. Closest: ${someOf(near.map((c) => c.repo))}` : "";
}

/** What an answer left out: chosen repos with no graph, and skipped worktrees. */
export function scopeNotes(missing: readonly string[], skipped: readonly string[]): string {
  const lines: string[] = [];
  if (missing.length > 0) lines.push(notBuilt(missing));
  if (skipped.length > 0) {
    const n = skipped.length;
    lines.push(`skipped ${n} linked worktree${n === 1 ? "" : "s"} (${someOf(skipped, 3)}); pass a folder as \`in\` to search one`);
  }
  return lines.join("\n");
}

export function notBuilt(repos: readonly string[]): string {
  return `not built: run graft build in ${someOf(repos)}`;
}
