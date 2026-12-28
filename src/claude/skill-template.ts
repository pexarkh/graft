/** The graft skill, written by `graft init` as SKILL.md for Claude Code and Antigravity. */
import { CARDS, FRESH, GOOD_AT, IN_EXAMPLE, IN_RULE, NOT_INDEXED } from '../hosts/guidance.js';
import { commandList } from '../hosts/instructions.js';

export function skillTemplate(): string {
  return `---
name: graft
description: Search this repo's code by meaning, find who calls a symbol, or see what
  a file defines. Use it to understand code or to check what a change affects. Not for
  shell scripts, YAML, config or docs, which it does not index.
---

# graft

${GOOD_AT}
${NOT_INDEXED}

## Commands

${commandList()}

With the MCP server connected, the same searches are the tools \`graft_find_code\` (ask),
\`graft_find_all\` (grep), \`graft_trace_calls\` (callers), \`graft_file_api\` (skeleton) and
\`graft_repo_map\` (map).

## Choosing

- You can name the symbol or the text: \`graft grep\`. You can only describe it: \`graft ask\`.
- You need every occurrence: \`graft grep\`. \`graft ask\` returns only the best matches.
- You are about to rename, delete or change the signature of something: \`graft callers\` first,
  with \`--depth all\` for a change that spans files.
- An answer is weak: try a different command rather than the same question reworded.
- A result says "+N more lines": open the file at that range.
- Output is already capped, so don't pipe it through \`head\` or \`tail\`.

## Workspaces and worktrees

${IN_RULE}
On the command line that is \`--in ${IN_EXAMPLE}\`. Without it, a search covers
the main checkouts only and says how many worktrees it skipped. Results start with the
repo's folder, for example \`[my-repo/]\`.

If graft answers \`not built\`, nobody has run \`graft build\` in that folder yet. A new
worktree needs it once.

## How current the answers are

${FRESH} ${CARDS}
`;
}
