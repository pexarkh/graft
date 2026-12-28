/**
 * Finding and choosing the repos of a workspace, with real git worktrees.
 *
 *   app_git/            main checkout, built
 *   trees/feature/      linked worktree of app_git, built
 *   trees/fix/          linked worktree of app_git, built
 *   group/deep/lib/     another repo, nested, built
 *   group/new/          a repo nobody built
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveScope, workspaceRepos } from "../src/graph/workspace-scope.js";
import { runWorkspaceBuild } from "../src/graph/workspace-cli.js";
import { wiringPath } from "../src/graph/write.js";
import { callTool } from "../src/mcp/tools.js";
import { homeEnv, runCli, tmpRepo } from "./helpers.js";

const FEATURE = "trees/feature";
const FIX = "trees/fix";
const LIB = "group/deep/lib";
const NEW = "group/new";
const NOT_BUILT = /not built: run graft build in group\/new/;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
}

function repo(root: string, path: string, files: Record<string, string>): void {
  const dir = join(root, path);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
}

async function workspace(): Promise<string> {
  const root = tmpRepo("scope");
  repo(root, "app_git", { "src/app.ts": "export function appMain() { return shared(); }\nexport function shared() { return 1; }\n" });
  repo(root, LIB, { "lib.ts": "export function libMain() { return 2; }\n", "util/text.ts": "export function trimAll() { return 3; }\n" });
  mkdirSync(join(root, "trees"));
  git(join(root, "app_git"), "worktree", "add", "-q", "-b", "feature", join(root, FEATURE));
  git(join(root, "app_git"), "worktree", "add", "-q", "-b", "fix", join(root, FIX));
  writeFileSync(join(root, FEATURE, "src", "app.ts"), "export function appMain() { return 1; }\nexport function onlyInFeature() { return 4; }\n");
  const log = console.log;
  const err = console.error;
  console.log = console.error = () => {};
  try {
    await runWorkspaceBuild(root, { deep: false, childConfig: {} });
  } finally {
    console.log = log;
    console.error = err;
  }
  repo(root, NEW, { "new.ts": "export function newMain() { return 5; }\n" });
  return root;
}

const graphOf = (root: string, r: string): string => wiringPath(join(root, r, "graft"));

/** Every file under a repo's graph folder with its modified time. */
function stamps(root: string, r: string): string[] {
  const dir = join(root, r, "graft");
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map((f) => `${f} ${statSync(join(dir, f)).mtimeMs}`);
}

test("resolveScope: every rule", async () => {
  const root = await workspace();
  const all = ["app_git", LIB, NEW, FEATURE, FIX].sort();
  assert.deepEqual(workspaceRepos(root), all);
  const scope = (req: Parameters<typeof resolveScope>[1]) => resolveScope(root, req);

  assert.deepEqual(scope({}), { chosen: ["app_git", LIB, NEW].sort(), skipped: [FEATURE, FIX] }, "main checkouts only");
  assert.deepEqual(scope({ startDir: root }), scope({}), "starting at the root is not starting in a repo");
  assert.deepEqual(scope({ startDir: join(root, "group") }), scope({}), "nor is a plain folder");
  assert.deepEqual(scope({ startDir: join(root, FEATURE, "src") }), { chosen: [FEATURE], skipped: [] }, "started inside a repo");

  assert.deepEqual(scope({ in: FEATURE }), { chosen: [FEATURE], skipped: [] }, "a repo");
  assert.deepEqual(scope({ in: `./${FEATURE}/` }), { chosen: [FEATURE], skipped: [] }, "however it is spelled");
  assert.deepEqual(scope({ in: join(root, FEATURE) }), { chosen: [FEATURE], skipped: [] }, "or as an absolute path");
  assert.deepEqual(scope({ in: `${LIB}/util`, startDir: join(root, FEATURE) }), { chosen: [LIB], skipped: [], inner: "util" }, "a path inside a repo; `in` beats the start folder");
  assert.deepEqual(scope({ in: "group" }), { chosen: [LIB, NEW], skipped: [] }, "a folder of repos");
  assert.deepEqual(scope({ in: "trees" }), { chosen: [FEATURE, FIX], skipped: [] }, "a folder holding only worktrees");
  assert.deepEqual(scope({ in: "feature" }), { chosen: [FEATURE], skipped: [] }, "a unique last name");
  assert.deepEqual(scope({ file: `${FIX}/src/app.ts` }), { chosen: [FIX], skipped: [] }, "a file inside a repo");

  git(join(root, "app_git"), "worktree", "add", "-q", "-b", "extra", join(root, "group", "extra"));
  assert.deepEqual(scope({ in: "group" }), { chosen: [LIB, NEW], skipped: ["group/extra"] }, "a mixed folder: main checkouts");

  assert.throws(() => scope({ in: "featrue" }), (e: Error) => /Closest: trees\/feature/.test(e.message) && !e.message.includes(LIB));
  assert.throws(() => scope({ in: "zzzzzzzzzz" }), (e: Error) => !/Closest|app_git/.test(e.message));
  repo(root, "other/lib", { "a.ts": "export const a = 1;\n" });
  assert.throws(() => scope({ in: "lib" }), /names 2 repos: group\/deep\/lib, other\/lib/);

  assert.deepEqual(scope({ only: ["app_git", "trees"] }), { chosen: ["app_git"], skipped: [FEATURE, FIX] }, "the saved filter");
  assert.deepEqual(scope({ only: ["app_git"], startDir: join(root, LIB) }).chosen, [LIB], "but not over the repo being worked in");
});

