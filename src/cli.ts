#!/usr/bin/env node
/**
 * `graft` CLI. A workspace folder (at least two git repos below it) answers
 * query commands from the repos inside it.
 */
import "dotenv/config";
import { Command } from "commander";
import { statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Graft } from "./engine.js";
import { resolveConfig, type EngineConfig } from "./ai/providers.js";
import { formatUsage, formatUsageByModel } from "./ai/llm/types.js";
import type { ProviderKind } from "./ai/llm/factory.js";
import { formatCheckReport } from "./context/check.js";
import { formatGraphCheckReport } from "./graph/check.js";
import { initTargets, runInit } from "./hosts/init.js";
import { graftOnPath } from "./hosts/mcp-config.js";
import { AGENTS, agentIds } from "./hosts/registry.js";
import { contextDirFor } from "./context/node-file.js";
import { loadGraphCached } from "./graph/load.js";
import { prepareQuery } from "./graph/query.js";
import { formatStatus, graftStatus } from "./graph/status.js";
import { isWorkspaceBuildRoot, readWorkspace, workspacePath, writeWorkspace } from "./graph/workspace.js";
import { workspaceRepos, type WorkspaceScope } from "./graph/workspace-scope.js";
import { hasGraftIndex, nearestGraftRoot } from "./graph/root.js";
import { unsupportedExtensions, supportedExtensions } from "./graph/source-files.js";
import {
  runWorkspaceAsk,
  runWorkspaceBuild,
  runWorkspaceCallers,
  runWorkspaceCheck,
  runWorkspaceGrep,
  runWorkspaceMap,
  runWorkspaceSkeleton,
} from "./graph/workspace-cli.js";
import { planRetract, runRetract, changed, type Retraction } from "./hosts/retract.js";
import { homedir } from "node:os";
import { readCurrentVersion } from "./cli-meta.js";
import { patchBuildConfig, type BuildConfig } from "./util/state.js";
import { GITIGNORE_TIP, graphShowsInGit } from "./util/gitignore.js";
import { normalizePathPrefix } from "./util/paths.js";
import { collectStats, formatStats } from "./stats/transcripts.js";

const program = new Command();
const currentVersion = readCurrentVersion(import.meta.url);

program
  .name("graft")
  .description("Build a repo's context graph as linked markdown, and keep it in sync with the code.")
  .version(currentVersion, "-v, --version")
  .option("--dir <path>", "context graph directory (default: <repo>/graft)")
  .option("--provider <name>", "LLM wire format: openai | anthropic | litellm | orcarouter (env GRAFT_PROVIDER)")
  .option("--model <id>", "model id for the LLM pass (env GRAFT_MODEL)")
  .option("--api-key <key>", "provider API key (env GRAFT_API_KEY)")
  .option("--base-url <url>", "OpenAI-compatible endpoint URL (env GRAFT_BASE_URL)");

interface GlobalOpts {
  dir?: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
}

/** Config drawn from the global CLI flags (env + defaults fill the rest). */
function cliConfig(): EngineConfig {
  const o = program.opts<GlobalOpts>();
  return {
    contextDir: o.dir,
    provider: o.provider as ProviderKind | undefined,
    model: o.model,
    apiKey: o.apiKey,
    baseUrl: o.baseUrl,
  };
}

const engineFrom = (): Graft => new Graft(cliConfig());

/**
 * Warn (never fail) when a user's `-e` extension has no parser, so it is never a silent
 * no-op — `graft build -e ".vue"` used to accept it, index nothing, and exit 0. The
 * supported set is listed so `-e` also answers "what is actually supported".
 */
function warnUnsupportedExtensions(exts?: string[]): void {
  if (!exts?.length) return;
  const bad = unsupportedExtensions(exts);
  if (bad.length === 0) return;
  for (const e of bad) {
    const shown = e.trim().startsWith(".") ? e.trim() : `.${e.trim()}`;
    console.error(`⚠ -e "${shown}": no parser registered for this extension — ignoring it.`);
  }
  console.error(`  supported: ${supportedExtensions().join(" ")}`);
}

/** Text for the omitted-`[dir]` case, shared by every query command's help. */
const DIR_ARG = ["[dir]", "repository root (default: nearest ancestor with a graft/ index)"] as const;

