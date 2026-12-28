/**
 * `graft stats`: how agents used graft, read from Claude Code's own transcripts.
 *
 * Each session is `<config>/projects/<project>/<session>.jsonl`, with subagents in
 * `<project>/<session>/subagents/*.jsonl`, one JSON record per line. The project
 * name is the start folder with everything but letters and digits replaced by `-`,
 * so different folders can share one: it only finds candidates, and the `cwd` in the
 * records decides. Nothing is written, and nothing is recorded while an agent runs.
 */
import { createReadStream, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { dollarsSaved, formatDollars, turnInputCostMicros, turnInputTokens } from "../context/price.js";
import { sumSavingsFooters } from "../context/savings.js";

export interface UsageStats {
  /** Sessions counted. */
  sessions: number;
  /** The session's id, when one session was asked for. */
  session: string | null;
  graftCalls: { total: number; byTool: Record<string, number> };
  /** The ways of searching that graft is an alternative to. */
  otherSearches: { grep: number; glob: number; bash: number };
  fileReads: number;
  tokensSaved: number;
  /** Null when nothing was saved, or a model involved has no known price. */
  valueUsd: number | null;
}

export type StatsRequest = { session: string } | { latestIn: string } | { allUnder: string };

function emptyStats(): UsageStats {
  return {
    sessions: 0,
    session: null,
    graftCalls: { total: 0, byTool: {} },
    otherSearches: { grep: 0, glob: 0, bash: 0 },
    fileReads: 0,
    tokensSaved: 0,
    valueUsd: null,
  };
}

const COMMANDS = "ask|grep|callers|skeleton|map|check|stats|status|build|init|uninstall|mcp|version";
/** `graft …` where a command can start, by any path or through npx. */
const GRAFT_COMMAND = new RegExp(`(?:^|[|&;(\\n])\\s*(?:\\w+=\\S*\\s+)*(?:npx\\s+(?:-y\\s+)?(?:@[\\w-]+/)?)?(?:[\\w./~-]*/)?graft(?:-dev)?(?=\\s|$)([^|&;\\n]*)`, "g");
const GRAFT_SUBCOMMAND = new RegExp(`^(?:\\s+--?[\\w-]+(?:[= ]\\S+)?)*\\s+(${COMMANDS})(?=\\s|$)`);
const SEARCH_COMMAND = /^\s*(?:cd\s+[^&;|\n]+(?:&&|;|\n)\s*)?(?:grep|rg|find|fd)\s/;

/** The graft command a shell line runs, e.g. `graft ask`, or null. */
export function graftCommand(command: string): string | null {
  // Heredocs and quoted text can hold anything, including a line starting with graft.
  const bare = command
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g, "")
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  for (const m of bare.matchAll(GRAFT_COMMAND)) {
    const sub = GRAFT_SUBCOMMAND.exec(m[1]);
    if (sub) return `graft ${sub[1]}`;
  }
  return null;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part?.type === "text" ? String(part.text ?? "") : "")).join("\n");
}

async function* records(file: string): AsyncGenerator<any> {
  const input = createReadStream(file, "utf8");
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      try {
        yield JSON.parse(line);
      } catch {
        // A line still being written, or not ours to understand.
      }
    }
  } catch {
    // The file went away or can't be read: count what there was.
  } finally {
    input.destroy();
  }
}

/** Count one session, main transcript and subagents together. */
async function countSession(file: string): Promise<UsageStats> {
  const stats = emptyStats();
  stats.sessions = 1;
  stats.session = basename(file, ".jsonl");
  // One response is written as several lines, each repeating its id and usage, and a
  // resumed session can repeat whole records.
  const seenMessages = new Set<string>();
  const seenTools = new Set<string>();
  const graftCalls = new Set<string>();
  let costMicros = 0;
  let tokensBilled = 0;
  let priced = true;

  const countTool = (id: string, name: string, input: any): void => {
    if (seenTools.has(id)) return;
    seenTools.add(id);
    const shell = name === "Bash" ? String(input?.command ?? "") : "";
    const graft = name.startsWith("mcp__graft__") ? name.slice("mcp__graft__".length) : shell && graftCommand(shell);
    if (graft) {
      graftCalls.add(id);
      stats.graftCalls.total++;
      stats.graftCalls.byTool[graft] = (stats.graftCalls.byTool[graft] ?? 0) + 1;
    } else if (name === "Grep") stats.otherSearches.grep++;
    else if (name === "Glob") stats.otherSearches.glob++;
    else if (name === "Read") stats.fileReads++;
    else if (SEARCH_COMMAND.test(shell)) stats.otherSearches.bash++;
  };

  for (const path of [file, ...subagents(file)]) {
    for await (const r of records(path)) {
      const message = r?.message;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      if (r?.type === "assistant") {
        for (const b of blocks) if (b?.type === "tool_use") countTool(String(b.id), String(b.name), b.input);
        if (!message?.usage || typeof message.id !== "string" || seenMessages.has(message.id)) continue;
        seenMessages.add(message.id);
        const usage = {
          model: String(message.model ?? ""),
          input: Number(message.usage.input_tokens) || 0,
          cacheCreate: Number(message.usage.cache_creation_input_tokens) || 0,
          cacheRead: Number(message.usage.cache_read_input_tokens) || 0,
        };
        const tokens = turnInputTokens(usage);
        if (tokens === 0) continue;
        const cost = turnInputCostMicros(usage);
        if (cost === null) priced = false;
        else {
          costMicros += cost;
          tokensBilled += tokens;
        }
      } else if (r?.type === "user") {
        for (const b of blocks) {
          // Only what a graft call returned: the same text can sit in a file being read.
          // Deleting the id counts a repeated result once.
          if (b?.type === "tool_result" && graftCalls.delete(String(b.tool_use_id))) {
            stats.tokensSaved += sumSavingsFooters(textOf(b.content));
          }
        }
      }
    }
  }
  if (priced) stats.valueUsd = dollarsSaved(stats.tokensSaved, costMicros, tokensBilled);
  return stats;
}

