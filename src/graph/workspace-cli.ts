/**
 * CLI print/exit wrappers + per-child build orchestration for workspace
 * federation. Kept out of both `cli.ts` (so routing there stays a one-liner
 * per command) and `workspace.ts` (so the core stays free of process/exit and
 * engine dependencies). The federated command bodies live in `workspace.ts`;
 * this file only renders them and wires the child builds through the engine.
 */
import { join } from "node:path";
import { Graft } from "../engine.js";
import { contextDirFor } from "../context/node-file.js";
import { patchBuildConfig, type BuildConfig } from "../util/state.js";
import { GITIGNORE_TIP, graphShowsInGit } from "../util/gitignore.js";
import type { EngineConfig } from "../ai/providers.js";
import { addUsage, emptyUsage, formatUsage, formatUsageByModel, mergeUsageByModel, type UsageTotals } from "../ai/llm/types.js";
import { formatAsk, formatSkeleton } from "../ask/ask.js";
import type { Direction } from "./traverse.js";
import { matchesJson } from "./traverse-cli.js";
import type { WorkspaceScope } from "./workspace-scope.js";
import {
  federateAsk,
  federateCallers,
  federateCheck,
  federateGrep,
  federateMap,
  federateSkeleton,
  formatGrepResult,
  formatWorkspaceCallers,
  formatWorkspaceMap,
  migrationNote,
  splitWorkspace,
  zeroHitNote,
} from "./workspace.js";

export interface WorkspaceBuildOptions {
  deep: boolean;
  extensions?: string[];
  concurrency?: number;
  /** Provider/model/key config for child builds — WITHOUT any contextDir
   * override, so each child writes to its own `<child>/graft/`. */
  childConfig: EngineConfig;
  override?: string;
  /** The CLI's `--include-dir` override, if any. Persisted into EACH CHILD's
   * own state (not the parent's) before that child builds: children are
   * independent repos with their own local settings and can later be rebuilt
   * directly without seeing the parent invocation's flags. */
  includeDirs?: string[];
  /** An explicit CLI submodule choice to persist into every child repo. */
  followSubmodules?: boolean;
  /** An explicit CLI nested-clone choice to persist into every child repo. */
  followNestedRepos?: boolean;
  /** `--only-dir` at the workspace root: build only the child repos at or under
   * these prefixes. Persisted in workspace.json so later builds keep the set. */
  onlyDirs?: string[];
}

/** Build every git child into its own committable `graft/`, then replace the
 * parent's `graft/` with `workspace.json`. Prints the one-time split warning
 * first when migrating away from a mega-graph. */
export async function runWorkspaceBuild(root: string, opts: WorkspaceBuildOptions): Promise<void> {
  const usage = emptyUsage();
  const usageByModel = new Map<string, UsageTotals>();
  const buildChild = async (childDir: string, childName: string): Promise<void> => {
    // Persisted BEFORE the child build itself runs, same as the single-repo
    // path in cli.ts, so this build and every later no-flag child build agree.
    const childConfigPatch: BuildConfig = {};
    if (opts.includeDirs && opts.includeDirs.length > 0) {
      childConfigPatch.includeDirs = opts.includeDirs;
    }
    if (opts.followSubmodules !== undefined) {
      childConfigPatch.followSubmodules = opts.followSubmodules;
    }
    if (opts.followNestedRepos !== undefined) {
      childConfigPatch.followNestedRepos = opts.followNestedRepos;
    }
    if (Object.keys(childConfigPatch).length > 0) {
      patchBuildConfig(childDir, childConfigPatch);
    }
    const engine = new Graft({ ...opts.childConfig, contextDir: undefined });
    if (opts.deep) await engine.init(childDir, { extensions: opts.extensions });
    const g = await engine.graph(childDir, { llm: opts.deep, concurrency: opts.concurrency });
    console.log(`✓ ${childName}/: ${g.nodes} nodes, ${g.edges} edges, ${g.cards} cards [${g.languages.join(", ")}]`);
    if (opts.deep) {
      console.log(`  ${formatUsage(engine.usage)}`);
      for (const line of formatUsageByModel(engine.usageByModel)) console.log(line);
      addUsage(usage, engine.usage, engine.usage.calls);
      mergeUsageByModel(usageByModel, engine.usageByModel);
    }
    for (const e of g.errors) console.error(`✗ ${childName}/: ${e}`);
  };

  const { children } = await splitWorkspace(
    root,
    opts.override,
    buildChild,
    ({ children, migrated }) => {
      if (migrated) console.error(migrationNote(children));
      console.error(`building ${children.length} workspace repos: ${children.join(", ")}`);
    },
    opts.onlyDirs,
  );
  console.log(`✓ workspace: ${children.length} repos built`);
  if (opts.deep) {
    console.log(`  ${formatUsage(usage)} across all repos`);
    for (const line of formatUsageByModel(usageByModel)) console.log(line);
  }
  if (children.some((c) => graphShowsInGit(join(root, c), contextDirFor(join(root, c))))) console.log(`  ${GITIGNORE_TIP}`);
}

