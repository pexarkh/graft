/**
 * What graft tells coding agents about itself. The skill, the AGENTS.md block, the
 * MCP instructions and the tool descriptions are all built from these sentences, so
 * they can't disagree.
 */

export const GOOD_AT = "Graft is good at finding code by meaning, finding who calls a symbol, and showing what a file defines.";

export const NOT_INDEXED = "It indexes code only, not shell scripts, YAML, config or docs. Use plain `grep` for those.";

export const IN_EXAMPLE = "service_worktrees/my-branch";

export const IN_RULE =
  `In a workspace of several repos, pass \`in\` with the folder of the repo or worktree you are working on, for example in: "${IN_EXAMPLE}". ` +
  "Graft knows folders, not branches.";

export const FRESH = "Results include uncommitted edits, with no rebuild needed.";

export const CARDS = "The markdown cards under `graft/` are only as new as the last `graft build`.";

/** What each tool is for, keyed by its MCP name without `graft_`. */
export const TOOL_USE = {
  find_code: 'Find code by meaning: "how does X work", "where is Y".',
  find_all: "Find every occurrence of a pattern in the code.",
  trace_calls: "Find who calls a symbol, or what it calls. Run it before renaming or changing one.",
  file_api: "See what a file defines.",
  repo_map: "Get an overview of an unfamiliar repo.",
} as const;
