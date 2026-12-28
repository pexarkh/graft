/** Which graph a query answers from when it is run below, or at, a graft root. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCli, tmpRepo, homeEnv } from "./helpers.js";

const CLI = resolve(process.cwd(), "src/cli.ts");
// Absolute: these runs have a scratch dir as their cwd, so a bare `--import tsx`
// would resolve against the temp dir and find no such package. As a file:// URL
// because `--import` goes through the ESM loader, and a bare Windows absolute
// path parses as the URL scheme `d:` (ERR_UNSUPPORTED_ESM_URL_SCHEME).
const TSX = pathToFileURL(createRequire(join(process.cwd(), "x.js")).resolve("tsx")).href;

/** A parent holding two git-repo children — the shape `isWorkspaceBuildRoot` detects. */
function workspace(tag: string): string {
  const parent = tmpRepo(tag);
  for (const child of ["assign", "app.nanonets"]) {
    mkdirSync(join(parent, child, ".git"), { recursive: true });
    mkdirSync(join(parent, child, "src"), { recursive: true });
    writeFileSync(join(parent, child, "src", "main.ts"), `export function ${child.replace(/\W/g, "")}Main(): number {\n  return 1;\n}\n`);
  }
  return parent;
}

/** The CLI in a chosen cwd — `runCli` always runs in the project dir, and cwd is the point here. */
function cliIn(cwd: string, args: string[], home: string) {
  return spawnSync(process.execPath, ["--import", TSX, CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    env: homeEnv(home),
  });
}

test("a query from a subdirectory answers from the repo's graph one level up", () => {
  const parent = workspace("walk-e2e");
  const home = tmpRepo("walk-e2e-home");
  const child = join(parent, "assign");

  const built = runCli(["build", child], { home });
  assert.equal(built.status, 0, built.describe());

  const r = cliIn(join(child, "src"), ["map"], home);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no graft\/ here — answering from/, "the walk must announce itself");
  assert.match(r.stdout + r.stderr, /main\.ts/, "must actually answer from the child's graph");
});

test("a query from the workspace parent still federates across children", () => {
  const parent = workspace("walk-parent");
  const home = tmpRepo("walk-parent-home");

  const built = runCli(["build", parent], { home });
  assert.equal(built.status, 0, built.describe());
  assert.ok(existsSync(join(parent, "graft", "workspace.json")), "parent holds the children index");

  const r = cliIn(parent, ["map"], home);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /no graft\/ here/, "the parent IS a root — no walk");
  assert.match(r.stdout, /assign\//, "federated output labels each child");
});