/**
 * The first step of every query command: find the root — the dir the user named,
 * else the nearest ancestor holding a graft index (`graph/root.ts`) — then choose
 * what to search and bring it up to date (`graph/query.ts`, shared with the MCP
 * server). Notes go to stderr so `--json` stdout stays machine-readable.
 */
async function prepare(
  dirArg: string | undefined,
  opts: { in?: string; file?: string; refresh?: boolean },
): Promise<{ root: string; contextDir?: string; scope: WorkspaceScope | null }> {
  const contextDir = program.opts<GlobalOpts>().dir;
  const { root, levels } = dirArg === undefined ? nearestGraftRoot(process.cwd(), contextDir) : { root: resolve(dirArg), levels: 0 };
  try {
    const { scope, note } = await prepareQuery(root, {
      ...opts,
      contextDir,
      startDir: dirArg === undefined ? process.cwd() : undefined,
    });
    if (levels > 0 && scope) console.error(`[graft] in workspace ${root}`);
    else if (levels > 0 && hasGraftIndex(root)) console.error(`[graft] no graft/ here — answering from ${root}/graft`);
    if (note) console.error(note);
    return { root, contextDir, scope };
  } catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

/** Attached to every query command: `--no-refresh` answers from the graph exactly
 * as it is on disk, no rebuild. */
const NO_REFRESH_FLAG = ["--no-refresh", "skip the freshness check — answer from the graph as-is"] as const;

program
  .command("version")
  .description("Print the installed version")
  .action(() => {
    console.log(`graft ${currentVersion}`);
  });

program
  .command("build")
  .description(
    "Build graft/ from your code — wiring graph + per-file cards ($0, no key). " +
      "Add --deep for the LLM concept map + per-symbol summaries/crux.",
  )
  .argument("[dir]", "repository root", ".")
  .option("--deep", "run the LLM pass: concept nodes (graft/*.md) + per-symbol summary/crux")
  .option("-e, --extensions <exts...>", 'code extensions to include (e.g. ".ts" ".py"); an extension with no parser is ignored with a warning that lists the supported set')
  .option("-j, --concurrency <n>", "files summarized in parallel during --deep (default 5)")
  .option("--no-reuse", "re-parse every file instead of replaying unchanged ones from the extraction cache")
  .option("--lsp", "add compiler-grade call edges via a language server if one is installed (opt-in, slower; e.g. rust-analyzer, clangd)")
  .option("--allow-partial", "with --deep: exit 0 even when some files' summaries failed (default: a degraded meaning tier exits 1)")
  .option(
    "--follow-submodules",
    "include initialized Git submodules recursively; persisted for later builds and automatic refreshes",
  )
  .option(
    "--no-follow-submodules",
    "exclude Git submodules; persisted for later builds and automatic refreshes (default)",
  )
  .option(
    "--follow-nested-repos",
    "include nested Git clones the index does not track (a multi-repo manifest checkout, or any repo cloned into the tree) " +
      "as ONE graph, so imports across them resolve; persisted for later builds and automatic refreshes",
  )
  .option(
    "--no-follow-nested-repos",
    "exclude untracked nested Git clones; persisted for later builds and automatic refreshes (default)",
  )
  .option(
    "--include-dir <name>",
    "override SKIP_DIRS for this repo's walks — repeatable (e.g. --include-dir build --include-dir tools); " +
      "persisted, so a later build (and a query's refresh) include it without the flag; dot-dirs are never overridable",
    (val: string, prev: string[]) => [...prev, val],
    [] as string[],
  )
  .option(
    "--only-dir <path>",
    "only index files under this repo-relative path — repeatable; the wiring walk and the --deep " +
      "concept pass both honor it. Recorded in the graph fingerprint so a later build " +
      "(and a query's refresh) walks the same set; everything outside the list is skipped. " +
      "At a multi-repo workspace root: build only the child repos at or under these prefixes " +
      "(persisted in graft/workspace.json)",
    (val: string, prev: string[]) => [...prev, val],
    [] as string[],
  )
  .action(async (
    dir: string,
    opts: {
      deep?: boolean;
      extensions?: string[];
      concurrency?: string;
      reuse?: boolean;
      lsp?: boolean;
      allowPartial?: boolean;
      includeDir?: string[];
      onlyDir?: string[];
      followSubmodules?: boolean;
      followNestedRepos?: boolean;
    },
    command: Command,
  ) => {
    const concurrency = opts.concurrency ? Math.max(1, Number(opts.concurrency)) : undefined;
    if (opts.concurrency && !Number.isFinite(concurrency)) {
      console.error(`✗ --concurrency must be a number, got "${opts.concurrency}"`);
      process.exit(1);
    }
    warnUnsupportedExtensions(opts.extensions);
    // Persisted BEFORE the build itself runs, so this invocation's walks (and
    // every later no-flag build / hooks refresh) see it identically — the
    // walkDir call sites read it from state, not from a threaded option.
    const buildConfigPatch: BuildConfig = {};
    if (opts.includeDir && opts.includeDir.length > 0) {
      // --include-dir takes bare SKIP_DIRS-style directory NAMES (shouldSkipDir
      // compares a single path segment), never paths, and dot-dirs are never
      // overridable at all (see the option's own help text) — reject anything
      // else up front instead of silently persisting a value that can never
      // match a real directory name.
      for (const name of opts.includeDir) {
        if (name.startsWith(".")) {
          console.error(`✗ --include-dir "${name}": dot-directories are never overridable`);
          process.exit(1);
        }
        if (name.includes("/") || name.includes("\\")) {
          console.error(`✗ --include-dir "${name}": expected a bare directory name, not a path`);
          process.exit(1);
        }
      }
      buildConfigPatch.includeDirs = opts.includeDir;
    }
    // The whitelist is NOT persisted to `.graft/config.json`: it belongs with the
    // graph (the fingerprint records it at build time), never in the source repo,
    // so a `--only-dir` build leaves no trace under the repo being indexed.
    let onlyDirs: string[] | undefined;
    if (opts.onlyDir && opts.onlyDir.length > 0) {
      // --only-dir takes a repo-relative path prefix, normalized to the same
      // posix, no-`./`, no-trailing-slash form `--in` uses, so the prefix match
      // is exact. A prefix that normalizes to "" (a bare "/" or ".") is rejected:
      // it would mean "match nothing" or "match everything", neither of which is
      // a deliberate whitelist.
      const normalized = opts.onlyDir.map((p) => normalizePathPrefix(p)).filter((p) => p !== "");
      if (normalized.length === 0) {
        console.error("✗ --only-dir: expected a non-empty repo-relative path");
        process.exit(1);
      }
      onlyDirs = normalized;
    }
    const followSubmodulesWasExplicit = command.getOptionValueSource("followSubmodules") === "cli";
    if (followSubmodulesWasExplicit && typeof opts.followSubmodules === "boolean") {
      buildConfigPatch.followSubmodules = opts.followSubmodules;
    }
    const followNestedReposWasExplicit = command.getOptionValueSource("followNestedRepos") === "cli";
    if (followNestedReposWasExplicit && typeof opts.followNestedRepos === "boolean") {
      buildConfigPatch.followNestedRepos = opts.followNestedRepos;
    }
    if (Object.keys(buildConfigPatch).length > 0) {
      patchBuildConfig(resolve(dir), buildConfigPatch);
    }
    const engine = engineFrom();
    const fmt = (o: Record<string, number>) =>
      Object.entries(o)
        .sort((a, b) => b[1] - a[1])
        .map(([k, n]) => `${n} ${k}`)
        .join(", ");

    // --deep needs a key; without one, degrade to the $0 structural build.
    let deep = opts.deep;
    const resolved = resolveConfig(cliConfig());
    if (deep && !resolved.apiKey) {
      deep = false;
      console.error(
        "⚠ no API key set — falling back to the structural build (no LLM summaries).\n" +
          "  Set GRAFT_API_KEY (and GRAFT_PROVIDER / GRAFT_BASE_URL / GRAFT_MODEL for your\n" +
          "  provider) and re-run `graft build --deep` to add concept nodes and summaries.",
      );
    }
    if (deep && resolved.usedLegacyEnv) {
      console.error(
        "⚠ using OPENROUTER_API_KEY (deprecated) — prefer GRAFT_API_KEY + GRAFT_BASE_URL.",
      );
    }

    // Workspace parent: build each child into its OWN graft/ + a workspace index.
    const buildRoot = resolve(dir);
    const buildGlobalDir = program.opts<GlobalOpts>().dir;
    if (isWorkspaceBuildRoot(buildRoot, buildGlobalDir)) {
      await runWorkspaceBuild(buildRoot, {
        deep: !!deep,
        extensions: opts.extensions,
        concurrency,
        childConfig: cliConfig(),
        override: buildGlobalDir,
        includeDirs: opts.includeDir,
        followSubmodules: followSubmodulesWasExplicit ? opts.followSubmodules : undefined,
        followNestedRepos: followNestedReposWasExplicit ? opts.followNestedRepos : undefined,
        onlyDirs,
      });
      return;
    }

    // --deep: concept nodes first, then the wiring graph links cards up to them.
    let conceptErrors: string[] = [];
    let conceptFatal: string | undefined;
    if (deep) {
      const c = await engine.init(dir, {
        extensions: opts.extensions,
        onlyDirs,
        onProgress: ({ phase, index, total, file }) =>
          process.stderr.write(
            `\r${phase === "summarize" ? "reading" : "writing"} concepts ${index + 1}/${total}: ${file.slice(0, 40).padEnd(40)}`,
          ),
      });
      process.stderr.write("\n");
      console.log(
        `✓ concepts: ${c.nodes} nodes, ${c.links} links from ${c.files} files (${c.summarized} read, ${c.cached} cached)`,
      );
      for (const e of c.errors) console.error(`✗ ${e}`);
      conceptErrors = c.errors;
      conceptFatal = c.fatal;
    }

    // Wiring graph — always; LLM meaning only with --deep.
    const g = await engine.graph(dir, {
      llm: deep,
      concurrency,
      reuse: opts.reuse,
      lsp: opts.lsp,
      onlyDirs,
      onProgress: ({ phase, index, total, file }) =>
        process.stderr.write(
          `\r${phase === "enrich" ? "summarizing" : "parsing"} ${index + 1}/${total}: ${file.slice(0, 50).padEnd(50)}`,
        ),
    });
    process.stderr.write("\n");
    console.log(`✓ wiring: ${g.nodes} nodes (${fmt(g.byKind)}), ${g.edges} edges, ${g.cards} cards [${g.languages.join(", ")}]`);
    console.log(`  parsed: ${g.parsed} of ${g.files} files (${g.reused} replayed from cache)`);
    // Worth one line: this build started from a graph the user never built *here*.
    if (g.seededFrom) console.log(`  seeded: copied a starting graph from ${g.seededFrom} (git worktree)`);
    if (deep) {
      const m = g.meaning;
      console.log(`  meaning: ${m.computed} computed, ${m.cached} cached, ${m.stale} stale, ${m.pending} pending`);
      console.log(`  ${formatUsage(engine.usage)}`);
      for (const line of formatUsageByModel(engine.usageByModel)) console.log(line);
      const labels = engine.passLabels();
      if (new Set(Object.values(labels)).size > 1)
        console.log(`  models: summary=${labels.summary}, synth=${labels.synth}, crux=${labels.crux}`);
    }
    console.log(`  → ${g.contextDir}`);
    for (const e of g.errors) console.error(`✗ ${e}`);

    if (graphShowsInGit(buildRoot, g.contextDir)) console.log(`  ${GITIGNORE_TIP}`);

    // #127: a --deep run whose LLM calls failed used to print the same success
    // footer and exit 0, so a quota-exhausted build looked identical to a clean
    // one and `graft check` still said "in sync" (it only ever checked Tier-1).
    // The structural graph IS still written and every successful summary is
    // cached, so this is a loud warning about a degraded tier, not a rollback.
    if (deep) {
      const m = g.meaning;
      const failed =
        m.failedFiles > 0 || m.fatal !== undefined || conceptErrors.length > 0 || conceptFatal !== undefined;
      if (failed) {
        const ready = m.computed + m.cached;
        const total = ready + m.stale + m.pending;
        const pct = total > 0 ? Math.round((ready / total) * 100) : 0;
        console.error("");
        console.error(`✗ the deep pass did not complete — the meaning tier is incomplete.`);
        if (conceptFatal) console.error(`  concepts: ${conceptFatal}`);
        if (m.fatal) console.error(`  summaries: ${m.fatal}`);
        if (m.failedFiles > 0) {
          const skipped = m.skippedFiles > 0 ? `, ${m.skippedFiles} never attempted` : "";
          console.error(`  ${m.failedFiles} file(s) failed to summarize${skipped}.`);
        }
        if (conceptErrors.length > 0) console.error(`  ${conceptErrors.length} concept-pass error(s).`);
        console.error(`  meaning coverage: ${ready}/${total} symbols (${pct}%).`);
        console.error(
          "  Nothing computed was lost: re-run `graft build --deep` to resume from what is cached.\n" +
            "  Pass --allow-partial to accept a degraded meaning tier and exit 0.",
        );
        if (!opts.allowPartial) process.exitCode = 1;
      }
    }
  });

program
  .command("ask")
  .description("Query the graft/ graph — returns ranked nodes + exact file:line, routed to prose or wiring ($0, no key)")
  .argument("<query>", "what you want to understand, in plain words")
  .argument(...DIR_ARG)
  .option("-n, --limit <n>", "max results", "8")
  .option("--source", "inline the source at each file:line hit (retriever mode — the pack IS the answer, no need to re-open files)")
  .option("--full", "with --source: inline whole definition spans instead of the default ≤8-line crux excerpts")
  .option("--in <path>", "in a workspace: the repo, worktree or folder to search; in a repo: a path to narrow to")
  .option("--json", "output the result as JSON")
  .option("--no-graph-rank", "rank by lexical relevance only, without the graph-connectivity re-rank (ablation/eval)")
  .option(...NO_REFRESH_FLAG)
  .action(async (query: string, dirArg: string | undefined, opts: { limit: string; source?: boolean; full?: boolean; in?: string; json?: boolean; refresh?: boolean; graphRank?: boolean }) => {
    const { root: dir, scope } = await prepare(dirArg, opts);
    if (scope) {
      runWorkspaceAsk(dir, scope, query, { ...opts, limit: Number(opts.limit) });
      return;
    }
    // The engine also honors GRAFT_DIR, so look where it will.
    if (!loadGraphCached(contextDirFor(dir, resolveConfig(cliConfig()).contextDir))) {
      console.error("✗ no graph — run graft build first");
      process.exit(1);
    }
    const engine = engineFrom();
    let r;
    try {
      r = engine.ask(dir, query, { limit: Number(opts.limit), source: opts.source, full: opts.full, in: opts.in, graphRank: opts.graphRank });
    } catch (err) {
      console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
      return;
    }
    if (opts.json) {
      console.log(JSON.stringify(r, null, 2));
    } else {
      const { formatAsk } = await import("./ask/ask.js");
      process.stdout.write(formatAsk(r));
    }
  });

program
  .command("skeleton")
  .description("Signatures-only view of one file from the wiring graph — the cheapest way to see a file's API surface")
  .argument("<file>", "repo-relative path (or unique basename) of the file")
  .argument(...DIR_ARG)
  .option("--in <path>", "in a workspace: the repo, worktree or folder to search; in a repo: a path to narrow to")
  .option("--json", "output the result as JSON")
  .option(...NO_REFRESH_FLAG)
  .action(async (file: string, dirArg: string | undefined, opts: { in?: string; json?: boolean; refresh?: boolean }) => {
    const { root, contextDir, scope } = await prepare(dirArg, { ...opts, file });
    if (scope) {
      runWorkspaceSkeleton(root, scope, file, opts);
      return;
    }
    const { skeleton, formatSkeleton } = await import("./ask/ask.js");
    const r = skeleton(root, file, { contextDir, in: opts.in });
    if (opts.json) console.log(JSON.stringify(r, null, 2));
    else process.stdout.write(formatSkeleton(r));
  });

program
  .command("check")
  .description("Fail if graft/ is stale relative to the code (for CI)")
  .argument(...DIR_ARG)
  .option("-e, --extensions <exts...>", "code extensions to include")
  .option("--in <path>", "in a workspace: the repo, worktree or folder to check")
  .option("--json", "output the drift as JSON")
  .action(async (dirArg: string | undefined, opts: { extensions?: string[]; in?: string; json?: boolean }) => {
    warnUnsupportedExtensions(opts.extensions);
    // Never refreshes first: rebuilding would hide the drift this reports.
    const { root: dir, scope } = await prepare(dirArg, { in: opts.in, refresh: false });
    if (scope) {
      await runWorkspaceCheck(dir, scope);
      return;
    }
    const engine = engineFrom();
    const r = engine.check(dir, { extensions: opts.extensions });
    const g = await engine.checkGraph(dir); // graph.json is only judged when it exists

    // A layer that IS present must be in sync; a never-built layer (keyless
    // build skips the markdown layer) is informational, not a failure.
    const bothMissing = r.missing && g.missing;
    const markdownFail = !r.missing && !r.ok;
    const wiringFail = !g.missing && !g.ok;

    if (opts.json) {
      console.log(JSON.stringify({ context: r, graph: g.missing ? null : g }, null, 2));
    } else if (bothMissing) {
      console.log("graft check: NO GRAPH\n\nNo graft/ graph found. Run `graft build` first.");
    } else {
      if (r.missing) {
        console.log(
          "deep layer: not built (run `graft build --deep` for concept nodes) — wiring graph is the source of truth",
        );
      } else {
        console.log(formatCheckReport(r));
      }
      if (!g.missing) console.log("\n" + formatGraphCheckReport(g));
    }

    if (bothMissing || markdownFail || wiringFail) process.exit(1);
  });

program
  .command("status")
  .description("Report whether a graph exists here and is current; never writes")
  .argument("[dir]", "a folder in the repo or workspace", ".")
  .option("--json", "output as JSON")
  .action((dir: string, opts: { json?: boolean }) => {
    const s = graftStatus(dir, program.opts<GlobalOpts>().dir);
    console.log(opts.json ? JSON.stringify(s) : formatStatus(s));
  });

program
  .command("stats")
  .description("How agents used graft, from Claude Code's transcripts: calls, other searches, file reads, tokens saved")
  .option("--session <id>", "one session (default: the latest one started in this directory)")
  .option("--repo [dir]", "all sessions started in dir (default: this directory) or below it")
  .option("--json", "output as JSON")
  .action(async (opts: { session?: string; repo?: string | true; json?: boolean }) => {
    if (opts.session !== undefined && opts.repo !== undefined) {
      console.error("✗ pass --session or --repo, not both");
      process.exit(1);
    }
    const here = process.cwd();
    const s = await collectStats(
      opts.session !== undefined ? { session: opts.session }
        : opts.repo !== undefined ? { allUnder: opts.repo === true ? here : resolve(opts.repo) }
          : { latestIn: here },
    );
    console.log(opts.json ? JSON.stringify(s) : formatStats(s));
  });

program
  .command("mcp")
  .description("Serve the graph over MCP (stdio) — exposes graft_find_code, graft_trace_calls, graft_find_all, graft_file_api, graft_repo_map and graft_check_freshness as tools")
  .argument(...DIR_ARG)
  .action(async (dirArg: string | undefined) => {
    const contextDir = program.opts<GlobalOpts>().dir;
    const cwd = process.cwd();
    const { startMcpServer } = await import("./mcp/server.js");
    if (dirArg === undefined) startMcpServer(nearestGraftRoot(cwd, contextDir).root, contextDir, currentVersion, cwd);
    else startMcpServer(resolve(dirArg), contextDir, currentVersion);
  });

program
  .command("callers")
  .description(
    "Who calls/references a symbol ($0, no LLM). --direction out gives callees (what it calls); --depth N (or all) follows the chain further",
  )
  .argument("<symbol>", "bare name, qualified (Class.method), or package-qualified (pkg.Fn)")
  .argument(...DIR_ARG)
  .option("--direction <in|out>", 'edge direction: "in" = callers (default), "out" = callees')
  .option("-d, --depth <n>", 'follow up to N steps, or "all" for everything connected (default 1)')
  .option("--in <path>", "in a workspace: the repo, worktree or folder to search; in a repo: a path to narrow to")
  .option("--json", "output as JSON")
  .option(...NO_REFRESH_FLAG)
  .action(
    async (
      symbol: string,
      dirArg: string | undefined,
      opts: { direction?: string; depth?: string; in?: string; json?: boolean; refresh?: boolean },
    ) => {
      const { runCallersCommand, resolveDepth, resolveDirection } = await import("./graph/traverse-cli.js");
      const direction = resolveDirection(opts.direction);
      const depth = resolveDepth(opts.depth);
      const { root, contextDir, scope } = await prepare(dirArg, opts);
      if (scope) runWorkspaceCallers(root, scope, symbol, { direction, depth, json: opts.json });
      else runCallersCommand(symbol, root, { ...opts, globalDir: contextDir });
    },
  );

program
  .command("grep")
  .description("Regex search over indexed code, grouped by enclosing symbol; if nothing matches, over the repo's other files as plain text")
  .argument("<pattern>", "regex pattern (or literal string with --fixed)")
  .argument(...DIR_ARG)
  .option("-i, --ignore-case", "case-insensitive match")
  .option("--fixed", "treat pattern as a literal string, not a regex")
  .option("--in <path>", "in a workspace: the repo, worktree or folder to search; in a repo: a path to narrow to")
  .option("--json", "output as JSON")
  .option(...NO_REFRESH_FLAG)
  .action(
    async (
      pattern: string,
      dirArg: string | undefined,
      opts: { ignoreCase?: boolean; fixed?: boolean; in?: string; json?: boolean; refresh?: boolean },
    ) => {
      const { root, contextDir, scope } = await prepare(dirArg, opts);
      if (scope) {
        runWorkspaceGrep(root, scope, pattern, opts);
        return;
      }
      const { runGrepCommand } = await import("./search/grep-cli.js");
      runGrepCommand(pattern, root, { ...opts, globalDir: contextDir });
    },
  );

program
  .command("map")
  .description(
    "Token-budgeted repo orientation — directory clusters, per-directory hubs, and global hotspots from the wiring graph ($0, no LLM)",
  )
  .argument(...DIR_ARG)
  .option("--max-dirs <n>", "max directory entries shown, rest counted into dropped (default 16)")
  .option("--in <path>", "in a workspace: the repo, worktree or folder to search; in a repo: a path to narrow to")
  .option("--json", "output as JSON")
  .option(...NO_REFRESH_FLAG)
  .action(async (dirArg: string | undefined, opts: { in?: string; json?: boolean; maxDirs?: string; refresh?: boolean }) => {
    let maxDirsW: number | undefined;
    if (opts.maxDirs !== undefined) {
      const n = parseInt(opts.maxDirs, 10);
      if (!Number.isFinite(n) || n <= 0) {
        console.error(`✗ --max-dirs must be a positive integer, got "${opts.maxDirs}"`);
        process.exit(1);
        return;
      }
      maxDirsW = n;
    }
    // After arg validation: a bad flag shouldn't cost a rebuild.
    const { root, contextDir, scope } = await prepare(dirArg, opts);
    if (scope) {
      runWorkspaceMap(root, scope, { maxDirs: maxDirsW, json: opts.json });
      return;
    }
    const { buildRepoMap, formatRepoMap } = await import("./graph/map.js");
    const graph = loadGraphCached(contextDirFor(root, contextDir));
    if (!graph) {
      console.error("✗ no graph — run graft build first");
      process.exit(1);
      return;
    }
    let map;
    try {
      map = buildRepoMap(graph, { maxDirs: maxDirsW, in: opts.in });
    } catch (err) {
      console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    if (opts.json) {
      console.log(JSON.stringify(map, null, 2));
      return;
    }
    process.stdout.write(formatRepoMap(map));
  });

program
  .command("init")
  .description("Write the files the named coding agents need to use graft, inside this directory only")
  .argument("[dir]", "directory to set up", ".")
  .option("--agents <ids...>", `agents to set up: ${agentIds().join(", ")}`)
  .option("--no-mcp", "skip the MCP server entries")
  .option("--dry-run", "print the files init would write, then exit without writing")
  .action((dir: string, opts: { agents?: string[]; mcp: boolean; dryRun?: boolean }) => {
    const fail = (message: string): never => {
      console.error(message);
      process.exit(1);
    };
    const repo = resolve(dir);
    if (!opts.agents) {
      const width = Math.max(...agentIds().map((id) => id.length));
      return fail(
        "✗ name the agents to set up — nothing written\n" +
          AGENTS.map((a) => `  ${a.id.padEnd(width)}  ${a.name}`).join("\n") +
          "\n\nexample: graft init . --agents claude",
      );
    }
    const ids = opts.agents;
    const unknown = ids.filter((id) => !agentIds().includes(id));
    if (unknown.length) {
      return fail(`✗ unknown agent: ${unknown.join(", ")} — valid ids: ${agentIds().join(", ")}. Nothing written.`);
    }
    if (!statSync(repo, { throwIfNoEntry: false })?.isDirectory()) return fail(`✗ not a directory: ${repo}`);
    if (opts.mcp && !graftOnPath()) {
      return fail(
        "✗ there is no `graft` command on your PATH, and agents start the MCP server with it — nothing written.\n" +
          "  Install it, or pass --no-mcp to skip the MCP entries.",
      );
    }
    if (opts.dryRun) {
      console.error(`would write in ${repo}:`);
      for (const f of initTargets(ids, opts)) console.error(`  ${f.relPath}`);
      return;
    }
    const writes = runInit(repo, ids, opts);
    for (const w of writes) {
      const shown = relative(repo, w.path);
      if (w.action === "skipped-unparseable") console.error(`⚠ ${shown}: graft can't read this file, so it was left as it is — add graft by hand`);
      else console.error(`${w.action === "unchanged" ? "·" : "✓"} ${shown} (${w.action})`);
    }
    for (const a of AGENTS) if (ids.includes(a.id) && a.note && opts.mcp) console.error(`· ${a.note}`);
    let built = hasGraftIndex(repo);
    if (isWorkspaceBuildRoot(repo)) {
      const only = readWorkspace(repo)?.only;
      const action = writeWorkspace(repo, only);
      console.error(`${action === "unchanged" ? "·" : "✓"} ${relative(repo, workspacePath(repo))} (${action}): marks this folder as a workspace`);
      built = workspaceRepos(repo, only).some((r) => hasGraftIndex(join(repo, r)));
    }
    if (!built) console.error("next: run graft build");
    if (writes.some((w) => w.action === "skipped-unparseable")) process.exitCode = 1;
  });

/** Group a retraction report by host, so the output reads as "what leaves each agent". */
function formatRetractions(rs: Retraction[], apply: boolean): string {
  const hit = changed(rs);
  if (hit.length === 0) return "· nothing to remove";
  const verb = apply ? "removed" : "would remove";
  const lines: string[] = [];
  const byHost = new Map<string, Retraction[]>();
  for (const r of hit) {
    const k = byHost.get(r.hostId) ?? [];
    k.push(r);
    byHost.set(r.hostId, k);
  }
  for (const [host, items] of byHost) {
    lines.push(`\n${host}:`);
    for (const r of items) {
      const mark =
        r.action === "skipped-unparseable"
          ? "⚠"
          : r.action === "deleted"
            ? "-"
            : "~";
      const note =
        r.action === "skipped-unparseable"
          ? " — can't be parsed, left untouched (remove the graft entry by hand)"
          : r.action === "deleted"
            ? ` (${r.what} — deleted)`
            : ` (${r.what})`;
      const scope = r.scope === "global" ? " [machine-wide]" : "";
      lines.push(`  ${mark} ${verb}: ${r.path}${scope}${note}`);
    }
  }
  return lines.join("\n").replace(/^\n/, "");
}

program
  .command("uninstall")
  .description("Remove every file and config entry any version of graft wrote here")
  .argument("[dir]", "target repo directory", ".")
  .option("-y, --yes", "actually remove (without this, prints what it would remove and exits)")
  .option("--keep-cache", "keep the graph in graft/ and the saved build options")
  .option("--no-global", "leave files in the home directory alone (~/.claude, ~/.codex, ~/.gemini, ~/.graft)")
  .action((dir: string, opts: { yes?: boolean; keepCache?: boolean; global?: boolean }) => {
    const repo = resolve(dir);
    const home = homedir();
    const common = { home, global: opts.global, cache: opts.keepCache ? false : true };

    if (!opts.yes) {
      console.error(formatRetractions(planRetract(repo, common), false));
      console.error("\nDry run — nothing was touched. Re-run with -y to remove.");
      if (opts.global !== false)
        console.error("Entries marked [machine-wide] affect every project; --no-global skips them.");
      return;
    }
    const done = runRetract(repo, { ...common, apply: true });
    console.error(formatRetractions(done, true));
    const bad = changed(done).filter((r) => r.action === "skipped-unparseable");
    console.error(
      bad.length
        ? `\n⚠ ${bad.length} file(s) could not be parsed and were left as-is — see above.`
        : "\n✓ done",
    );
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
