/**
 * The second pass of `graft grep`: a plain text search over the files the index
 * doesn't cover, such as YAML, shell scripts and docs. It runs only when the index
 * has no match, and its results are labeled, because they carry no symbols or ranking.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathUnderPrefix } from "../graph/scopes.js";
import { MAX_FILE_BYTES, walkDir } from "../ingest/fs.js";
import { normalizePathPrefix, relPosix } from "../util/paths.js";
import type { GraphV1 } from "../graph/types.js";
import { compilePattern, DEFAULT_MAX_HITS, hitText, type GrepHit, type GrepOptions, type GrepResult } from "./grep.js";

export interface UnindexedResult {
  filesSearched: number;
  /** Hits collected, up to the limit. */
  totalHits: number;
  files: { path: string; hits: GrepHit[] }[];
  /** Matches found beyond the limit. */
  truncatedHits: number;
}

export interface SearchedRepo {
  /** Repo root. */
  root: string;
  graph: GraphV1;
  /** The graph's own folder, which is never searched. */
  contextDir: string;
  /** Goes in front of every reported path: `<repo>/` in a workspace. */
  label?: string;
}

/** Tracked files and untracked ones git doesn't ignore, relative to `root`. */
function listFiles(root: string): string[] {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status === 0) return [...new Set(r.stdout.split("\0").filter(Boolean))];
  return walkDir(root).map((abs) => relPosix(root, abs)); // not a git repo
}

/** The text of a file worth searching: regular, under 1 MB, and not binary. */
function searchableText(path: string): string | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    const bytes = readFileSync(path);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
    return bytes.includes(0) ? null : bytes.toString("utf8");
  } catch {
    return null;
  }
}

/** Run the second pass if the index had no match. `opts` are the first pass's, so a
 * pattern and a path mean the same in both. */
export function withUnindexed(result: GrepResult, repos: readonly SearchedRepo[], opts: GrepOptions): GrepResult {
  if (result.totalHits > 0) return result;
  const regex = compilePattern(result.pattern, opts);
  const maxHits = opts.maxHits ?? DEFAULT_MAX_HITS;
  const prefix = opts.in ? normalizePathPrefix(opts.in) : "";
  const out: UnindexedResult = { filesSearched: 0, totalHits: 0, files: [], truncatedHits: 0 };
  for (const { root, graph, contextDir, label = "" } of repos) {
    const indexed = new Set(graph.nodes.filter((n) => n.kind === "file").map((n) => n.path));
    const graphDir = relPosix(root, contextDir) || "graft";
    for (const rel of listFiles(root).sort()) {
      if (indexed.has(rel) || !pathUnderPrefix(rel, prefix)) continue;
      if (pathUnderPrefix(rel, "graft") || pathUnderPrefix(rel, graphDir)) continue;
      const text = searchableText(join(root, rel));
      if (text === null) continue;
      out.filesSearched++;
      const hits: GrepHit[] = [];
      for (const [i, line] of text.split("\n").entries()) {
        if (!regex.test(line)) continue;
        if (out.totalHits >= maxHits) {
          out.truncatedHits++;
          continue;
        }
        out.totalHits++;
        hits.push({ line: i + 1, text: hitText(line) });
      }
      if (hits.length > 0) out.files.push({ path: `${label}${rel}`, hits });
    }
  }
  return { ...result, unindexed: out };
}
