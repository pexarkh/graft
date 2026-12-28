# Graft

Graft builds a graph of a code repository, every file, function and class and who calls whom, so that coding agents and people can search it.

It writes only when you run `graft init`, `graft build` or `graft uninstall`, and only in the directory you name. (`uninstall` also cleans up what older versions left in your home directory.) The one exception is that a search updates a graph you have already built. There are no hooks, no background processes and no telemetry. Only `graft build --deep` uses the network.

This is a private fork, cut down from the original [Graft](https://github.com/trailhq/Graft). See [Credits](#credits).

## Install

Graft needs Node 20 or later.

```bash
npm install     # also builds dist/
npm link        # puts the graft command on your PATH
```

## Quick start

```bash
cd my-repo
graft build                      # build the graph, in graft/
graft init . --agents claude     # tell Claude Code how to use it
graft ask "how are payments retried" --source
```

`build` and `init` are separate. `build` needs no agent, and `init` never builds.

Graft never edits ignore files. To keep `graft/` out of every repo's `git status`, add the line `/graft/` to your global gitignore. That is `~/.config/git/ignore`, unless you have set `core.excludesFile`.

## Commands

### Search

| Command | What it does |
|---|---|
| `graft ask "<question>" --source` | Finds code by meaning and prints the best matches with their source |
| `graft grep "<regex>"` | Finds every match, grouped by the function or class it is in |
| `graft callers <symbol>` | Shows who uses a symbol. `--direction out` shows what it uses, and `--depth 2` or `--depth all` follows the chain further |
| `graft skeleton <file>` | Lists what a file defines: signatures and line numbers |
| `graft map` | Gives an overview: main folders and the most used functions |

All of them take `--in <path>` to narrow the search, and `--json`. Before answering, they check for changed files and update the graph, so results include uncommitted edits. Pass `--no-refresh`, or set `GRAFT_NO_REFRESH=1`, to skip that. In a repo without a graph they say so and create nothing.

Graft indexes code only. When `graft grep` finds no match in the index, it searches the repo's other files, such as YAML, shell scripts and docs, and labels those results as not indexed.

### Build

```bash
graft build            # structure only: free, offline
graft build --deep     # also summaries and concept notes, written by a language model
```

The result is the graph, plus **cards**: one readable markdown file per source file, and an `INDEX.md`. The cards are only as new as the last `graft build`. To search them, name the folder, which works even when it is ignored:

```bash
rg "retryPayment" graft/
```

In a new git worktree, `graft build` starts from the main checkout's graph, so it only reads the files that differ.

`--include-dir`, `--follow-submodules` and `--follow-nested-repos` change which files are indexed. Graft saves them in `.graft/config.json` so that later builds and updates use the same files. See `graft build --help`.

#### Settings for `--deep`

| Variable | Meaning |
|---|---|
| `GRAFT_API_KEY` | API key. Without one, `--deep` falls back to a normal build |
| `GRAFT_PROVIDER` | `openai` (the default, for any compatible endpoint), `anthropic`, `litellm` or `orcarouter` |
| `GRAFT_MODEL` | Model id |
| `GRAFT_BASE_URL` | Endpoint URL |

There are matching command-line options. Each of the three passes can have its own settings, for example `GRAFT_SUMMARY_MODEL`, `GRAFT_SYNTH_MODEL` and `GRAFT_CRUX_MODEL`.

### Set up an agent

```bash
graft init [dir] --agents <ids...> [--dry-run] [--no-mcp]
```

| Agent | Files, all inside `dir` |
|---|---|
| `claude` | `.claude/skills/graft/SKILL.md`, `.mcp.json`, and permission entries in `.claude/settings.json` |
| `codex` | a block in `AGENTS.md`, and `.codex/config.toml` |
| `gemini` | a block in `GEMINI.md`, and `.gemini/settings.json` |
| `antigravity` | a block in `AGENTS.md`, `.agents/skills/graft/SKILL.md`, and `.agents/mcp_config.json` |

`init` merges into existing files and keeps everything else in them. A file it can't parse is left alone and reported. It adds the agents you name and doesn't touch the others. Codex reads a project's `.codex/config.toml` only after you mark the project as trusted.

For Claude Code, the permission entries cover the commands that only read, and graft's MCP tools. Claude still asks before running `build`, `init` or `uninstall`.

The agents start the MCP server themselves, with `graft mcp`.

### Check and measure

```bash
graft status [dir] [--json]      # is there a graph, and is it current?
graft check                      # the same for CI: exits 1 when the graph is out of date
graft stats                      # how the latest Claude Code session here used graft
graft stats --session <id>       # one session
graft stats --repo [dir]         # every session started in dir or below it
```

`status` and `stats` never write, and with `--json` they suit a status line script. `stats` reads Claude Code's own transcripts. Its "tokens saved" is an estimate that assumes the agent would otherwise have read every matching file in full.

### Remove

```bash
graft uninstall [dir]                  # shows what it would remove
graft uninstall [dir] -y               # removes it
graft uninstall [dir] -y --keep-cache  # keeps the graph and the saved build options
```

This removes everything any version of graft wrote, including hooks, agents that are no longer supported, and files in your home directory. `--no-global` leaves the home directory alone. Your own settings in shared files stay.

## Workspaces

A workspace is a folder that is not a git repo itself and has at least two repos somewhere below it. Run `graft build` there to build a graph in each repo.

Repos are found at search time, so new and deleted checkouts are noticed without a command. A new one needs its own `graft build`; until then it is reported as `not built`.

- **From the workspace folder**, a search covers the main checkouts. Linked worktrees are skipped, and the result says how many.
- **With `--in <path>`**, it covers that repo, worktree or folder only, for example `graft ask "..." --in service_worktrees/my-branch`. Only that graph is loaded, so this is much faster.
- **From inside a repo**, it covers that repo.

`graft build --only-dir <path>` in a workspace limits it to some of the repos, and is remembered in `graft/workspace.json`.

## Languages

- **Precise**, with calls and imports resolved across files: TypeScript, JavaScript, Python, Go, Java, Kotlin, PHP, Swift, R. Vue files are indexed through their script block.
- **Broad**, with calls matched by name: Rust, C, C++, C#, Ruby, Scala, Elixir, Solidity, OCaml, Zig, Dart, Clojure, Nix, Lua.

`graft build --lsp` adds exact call edges from a language server, if one is installed: rust-analyzer, clangd, gopls, pyright or typescript-language-server.

## Development

```bash
npm test             # runs from source
npx tsc --noEmit     # type check
npm run build        # replaces dist/, and with it the linked graft command
```

Run the tests with a throwaway `HOME`, so that nothing on your machine can affect them.

## Credits

This is a fork of [Graft](https://github.com/trailhq/Graft) by its contributors, used under the [MIT License](LICENSE). It is not connected to the original project or its authors, and does not follow its releases. [CREDITS.md](CREDITS.md) names the people behind the language support.
