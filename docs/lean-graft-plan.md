# Plan: a lean, non-intrusive graft

Status: ready to implement. Nothing here has been implemented yet.
Line numbers refer to commit `10eba46d`. They will drift as you work, so find code by symbol name first.

## 1. Goal

Graft builds a graph of a code repository so that coding agents can search it. This fork keeps the search and removes everything graft does without being asked.

One rule decides every unclear case:

> Graft writes only when someone runs `graft init`, `graft build` or `graft uninstall`, and only in the directory that command names. One exception: a query may refresh a graph that already exists.

### Why

Measured over about three months of real Claude Code sessions in the maintainer's main workspace (about 60 git checkouts under one folder, half of them linked worktrees):

- About 65 graft calls, against 767 `grep`/`find` searches. About 15 of 93 main sessions used graft at all.
- Only these were used: `graft_find_code`, `graft_find_all`, `graft_trace_calls`, `graft_file_api`, `graft_repo_map`, and `ask`, `skeleton`, `grep`, `map` and `build` from the shell. Never `trail`, `blast`, `viz` or `--deep`.
- A call typically took 9 seconds; one in ten took almost 2 minutes. This may include waiting for permission, but every call also checks every repo in the workspace for changes, even when the search is limited to one repo.
- About a quarter of the calls failed or returned nothing.
- The hooks almost never delivered anything useful, and each session-start hook run took about 1.4 seconds.

## 2. Decisions

### Made by the maintainer

| # | Decision |
|---|---|
| D1 | This is a permanent fork. Ignore upstream. Do not merge or rebase from it. |
| D2 | No global setup for any agent. `init` never writes outside the target directory. |
| D3 | `init` never builds a graph. `init` and `build` are completely separate. |
| D4 | Nothing restores or refreshes graft's setup implicitly. |
| D5 | Graft never creates or edits `.gitignore` or `.ignore`. |
| D6 | Remove **all** hooks and the status line for every agent. |
| D7 | Agents must be named explicitly. Supported: `claude`, `codex`, `gemini`, `antigravity`. `graft init` with no agent lists them and exits without writing. |
| D8 | Remove the old flags outright. No hidden no-op versions. |
| D9 | A query may refresh an existing graph. It must never create one. |
| D10 | Workspaces: scan for repos at query time. Keep a tiny marker file with no repo list. |
| D11 | A workspace search with no `in` covers main checkouts only and names the worktrees it skipped. A search with `in` checks and loads only that repo. One graph per checkout; no cross-branch graph. |
| D12 | Statistics are computed on demand from Claude Code transcripts, by `graft stats`. |
| D13 | Graft never asks the agent to report savings. Results keep their one-line savings figure, because `graft stats` reads it. |
| D14 | Add `graft status --json` and `graft stats --session <id> --json` so the maintainer's own status line script can call them. |
| D15 | Remove `trail`, `blast` and `viz`. **Keep `build --deep`.** |
| D16 | Keep the markdown cards. The maintainer greps them. |
| D17 | `graft grep` searches files outside the index when the index has no match, and labels those results. |
| D18 | Rewrite the agent instructions to say what graft is good and bad at. |
| D19 | Remove the background version check. Cut all ties to the original npm package. A public name is chosen later. |

### Derived while planning

These follow from the rule above but were not discussed one by one. Implement them, and list them in your final report so the maintainer can object.

| # | Decision | Reason |
|---|---|---|
| E1 | Remove `src/telemetry` completely. | It sends usage data to the original vendor. A build from source has no key, so it already sends nothing. It is unrelated to the savings statistics in D12. |
| E2 | Remove `src/app`, `Dockerfile`, `deploy/`, `docs/github-app.md` and the blast GitHub workflows. | This is the vendor's GitHub App. It imports `blast`, `viz` and `brain` and cannot work without them. |
| E3 | `init` on a workspace wires only the workspace folder, not each repo inside it. | Today one command writes files into every repo. That is the intrusiveness being removed. |
| E4 | `init` only adds. It never removes the files of agents you did not name. | Removal belongs in `uninstall`. |
| E5 | The Claude permission allowlist covers read-only graft commands and graft's MCP tools, not `build`, `init` or `uninstall`. | Those three write files, so Claude should ask first. |
| E6 | A command run inside an unbuilt repo of a workspace says "not built" instead of answering from other repos. | Otherwise results silently come from a different checkout. |

