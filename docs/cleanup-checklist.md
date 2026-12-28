# Moving a machine from graft 0.21 to 1.0

Version 0.21 set itself up in many places: every repo, the workspace folder and your home directory. Version 1.0 installs nothing by itself, but it can't remove the old setup until you ask. This is the order that works.

Replace `<workspace>`, `<repo>` and `<checkout>` with your own folders.

## 1. Prepare

- [ ] Close all agent sessions. Running ones still use the old hooks and the old MCP server.
- [ ] Check that the new version is installed: `graft --version` prints `1.0.0` or later.
- [ ] Save copies of `~/.claude/settings.json` and `~/.claude.json`.

## 2. Remove the old setup

`graft uninstall` shows what it would do. Add `-y` to do it. `--keep-cache` keeps the graph, so you don't have to rebuild it.

- [ ] **Home directory.** It was once set up like a repo, so clean it as one:

  ```bash
  graft uninstall ~
  graft uninstall ~ -y
  ```

- [ ] **Workspace folder:**

  ```bash
  graft uninstall <workspace> --keep-cache
  graft uninstall <workspace> -y --keep-cache
  ```

- [ ] **Each repo and worktree.** Use `--no-global`, since the home directory is already done:

  ```bash
  graft uninstall <repo> --no-global --keep-cache
  graft uninstall <repo> -y --no-global --keep-cache
  ```

  To see the plan for every checkout in the workspace first:

  ```bash
  find <workspace> -name .git -prune -print | while read -r git; do
    echo "== $(dirname "$git")"
    graft uninstall "$(dirname "$git")" --no-global --keep-cache
  done
  ```

  Files that were committed, such as `.mcp.json` or `.gitignore`, now show up as changes. Commit them.

## 3. Check

- [ ] Look for leftovers. This only reads, and exits 1 if it finds any:

  ```bash
  node <checkout>/scripts/verify-clean.mjs <workspace> <repo> <repo>
  ```

- [ ] Look through `~/.claude/settings.json` and `~/.claude.json` yourself. Permissions you granted while working, such as `mcp__graft__graft_find_code`, are yours, so `uninstall` leaves them. Remove them by hand if you like.
- [ ] If a status line of your own called graft's helper script, point it at `graft status --json` or `graft stats --session <id> --json`.

## 4. Set up what you want

- [ ] Add these lines to your global gitignore. `git config --global core.excludesFile` shows where it is; the default is `~/.config/git/ignore`.

  ```text
  /graft/
  /.graft/
  ```

- [ ] Rebuild the workspace, which also refreshes the marker file: `graft build <workspace>`
- [ ] Where you want an agent to use graft: `graft init <dir> --agents claude`
- [ ] Start new sessions.

## 5. The npm link

The global `graft` command may still be linked under the original package name. To link it under the new one:

```bash
npm uninstall -g @nanonets/graft     # removes the link, not the checkout
cd <checkout> && npm link
```
