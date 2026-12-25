---
name: wt
description: "Runs per-worktree dev environments. Use in a git checkout to install dependencies, run or restart a dev server, or find a service's port or logs, instead of running those commands yourself."
---

# wt

wt runs each worktree's dev servers on its own ports in a session it owns. Never start dev servers yourself (`npm run dev`, `pnpm dev`, `next dev`, `expo start`) and never kill processes on wt's ports.

- `wt ls`: what runs, and on which ports. Use those ports, never framework defaults.
- `wt --help`: this repo's profiles.
- `wt up`: install dependencies. `wt up <profile>` (e.g. `wt up dev`): start servers.
- `wt logs <service>`: a server's recent output. `wt logs up`: setup and startup.
- `wt restart` after env changes; `wt down` to stop.
- `wt remote [--get <path>]... <command>...`: when `WT_REMOTE` is set, run builds, test suites, renders and headless browser runs there; it uses this worktree's current files, streams the output and returns the exit code.
  - `--get out/shots`, before the command, copies a file or folder the command wrote back to the same place here; it takes git-ignored paths and absolute ones such as `/tmp/page.png`.
  - Git-ignored files other than `.env*` are not sent, and `localhost` is the remote: make generated inputs and start the server a command needs within the command.
  - Runs from one worktree wait for each other, so put steps that belong together in one `bash -c '...'`.

`wt up` returns at once and continues in the background. Poll `wt logs up` until the last line is `up: ready — …` (followed by one `<service>: http://localhost:<port>` line each) or `up: failed`.

Never pass `-f` to `wt logs` or run `wt attach`: both block forever. Run `wt clean` only when the user asks; it deletes worktrees and branches.