## 3. Rules for the implementer

1. **Never run the test suite or `graft init` with the real `HOME` until Phase 1 is done.** Several existing tests call `runInit` or the CLI without a fake home (for example `test/claude-init.test.ts:67`). Today that adds graft's entries to the real `~/.claude/settings.json` and `~/.claude.json`, and tests that wire a different agent can remove them again. Use the command in section 4.
2. **Do not run `npm run build` until Phase 9.** The maintainer's global `graft` command is a link to this checkout's `dist/`, so a build changes the tool in every running session. Check your work with `npx tsc --noEmit` and with tests, which run from source.
3. **Do not change `version` in `package.json` before Phase 9.** The currently installed hooks compare it with a stamp and rewrite setup files when it differs.
4. **Do not touch the maintainer's setup:** `~/.claude`, `~/.claude.json`, `~/.codex`, `~/.gemini`, this repo's own `.claude/`, `.mcp.json`, `.gitignore` and `.ignore`, or any other repo. The maintainer does that cleanup (section 6).
5. **No local machine paths, personal data or private repo names in committed files.**
6. Work on a new branch. Make one commit per phase, with tests passing. Do not push.
7. Prefer deleting code to adding it. Add no new dependencies.
8. When a test covers removed behavior, delete it. When it covers kept behavior through a removed API, rewrite it. Never weaken an assertion just to make a test pass. List deleted test files in the commit message.
9. If something here contradicts the code, stop and report it rather than guessing.

## 4. Baseline and test command

Run the suite with a throwaway home:

```bash
T=$(mktemp -d)
printf '[user]\n name = t\n email = t@example.invalid\n[init]\n defaultBranch = main\n' > "$T/.gitconfig"
HOME="$T" DO_NOT_TRACK=1 npm test
```

Baseline at `10eba46d` on macOS with Node 22: 1,372 tests, 1,371 pass, 1 skipped, 0 fail, in about 95 seconds.

To run one file: `HOME="$T" node --import tsx --test test/<name>.test.ts`.

## 5. How graft works today

Source is TypeScript in `src/`, compiled to `dist/`. The CLI is `src/cli.ts`.

| File | Purpose |
|---|---|
| `graft/.graph/wiring.json` | The graph: a node per file, function, class; edges for who calls whom |
| `graft/.cache/ask-index.json` | Word index for `ask` |
| `graft/.cache/fingerprint.*.json` | Size, time and hash per source file, for the freshness check |
| `graft/<path>.md`, `graft/INDEX.md` | **Cards**: a readable listing per source file. Output only; no search reads them |
| `graft/<slug>.md` at the top level | **Concept notes**, written only by `build --deep`. `ask` **does** read these (`loadCorpus`, `src/ask/ask.ts:162`) |
| `graft/workspace.json` | In a workspace folder only: the list of repos |

- `ask` reads the graph, the word index and concept notes. `callers` reads the graph. `grep` takes the file list from the graph, then reads the actual source files.
- Before a query, `ensureFreshGraph` (`src/graph/refresh.ts:150`) lists files with `git ls-files`, compares size and modified time with the fingerprint, hashes only suspects, and rebuilds if something changed. It does not rewrite the cards; only `graft build` does.
- A **workspace** is a folder with no `.git` of its own and at least two git repos below it, at any depth. A **linked worktree** has a `.git` *file*; a **main checkout** has a `.git` *directory*.
- Only code in supported languages is indexed. Shell scripts, YAML, docs and config are not. In one Kubernetes repo, 5 of 2,642 files are indexed.

## 6. Work the maintainer does, not you

After Phase 9 the maintainer removes the old setup from their machine and repos. Your part is to make `graft uninstall` good enough for that (Phase 3) and to write the checklist (Phase 9).

---

## Phase 1: stop all automatic behavior

**Remove hooks and the status line**

