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
