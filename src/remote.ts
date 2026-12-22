// runs a command on another machine against a worktree as it is on disk, uncommitted changes
// included. WT_REMOTE is an ssh command line ending in the destination, such as "ssh m1" or
// "ssh -p 2222 me@box"; git and rsync reach the machine through the same command
import { existsSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { defaultRef } from './base.ts';
import { LOCKFILES } from './config.ts';
import { WT_HOME } from './env.ts';
import { lock, unlock } from './state.ts';
import { capture, detach, die, interactive, ok, say, shq } from './util.ts';
import { canonical, checkoutAt, worktreeAt, type Wt } from './worktree.ts';

function target() {
  const words = (process.env.WT_REMOTE ?? '').split(/\s+/).filter(Boolean);
  const host = words.pop() ?? die('set WT_REMOTE in ~/.config/wt/config to an ssh command, such as WT_REMOTE="ssh m1"');
  const ssh = words.length ? words : ['ssh'];
  const script = (s: string, opts: string[] = []) => [...ssh.slice(1), ...opts, host, `bash -lc ${shq(s)}`];
  return { ssh, host, script };
}

// what a mirror of src at its HEAD lacks: changed and new files to copy, and deleted ones to
// remove; --no-renames, so a renamed file's old path counts as deleted
export function pending(src: string) {
  const git = (...a: string[]) => capture('git', a, { cwd: src }).stdout;
  return {
    copy: git('diff', '-z', '--name-only', '--no-renames', '--diff-filter=d', 'HEAD') + git('ls-files', '-z', '-o', '--exclude-standard'),
    deleted: git('diff', '-z', '--name-only', '--no-renames', '--diff-filter=D', 'HEAD'),
  };
}

// run in a mirror with pending's deleted files on stdin: moves it to sha and removes them
export const resetTo = (sha: string) =>
  `git checkout -q -f --detach ${sha} && git clean -fdq && while IFS= read -r -d '' f; do rm -f -- "$f"; done`;

const repoName = (w: Wt) => basename(w.repo).replace(/[^a-zA-Z0-9_-]/g, '-');
// each worktree gets a checkout of one bare repo per repo, in the remote home
export const baseOf = (w: Wt) => `wt-runs/${repoName(w)}`;

function sync(w: Wt, { ssh, host, script }: ReturnType<typeof target>) {
  const base = baseOf(w);
  const name = w.name;
  const git = (...a: string[]) => capture('git', a, { cwd: w.path });
  const check = (what: string, r: { code: number; stderr: string }) => {
    if (r.code) die(`remote: ${what} failed: ${r.stderr.trim()}`);
  };
  const sha = git('rev-parse', '--verify', 'HEAD').stdout.trim() || die(`${w.path} has no commit yet`);

  check('init', capture(ssh[0], script(`mkdir -p ${base} && cd ${base} && { [ -d .bare ] || git init -q --bare .bare; }`)));
  // the default branch goes too, local and origin's: scripts that diff against it need it
  const ref = defaultRef(w.repo);
  const refs = [`+${sha}:refs/wt/${name}`];
  for (const r of [`refs/heads/${ref.replace(/^origin\//, '')}`, `refs/remotes/${ref}`]) {
    if (!git('rev-parse', '--verify', '-q', r).code) refs.push(`+${r}:${r}`);
  }
  check('push', capture('git', ['push', '-q', '--no-verify', `${host}:${base}/.bare`, ...refs], { cwd: w.path, env: { GIT_SSH_COMMAND: ssh.join(' ') } }));

  const { copy, deleted } = pending(w.path);
  check('checkout', capture(ssh[0], script(`cd ${base} && git --git-dir=.bare worktree prune && \
{ [ -e ${name}/.git ] || git --git-dir=.bare worktree add -q --detach ${name} ${sha}; } && cd ${name} && ${resetTo(sha)}`), { input: deleted }));

  // the ignored .env files the checkout runs with go too
  const envFiles = git('ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory').stdout
    .split('\0').filter((f) => /(^|\/)\.env[^/]*$/.test(f));
  const files = copy + envFiles.map((f) => `${f}\0`).join('');
  // rsync 3.5 fails on an empty --files-from list
  if (files) check('rsync', capture('rsync', ['-a', '--from0', '--files-from=-', '-e', ssh.join(' '), `${w.path}/`, `${host}:${base}/${name}/`], { input: files }));
}

// syncs a worktree to the remote, then runs a shell command in its checkout there, after an
// install when the lockfile changed
export async function remoteRun(w: Wt, command: string) {
  const t = target();
  const base = baseOf(w);
  const name = w.name;
  const lockfile = LOCKFILES.find(([f]) => existsSync(join(w.path, f)));
  const install = lockfile ? `{ cmp -s ${lockfile[0]} node_modules/.wt-lock || { ${lockfile[1]} install && cp ${lockfile[0]} node_modules/.wt-lock; }; } && ` : '';
  // two runs from one worktree would check out under each other
  const l = join(WT_HOME, '.remote', `${repoName(w)}-${name}`);
  if (existsSync(`${l}.lock`)) say('remote: waiting for the run already going in this worktree');
  await lock(l, 3600);
  try {
    const start = Date.now();
    sync(w, t);
    say(`remote: synced to ${t.host}:${base}/${name} in ${Math.round((Date.now() - start) / 1000)}s`);
    // a terminal on the remote ends the command when the connection drops
    return interactive(t.ssh[0], t.script(`cd ${base}/${name} && ${install}${command}`, ['-tt']));
  } finally {
    unlock(l);
  }
}

export async function cmdRemote(args: string[]) {
  if (!args.length) die('usage: wt remote <command> [args]');
  const w = checkoutAt(process.cwd()) ?? die('not inside a git checkout');
  const cwd = relative(w.path, canonical(process.cwd())) || '.';
  return remoteRun(w, `cd ${shq(cwd)} && exec ${args.map(shq).join(' ')}`);
}

// copies a path under the remote home into a local directory
export function remoteFetch(path: string, dest: string) {
  const { ssh, host } = target();
  return ok('rsync', ['-a', '--delete', '-e', ssh.join(' '), `${host}:${path}`, `${dest}/`]);
}

// removes a worktree's remote checkout, in the background, when the worktree goes
export function remoteForget(path: string) {
  const w = process.env.WT_REMOTE ? worktreeAt(path) : undefined;
  if (!w) return;
  const { ssh, script } = target();
  detach(ssh[0], script(`cd ${baseOf(w)} && rm -rf ${w.name} && git --git-dir=.bare worktree prune && git --git-dir=.bare update-ref -d refs/wt/${w.name}`));
}
