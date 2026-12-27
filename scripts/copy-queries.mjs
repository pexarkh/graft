/**
 * Copies the grammar query files (`src/graph/queries/*.scm`) into dist. They are
 * read at runtime, and `tsc` doesn't emit files that aren't TypeScript.
 */
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const from = join(root, "src", "graph", "queries");
const to = join(root, "dist", "graph", "queries");
mkdirSync(to, { recursive: true });
const files = readdirSync(from).filter((f) => f.endsWith(".scm"));
for (const f of files) copyFileSync(join(from, f), join(to, f));
console.log(`grammar queries → dist/graph/queries/ (${files.length} .scm)`);
