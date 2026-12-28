/** `graft status`: does a graph exist here, and is it current? Never writes. */
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { contextDirFor } from "../context/node-file.js";
import { isClean, probeDrift } from "./fingerprint.js";
import { hasGraftIndex, nearestGraftRoot } from "./root.js";
import { readWorkspace } from "./workspace.js";
import { repoContaining, workspaceRelative, workspaceRepos } from "./workspace-scope.js";
import { readGraph, wiringPath } from "./write.js";

export interface RepoStatus {
  kind: "repo";
  root: string;
  built: boolean;
  /** Null when that is unknown: not built, or built without a freshness record. */
  fresh: boolean | null;
  changed: number;
  added: number;
  removed: number;
  nodes: number;
  edges: number;
}

export type Status =
  | RepoStatus
  | { kind: "workspace"; root: string; repos: number; built: number; unbuilt: string[] }
  | { kind: "none"; root: string };

/** Node and edge counts. `meta` is written first, so the head of the file is
 * enough; a graph can be tens of megabytes and a status line asks often. */
function graphCounts(path: string): { nodes: number; edges: number } {
  const head = Buffer.alloc(4096);
  const fd = openSync(path, "r");
  try {
    readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  const m = /^\{\s*"meta":\s*\{[^{}]*?"nodeCount":\s*(\d+),\s*"edgeCount":\s*(\d+)/.exec(head.toString("utf8"));
  if (m) return { nodes: Number(m[1]), edges: Number(m[2]) };
  const graph = readGraph(path);
  return { nodes: graph?.nodes.length ?? 0, edges: graph?.edges.length ?? 0 };
}

function repoStatus(root: string, override?: string): RepoStatus {
  const outDir = contextDirFor(root, override);
  const path = wiringPath(outDir);
  const base = { kind: "repo", root, fresh: null, changed: 0, added: 0, removed: 0 } as const;
  if (!existsSync(path)) return { ...base, built: false, nodes: 0, edges: 0 };
  const drift = probeDrift(root, outDir);
  return {
    ...base,
    built: true,
    ...(drift && { fresh: isClean(drift), changed: drift.changed.length, added: drift.added.length, removed: drift.removed.length }),
    ...graphCounts(path),
  };
}

/** The nearest folder at or above `dir` that is a git checkout. */
function gitRoot(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

/** The status of the repo or workspace that `dir` is in. */
export function graftStatus(dir: string, override?: string): Status {
  const start = resolve(dir);
  const { root } = nearestGraftRoot(start, override);
  const ws = readWorkspace(root, override);
  if (ws) {
    const here = repoContaining(workspaceRepos(root), workspaceRelative(root, start));
    if (here) return repoStatus(join(root, here));
    // Counts only: checking every repo for changes takes seconds.
    const repos = workspaceRepos(root, ws.only);
    const unbuilt = repos.filter((r) => !hasGraftIndex(join(root, r)));
    return { kind: "workspace", root, repos: repos.length, built: repos.length - unbuilt.length, unbuilt };
  }
  if (override || hasGraftIndex(root)) return repoStatus(root, override);
  const repo = gitRoot(start);
  return repo ? repoStatus(repo) : { kind: "none", root: start };
}

export function formatStatus(s: Status): string {
  switch (s.kind) {
    case "none":
      return `no graph, and not a git repo: ${s.root}`;
    case "workspace": {
      const line = `workspace ${s.root}: ${s.built} of ${s.repos} repos built`;
      return s.unbuilt.length > 0 ? `${line}\nnot built: ${s.unbuilt.join(", ")}` : line;
    }
    case "repo": {
      if (!s.built) return `not built: run graft build in ${s.root}`;
      const state = s.fresh === null
        ? "freshness unknown"
        : s.fresh ? "current" : `out of date: ${s.changed} changed, ${s.added} added, ${s.removed} removed; the next query updates it`;
      return `${s.root}: ${s.nodes.toLocaleString("en-US")} nodes, ${s.edges.toLocaleString("en-US")} edges, ${state}`;
    }
  }
}
