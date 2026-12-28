/** The instruction block written into AGENTS.md and GEMINI.md. */
import { CARDS, FRESH, GOOD_AT, IN_EXAMPLE, IN_RULE, NOT_INDEXED, TOOL_USE } from './guidance.js';

/** Each command with what it is for. Shared with the Claude Code skill. */
export function commandList(): string {
  return `- \`graft ask "<question>" --source\`: ${TOOL_USE.find_code} Prints the best matches with
  their code. Ranked, so not a complete list.
- \`graft grep "<pattern>"\`: ${TOOL_USE.find_all} If the index has no match, it
  searches the repo's other files as plain text and labels them.
- \`graft callers <symbol>\`: ${TOOL_USE.trace_calls}
  \`--direction out\` shows what it calls; \`--depth 2\` or \`--depth all\` follows the chain further.
- \`graft skeleton <file>\`: ${TOOL_USE.file_api} Signatures and line spans only.
- \`graft map\`: ${TOOL_USE.repo_map}`;
}

export function instructionBody(): string {
  return `## Graft: code search for this repo

${GOOD_AT}
${NOT_INDEXED}

${commandList()}

${IN_RULE}
On the command line that is \`--in ${IN_EXAMPLE}\`.

${FRESH} ${CARDS}
If graft answers \`not built\`, that folder needs one \`graft build\`.`;
}
