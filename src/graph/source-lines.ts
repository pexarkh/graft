/** Quoting the source line behind an edge, for `graft callers`. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** `L12-L34` → the numbers. */
function spanRange(span: string): { start: number; end: number } | null {
  const m = /^L(\d+)(?:-L(\d+))?$/.exec(span);
  if (!m) return null;
  const start = Number(m[1]);
  return { start, end: m[2] === undefined ? start : Number(m[2]) };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The first line inside a span that mentions one of `needles`, with its number.
 *
 * The edge says A calls B, and this finds the line where it does it.
 */
export function referenceLine(
  path: string,
  span: string,
  needles: RegExp[],
  read: (path: string) => string[] | null,
): { n: number; text: string } | null {
  const range = spanRange(span);
  const lines = read(path);
  if (!range || !lines) return null;
  for (const [i, text] of lines.slice(range.start - 1, range.end).entries()) {
    if (needles.some((re) => re.test(text))) return { n: range.start + i, text };
  }
  return null;
}

/** A symbol name, matched as a whole word — `export` must not hit `exportAll`. */
export const wordRe = (name: string): RegExp => new RegExp(`\\b${escapeRe(name)}\\b`);

/** Read each file once, and never fail: a quote is a nicety, and a symbol whose
 * file moved under us must not take the whole answer down. */
export function fileReader(root: string | undefined): (path: string) => string[] | null {
  const cache = new Map<string, string[] | null>();
  return (path: string) => {
    if (root === undefined) return null;
    const hit = cache.get(path);
    if (hit !== undefined) return hit;
    let lines: string[] | null = null;
    try {
      lines = readFileSync(join(root, path), "utf8").split("\n");
    } catch {
      lines = null;
    }
    cache.set(path, lines);
    return lines;
  };
}