/** Print a command's answer; a problem with the request goes to stderr, exit 1. */
function run(body: () => void): void {
  try {
    body();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(err instanceof SyntaxError ? `✗ invalid pattern: ${message}` : `✗ ${message}`);
    process.exit(1);
  }
}

const json = (value: unknown): void => console.log(JSON.stringify(value, null, 2));

export function runWorkspaceAsk(
  root: string,
  scope: WorkspaceScope,
  query: string,
  opts: { limit?: number; source?: boolean; full?: boolean; json?: boolean; graphRank?: boolean },
): void {
  run(() => {
    const r = federateAsk(root, scope, query, opts);
    if (opts.json) json(r);
    else process.stdout.write(formatAsk(r));
  });
}

export function runWorkspaceSkeleton(root: string, scope: WorkspaceScope, file: string, opts: { json?: boolean }): void {
  run(() => {
    const r = federateSkeleton(root, scope, file);
    if (opts.json) json(r);
    else process.stdout.write(formatSkeleton(r));
  });
}

export function runWorkspaceGrep(
  root: string,
  scope: WorkspaceScope,
  pattern: string,
  opts: { ignoreCase?: boolean; fixed?: boolean; json?: boolean },
): void {
  run(() => {
    const { result, notes } = federateGrep(root, scope, pattern, opts);
    if (opts.json) return json(result);
    if (result.totalHits === 0) console.error(zeroHitNote(result));
    else process.stdout.write(formatGrepResult(result));
    if (notes) console.error(notes);
  });
}

export function runWorkspaceMap(root: string, scope: WorkspaceScope, opts: { maxDirs?: number; json?: boolean }): void {
  run(() => {
    const r = federateMap(root, scope, opts);
    if (opts.json) json(r.maps);
    else process.stdout.write(formatWorkspaceMap(r));
  });
}

export async function runWorkspaceCheck(root: string, scope: WorkspaceScope): Promise<void> {
  const { text, ok } = await federateCheck(root, scope);
  process.stdout.write(text);
  if (!ok) process.exit(1);
}

export function runWorkspaceCallers(
  root: string,
  scope: WorkspaceScope,
  symbol: string,
  opts: { direction: Direction; depth: number; json?: boolean },
): void {
  run(() => {
    const r = federateCallers(root, scope, symbol, opts);
    if (r.repos.length === 0) throw new Error(formatWorkspaceCallers(symbol, r, opts));
    if (opts.json) json({ query: symbol, repos: r.repos.map(({ repo, results }) => ({ repo, matches: matchesJson(opts.direction, results) })) });
    else process.stdout.write(formatWorkspaceCallers(symbol, r, opts) + "\n");
  });
}
