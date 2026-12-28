#!/usr/bin/env node
/**
 * Report graft setup left in the given directories and in the home directory.
 *
 *   node scripts/verify-clean.mjs [dir...]
 *
 * Read-only. It prints only entries that belong to graft, never the rest of a file,
 * and exits 1 if it finds any. Graphs in graft/ are not setup and are not reported.
 *
 * It keeps its own list of places instead of using graft's code, so that it can catch
 * what `graft uninstall` misses.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const JSON_FILES = [
  ".claude/settings.json", ".claude/settings.local.json", ".claude.json", ".mcp.json", "opencode.json",
  ".cursor/mcp.json", ".cursor/hooks.json", ".gemini/settings.json", ".gemini/config/mcp_config.json",
  ".kiro/settings/mcp.json", ".agents/mcp_config.json", ".codex/hooks.json",
];
const TOML_FILES = [".codex/config.toml", ".grok/config.toml"];
const TEXT_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md"];
const IGNORE_FILES = [".gitignore", ".ignore"];
const OWN_FILES = [
  ".claude/helpers/graft-hooks.cjs", ".claude/helpers/graft-statusline.cjs", ".claude/skills/graft",
  ".agents/skills/graft", ".adal/skills/graft", ".grok/skills/graft", ".gemini/skills/graft",
  ".cursor/rules/graft.mdc", ".cursor/hooks/graft-hooks.cjs", ".codex/hooks/graft",
  ".kiro/steering/graft.md", ".windsurf/rules/graft.md",
  ".graft/update-check.json", ".graft/telemetry.json", ".graft/telemetry-queue.ndjson",
  ".graft/trail-push.json", ".graft/trail-push.log",
  "graft/.cache/wiring-stamp.json", "graft/.cache/stats.json", "graft/.cache/session", "graft/.cache/brain-rules.json",
];

const HELPER = /graft-(?:hooks|statusline)\.cjs/;
const PERMISSION = /^(?:Bash\((?:npx )?graft(?:-dev)?[ :)]|Bash\(node dist\/cli\.js|mcp__graft)/;
const FOOTER = /^graft\//;

/** Graft's entries in a parsed config, as `path: value`. `at` is the path so far. */
function* jsonEntries(value, at = []) {
  if (typeof value === "string") {
    const list = at.findLast((k) => typeof k === "string");
    const named = value === "graft" && /McpjsonServers$|McpServers$/.test(list ?? "");
    if (HELPER.test(value) || PERMISSION.test(value) || named || (list === "footerLinksRegexes" && FOOTER.test(value))) {
      yield `${show(at)}: ${value}`;
    }
  } else if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) yield* jsonEntries(v, [...at, i]);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "graft" && ["mcpServers", "mcp"].includes(at.at(-1))) yield show([...at, k]);
      else yield* jsonEntries(v, [...at, k]);
    }
  }
}

function show(path) {
  return path.map((k, i) => (typeof k === "number" ? `[${k}]` : /^[\w-]+$/.test(k) ? `${i ? "." : ""}${k}` : `[${JSON.stringify(k)}]`)).join("");
}

function read(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Lines matching `re`, with their numbers. */
const lines = (text, re) => text.split(/\r?\n/).flatMap((l, i) => (re.test(l) ? [`line ${i + 1}: ${l.trim()}`] : []));

function* findIn(dir) {
  for (const rel of OWN_FILES) if (existsSync(join(dir, rel))) yield [rel, "graft's own file"];
  for (const rel of JSON_FILES) {
    const text = read(join(dir, rel));
    if (text === null) continue;
    let root;
    try {
      root = JSON.parse(text);
    } catch {
      // Don't quote it: the rest of the line could be anything.
      if (/graft/i.test(text)) yield [rel, "can't be parsed, and mentions graft: check it by hand"];
      continue;
    }
    for (const entry of jsonEntries(root)) yield [rel, entry];
  }
  const texts = [
    [TOML_FILES, /^\s*\[mcp_servers\.graft[\].]/],
    [TEXT_FILES, /^\s*<!-- graft:(?:brain:)?start -->/],
    [IGNORE_FILES, /^\s*(?:!?\/?\.?graft\/?|\/?graft\/\.(?:cache|graph)\/?|# graft's .*)\s*$/],
  ];
  for (const [files, re] of texts) {
    for (const rel of files) for (const found of lines(read(join(dir, rel)) ?? "", re)) yield [rel, found];
  }
}

let count = 0;
for (const dir of new Set([...process.argv.slice(2).map((d) => resolve(d)), homedir()])) {
  const found = [...findIn(dir)];
  count += found.length;
  if (found.length > 0) console.log(`${dir}\n${found.map(([file, what]) => `  ${file}  ${what}`).join("\n")}`);
}
console.log(count === 0 ? "clean: no graft setup found" : `\n${count} graft entries found`);
process.exit(count === 0 ? 0 : 1);