- Delete `src/claude/hooks.ts`, `sync-run.ts`, `statusline.ts`, `format.ts`, `shim-template.ts`, `tally.ts`, and `src/hosts/codex-hooks.ts`, `cursor-hooks.ts`. Before deleting `format.ts` and `tally.ts`, check for helpers that kept code uses. `lastTurnBilling` in `tally.ts` shows how to price a turn and is useful in Phase 7.
- `src/claude/settings-merge.ts`: delete `graftBlocks`, `mergeGraftHooks`, `applyStatusline` and the footer regex. Keep only the permission allowlist (Phase 3). Keep the functions that *recognize* graft's old entries, because `uninstall` needs them: `isGraftAllowEntry`, `isGraftFooterRegex`, and `isGraftEntry` in `src/hosts/config-write.ts`.

**Remove global writes**

- `src/hosts/claude-global.ts`: delete `installClaudeGlobal` and `upsertGlobalHooks`. Keep `claudeGlobalTargets` for `uninstall`.
- `src/claude/init.ts:105`: remove the call.
- `src/hosts/init.ts:81-96`: remove the Codex hook and Antigravity skill installs.
- `src/hosts/mcp-config.ts:222`: `registerMcpConfigs` must never write a target whose scope is `global`.
- Keep the **path lists** for old global files, because `uninstall` uses them: `hookTargets` (move it out of `codex-hooks.ts`) and `antigravitySkillTargets`.

**Remove implicit setup and background work**

- Delete `src/upkeep.ts` and `src/upkeep-run.ts`: `reconcileWiring`, the wiring stamp, the npm version check and the Trail refresh.
- `src/mcp/server.ts:78-87`: remove `runUpkeep` and the telemetry flush. The server must write nothing at startup.
- `src/cli.ts:256-268`: remove the `preAction` hook, and the matching telemetry `postAction` hook.
- Remove the hidden commands `_update-check`, `_brain-refresh` and `_telemetry-flush`, and the `telemetry` and `upgrade` commands. `graft version` prints the local version only and uses no network.
- Delete `scripts/postinstall.mjs`, `scripts/stamp-telemetry-key.mjs` and their `package.json` entries.

**Remove the savings nudge**

- `src/context/savings.ts`: delete `savingsTurnNudge`, `setInputRate` and the rate variable. Also remove its use at `src/ask/ask.ts:1567` and `sessionInputRate` callers.
- Keep the exact text `[graft] tokens saved ≈ N` at the start of results, and keep `sumSavingsFooters`.

**Done when:** no code path outside `init`, `build`, `uninstall` and the query refresh writes a file or starts a background process. Add a test: with a fake home, run a query and start and stop `graft mcp`, then assert the fake home is empty.

## Phase 2: remove unused features

- Delete `src/brain`, `src/app`, `src/blast`, `src/viz`, `src/telemetry`, `viewer/`, `src/legacy-args.ts`, `Dockerfile`, `deploy/`, `docs/github-app.md`, `TELEMETRY.md`, `.github/actions/graft-blast` and `.github/workflows/blast*.yml`.
- Remove the `trail` (with its subcommands), `claude-md`, `blast` and `viz` commands from `src/cli.ts`.

Kept code that depends on these:

| Kept file | Depends on | What to do |
|---|---|---|
| `src/graph/traverse-cli.ts:15` | `fileReader`, `referenceLine`, `wordRe` from `blast/evidence.ts` | Move them, and any type they need, to `src/graph/source-lines.ts` |
| `src/ask/ask.ts:51-52, 1396-1410` | Trail rules | Delete `attachBrainRules` and the field it fills |
| `src/claude/state.ts`, `session-metrics.ts` | A telemetry type | Goes away in Phase 7. Until then, inline the type |
| `scripts/build-viewer.mjs` | Builds the viewer **and** copies `src/graph/queries/*.scm` to `dist` | Replace it with `scripts/copy-queries.mjs` that only copies the `.scm` files. They are needed at runtime |

- **Make the build clean `dist/` first.** `tsc` never deletes old output, so without this, deleted files such as `dist/claude/hooks.js` stay there and hooks already installed in repos keep running. New `build` script: delete `dist`, run `tsc`, copy the queries.
- `prepare` becomes `npm run build`. Remove the `d3-force`, `@types/d3-force` and `esbuild` dev dependencies with `npm uninstall`, after checking nothing else imports them.
- Delete the matching tests (`app-*`, `blast*`, `brain-*`, `viz-*`, `telemetry-*`, `trail-*`, `claude-md-pull`, `legacy-args`). Some kept tests, such as `graph-scopes`, contain `src/app` only as sample text. Leave those.
- Keep everything behind `build --deep`: `src/ai`, `src/context`, `src/graph/enrich.ts`.

