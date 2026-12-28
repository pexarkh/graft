/**
 * The step every query takes first, from the CLI and from the MCP server: work out
 * what to search, and bring that — and nothing else — up to date.
 */
import { resolve } from "node:path";
import { ensureFreshChildren, ensureFreshGraph, refreshNote } from "./refresh.js";
import { readWorkspace } from "./workspace.js";
import { resolveScope, type ScopeRequest, type WorkspaceScope } from "./workspace-scope.js";

export interface PreparedQuery {
  /** Null when `root` is a single repo. */
  scope: WorkspaceScope | null;
  /** What the refresh did, when there is something to say. */
  note: string | null;
}

export interface QueryRequest extends Omit<ScopeRequest, "only"> {
  /** The `--dir` override. */
  contextDir?: string;
  /** False answers from the graph as it is on disk. */
  refresh?: boolean;
}

/** Throws when `in` names no repo or folder of the workspace. */
export async function prepareQuery(dir: string, req: QueryRequest): Promise<PreparedQuery> {
  const root = resolve(dir);
  const ws = readWorkspace(root, req.contextDir);
  const scope = ws ? resolveScope(root, { ...req, only: ws.only }) : null;
  const disabled = req.refresh === false;
  const r = scope
    ? await ensureFreshChildren(root, scope.chosen, { disabled })
    : await ensureFreshGraph(root, { contextDir: req.contextDir, disabled });
  return { scope, note: refreshNote(r) };
}