test("a worktree whose main checkout is elsewhere counts as a main checkout", () => {
  const outside = tmpRepo("outside");
  repo(outside, "main", { "a.ts": "export const a = 1;\n" });
  const root = tmpRepo("scope-lone");
  git(join(outside, "main"), "worktree", "add", "-q", "-b", "wt", join(root, "wt"));
  assert.deepEqual(resolveScope(root, {}), { chosen: ["wt"], skipped: [] });
});

test("new and deleted repos are noticed without a command, and a deleted one stays deleted", async () => {
  const root = await workspace();
  const all = await callTool(root, "graft_find_code", { query: "main" });
  assert.match(all.text, /app_git\//);
  assert.match(all.text, NOT_BUILT, "the repo added after the build is named");
  assert.match(all.text, /skipped 2 linked worktrees \(trees\/feature, trees\/fix\)/);
  assert.doesNotMatch(all.text, /onlyInFeature/);

  rmSync(join(root, LIB), { recursive: true, force: true });
  const after = await callTool(root, "graft_find_all", { pattern: "Main" });
  assert.equal(after.isError, false, after.text);
  assert.doesNotMatch(after.text, /group\/deep/);
  assert.equal(existsSync(join(root, LIB)), false, "a query must not recreate a deleted repo's folder");
  assert.equal(existsSync(join(root, NEW, "graft")), false, "nor create anything in an unbuilt one");
});

test("a scoped query refreshes and reads only that repo", async () => {
  const root = await workspace();
  // Both have changed since the build; only the one asked about may be refreshed.
  writeFileSync(join(root, FEATURE, "src", "app.ts"), "export function editedInFeature() { return 1; }\n");
  writeFileSync(join(root, "app_git", "src", "app.ts"), "export function editedInApp() { return 1; }\n");
  writeFileSync(graphOf(root, LIB), "{ corrupt");
  const before = ["app_git", LIB, FIX].map((r) => stamps(root, r));

  for (const [tool, args] of [
    ["graft_find_code", { query: "edited in feature" }],
    ["graft_find_all", { pattern: "editedInFeature" }],
    ["graft_trace_calls", { symbol: "editedInFeature" }],
    ["graft_file_api", { file: "src/app.ts" }],
    ["graft_repo_map", {}],
  ] as const) {
    const r = await callTool(root, tool, { ...args, in: FEATURE });
    assert.equal(r.isError, false, `${tool}: ${r.text}`);
    assert.match(r.text, tool === "graft_repo_map" ? /^## trees\/feature\/\n[^]*1 symbols/m : /editedInFeature/, tool);
    assert.doesNotMatch(r.text, /editedInApp|app_git\/|not built|skipped/, tool);
  }
  assert.deepEqual(["app_git", LIB, FIX].map((r) => stamps(root, r)), before, "other repos' graphs were touched");
});

test("graft_file_api finds a file by full path, by path in the repo, and by name", async () => {
  const root = await workspace();
  const api = (args: object) => callTool(root, "graft_file_api", args as Record<string, unknown>);
  assert.match((await api({ file: `${FEATURE}/src/app.ts` })).text, /onlyInFeature/, "a full path selects a skipped worktree");
  assert.match((await api({ file: "util/text.ts" })).text, /graft skeleton — group\/deep\/lib\/util\/text\.ts[\s\S]*trimAll/);
  assert.match((await api({ file: "lib.ts" })).text, /libMain/);
  assert.match((await api({ file: "text.ts", in: `${LIB}/util` })).text, /trimAll/);
  const both = await api({ file: "app.ts", in: "trees" });
  assert.equal(both.isError, true);
  assert.match(both.text, /ambiguous — matches: trees\/feature\/src\/app\.ts, trees\/fix\/src\/app\.ts/);
  assert.equal((await api({ file: "nope.ts" })).isError, true);
});

test("an unbuilt repo is answered with `not built`, not from other repos", async () => {
  const root = await workspace();
  for (const [tool, args] of [["graft_find_code", { query: "main" }], ["graft_find_all", { pattern: "Main" }], ["graft_trace_calls", { symbol: "appMain" }], ["graft_repo_map", {}]] as const) {
    for (const r of [await callTool(root, tool, { ...args, in: NEW }), await callTool(root, tool, args, undefined, join(root, NEW))]) {
      assert.equal(r.isError, true, tool);
      assert.match(r.text, NOT_BUILT);
      assert.doesNotMatch(r.text, /appMain ·|app_git/);
    }
  }
});

test("CLI: grep, skeleton, callers and map take --in; the start folder selects a repo", async () => {
  const root = await workspace();
  const home = tmpRepo("home");
  for (const args of [["grep", "onlyInFeature"], ["skeleton", "src/app.ts"], ["callers", "onlyInFeature"], ["map"]]) {
    const r = runCli([args[0], ...args.slice(1), root, "--in", FEATURE], { home });
    assert.equal(r.status, 0, r.describe());
    assert.match(r.stdout, args[0] === "map" ? /^## trees\/feature\/$/m : /onlyInFeature/, r.describe());
  }
  const json = JSON.parse(runCli(["callers", "shared", root, "--json"], { home }).stdout);
  assert.deepEqual(json.repos.map((r: { repo: string }) => r.repo), ["app_git"]);

  const here = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts"), "grep", "Main"], {
    cwd: join(root, NEW), encoding: "utf8", env: homeEnv(home),
  });
  assert.equal(here.status, 1);
  assert.match(here.stderr, NOT_BUILT);
  assert.equal(existsSync(join(root, NEW, "graft")), false);
});

test("init marks a workspace, touches no repo in it, and builds nothing", () => {
  const root = tmpRepo("scope-init");
  repo(root, "a", { "a.ts": "export const a = 1;\n" });
  repo(root, "b", { "b.ts": "export const b = 1;\n" });
  const init = () => runCli(["init", root, "--agents", "claude", "--no-mcp"], { home: tmpRepo("home") });
  const r = init();
  assert.equal(r.status, 0, r.describe());
  assert.match(r.stderr, /next: run graft build/);
  assert.deepEqual(readdirSync(root).sort(), [".claude", "a", "b", "graft"]);
  assert.deepEqual(readdirSync(join(root, "graft")), ["workspace.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "graft", "workspace.json"), "utf8")), { version: 2 });
  assert.deepEqual(readdirSync(join(root, "a")).sort(), [".git", "a.ts"]);
  assert.match(init().stderr, /workspace\.json \(unchanged\)/);
});