function subagents(file: string): string[] {
  const dir = join(file.slice(0, -".jsonl".length), "subagents");
  return jsonlFiles(dir);
}

function jsonlFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().map((f) => join(dir, f));
  } catch {
    return [];
  }
}

function real(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

/** The folder a session was started in: the first `cwd` it recorded. */
async function startFolder(file: string): Promise<string | null> {
  for await (const r of records(file)) if (typeof r?.cwd === "string") return r.cwd;
  return null;
}

function projectsDir(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
}

function projects(): string[] {
  try { return readdirSync(projectsDir()); } catch { return []; }
}

const projectName = (dir: string): string => dir.replace(/[^a-zA-Z0-9]/g, "-");

async function transcripts(req: StatsRequest): Promise<string[]> {
  if ("session" in req) {
    if (basename(req.session) !== req.session) return [];
    return projects().map((p) => join(projectsDir(), p, `${req.session}.jsonl`)).filter((f) => existsSync(f)).slice(0, 1);
  }
  const all = "allUnder" in req;
  const dir = all ? req.allUnder : req.latestIn;
  const names = [...new Set([resolve(dir), real(dir)].map(projectName))];
  const files = projects()
    .filter((p) => names.some((n) => p === n || (all && p.startsWith(`${n}-`))))
    .flatMap((p) => jsonlFiles(join(projectsDir(), p)))
    .map((file) => ({ file, at: statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.at - a.at);
  const out: string[] = [];
  for (const { file } of files) {
    const start = await startFolder(file);
    if (start === null) continue;
    const rel = relative(real(dir), real(start));
    if (rel === "") out.push(file);
    else if (all && !rel.startsWith("..") && !isAbsolute(rel)) out.push(file);
    if (!all && out.length > 0) break;
  }
  return out;
}

export async function collectStats(req: StatsRequest): Promise<UsageStats> {
  const files = await transcripts(req);
  if (files.length === 0) return emptyStats();
  const each: UsageStats[] = [];
  for (const f of files) each.push(await countSession(f));
  if (!("allUnder" in req)) return each[0];
  const sum = emptyStats();
  sum.sessions = each.length;
  for (const s of each) {
    sum.graftCalls.total += s.graftCalls.total;
    for (const [tool, n] of Object.entries(s.graftCalls.byTool)) sum.graftCalls.byTool[tool] = (sum.graftCalls.byTool[tool] ?? 0) + n;
    sum.otherSearches.grep += s.otherSearches.grep;
    sum.otherSearches.glob += s.otherSearches.glob;
    sum.otherSearches.bash += s.otherSearches.bash;
    sum.fileReads += s.fileReads;
    sum.tokensSaved += s.tokensSaved;
  }
  // A total that quietly left out the unpriced sessions would look like the whole value.
  const saving = each.filter((s) => s.tokensSaved > 0);
  if (saving.length > 0 && saving.every((s) => s.valueUsd !== null)) {
    sum.valueUsd = saving.reduce((usd, s) => usd + s.valueUsd!, 0);
  }
  return sum;
}

export function formatStats(s: UsageStats): string {
  if (s.sessions === 0) return "no Claude Code transcripts found for this";
  const n = (x: number): string => x.toLocaleString("en-US");
  const byTool = Object.entries(s.graftCalls.byTool).sort((a, b) => b[1] - a[1]).map(([tool, count]) => `${tool} ${n(count)}`);
  const { grep, glob, bash } = s.otherSearches;
  const lines = [
    s.session ? `session ${s.session}` : `${n(s.sessions)} session${s.sessions === 1 ? "" : "s"}`,
    `  graft calls:     ${n(s.graftCalls.total)}${byTool.length ? `  (${byTool.join(", ")})` : ""}`,
    `  other searches:  ${n(grep + glob + bash)}  (Grep ${n(grep)}, Glob ${n(glob)}, shell ${n(bash)})`,
    `  file reads:      ${n(s.fileReads)}`,
    `  tokens saved:    ~${n(s.tokensSaved)}${s.valueUsd === null ? "" : `, worth about ${formatDollars(s.valueUsd)}`}`,
  ];
  if (s.tokensSaved > 0) {
    lines.push("  Savings are an estimate: they assume the agent would otherwise have read every matching file in full.");
  }
  return lines.join("\n");
}