**Done when:** `npx tsc --noEmit` and the tests pass, and nothing in `src` mentions the deleted folders.

## Phase 3: explicit `init` and thorough `uninstall`

### `graft init [dir] --agents <ids...> [--dry-run] [--no-mcp]`

```text
if no --agents given:
    print the four agent ids and an example command; exit 1; write nothing
if an id is unknown:
    print an error naming the valid ids; exit 1; write nothing
if MCP is wanted and `graft` is not on PATH:
    print an error saying so; exit 1; write nothing
targets = files for the named agents, all inside dir
if --dry-run: print targets; exit 0
for each target: merge or write it; print one line saying what happened
if dir is a workspace: write the marker (Phase 5)
if no graph exists: print "next: run graft build"
```

Files per agent:

| Agent | Instructions | MCP server entry `graft` | Other |
|---|---|---|---|
| `claude` | `.claude/skills/graft/SKILL.md` | `.mcp.json` | allowlist in `.claude/settings.json` |
| `codex` | fenced block in `AGENTS.md` | `.codex/config.toml`, table `[mcp_servers.graft]` | |
| `gemini` | fenced block in `GEMINI.md` | `.gemini/settings.json` | |
| `antigravity` | fenced block in `AGENTS.md` | `.agents/mcp_config.json` | `.agents/skills/graft/SKILL.md` |

- **Check two of these against current docs before coding.** Codex loads a project `.codex/config.toml` only in trusted projects; confirm that `mcp_servers` works there and mention the trust requirement in `init`'s output. Antigravity documents `<workspace>/.agents/mcp_config.json` and `.agents/skills/`. If Codex does not support this, write only `AGENTS.md` for it and say so.
- **The MCP entry is always `graft mcp`.** Remove the `npx -y @nanonets/graft` fallback (`NPX_LAUNCH`, `src/hosts/mcp-config.ts:46`) and `GRAFT_MCP_NPX`: it would download the original package.
- **Allowlist (E5):** `Bash(graft <cmd>:*)` for `ask`, `grep`, `callers`, `skeleton`, `map`, `check`, `stats` and `status`, plus `mcp__graft__*`. Replace graft's older entries, including the broad `Bash(graft:*)`; keep all others.
- **Never overwrite a config file that does not parse.** Today `runInit` treats an unparseable `.claude/settings.json` as empty and replaces it (`src/claude/init.ts:76`). Use `readJsonObject`, leave the file alone, and report it.
- Writes must go *through* symlinks, never replace them.
- Remove: the picker (`src/cli-picker.ts`), agent detection, `buildGraphIfMissing`, `src/claude/build-progress.ts`, `src/cli-epilogue.ts`, the call to `runRetract` from `init`, the workspace fan-out (`src/cli.ts:1097-1107`), and the flags `--no-build`, `--no-global`, `--no-agents`, `--all-agents`, `--list-agents`, `--no-hooks`, `--no-statusline`, `--yes`, `--trail` and `--verbose`.
- Reduce `src/hosts/registry.ts` to the four agents. `runInit` and `runHostsInit` should become one code path.

### `graft uninstall [dir] [-y] [--no-global] [--keep-cache]`

This must also remove what **older** versions wrote, or the maintainer cannot clean up.

- Build its target list from a fixed table of every historical file, not from the reduced registry:
  - the files of removed agents (`adal`, `cursor`, `grok`, `hermes`, `copilot`, `kiro`, `windsurf`), `opencode.json`, and the Cursor hook files
  - the old hook scripts, the Claude `settings.json` fragments, and the global files for Claude, Codex and Antigravity
