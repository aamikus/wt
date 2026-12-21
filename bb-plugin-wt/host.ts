import { spawn } from "node:child_process";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract.js";

// wt starts tmux sessions and dev servers, which would keep bb's own variables for good
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_ENV" && !k.startsWith("BB_")));

function run(command: string, args: string[], signal: AbortSignal, input = "") {
  return new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    const child = spawn(command, args, { env, signal });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    // a command that is not there fails on its stdin as well
    child.stdin.on("error", () => {});
    child.on("error", (e) => done({ code: 1, stdout, stderr: stderr + e.message }));
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input);
  });
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    // wt's hooks take one JSON object on stdin
    create: async ({ command, repo, name }, context) => {
      const made = await run(command, ["hook", "create"], context.signal, JSON.stringify({ name, cwd: repo }));
      // wt clean leaves a locked worktree alone, and a thread that sits idle runs no program in its own
      if (!made.code) await run("git", ["-C", repo, "worktree", "lock", "--reason", "a bb thread works in it", made.stdout.trim()], context.signal);
      const head = await run("git", ["-C", repo, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], context.signal);
      return { path: made.code ? null : made.stdout.trim(), base: head.code ? null : head.stdout.trim(), log: made.stderr.trim() };
    },
    remove: async ({ command, path }, context) => {
      await run("git", ["-C", path, "worktree", "unlock", path], context.signal);
      const gone = await run(command, ["hook", "remove"], context.signal, JSON.stringify({ worktree_path: path }));
      return { removed: gone.code === 0, log: gone.stderr.trim() };
    },
  },
});
