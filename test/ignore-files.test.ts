/** Graft never creates or edits `.gitignore` or `.ignore`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GITIGNORE_TIP } from "../src/util/gitignore.js";
import { runCli, tmpRepo } from "./helpers.js";

function repo(): string {
  const d = tmpRepo("ignore");
  execFileSync("git", ["init", "-q"], { cwd: d });
  mkdirSync(join(d, "src"));
  writeFileSync(join(d, "src", "math.ts"), "export function add(a: number, b: number) { return a + b; }\n");
  return d;
}

test("a build adds only graft/, and says so when nothing ignores it", () => {
  const d = repo();
  const r = runCli(["build", d], { home: tmpRepo("home") });
  assert.equal(r.status, 0, r.describe());
  assert.deepEqual(readdirSync(d).sort(), [".git", "graft", "src"]);
  assert.ok(r.stdout.includes(GITIGNORE_TIP), r.describe());
});

test("existing ignore files are left alone, and an ignored graft/ gets no tip", () => {
  const d = repo();
  writeFileSync(join(d, ".gitignore"), "/graft/\n");
  writeFileSync(join(d, ".ignore"), "vendor/\n");
  const r = runCli(["build", d, "--include-dir", "build"], { home: tmpRepo("home") });
  assert.equal(r.status, 0, r.describe());
  assert.equal(readFileSync(join(d, ".gitignore"), "utf8"), "/graft/\n");
  assert.equal(readFileSync(join(d, ".ignore"), "utf8"), "vendor/\n");
  assert.ok(!r.stdout.includes(GITIGNORE_TIP), r.describe());
});

test("a folder that is not a git repo gets no tip", () => {
  const d = tmpRepo("plain");
  writeFileSync(join(d, "a.ts"), "export const a = 1;\n");
  const r = runCli(["build", d], { home: tmpRepo("home") });
  assert.equal(r.status, 0, r.describe());
  assert.deepEqual(readdirSync(d).sort(), ["a.ts", "graft"]);
  assert.ok(!r.stdout.includes(GITIGNORE_TIP), r.describe());
});
