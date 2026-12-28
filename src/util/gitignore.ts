import { spawnSync } from "node:child_process";
import { relPosix } from "./paths.js";

/**
 * Would `git status` in `root` list the graph folder? Graft never edits ignore
 * files, so after a build it can only say that nothing ignores the folder yet.
 * False outside a git repo, and for a folder outside `root`.
 */
export function graphShowsInGit(root: string, contextDir: string): boolean {
  const rel = relPosix(root, contextDir);
  if (rel === "" || rel.startsWith("..")) return false;
  const r = spawnSync("git", ["check-ignore", "-q", `${rel}/`], { cwd: root, stdio: "ignore" });
  return r.status === 1;
}

export const GITIGNORE_TIP = "tip: add /graft/ to your global gitignore";
