/** The second pass of `graft grep`: files the index doesn't cover. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildGraph } from "../src/graph/build.js";
import { loadGraphCached } from "../src/graph/load.js";
import { writeWorkspace } from "../src/graph/workspace.js";
import { callTool } from "../src/mcp/tools.js";
import { grepGraph, type GrepOptions } from "../src/search/grep.js";
import { formatGrep } from "../src/search/grep-cli.js";
import { withUnindexed } from "../src/search/unindexed.js";
import { runCli, tmpRepo } from "./helpers.js";

const HEADING = "not indexed by graft, plain text matches:";

async function repo(dir = tmpRepo("unindexed"), extra: Record<string, string | Buffer> = {}): Promise<string> {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const files: Record<string, string | Buffer> = {
    "src/app.ts": "export function start() { return 'replicas'; }\n",
    "deploy/app.yaml": "kind: Deployment\nspec:\n  replicaCount: 3\n",
    ".github/ci.yml": "run: replicaCount check\n",
    "scripts/up.sh": "echo Replica-Count\n",
    ".gitignore": "ignored.txt\n",
    "ignored.txt": "replicaCount\n",
    "graft/notes.md": "replicaCount\n",
    "logo.bin": Buffer.from([0x72, 0, 1, 2]),
    "big.txt": `replicaCount\n${"x".repeat(1_000_001)}`,
    ...extra,
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  await buildGraph(dir);
  return dir;
}

function search(root: string, pattern: string, opts: GrepOptions = {}) {
  const contextDir = join(root, "graft");
  const graph = loadGraphCached(contextDir)!;
  return withUnindexed(grepGraph(graph, root, pattern, opts), [{ root, graph, contextDir }], opts);
}

test("finds text that is only in a YAML file, and labels it", async () => {
  const r = search(await repo(), "replicaCount");
  assert.equal(r.totalHits, 0);
  // Not the ignored file, the graph folder, or the file over 1 MB.
  assert.deepEqual(r.unindexed!.files, [
    { path: ".github/ci.yml", hits: [{ line: 1, text: "run: replicaCount check" }] },
    { path: "deploy/app.yaml", hits: [{ line: 3, text: "replicaCount: 3" }] },
  ]);
  const text = formatGrep(r);
  assert.ok(text.includes(`${HEADING}\n\n.github/ci.yml\n  L1: run: replicaCount check\n`), text);
  assert.doesNotMatch(text, /tokens saved/);
});

test("does not run when the index has a match", async () => {
  const r = search(await repo(), "replica");
  assert.equal(r.totalHits, 1);
  assert.equal(r.unindexed, undefined);
  assert.ok(!formatGrep(r).includes(HEADING));
});

test("a pattern means the same in both passes: JavaScript regex, literal, and case", async () => {
  const d = await repo();
  const paths = (pattern: string, opts?: GrepOptions) => search(d, pattern, opts).unindexed?.files.map((f) => f.path);
  // A lookahead, which `git grep` has no equivalent for.
  assert.deepEqual(paths("replica(?=Count:)"), ["deploy/app.yaml"]);
  assert.deepEqual(paths("a.Count", { fixed: true }), []);
  assert.deepEqual(paths("replica-count", { ignoreCase: true }), ["scripts/up.sh"]);
  assert.throws(() => search(d, "("), SyntaxError);
});

test("`in` narrows it, and may name a folder with nothing indexed", async () => {
  const d = await repo();
  assert.deepEqual(search(d, "replicaCount", { in: "deploy" }).unindexed!.files.map((f) => f.path), ["deploy/app.yaml"]);
  assert.throws(() => search(d, "replicaCount", { in: "nowhere" }), /nothing indexed under "nowhere\/"/);
  assert.throws(() => search(d, "replicaCount", { in: "../" }), /nothing indexed under/);
});

test("the hit limit applies, and what it cut is reported", async () => {
  const d = await repo(undefined, { "many.txt": "needle\n".repeat(10) });
  const r = search(d, "needle", { maxHits: 4 });
  assert.equal(r.unindexed!.totalHits, 4);
  assert.equal(r.unindexed!.truncatedHits, 6);
  assert.match(formatGrep(r), /truncated: 6 more/);
});

test("no match anywhere says how much was searched", async () => {
  // .gitignore, ci.yml, app.yaml and up.sh.
  assert.equal(formatGrep(search(await repo(), "zzz_nothing")), "no matches in 1 indexed and 4 other files\n");
});

test("CLI: labeled text, a separate JSON field, and a clean exit when nothing matches", async () => {
  const d = await repo();
  const home = tmpRepo("home");
  assert.ok(runCli(["grep", "replicaCount", d], { home }).stdout.includes(HEADING));
  const json = JSON.parse(runCli(["grep", "replicaCount", d, "--json"], { home }).stdout);
  assert.deepEqual(json.groups, []);
  assert.equal(json.unindexed.totalHits, 2);
  const none = runCli(["grep", "zzz_nothing", d], { home });
  assert.equal(none.status, 0, none.describe());
  assert.equal(none.stdout, "");
  assert.match(none.stderr, /no matches in 1 indexed and 4 other files/);
});

test("in a workspace it covers the chosen repos, with the repo's folder in the path", async () => {
  const root = tmpRepo("unindexed-ws");
  for (const name of ["one", "two"]) {
    mkdirSync(join(root, name));
    await repo(join(root, name));
  }
  writeWorkspace(root);
  const all = await callTool(root, "graft_find_all", { pattern: "replicaCount: 3" });
  assert.equal(all.isError, false);
  assert.match(all.text, /one\/deploy\/app\.yaml[^]*two\/deploy\/app\.yaml/);
  const one = await callTool(root, "graft_find_all", { pattern: "replicaCount", in: "one/deploy" });
  assert.ok(one.text.includes(HEADING), one.text);
  assert.match(one.text, /one\/deploy\/app\.yaml/);
  assert.doesNotMatch(one.text, /two\/|ci\.yml/);
});
