import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildGraph } from "../src/graph/build.js";
import { fingerprintPath } from "../src/graph/fingerprint.js";
import { formatStatus, graftStatus } from "../src/graph/status.js";
import { readGraph, wiringPath } from "../src/graph/write.js";
import { writeWorkspace } from "../src/graph/workspace.js";
import { runCli, tmpRepo } from "./helpers.js";

/** Every path under `dir` with its modified time, to prove nothing was written. */
const stamps = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map((f) => `${f} ${statSync(join(dir, f)).mtimeMs}`);

function repo(dir: string): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.ts"), "export function a() { return b(); }\nexport function b() { return 1; }\n");
  return dir;
}

test("a repo: not built, current, out of date, and unknown", async () => {
  const d = repo(tmpRepo("status"));
  const zero = { changed: 0, added: 0, removed: 0 };
  assert.deepEqual(graftStatus(join(d, "src")), { kind: "repo", root: d, built: false, fresh: null, ...zero, nodes: 0, edges: 0 });

  await buildGraph(d);
  const { meta } = readGraph(wiringPath(join(d, "graft")))!;
  const counts = { nodes: meta.nodeCount, edges: meta.edgeCount };
  assert.ok(counts.nodes > 0 && counts.edges > 0);
  assert.deepEqual(graftStatus(join(d, "src")), { kind: "repo", root: d, built: true, fresh: true, ...zero, ...counts });

  writeFileSync(join(d, "src", "a.ts"), "export function a() { return 2; }\n");
  writeFileSync(join(d, "src", "c.ts"), "export const c = 1;\n");
  const before = stamps(d);
  const stale = graftStatus(d);
  assert.deepEqual(stale, { kind: "repo", root: d, built: true, fresh: false, changed: 1, added: 1, removed: 0, ...counts });
  assert.match(formatStatus(stale), /1 changed, 1 added, 0 removed/);
  assert.deepEqual(stamps(d), before, "status never writes");

  rmSync(fingerprintPath(join(d, "graft")));
  assert.equal((graftStatus(d) as { fresh: unknown }).fresh, null);
});

test("a workspace counts graphs; a folder inside one of its repos reports that repo", async () => {
  const root = tmpRepo("status-ws");
  for (const r of ["one", "two", "three"]) repo(join(root, r));
  await buildGraph(join(root, "one"));
  await buildGraph(join(root, "two"));
  writeWorkspace(root);
  assert.deepEqual(graftStatus(root), { kind: "workspace", root, repos: 3, built: 2, unbuilt: ["three"] });
  const inside = graftStatus(join(root, "three", "src"));
  assert.deepEqual([inside.kind, inside.root, "built" in inside && inside.built], ["repo", join(root, "three"), false]);
});

test("CLI: exits 0 in every case, with one line of JSON", async () => {
  const none = tmpRepo("status-none");
  const plain = repo(tmpRepo("status-plain"));
  const ws = tmpRepo("status-cli-ws");
  repo(join(ws, "one"));
  writeWorkspace(ws);
  for (const [dir, kind] of [[none, "none"], [plain, "repo"], [ws, "workspace"]]) {
    const r = runCli(["status", dir, "--json"], { home: tmpRepo("home") });
    assert.equal(r.status, 0, r.describe());
    assert.equal(r.stdout.trim().split("\n").length, 1);
    assert.equal(JSON.parse(r.stdout).kind, kind);
  }
  assert.deepEqual(readdirSync(none), []);
});
