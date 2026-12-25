// cleans up a repo's merged worktrees and branches through wtcore, keeping the ones agents
// are working in, plus the environments, build outputs and directories they leave behind
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve as abs } from 'node:path';
import { readSessions, SESSIONS_AT, type Session } from './claude.ts';
import { CORE, HOME, WT_DIR } from './env.ts';
import { derivedData } from './devices.ts';
import { readProcs, under, using, type Proc } from './procs.ts';
import { profileFor, registry } from './profile.ts';
import { get, names, runningUp } from './state.ts';
import { purgeAll } from './up.ts';
import { capture, lines, trash } from './util.ts';
import { canonical, forgetGoneRepos, isGone, wtPath } from './worktree.ts';

export interface Io {
  out(s: string): void;
  err(s: string): void;
  color: boolean;
}

export interface Facts {
  procs: Proc[];
  // undefined when the session files could not be read
  sessions: Session[] | undefined;
  derived: { dir: string; workspace: string }[];
  // a branch's merged pull requests, undefined when GitHub cannot be asked
  prs: (branch: string) => Pr[] | undefined;
}

interface Pr {
  number: number;
  headRefOid: string;
  mergeCommit: { oid: string } | null;
  mergedAt: string;
}

// a lock under this reason is clean's own, so a run that died holding it can be undone
const LOCK = 'wt clean: in use';

const USAGE = `usage: wt clean [<name>...] [--yes] [--force] [--no-fetch] [--min-age <age>]

  (no args)        report only, changes nothing
  <name>...        remove these worktrees or branches now; a dirty worktree refuses and an
                   unmerged branch stays
  --yes            remove everything listed
  --force          with <name>, drop uncommitted changes and unmerged branches too
  --no-fetch       skip git fetch --prune (faster, staler classification)
  --min-age <age>  skip worktrees and branches younger than this (default 1d)

a worktree is in use while a program wt did not start runs in it, or while a Claude desktop
session that is not archived sits in it or wrote its branch. in-use worktrees are locked while
${CORE} prunes, so they stay, and so does one that git worktree lock already holds.

a worktree also goes once a pull request with exactly its commits was merged --min-age ago and
its merge commit is on the default branch. one with uncommitted changes or commits found nowhere
else always stays, and the report says why.
`;

const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

// an age as wtcore takes it (1d, 3days, 1h30m, 0) in ms, undefined when it is none
export function ageMs(s: string) {
  if (s === '0') return 0;
  const part = /\s*(\d+)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?)(?![a-z])/y;
  let ms = 0;
  while (part.lastIndex < s.length) {
    const m = part.exec(s);
    if (!m) return;
    ms += Number(m[1]) * UNITS[m[2][0]] * 1000;
  }
  return s ? ms : undefined;
}

interface WtRow {
  path: string;
  branch: string;
  prunable: boolean;
  // the lock reason, '' when locked without one, undefined when not locked
  lock?: string;
}

