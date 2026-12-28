/** Graft's entries in Claude Code's `.claude/settings.json`. */
type Json = Record<string, any>;

/**
 * The commands that only read, plus graft's MCP tools. `init`, `build` and
 * `uninstall` write files, so they stay out and Claude asks first.
 */
const READ_ONLY_COMMANDS = ['ask', 'grep', 'callers', 'skeleton', 'map', 'check', 'stats', 'status'];
export const ALLOW_ENTRIES = [...READ_ONLY_COMMANDS.map((c) => `Bash(graft ${c}:*)`), 'mcp__graft__*'];

/**
 * Is this allowlist entry one graft wrote, now or in an older version?
 *
 * Exact forms only, NOT any rule mentioning "graft": a user who allows their own
 * `Bash(graft-mytool:*)` or `Bash(graft build:*)` keeps it.
 */
export function isGraftAllowEntry(entry: unknown): boolean {
  const s = String(entry);
  return ALLOW_ENTRIES.includes(s) || /^Bash\((?:graft|npx graft|graft-dev|node dist\/cli\.js)(?::|\))/.test(s);
}

/** Is this footer regex one an older version wrote? It points at graft's cards. */
export function isGraftFooterRegex(re: unknown): boolean {
  return String(re).includes('graft/');
}

/**
 * Replace graft's entries in the permission allowlist, and change nothing else.
 * Null when `permissions` has a shape graft doesn't understand, so the caller
 * leaves the file alone rather than dropping what is there.
 */
export function mergeGraftSettings(existing: Json): Json | null {
  const permissions = existing.permissions ?? {};
  if (typeof permissions !== 'object' || Array.isArray(permissions)) return null;
  const prior = permissions.allow ?? [];
  if (!Array.isArray(prior)) return null;
  const allow = [...prior.filter((e: unknown) => !isGraftAllowEntry(e)), ...ALLOW_ENTRIES];
  return { ...existing, permissions: { ...permissions, allow } };
}
