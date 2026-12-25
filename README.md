# wt

Per-worktree dev environments for coding agents, on macOS and Linux.

Agents work best in parallel, one git worktree each. Without help they collide on ports, skip `npm install` and the gitignored `.env` files, leave dev servers running in deleted directories, and can't see each other's server logs. wt gives every worktree its own environment:

- **Setup:** `wt up` copies the main checkout's `.env` files and installs dependencies.
- **Own ports:** `wt up <service>` starts a workspace app's dev server on the worktree's own port, in a tmux session wt owns. No config needed.
- **Visible:** `wt ls` lists every worktree with its services and ports; `wt logs <service>` prints any server's output.
- **Self-cleaning:** idle environments stop after 4 hours, and removing a worktree removes its servers, processes and caches.
- **Agent-aware:** a bundled skill tells Claude Code and Codex to use wt instead of starting servers.

```
$ wt ls
  NAME          PROFILES  SETUP  SERVICES

shop
  fix-checkout  web       ok     api :8001 · web :3001
  search-v2     code      ok     no services
```

## Install

```bash
git clone https://github.com/aamikus/wt ~/.wt && ~/.wt/install.sh
```

The installer adds Bun, tmux and [worktrunk](https://github.com/max-sixty/worktrunk) (as `wtcore`) if missing, links `wt` into `~/.local/bin`, adds `eval "$(wt shell-init)"` to your bash, zsh or fish config, and links the agent skill into `~/.claude/skills` and `~/.codex/skills`. It needs git 2.43+ and lsof. Update with `git -C ~/.wt pull`.

## Commands

Commands act on the worktree containing the current directory, or on a named one (path, branch or directory name).

| command                        | does                                                                    |
| ------------------------------ | ----------------------------------------------------------------------- |
| `wt up [<profile>...]`         | add profiles and start what they need; no profile: restore, or `code`   |
| `wt down`                      | stop the worktree's servers                                             |
| `wt ls [--json]`               | every worktree wt knows, with its services and ports                    |
| `wt logs <service> [-f]`       | print or follow a service's output; `wt logs up` shows setup            |
| `wt restart`                   | restart the worktree's servers                                          |
| `wt attach [<service>]`        | open the worktree's tmux session                                        |
| `wt cd` / `wt path`            | cd into / print the worktree's directory                                |
| `wt clean [<name>...] [--yes]` | report, or remove, merged worktrees and branches and their leftovers    |
| `wt open`                      | reopen the app on the worktree's simulator and emulator (`[mobile]`)    |
| `wt build [android]`           | build and cache the iOS (or Android) dev client (`[mobile]`)            |
| `wt build --remote`            | build the iOS dev client on `WT_REMOTE`, see below                      |
| `wt remote [--get <path>]... <command>...` | run a command on `WT_REMOTE` against the worktree and copy files back, see below |

## How it works

- **Services** are a repo's dev servers. wt finds every workspace package with a `dev` script (pnpm, npm, yarn and bun workspaces, else `apps/*`) and runs it with the lockfile's package manager in a tmux session `wt-<name>`. A repo config adds more.
- **Profiles** are named sets of services, and a worktree runs the union of the ones it was given. Every repo has `bare` (nothing) and `code` (setup only), and each service is a profile of its own; a repo without a config also has `dev`, its root `dev` script.
- **Ports:** each worktree takes the lowest free slot `k` (1–20). A service gets `PORT` (Next and Vite also `--port`) on its configured port plus `k`, or else on a port from the slot's own block. The main checkout is slot 0.
- **Setup:** `wt up` copies the main checkout's gitignored `.env` files and installs dependencies once per worktree.
- **Idle:** a watcher stops the environment after `WT_IDLE_MINUTES` (240) without activity from a program someone runs in the worktree, a Claude session or an attached terminal; `wt up` brings it back.
- **Cleanup:** `wt clean` keeps a worktree while a program wt did not start runs in it (an agent, a shell, an editor's helper), while an unarchived Claude desktop session works in it, or while a `git worktree lock` holds it. It takes one whose changes are on the default branch, or whose merged GitHub pull request has exactly its commits (asked through `gh`), and says why every other one stays; uncommitted changes always keep a worktree. Removing a worktree through wt (`wt clean`, `wt remove`, the hooks) purges its environment.

State and logs live in `~/.local/state/wt/<name>/`. wt runs worktrunk with its own bundled config (`worktrunk.toml`), so worktrees it creates go under `<repo>/.worktrees/`, whichever tool asked for one; wt keeps that folder out of the repo's `git status`.

## Repo config

`~/.config/wt/repos/<name>.toml` describes a repo when discovery isn't enough. It is one self-contained file: matched by the repo's git remote, it works wherever a teammate cloned the repo, so sharing a setup means sending the file.

```toml
remote = "acme/shop"                # the origin remote; or repo = "~/path" for the checkout
base = true                         # share services that have a health check (below)
setup = ["pnpm db:migrate"]         # after copying .env files and installing

[profiles]
web = ["api", "web"]

[services.api]
package = "@shop/api"               # default: the workspace package named like the service
port = 8000                         # default: a port from the slot's block
health = "/health"
files."apps/api/.env.local" = { PORT = "{port}" }

[services.web]
env = { API_URL = "{api.url}" }     # where this worktree reaches its api
setup = "pnpm -F @shop/web codegen" # once per worktree, before web first starts
```

- **Ports reach a service** as `PORT` in its environment, unless `env` or `files` name `{port}` themselves. `{<service>.port}` and `{<service>.url}` point at another service of the same worktree, `{config}` at the config's folder.
- **`files`** sets keys in env files for apps that ignore their process environment: a missing or wt-written file is written whole, any other file only gets those keys replaced.
- **`command`** replaces the inferred `dev` script. `setup` entries and `command` are bash, so multi-line `'''` strings keep a repo's scripts in the file. `copy` (default `["**/.env*"]`) and `install = false` change setup.
- In a **Turbo repo**, configured services without a web server run together in one `turbo run dev`. Each turbo run also starts the `dev` task of every workspace package its services depend on, so a compiled shared package rebuilds on save; a package another run of the checkout already watches, or another service's server, is left out.

### Mobile

`[mobile]` runs an Expo dev client per worktree on its own iOS simulator and Android emulator (macOS). wt builds the client once per native fingerprint in a builder checkout, caches it, and opens it on the worktree's devices pointed at the worktree's metro.

```toml
[mobile]
appId = "com.acme.shop"             # bundle id / application id
scheme = "shop"                     # the app's url scheme
appDir = "apps/mobile"
iosApp = "Shop"                     # xcode workspace, scheme and product name
metro = "mobile"                    # the service that runs metro
device = "iPhone 16"                # simulator device type
avdImage = "system-images;android-35;google_apis;arm64-v8a"
avdDevice = "pixel_8"
prebuild = { ios = "npx expo prebuild -p ios", android = "npx expo prebuild -p android" }
reverse = ["api"]                   # services the emulator reaches through adb reverse
login = "./scripts/login.sh"        # optional; signs a new device in
metroPortFile = "/tmp/shop-{udid}/metro-port" # optional; where the app's tools find a simulator's metro port

[services.sim]
device = "sim"                      # a profile that lists it gets a simulator

[services.emu]
device = "emu"

[profiles]
mobile = ["api", "mobile", "sim", "emu"]
```

The `login` script gets the device as `$1` and `sim` or `emu` as `$2`, and can open a sign-in link with `wt _open-url "$1" <url>`. Optional keys also set the simulator template name (`template`), the client cache (`cache`), the builder checkout (`builder`), its DerivedData (`derived`) and the commands it runs after syncing a worktree (`builderSetup`, default: install).

### Shared services

A heavy backend shouldn't run once per worktree. With `base = true`, wt keeps a checkout of the default branch at `<repo>/.worktrees/.wt-base` and runs every service that has a `health` path there, once. Each worktree's port for that service is a small proxy to the base. When the worktree changes the service or a package it depends on (files that differ from both the merge-base and the default branch, plus untracked ones, through Turbo's package graph), wt starts the worktree's own instance and the proxy switches to it once its health check passes. `wt up api` starts one right away. The base follows the default branch and stops when no worktree uses it.

## Hooks (optional)

A tool that runs agents hands its worktrees to wt through four commands, each reading one JSON object on stdin: `wt hook create` (`name`, and `cwd` for the repo) makes the worktree from the fresh remote default branch and prints its path, `wt hook remove` (`worktree_path`) removes it, or with uncommitted work in it only stops what runs there, and `wt hook session-start` and `wt hook prompt` (`cwd`) set a worktree up and wake its environment.

### Claude Code

These hooks in `~/.claude/settings.json` let wt create Claude's worktrees from the fresh remote default branch, set them up on the first session, report ports to each session, wake idle environments on the next prompt, and purge environments on removal:

```json
{
  "hooks": {
    "WorktreeCreate": [{ "hooks": [{ "type": "command", "command": "wt hook create" }] }],
    "WorktreeRemove": [{ "hooks": [{ "type": "command", "command": "wt hook remove" }] }],
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "wt hook session-start" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "wt hook prompt" }] }]
  }
}
```

### bb

`bb-plugin-wt` is a [bb](https://getbb.app) plugin that makes wt bb's worktree folder: a thread starts in a worktree `wt hook create` made, named after the thread's branch (three words of its title and the end of its id, like `pick-up-work-wb26`) and locked while the thread lives, and archiving its last thread removes it through `wt hook remove`, or only stops its processes while it holds uncommitted work. Under the text box of a running thread it shows the worktree's folder name, and a click copies it. It registers under the id of bb's own Worktree plugin, the folder bb starts a thread in by default, so that plugin has to be off:

```sh
(cd bb-plugin-wt && npm install)
bb plugin install ./bb-plugin-wt
bb plugin disable environment-git-worktree
```

bb puts `bb/` before every branch name; `bb settings general managedBranchPrefix ''` drops it.

When bb's server does not find `wt` on its `PATH`, give the full path: `bb plugin config wt set command /path/to/wt`.

## Remote runs

`wt remote <command>...` runs a command on another machine against the worktree as it is on disk, uncommitted changes included, streams its output and returns its exit code; use it to move builds and test runs off the machine you work on. `WT_REMOTE` is an ssh command line ending in the destination (`ssh m1`, `ssh -p 2222 me@box`); git and rsync go through it too, so any host with git, rsync and the project's toolchain works.

Each worktree gets a checkout in `~/wt-runs/<repo>/<name>` on the remote, kept between runs so builds stay incremental, and removed with the worktree. A run pushes the commit and the default branch, copies changed, new and `.env*` files, installs when the lockfile changed, and runs the command from the same subdirectory. The connection holds a terminal, so stopping wt stops the command; runs from one worktree wait for each other.

```sh
wt remote env STRAP_TEST_WORKERS=2 ios/scripts/test.sh quick
wt remote pnpm --filter @acme/mobile test:unit
wt remote bash -c 'make test && tail -50 build/test.log'
wt remote --get out/shots --get /tmp/page.png node tools/shots.ts
```

`--get <path>`, before the command and as often as needed, copies a file or folder back to the same place here once the command ends, also when it fails. It can be git-ignored, or an absolute path outside the worktree; quoted, its last part can have wildcards (`--get 'out/*.png'`). It overwrites what is here and deletes nothing. A path that cannot be copied is reported, and makes a run that succeeded exit with an error. Other ignored files are not copied, in either direction.

`wt build --remote` builds a repo's iOS dev client there the same way and caches it here under the worktree's fingerprint, as a local build would; the remote needs Xcode and CocoaPods, and builds one at a time.

## Configuration

Environment variables, or `KEY=value` lines in `~/.config/wt/config`: `WT_REMOTE` (see remote runs), `WT_IDLE_MINUTES` (240, `0` disables), `WT_REPO` (the repo `wt clean` uses outside any checkout), `WT_HOME` (state, `~/.local/state/wt`), `WT_CONFIG` (`~/.config/wt`), `WT_CORE` (`wtcore`), `WT_BUN`. `APP_ENV` and every `WT_*` variable reach the commands wt runs.

## Development

`bun install`, then `bun run check` and `bun test` (needs tmux and wtcore).

## License

MIT
