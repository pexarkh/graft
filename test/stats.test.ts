import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { collectStats, formatStats, graftCommand, type StatsRequest } from "../src/stats/transcripts.js";
import { homeEnv, tmpRepo } from "./helpers.js";

const FOOTER = (n: string): string => `[graft] tokens saved ≈ ${n} (90%) — this output ≈ 10 tok vs reading the 2 file(s) it covers whole\n\nanswer`;
const use = (id: string, name: string, input: object = {}) => ({ type: "tool_use", id, name, input });
const result = (id: string, content: unknown) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
const said = (id: string, content: object[], model = "claude-sonnet-5") => ({
  type: "assistant",
  message: { id, model, content, usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
});

/** Write a transcript under a fake config folder. Strings go in as they are. */
function transcript(config: string, startDir: string, session: string, lines: (object | string)[], opts: { project?: string; sub?: string; age?: number } = {}): void {
  const project = opts.project ?? startDir.replace(/[^a-zA-Z0-9]/g, "-");
  const base = join(config, "projects", project);
  const file = opts.sub ? join(base, session, "subagents", `${opts.sub}.jsonl`) : join(base, `${session}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => (typeof l === "string" ? l : JSON.stringify({ cwd: startDir, ...l }))).join("\n") + "\n");
  if (opts.age) utimesSync(file, Date.now() / 1000 - opts.age, Date.now() / 1000 - opts.age);
}

async function stats(config: string, req: StatsRequest) {
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    return await collectStats(req);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
}

test("counts calls once, sums savings only from graft results, and includes subagents", async () => {
  const config = tmpRepo("stats"); const dir = tmpRepo("work");
  transcript(config, dir, "s1", [
    { type: "user", message: { role: "user", content: "hello" } },
    // One response, written as two lines that repeat its id and usage.
    said("m1", [{ type: "text", text: "looking" }]),
    said("m1", [use("t1", "mcp__graft__graft_find_code", { query: "x" })]),
    result("t1", [{ type: "text", text: FOOTER("1,000") }]),
    // A resumed session repeats whole records.
    said("m1", [use("t1", "mcp__graft__graft_find_code", { query: "x" })]),
    result("t1", [{ type: "text", text: FOOTER("1,000") }]),
    "{ this line is not JSON",
    said("m2", [use("t2", "Bash", { command: "cd /x && graft ask 'a; b' --source" }), use("t3", "Read", { file_path: "savings.ts" })]),
    result("t2", FOOTER("500")),
    // The same text inside a file the agent read is not a saving.
    result("t3", FOOTER("9,999")),
    said("m3", [use("t4", "Bash", { command: "cd /x\ngrep -rn foo src" }), use("t5", "Grep"), use("t6", "Glob"), use("t7", "Bash", { command: "npm test | grep fail" })]),
    result("t4", FOOTER("7,777")),
  ]);
  transcript(config, dir, "s1", [
    said("m9", [use("t9", "mcp__graft__graft_find_code"), use("t10", "Bash", { command: "rg foo" })]),
    result("t9", FOOTER("250")),
  ], { sub: "agent-1" });

  const s = await stats(config, { session: "s1" });
  assert.deepEqual(s, {
    sessions: 1,
    session: "s1",
    graftCalls: { total: 3, byTool: { graft_find_code: 2, "graft ask": 1 } },
    otherSearches: { grep: 1, glob: 1, bash: 2 },
    fileReads: 1,
    tokensSaved: 1750,
    valueUsd: s.valueUsd,
  });
  // $2 per million at list price, with nothing cached.
  assert.ok(Math.abs(s.valueUsd! - 1750 * 2e-6) < 1e-9, String(s.valueUsd));
  assert.match(formatStats(s), /estimate: they assume the agent would otherwise have read every matching file in full/);
});

test("no value is given when a model has no known price", async () => {
  const config = tmpRepo("stats"); const dir = tmpRepo("work");
  transcript(config, dir, "s1", [said("m1", [use("t1", "mcp__graft__graft_repo_map")], "some-other-model"), result("t1", FOOTER("100"))]);
  const s = await stats(config, { session: "s1" });
  assert.equal(s.tokensSaved, 100);
  assert.equal(s.valueUsd, null);
  assert.doesNotMatch(formatStats(s), /\$/);
});

test("the start folder is decided by the records, not by the project name", async () => {
  const config = tmpRepo("stats"); const root = tmpRepo("work");
  const [mine, sub, twin] = ["a-b", "a-b/deep", "a/b"].map((p) => join(root, p));
  for (const d of [mine, sub, twin]) mkdirSync(d, { recursive: true });
  const call = (n: string) => [said(`m${n}`, [use(`t${n}`, "mcp__graft__graft_find_all")]), result(`t${n}`, FOOTER(n))];
  transcript(config, mine, "old", call("1"), { age: 500 });
  transcript(config, mine, "new", call("10"), { age: 300 });
  transcript(config, sub, "below", call("100"), { age: 200 });
  // `a/b` and `a-b` have the same project name, and this one is the most recent.
  transcript(config, twin, "twin", call("1000"));

  assert.equal((await stats(config, { latestIn: mine })).session, "new");
  assert.equal((await stats(config, { latestIn: twin })).session, "twin");
  const all = await stats(config, { allUnder: mine });
  assert.deepEqual([all.sessions, all.session, all.tokensSaved], [3, null, 111]);
  assert.equal((await stats(config, { allUnder: root })).sessions, 4);
});

test("nothing to read is not an error, and a session id is not a path", async () => {
  const config = tmpRepo("stats");
  for (const req of [{ latestIn: config }, { allUnder: config }, { session: "nope" }, { session: "../../x" }]) {
    const s = await stats(config, req);
    assert.equal(s.sessions, 0);
    assert.match(formatStats(s), /no Claude Code transcripts/);
  }
});

test("graftCommand recognizes graft where a command can start", () => {
  for (const [command, want] of [
    ["graft ask \"how\" --source", "graft ask"],
    ["cd /x && graft grep foo", "graft grep"],
    ["graft --dir g callers foo", "graft callers"],
    ["npx -y @some-scope/graft map", "graft map"],
    ["FOO=1 /opt/bin/graft skeleton a.ts", "graft skeleton"],
    ["cat graft/INDEX.md", null],
    ["echo 'x; graft ask y'", null],
    ["git log --grep graft", null],
    ["mygraft ask", null],
    ["cat > notes <<'EOF'\ngraft ask is a command\nEOF\nls", null],
    ["cat > a <<EOF\nx\nEOF\ngraft map", "graft map"],
    ["graft is a tool", null],
    ["graft --version", null],
  ] as const) assert.equal(graftCommand(command), want, command);
});

test("CLI: finds the latest session for the current folder, and writes nothing", () => {
  const home = tmpRepo("home"); const dir = tmpRepo("work");
  transcript(join(home, ".claude"), dir, "s1", [said("m1", [use("t1", "mcp__graft__graft_find_code")]), result("t1", FOOTER("100"))]);
  const files = () => readdirSync(home, { recursive: true, encoding: "utf8" }).sort().map((f) => `${f} ${statSync(join(home, f)).mtimeMs}`);
  const before = files();
  const env = { ...homeEnv(home) };
  delete env.CLAUDE_CONFIG_DIR;
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts"), "stats", ...args], { cwd: dir, encoding: "utf8", env });
  for (const args of [["--json"], ["--session", "s1", "--json"]]) {
    const r = run(...args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).session, "s1");
  }
  const none = run("--session", "missing");
  assert.equal(none.status, 0);
  assert.match(none.stdout, /no Claude Code transcripts/);
  assert.equal(run("--session", "s1", "--repo").status, 1);
  assert.deepEqual(files(), before);
  assert.deepEqual(readdirSync(dir), []);
});
