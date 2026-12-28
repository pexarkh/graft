/**
 * The `instructions` string in graft's MCP `initialize` response.
 *
 * When a host has more tools than its schema budget allows, it shows the model tool
 * *names* only and withholds the schemas until a `ToolSearch`-style lookup fetches
 * them. `instructions` is delivered separately and arrives whole even then, so it
 * carries what the descriptions can't: load all the tools in one lookup, what graft
 * is for, and what it is not for.
 *
 * Keep it under about 1,000 characters. Similar servers use 660–984, and nothing
 * shows that a longer one survives untruncated.
 */
import { FRESH, GOOD_AT, IN_RULE, NOT_INDEXED } from '../hosts/guidance.js';

/** Tool names in the order an agent is likely to need them. */
const TOOL_ORDER = [
  'graft_find_code',
  'graft_find_all',
  'graft_trace_calls',
  'graft_file_api',
  'graft_repo_map',
] as const;

/** The `select:` argument that loads every graft tool in one lookup. */
export function toolSearchQuery(prefix = 'mcp__graft__'): string {
  return `select:${TOOL_ORDER.map((t) => `${prefix}${t}`).join(',')}`;
}

export function mcpInstructions(): string {
  return [
    `${GOOD_AT} ${NOT_INDEXED}`,
    `If these tools are deferred (names shown, schemas withheld), load them all in ONE lookup: ToolSearch "${toolSearchQuery()}".`,
    IN_RULE,
    FRESH,
  ].join('\n\n');
}