// linked worktrees; git lists the main checkout first
function worktrees(root: string): WtRow[] {
  const rows: WtRow[] = [];
  for (const l of capture('git', ['worktree', 'list', '--porcelain'], { cwd: root }).stdout.split('\n')) {
    if (l.startsWith('worktree ')) rows.push({ path: l.slice(9), branch: '', prunable: false });
    else if (!rows.length) continue;
    else if (l.startsWith('branch ')) rows.at(-1)!.branch = l.slice(7).replace(/^refs\/heads\//, '');
    else if (l.startsWith('prunable')) rows.at(-1)!.prunable = true;
    else if (l.startsWith('locked')) rows.at(-1)!.lock = l.slice(7);
  }
  return rows.slice(1);
}

// what wtcore's dry run says of one it would remove
interface Candidate {
  kind: string;
  branch: string | null;
  path: string | null;
  reason: string;
  target: string;
}

type Row = [kind: string, name: string, why: string];

export async function clean(args: string[], cwd: string, io: Io, given: Partial<Facts> = {}) {
  let apply = false;
  let force = false;
  let fetch = true;
  let minAge = '';
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-y' || a === '--yes') apply = true;
    else if (a === '-f' || a === '--force') force = true;
    else if (a === '--no-fetch') fetch = false;
    else if (a === '--min-age') minAge = args[++i] ?? '';
    else if (a.startsWith('--min-age=')) minAge = a.slice(10);
    else if (a === '-h' || a === '--help') {
      io.out(USAGE);
      return 0;
    } else if (a.startsWith('-')) {
      io.err(`unknown option: ${a}\n`);
      return 2;
    } else targets.push(a);
  }
  const minAgeMs = ageMs(minAge || '1d');
  if (minAgeMs === undefined) {
    io.err(`not an age: ${minAge} (30m, 12h, 1d, 2weeks)\n`);
    return 2;
  }

  const g = capture('git', ['rev-parse', '--git-common-dir'], { cwd });
  if (g.code) {
    io.err(g.stderr);
    return 1;
  }
  // git lists worktrees by their real path
  const root = dirname(realpathSync(abs(cwd, g.stdout.trim())));
  const wtdir = join(root, WT_DIR);
  const git = (...a: string[]) => capture('git', a, { cwd: root });
  const core = (...a: string[]) => {
    const r = capture(CORE, a, { cwd: root });
    io.out(r.stderr + r.stdout);
    return r.code;
  };
  const wts = worktrees(root);

  // ---------------------------------------------------------------- selective mode

  if (targets.length) {
    let code = 0;
    for (const t of targets) {
      const name = t.replace(/\/$/, '');
      const w = wts.find((x) => basename(x.path) === name);
      if (core('remove', w?.path ?? name, '--foreground', ...(force ? ['--force', '-D'] : []))) code = 1;
    }
    return code;
  }

  // ---------------------------------------------------------------- scan mode

  const sessions = 'sessions' in given ? given.sessions : readSessions();
  if (!sessions) {
    io.err(`wt clean: cannot read desktop sessions in ${SESSIONS_AT}, so no worktree is known to be unused; name targets instead\n`);
    return 1;
  }
  if (fetch && git('fetch', '--quiet', '--prune', 'origin').code) io.err('wt clean: fetch failed, classifying against cached refs\n\n');
  const procs = given.procs ?? readProcs();

  const [red, green, bold, dim, off] = io.color ? ['\x1b[31m', '\x1b[32m', '\x1b[1m', '\x1b[2m', '\x1b[0m'] : ['', '', '', '', ''];

  // why the worktree at p on branch b is in use, if it is
  function inUse(p: string, b: string, now = { procs, sessions }) {
    const c = now.procs.find((x) => using(x) && under(x.cwd, p));
    if (c) return `${c.cmd} (pid ${c.pid}) is running in it`;
    const s = now.sessions?.find((x) => (x.cwd && under(x.cwd, p)) || (b && x.branches.includes(b)));
    if (s) return `session "${s.title}" is not archived`;
  }

  // origin/<default branch>, empty when the clone does not know it
  const origin = git('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD').stdout.trim();
  const github = git('remote', 'get-url', 'origin').stdout.includes('github.com');
  let asked = true;
  const prs = given.prs ?? ((branch: string): Pr[] | undefined => {
    if (!github) return [];
    const r = capture('gh', ['pr', 'list', '--state', 'merged', '--head', branch, '--json', 'number,headRefOid,mergeCommit,mergedAt'], { cwd: root });
    try {
      return r.code ? undefined : (JSON.parse(r.stdout) as Pr[]);
    } catch {}
  });
  const mergedPrs = (branch: string) => {
    const found = asked ? prs(branch) : [];
    if (found) return found;
    asked = false;
    io.err('wt clean: GitHub cannot be asked for merged pull requests (gh), so their worktrees stay\n');
    return [];
  };
  // a stacked one names another base, so what counts is that its merge commit is on the default branch
  const landed = (pr: Pr) => !!origin && !!pr.mergeCommit?.oid && !git('merge-base', '--is-ancestor', pr.mergeCommit.oid, origin).code;
  // an unknown time is never old enough
  const isOld = (ms: number) => Date.now() - ms >= minAgeMs;

  const headOf = (p: string) => git('-C', p, 'rev-parse', '--verify', '--quiet', 'HEAD').stdout.trim();
  // undefined when git cannot say, which is no reason to call it clean
  const changes = (p: string) => {
    const r = git('-C', p, 'status', '--porcelain', '--untracked-files=normal');
    return r.code ? undefined : lines(r.stdout);
  };
  const branchOf = (p: string) => git('-C', p, 'symbolic-ref', '--quiet', '--short', 'HEAD').stdout.trim();
  const isYoung = (p: string) => {
    const dir = git('-C', p, 'rev-parse', '--absolute-git-dir').stdout.trim();
    const st = dir ? statSync(dir, { throwIfNoEntry: false }) : undefined;
    return !st || !isOld(st.birthtimeMs || st.mtimeMs);
  };

  // why a worktree nobody uses stays although prune passed it by; without a reason it goes here
  function stays(w: WtRow) {
    const head = headOf(w.path);
    const dirty = changes(w.path);
    if (!head || !dirty) return 'git cannot read it';
    if (dirty.length) return `${dirty.length} uncommitted: ${dirty.slice(0, 3).map((l) => l.slice(3)).join(', ')}${dirty.length > 3 ? ', …' : ''}`;
    if (isYoung(w.path)) return `younger than ${minAge || '1d'}`;
    const pr = w.branch ? mergedPrs(w.branch).find((p) => p.headRefOid === head && landed(p)) : undefined;
    if (pr && !isOld(Date.parse(pr.mergedAt))) return `#${pr.number} was merged less than ${minAge || '1d'} ago`;
    if (pr) return apply ? removeMerged(w, head, pr) : void io.out(`○ ${w.branch} — #${pr.number} was merged\n`);
    const ahead = git('rev-list', '--count', `${origin || 'HEAD'}..${head}`).stdout.trim();
    return `${ahead} commit${ahead === '1' ? '' : 's'} not in ${origin || 'the main checkout'}${w.branch ? '' : ', on a detached HEAD'}`;
  }

  // looks again first, as asking GitHub takes long enough for someone to start work in it; the
  // branch goes only while it still points at the merged commit
  function removeMerged(w: WtRow, head: string, pr: Pr) {
    const now = { procs: given.procs ?? readProcs(), sessions: 'sessions' in given ? given.sessions : readSessions() };
    const why = now.sessions ? inUse(w.path, w.branch, now) : 'desktop sessions cannot be read';
    if (why) return `in use — ${why}`;
    if (headOf(w.path) !== head || branchOf(w.path) !== w.branch || changes(w.path)?.length !== 0) return 'changed while this ran';
    if (core('remove', w.path, '--foreground', '--no-delete-branch')) return `#${pr.number} was merged, but removing it failed`;
    const kept = git('update-ref', '-d', `refs/heads/${w.branch}`, head).code;
    io.out(`✓ Removed ${w.branch}: #${pr.number} was merged${kept ? ', its branch has moved and stays' : ''}\n`);
  }

  const staying: Row[] = [];
  const locked: string[] = [];
  const idle: WtRow[] = [];
  for (const w of wts) {
    if (w.prunable) continue;
    if (w.lock?.startsWith(LOCK)) git('worktree', 'unlock', w.path);
    else if (w.lock !== undefined) {
      // wt's own checkouts are no one's to clean
      if (!w.lock.startsWith('wt ')) staying.push(['worktree', basename(w.path), `locked${w.lock ? ` — ${w.lock}` : ''}`]);
      continue;
    }
    const why = inUse(w.path, w.branch);
    if (!why) {
      idle.push(w);
      continue;
    }
    staying.push(['worktree', basename(w.path), `in use — ${why}`]);
    if (!git('worktree', 'lock', '--reason', `${LOCK} — ${why}`, w.path).code) locked.push(w.path);
  }

  const going: Row[] = [];
  // worktree paths whose wt environment goes, and leftover paths outside any worktree
  const finalPurge: { path: string; name?: string }[] = [];
  const finalLeftovers: string[] = [];

  const dirs = existsSync(wtdir) ? readdirSync(wtdir, { withFileTypes: true }).filter((d) => d.isDirectory()) : [];
  for (const e of dirs) {
    const d = join(wtdir, e.name);
    if (wts.some((w) => w.path === d)) continue;
    const why = inUse(d, '');
    if (existsSync(join(d, '.git'))) staying.push(['orphan dir', e.name, 'has a .git but git does not list it as a worktree']);
    else if (why) staying.push(['orphan dir', e.name, `in use — ${why}`]);
    else {
      finalLeftovers.push(d);
      finalPurge.push({ path: d });
      const size = capture('du', ['-sh', d]).stdout.split('\t')[0];
      going.push(['orphan dir', e.name, `not a git worktree, ${size} of leftovers`]);
    }
  }

  // wt environments whose worktree is already gone: this repo's, and those of repos that are gone
  // too, which no run of their own would reach. an unmounted volume is not gone
  const homeless: string[] = [];
  for (const n of names().sort()) {
    const repo = get(n, 'repo');
    if (!repo || !isGone(n) || runningUp(n)) continue;
    const p = canonical(get(n, 'path') || wtPath(repo, n));
    const known = finalPurge.find((w) => canonical(w.path) === p && !w.name);
    if (repo === root && known) {
      known.name = n;
      continue;
    }
    if (!isAbsolute(get(n, 'path') || repo) || inUse(p, '')) continue;
    if (repo === root) {
      going.push(['wt env', n, 'worktree gone, tmux session, simulator and emulator go too']);
    } else if (existsSync(repo) || [repo, p].some((d) => d.startsWith('/Volumes/'))) continue;
    else homeless.push(n);
    finalPurge.push({ path: p, name: n });
  }
  if (homeless.length) going.push(['wt env', `${homeless.length} of deleted repos`, `${homeless.slice(0, 3).join(', ')}${homeless.length > 3 ? ', …' : ''}`]);

  // DerivedData whose workspace no longer exists, except a builder's, which is its incremental
  // build cache whether or not its workspace is there between builds
  const builders = registry.map((p) => p.mobile?.builderDerived);
  for (const d of given.derived ?? derivedData()) {
    if (existsSync(d.workspace) || builders.includes(d.dir)) continue;
    finalLeftovers.push(d.dir);
    going.push(['derived', basename(d.dir), `${d.workspace.replace(HOME, '~')} is gone`]);
  }

  // cached dev clients: the newest 3 stay, and any a simulator or emulator still runs
  const m = profileFor(root).mobile;
  if (m && existsSync(m.cacheDir)) {
    const inUseFps = new Set(names().flatMap((n) => [get(n, 'sim.fp'), get(n, 'emu.fp')]).filter(Boolean));
    const builds = readdirSync(m.cacheDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => ({ name: d.name, mtime: statSync(join(m.cacheDir, d.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const b of builds.slice(3)) {
      if (inUseFps.has(b.name)) continue;
      let built = '';
      try {
        built = readFileSync(join(m.cacheDir, b.name, 'built'), 'utf8').split(' ')[0];
      } catch {}
      finalLeftovers.push(join(m.cacheDir, b.name));
      going.push(['dev client', b.name, `older build, built ${built}`]);
    }
  }

  const line = (kind: string, name: string, why: string) => `  ${kind.padEnd(11)} ${name.padEnd(40)} ${dim}${why}${off}\n`;
  const section = (title: string, colour: string, rows: Row[]) => {
    io.out(`${colour}${bold}${title}${off}\n`);
    if (!rows.length) io.out(`  ${dim}(nothing)${off}\n`);
    for (const [kind, name, why] of rows) io.out(line(kind, name, why));
    io.out('\n');
  };

  io.out(apply ? `\n${bold}applying${off}\n\n` : `\n${bold}dry run — nothing will change${off}\n\n`);
  io.out(`${red}${bold}merged worktrees and branches (${CORE} step prune)${off}\n`);
  // worktrees the dry run says prune would take
  const taken = new Set<string>();
  const age = minAge ? [`--min-age=${minAge}`] : [];
  try {
    if (apply) core('step', 'prune', '--foreground', ...age);
    else {
      const r = capture(CORE, ['step', 'prune', '--dry-run', '--format=json', ...age], { cwd: root });
      io.out(r.stderr);
      for (const c of r.code ? [] : (JSON.parse(r.stdout) as Candidate[])) {
        if (c.kind === 'worktree' && c.path) taken.add(canonical(c.path));
        io.out(`○ ${c.branch ?? basename(c.path ?? '')}${c.kind === 'worktree' ? '' : ' (branch only)'} — ${c.reason} ${c.target}\n`);
      }
    }
  } finally {
    for (const p of locked) git('worktree', 'unlock', p);
  }
  for (const w of idle) {
    if (!existsSync(w.path) || taken.has(canonical(w.path))) continue;
    const why = stays(w);
    if (why) staying.push(['worktree', basename(w.path), why]);
  }
  io.out('\n');
  section('keeping (untouched)', green, staying);
  section('leftovers', red, going);

  if (!apply) {
    io.out(`${dim}pass --yes to apply, or name targets: wt clean <name>...${off}\n`);
    return 0;
  }
  // purge first: DerivedData is matched by the worktree path before the dir moves away
  purgeAll(finalPurge);
  forgetGoneRepos();
  if (finalLeftovers.length) {
    const t = trash(finalLeftovers, 'wt-clean');
    io.out(`removed ${finalLeftovers.length} leftover(s), ${t} deleting in the background\n`);
  }
  return 0;
}

export const stdio = (): Io => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  color: !!process.stdout.isTTY,
});