- It should also remove `~/.claude/helpers/graft-statusline.cjs` and `~/.claude/skills/graft/`. The current version leaves both behind.
- **Always** remove graft's lines from `.gitignore` and `.ignore`, even with `--keep-cache`. Delete either file if nothing else is left in it.
- With `--keep-cache`, keep `graft/` but delete `graft/.cache/wiring-stamp.json`, `stats.json` and `session/`.
- In hook blocks, remove graft's commands individually. Today the whole block is dropped, which also deletes a user's command in the same block (`stripClaudeSettings`, `src/hosts/retract.ts:222`).
- Without `-y` it stays a dry run.

**Tests:** no agent writes nothing; each agent writes exactly its files and nothing in the fake home; running `init` twice changes nothing; naming one agent leaves another's files alone; unparseable and symlinked settings survive; `uninstall` cleans a fixture holding every historical file, including a mixed hook block.

## Phase 4: no ignore files, no implicit graphs

- Delete `ensureGitignored` and `ensureSearchable` (`src/context/node-file.ts:129, 174`), `ensureBuildConfigIgnored` (`src/util/state.ts:129`), all their callers, the flags `--no-gitignore` and `--no-ignore`, and `GRAFT_NO_GITIGNORE` and `GRAFT_NO_IGNORE`.
- After a build, if `git check-ignore -q graft/` says the folder is not ignored, print one line: `tip: add /graft/ to your global gitignore`. Change nothing.
- Remove seeding from the **query** path (`seedUnderLock`, `src/graph/refresh.ts:124, 156-173`). A query in a repo with no graph must create nothing, not even an empty folder. Keep seeding inside an explicit `graft build` (`src/graph/build.ts:183`): it makes building a new worktree much faster.
- Remove the parent-checkout case from `advertised()` in `src/mcp/server.ts:59`. It relied on query-time seeding.
- Keep writing cards and `INDEX.md` in `graft build` (D16). Update the wording in `INDEX.md` and in kept comments that says graft edits ignore files.

**Tests:** a build in a clean repo leaves `.gitignore` and `.ignore` unchanged; a query in an unbuilt repo or worktree creates no files.

## Phase 5: workspaces

### Marker

`graft/workspace.json` becomes `{ "version": 2 }`, plus the existing optional `only` filter. Read version 1 files too, but ignore their `children`. Only `graft init` and `graft build` write it, and only at a workspace root. `graft build` must stop deleting the workspace's whole `graft/` folder (`clearParentGraft`, `src/graph/workspace.ts:129`); it should remove only an old combined graph.

### Finding repos

Use `discoverWorkspaceChildren` (`src/graph/scopes.ts:331`) on every query, then apply `only`. It walks folders, skips dot-folders and build folders, and stops at each repo. It took 9 ms for 62 repos. Run it only when the marker exists, so a query in an ordinary folder never scans a home directory.

### Choosing which repos to search

Add one function and use it everywhere:

```text
resolveScope(root, in, startDir):
    repos = discover(root) filtered by `only`
    if in is not given and startDir is inside a repo:
        in = that repo                                    # E6
    if in is not given:
        chosen  = repos, minus each linked worktree whose main checkout is also in repos
        skipped = the rest
    else if in is a repo, or a path inside one:
        chosen = that repo; inner = remaining path
    else if in is a folder containing repos:
        chosen = main checkouts under it, or all of them if it has none
    else if exactly one repo's last path segment equals in:
        chosen = that repo
    else:
        error naming the closest matches, not all repos
    return chosen, inner, skipped
```

`mainWorktreeRoot` (`src/graph/seed.ts:80`) finds a worktree's main checkout. Compare real paths. On the maintainer's workspace this rule picks 33 of 62 checkouts.

### Applying it

- **Refresh only the chosen repos.** Today `refreshBefore` (`src/cli.ts:206`) and `callTool` (`src/mcp/tools.ts:234`) refresh all of them. This is the most important speed fix in the plan.
- **Load only the chosen repos.** `loadWorkspaceGraphs` (`src/graph/workspace.ts:150`) loads every graph: 623 MB of JSON, about 3 seconds and 1 GB of memory.
- **Fix `graft grep` and `graft_find_all` in a workspace: they ignore `in`.** `federateGrep` (`src/graph/workspace.ts:570`) has no such option, and the MCP tool drops it.
- **Fix `graft skeleton` and `graft_file_api` in a workspace: they always fail.** They look for a graph at the workspace root. Resolve the file's path to its repo; for a bare file name, search the chosen repos and report ambiguity.
- `map` takes `--in` as well.
- When repos were skipped, add one line: how many, and that `in` selects one. Do not list them all.
- A chosen repo with no graph is reported as `not built: run graft build in <repo>`.
- A new worktree is built by running `graft build` inside it. `graft build` at the workspace root still builds everything.

