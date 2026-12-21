import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME } from './env.ts';
import { session } from './tmux.ts';
import { capture, detach, lines } from './util.ts';

export interface Proc {
  pid: string;
  ppid: string;
  cmd: string;
  tty: string;
  cwd: string;
  // it runs in one of wt's tmux windows
  own: boolean;
}

export const under = (path: string, dir: string) => `${path}/`.startsWith(`${dir}/`);

// someone is using a directory while a program they started stands in it: one whose parent
// still runs, outside wt's own tmux windows
export const using = (p: Proc) => !p.own && p.ppid !== '1';

// every process standing in a directory
export function readProcs(): Proc[] {
  const ps = new Map<string, { ppid: string; tty: string }>();
  for (const l of lines(capture('ps', ['-Ao', 'pid=,ppid=,tty=']).stdout)) {
    const [pid, ppid, tty] = l.trim().split(/\s+/);
    ps.set(pid, { ppid, tty });
  }
  const panes = new Set(
    lines(capture('tmux', ['list-panes', '-a', '-F', '#{session_name} #{pane_pid}']).stdout)
      .filter((l) => l.startsWith(session('')))
      .map((l) => l.slice(l.lastIndexOf(' ') + 1)),
  );
  const own = (pid: string) => {
    for (let a: string | undefined = pid; a && a !== '1'; a = ps.get(a)?.ppid) if (panes.has(a)) return true;
    return false;
  };
  const procs: Proc[] = [];
  let pid = '';
  let cmd = '';
  for (const l of lines(capture('lsof', ['-d', 'cwd', '-F', 'pcn']).stdout)) {
    if (l[0] === 'p') pid = l.slice(1);
    else if (l[0] === 'c') cmd = l.slice(1);
    // a process ps missed started a moment ago, so its parent counts as running
    else if (l[0] === 'n') procs.push({ pid, ppid: ps.get(pid)?.ppid ?? '', cmd, tty: ps.get(pid)?.tty ?? '', cwd: l.slice(1), own: own(pid) });
  }
  return procs;
}

// stops tty-less processes left standing in directories about to go. what someone else runs
// there is theirs to stop, and tmux and the chain running wt never are ours
export function stopLeftovers(dirs: string[], procs = readProcs()) {
  const anc = new Set<string>();
  for (let a = String(process.pid); a && Number(a) > 1; a = capture('ps', ['-o', 'ppid=', '-p', a]).stdout.trim()) anc.add(a);
  const pids = procs
    .filter((p) => ['?', '??'].includes(p.tty) && !using(p) && p.cmd !== 'tmux' && !anc.has(p.pid))
    .filter((p) => dirs.some((d) => under(p.cwd, d)))
    .map((p) => p.pid);
  if (!pids.length) return 0;
  for (const p of pids) {
    try {
      process.kill(Number(p), 'SIGTERM');
    } catch {}
  }
  // a server that ignores TERM must not outlive its worktree
  detach('bash', ['-c', `sleep 5; kill -9 ${pids.join(' ')} 2>/dev/null`]);
  return pids.length;
}

export interface Session {
  title: string;
  cwd: string;
  branches: string[];
  // folders its shell works in, which can differ from cwd
  folders: string[];
  // when it last did something or was looked at, in epoch seconds
  active: number;
}

// the existing `sub` folders of every directory in parent named prefix*, one per Claude profile
export const profileDirs = (parent: string, prefix: string, sub: string) =>
  existsSync(parent)
    ? readdirSync(parent)
        .filter((d) => d.startsWith(prefix))
        .map((d) => join(parent, d, sub))
        .filter((d) => existsSync(d))
    : [];

export const sessionDirs = (home = HOME) => profileDirs(join(home, 'Library/Application Support'), 'Claude', 'claude-code-sessions');

// desktop sessions that are not archived, with the branches they are on or wrote; none without
// the desktop app, undefined when a session file cannot be read
export function readSessions(dirs = sessionDirs()): Session[] | undefined {
  if (!dirs.length) return [];
  const files = capture('find', [...dirs, '-name', 'local_*.json']).stdout;
  const out: Session[] = [];
  try {
    for (const f of lines(files)) {
      const s = JSON.parse(readFileSync(f, 'utf8')) as {
        isArchived?: boolean;
        title?: string;
        cwd?: string;
        branch?: string;
        writtenBranches?: string[];
        shellFolders?: string[];
        lastActivityAt?: number;
        lastFocusedAt?: number;
      };
      if (s.isArchived === true) continue;
      out.push({
        title: s.title ?? 'untitled',
        cwd: s.cwd ?? '',
        branches: [...(s.branch ? [s.branch] : []), ...(s.writtenBranches ?? [])],
        folders: s.shellFolders ?? [],
        active: Math.floor(Math.max(s.lastActivityAt ?? 0, s.lastFocusedAt ?? 0) / 1000),
      });
    }
  } catch {
    return;
  }
  return out;
}