**Tests:** build a workspace fixture with a main checkout, two linked worktrees, a nested folder and an unbuilt repo. Check that a new repo appears and a deleted one disappears without any command; that querying after a deletion does not recreate its folder; that a scoped query does not touch other repos (assert their files' modified times and that a deliberately corrupt graph in another repo does no harm); and every branch of `resolveScope`.

## Phase 6: `graft status`

`graft status [dir] [--json]` reports whether the graph exists and is current. It never writes.

```json
{ "kind": "repo", "root": "…", "built": true, "fresh": false,
  "changed": 2, "added": 1, "removed": 0, "nodes": 1234, "edges": 5678 }
{ "kind": "workspace", "root": "…", "repos": 62, "built": 58, "unbuilt": ["…"] }
{ "kind": "none", "root": "…" }
```

- Use `probeDrift` (`src/graph/fingerprint.ts:150`) for `fresh`. If it returns null, `fresh` is `null` (unknown).
- For a workspace, only count graphs. A full freshness check takes about 3 seconds, too slow for a status line.
- Exit 0 in all three cases.

## Phase 7: `graft stats` from transcripts

Replace the hook-fed statistics. Delete `src/claude/session-metrics.ts`, `src/claude/state.ts`, `src/claude/stats.ts` and the `stats.json` functions in `src/util/state.ts`, keeping the build-lock functions there.

```text
graft stats                  latest session started in this directory
graft stats --session <id>   one session
graft stats --repo [dir]     all sessions started in dir or below it
   --json                    any of the above as JSON
```

**Where the data is.** `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<project>/<session>.jsonl`, with subagents in `<project>/<session>/subagents/*.jsonl`. Each line is one JSON record. The project folder name is the start directory with non-alphanumeric characters replaced by `-`. That is lossy, so use it only to find candidates and confirm with the `cwd` field inside the records.

```text
for each line: parse; skip it if it is invalid JSON
assistant record: message.content[] blocks of type "tool_use" have id, name, input
user record:      message.content[] blocks of type "tool_result" have tool_use_id, content
                  (a string, or a list of {type: "text", text})
```

**Count:**
- graft calls, by tool: MCP names starting `mcp__graft__`, and `Bash` commands that invoke `graft`
- other searches: `Grep`, `Glob`, and `Bash` commands that start `grep`, `rg`, `find` or `fd`; and file reads through `Read`
- tokens saved: the sum of `[graft] tokens saved ≈ N`, **only from results of graft calls**, since that text can also appear in files being read
- estimated value: tokens saved times the session's average input price, using `src/context/price.ts`. Omit it if the model has no known price

**Avoid double counting.** The same `tool_use` id and the same `message.id` can appear on several lines. Count each once.

Label the savings as an estimate that assumes the agent would otherwise have read every matching file in full. If there are no transcripts, say so and exit 0. Read files as streams; they can be large. These commands never write.

**Tests:** use small hand-written fixtures with duplicate ids, a subagent, an invalid line, and a file read whose content contains the savings text.

## Phase 8: honest searches and instructions

### Fallback for `graft grep` and `graft_find_all`

Run it when the index has no match, and when `in` names an existing folder with nothing indexed (today that is an error, `assertPrefixIndexed`).

```text
files = git ls-files --cached --others --exclude-standard, within the scope
drop files already searched, anything under graft/, files over 1 MB, and binary files
apply the SAME compiled regex, line by line
print matches under the heading: "not indexed by graft, plain text matches:"
```

- Use the same JavaScript regex, not `git grep`, so a pattern means the same thing in both passes.
- Apply the existing hit limit and report how many were cut.
- In `--json`, put these in a separate `unindexed` field.
- If both passes find nothing, say: `no matches in N indexed and M other files`. Drop today's advice to retry graft first (`zeroHitNote`, `src/search/grep-cli.ts:73`).

### Agent instructions

Rewrite `src/claude/skill-template.ts`, `src/hosts/instructions.ts` and `src/mcp/instructions.ts`, plus the tool descriptions in `src/mcp/tools.ts`. Keep the MCP text under about 1,000 characters, and keep its advice to load all graft tools in one `ToolSearch` call. Generate shared wording from one place. The text must:

- say what graft is good at: finding code by meaning, finding callers, seeing what a file defines
- say what it does not index: shell scripts, YAML, config and docs. Use plain `grep` for those
- drop claims such as "for ANY task" and "under a second"
- explain `in`: in a workspace, pass the folder of the repo or worktree being worked on, for example `in: "service_worktrees/my-branch"`. Graft knows folders, not branches
- say that results are current without a rebuild, but cards are only as new as the last `graft build`
- remove every mention of hooks, the status line, savings reports, `trail`, `blast` and `viz`

## Phase 9: name, docs and final check

1. `package.json`: set `"name": "graft-local"` and `"private": true`; remove `publishConfig` and the links to the original project. Keep the `graft` command name. Keep `LICENSE` and credit the original project in `README.md`.
2. Remove remaining references to `@nanonets/graft`, `trailhq` and `nanonets.com` from `src`, `scripts` and `.github`. History in `CHANGELOG.md` may stay.
3. Rewrite `README.md` to match what is left: `init`, `build`, `build --deep`, the search commands, workspaces, `status`, `stats`, `uninstall`, and the global gitignore tip. Mention that `rg <text> graft/` still finds cards when `graft/` is ignored, because the folder is named explicitly.
4. Add a `CHANGELOG.md` entry listing removed commands, flags and environment variables. Set the version to `1.0.0`.
5. Write `docs/cleanup-checklist.md` for the maintainer: close agent sessions; dry-run then apply `graft uninstall` for the home directory (which was itself once set up as a repo), the workspace folder and each repo, using `--keep-cache` where graphs should stay; check `~/.claude/settings.json` and `~/.claude.json`; add `/graft/` and `/.graft/` to the global gitignore; run `graft init --agents claude` where wanted; start new sessions. Use placeholders, not real paths.
6. Add `scripts/verify-clean.mjs`: given directories, report leftover graft entries in them and in the home directory. It is read-only, prints only graft-related entries, and exits 1 if it finds any.
7. **Ask the maintainer before running `npm run build`**, because it replaces the tool they are using. Then check that `dist/` has no `hooks.js`, that `graft --version` works, and that the `.scm` files are in `dist/graph/queries/`.

`day-to-day.sh` rebases this branch on upstream, which contradicts D1. Do not run it. Point it out to the maintainer.

## 7. Acceptance checks

With a fake home and scratch repos:

- [ ] `graft init` with no agent writes nothing and lists four agents.
- [ ] `graft init . --agents claude` writes exactly three files, all in the repo: `.claude/settings.json`, `.claude/skills/graft/SKILL.md` and `.mcp.json`. It creates no `graft/` folder in a single repo.
- [ ] No command writes to the home directory, except `uninstall`, which only removes.
- [ ] `graft build` changes nothing outside `graft/`, unless the user passes an option that is saved in `.graft/config.json`.
- [ ] Editing files and ending a session triggers no build.
- [ ] A query in an unbuilt repo creates no files.
- [ ] In a workspace, new and deleted worktrees are noticed with no command.
- [ ] A scoped workspace query reads only that repo's graph.
- [ ] `graft_find_all` and `graft_file_api` work from the workspace root with `in`.
- [ ] `graft grep` finds text that exists only in a YAML file, labeled as not indexed.
- [ ] `graft stats` and `graft status` work with no hooks installed.
- [ ] `graft build --deep` still works (tests with a stub model are enough).
- [ ] `graft uninstall` removes every file written by version 0.21.1.
- [ ] No network access except `build --deep`.

## 8. Not in this plan

- Choosing a public name and publishing.
- Tracking where branches diverge in one graph.
- Cleaning up the maintainer's machine.
- Deciding whether to keep graft. A month after the cleanup, the maintainer will repeat the usage analysis. If agents still rarely use it, it will be removed.
