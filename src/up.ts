import { spawn } from 'node:child_process';
import { existsSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { SELF, WT_HOME } from './env.ts';
import { derivedData, emuSerial, purgeDevices, removePortFile, upEmu, upSim } from './devices.ts';
import { summary } from './inspect.ts';
import { baseSync } from './base.ts';
import { readProcs, stopLeftovers } from './procs.ts';
import { remoteForget } from './remote.ts';
import { startWatcher } from './idle.ts';
import {
  defaultRepo,
  appWindow,
  offsetKey,
  mergedProfiles,
  profileFor,
  profileNames,
  registry,
  servicesOf,
  shareable,
  worktreePorts,
  type RepoProfile,
} from './profile.ts';
import { fwdEnv, loginShell, startRun, words } from './runs.ts';
import { startShare } from './share.ts';
import { listening, slotFor } from './slots.ts';
import { del, get, lock, names, put, runningUp, touch, unlock } from './state.ts';
import { newWindow, sessions, target, winState } from './tmux.ts';
import { buildDependencies } from './turbo.ts';
import { capture, die, now, ok, run, say, shq, sleep, tee, trash } from './util.ts';
import { canonical, findWorktree, repoHere, resolve, worktreeAt, type Wt } from './worktree.ts';

const stateLock = (n: string) => join(WT_HOME, n, 'state');

// the worktree's setup, then that of each service it runs, each once per worktree
async function setup(w: Wt, rp: RepoProfile, svcs: string[]) {
  const steps: [string, () => Promise<number>][] = [
    ['setup', () => rp.setup(w)],
    ...svcs.filter((s) => rp.services[s]?.setup).map((s): [string, () => Promise<number>] => [`setup.${s}`, () => {
      say(`setup: ${s}: ${rp.services[s].setup}`);
      return run('bash', ['-c', rp.services[s].setup!], { cwd: w.path });
    }]),
  ];
  for (const [key, step] of steps) {
    if (get(w.name, key) === '0') continue;
    put(w.name, key, 'running');
    const rc = await step();
    put(w.name, key, rc);
    if (rc) {
      say(`${key}: failed with exit ${rc}`);
      return false;
    }
  }
  return true;
}

// a slot's ports can be taken after allocation by servers wt does not own
function slotFree(w: Wt, rp: RepoProfile, slot: number, svcs: string[]) {
  if (['dev', 'share', ...svcs.filter((s) => rp.services[s]?.command).map(appWindow)].some((win) => winState(w.name, win) === 'alive')) return true;
  const ports = worktreePorts(rp, slot);
  return !svcs.some((s) => {
    const svc = rp.services[s];
    return svc?.port && !svc.fixed && [ports.addr(s), ports.listen(s)].some(listening);
  });
}

export function upRequest(args: string[], cwd = process.cwd()) {
  const current = worktreeAt(cwd);
  const repo = current?.repo ?? repoHere(cwd) ?? defaultRepo();
  const local = profileFor(repo, current?.path ?? repo);
  const known = new Set([...profileNames(local), ...Object.keys(local.services)]);
  const targets = args.flatMap((arg, index) => {
    if (known.has(arg)) return [];
    const w = findWorktree(arg, cwd);
    return w ? [{ w, index }] : [];
  });
  if (targets.length > 1) die('pass only one worktree selector');
  const w = targets[0]?.w ?? resolve(undefined, cwd);
  const rp = profileFor(w.repo, w.path);
  const profs: string[] = [];
  const own: string[] = [];
  for (const [index, arg] of args.entries()) {
    if (index === targets[0]?.index) continue;
    if (profileNames(rp).includes(arg)) profs.push(arg);
    else if (!rp.services[arg]?.share) die(`unknown profile or service: ${arg} (profiles: ${profileNames(rp).join(' ')})`);
    if (rp.services[arg]?.share) own.push(arg);
  }
  return { w, rp, profs, own };
}

export async function cmdUp(args: string[]) {
  const { w, rp, profs, own } = upRequest(args);
  const names = profileNames(rp).join(' ');
  if (!existsSync(w.path)) die(`no worktree at ${w.path} (profiles: ${names})`);
  // state and the tmux session are keyed by name alone
  const owner = get(w.name, 'repo');
  if (owner && owner !== w.repo) die(`${w.name} is taken by a worktree of ${owner}`);
  for (const a of profs) if (!profileNames(rp).includes(a)) die(`no profile ${a} in ${w.repo} (profiles: ${names})`);
  if (!profs.length && !get(w.name, 'profiles')) profs.push('code');
  const svcs = servicesOf(rp, mergedProfiles(get(w.name, 'profiles'), profs));
  for (const s of own) if (!shareable(rp, svcs).includes(s)) die(`${s} is not a shared service of this worktree's profiles, so it always runs here`);

  await lock(stateLock(w.name));
  let slot: number | undefined;
  let cur: string;
  try {
    // path first: clean takes an environment with a repo and no worktree for a leftover
    put(w.name, 'path', w.path);
    put(w.name, 'repo', w.repo);
    const ports: Record<string, number> = JSON.parse(get(w.name, 'ports') || '{}');
    for (const [k, s] of Object.entries(rp.services)) if (s.portOffset !== undefined) ports[offsetKey(k, s)] = s.portOffset;
    put(w.name, 'ports', JSON.stringify(ports));
    put(w.name, 'profiles', mergedProfiles(get(w.name, 'profiles'), profs));
    del(w.name, 'asleep');
    touch(w.name);
    if (own.length) put(w.name, 'own', [...new Set([...words(get(w.name, 'own')), ...own])].join(' '));
    cur = get(w.name, 'profiles');
    if (runningUp(w.name)) {
      say(`${w.name}: an up is already running and will pick up: ${cur}`);
      return 0;
    }
    if (cur === 'bare') {
      say(`${w.name}: bare, nothing to set up`);
      return 0;
    }
    if (servicesOf(rp, cur).length) slot = await slotFor(w.name);
    put(w.name, 'up.pid', `starting:${now()}`);
    newWindow(w, 'up', `WT_LOGIN=1${fwdEnv()} ${loginShell(`${shq(SELF)} _up ${w.name}`)}`);
  } finally {
    unlock(stateLock(w.name));
  }
  say(`${w.name}: starting ${cur}${slot ? ` on slot ${slot}` : ''}`);
  if (!process.stdout.isTTY) {
    say(`follow with: wt logs ${w.name} up -f`);
    return 0;
  }
  await followUp(w.name);
  return 0;
}

// prints the up window's log from now on until its pass ends
async function followUp(n: string) {
  const log = join(WT_HOME, n, 'up.log');
  const off = existsSync(log) ? statSync(log).size : 0;
  const t = spawn('tail', ['-c', `+${off + 1}`, '-F', log], { stdio: ['ignore', 'inherit', 'ignore'] });
  // an interrupted up must not leave its follower running
  process.on('SIGINT', () => {
    t.kill();
    process.exit(130);
  });
  while (runningUp(n)) await sleep(1000);
  await sleep(500);
  t.kill();
}

// orchestrates a worktree's profiles inside its tmux up window, repeating while profiles
// were added during a pass
export async function cmdInternalUp(name: string) {
  const w = resolve(name);
  const rp = profileFor(w.repo, w.path);
  put(w.name, 'up.pid', process.pid);
  tee(join(WT_HOME, w.name, 'up.log'));
  let rc: number;
  for (;;) {
    rc = 0;
    const snap = get(w.name, 'profiles');
    const svcs = servicesOf(rp, snap);
    say(`up: ${snap}`);
    if (!(await setup(w, rp, svcs))) rc = 1;
    else if (svcs.length) {
      let slot = await slotFor(w.name);
      if (!slotFree(w, rp, slot, svcs)) {
        say(`slot ${slot}: a port was taken by another process, moving to a free slot`);
        del(w.name, 'slot');
        slot = await slotFor(w.name);
      }
      const shared = shareable(rp, svcs);
      const direct = svcs.filter((s) => !shared.includes(s));
      const apps = direct.filter((s) => rp.services[s]?.command);
      const runs = ['dev', ...shared, ...apps.map(appWindow)];
      const ports = worktreePorts(rp, slot);
      const roots = apps.map((s) => rp.services[s].pkg).filter((p): p is string => !!p);
      if (!(await buildDependencies(w.path, roots))) rc = 1;
      else {
        if (!(await startRun(w, w.name, rp, 'dev', direct, ports, runs))) rc = 1;
        for (const s of apps) if (!(await startRun(w, w.name, rp, appWindow(s), [s], ports, runs))) rc = 1;
        if (shared.length) startShare(w);
        startWatcher(w);
        const devices = svcs.map((s) => rp.services[s]?.device);
        if (devices.includes('sim') && !(await upSim(w, rp, slot))) rc = 1;
        if (devices.includes('emu') && !(await upEmu(w, rp, slot))) rc = 1;
      }
    }
    await lock(stateLock(w.name));
    const done = rc !== 0 || get(w.name, 'profiles') === snap;
    if (done) del(w.name, 'up.pid');
    unlock(stateLock(w.name));
    if (done) break;
  }
  say(rc ? 'up: failed, see above' : `up: ready — ${summary(w.name)}`);
  if (!rc) {
    const ports = worktreePorts(rp, Number(get(w.name, 'slot')));
    for (const s of servicesOf(rp, get(w.name, 'profiles'))) if (rp.services[s]?.port) say(`${s}: http://localhost:${ports.addr(s)}`);
  }
  return rc;
}

export function cmdDown(name?: string, quiet = false) {
  const w = resolve(name);
  const tell = quiet ? () => {} : say;
  if (ok('tmux', ['kill-session', '-t', target(w.name)])) tell(`${w.name}: stopped tmux session`);
  del(w.name, 'up.pid', 'shares', 'share.pid');
  baseSync(profileFor(w.repo));
  const u = get(w.name, 'sim');
  if (u) removePortFile(profileFor(w.repo, w.path).mobile, u);
  if (u && ok('xcrun', ['simctl', 'shutdown', u])) tell(`${w.name}: shut down simulator`);
  if (get(w.name, 'emu')) {
    const s = emuSerial(w.name);
    if (s && ok('adb', ['-s', s, 'emu', 'kill'])) tell(`${w.name}: shut down emulator`);
  }
  return 0;
}

// the environment whose worktree is at path
const stateAt = (path: string) => names().find((n) => get(n, 'path') && canonical(get(n, 'path')) === canonical(path));

interface Place {
  path: string;
  // the worktree's environment
  name?: string;
}

// stops what runs in the worktree at path: the tmux session of its environment n and the
// processes agents left behind
export const stopWorktree = (path: string, n?: string) => stopWorktrees([{ path, name: n }]);

function stopWorktrees(ws: Place[]) {
  // wt's own processes are told apart only while their tmux session is there
  const own = new Set(readProcs().filter((p) => p.own).map((p) => p.pid));
  const live = sessions();
  for (const { name } of ws) if (name && live.has(name)) capture('tmux', ['kill-session', '-t', target(name)]);
  stopLeftovers(ws.map((w) => w.path), readProcs().map((p) => ({ ...p, own: p.own || own.has(p.pid) })));
}

// everything wt owns for the worktree at path: tmux session, processes, simulator, avd,
// DerivedData, state. n names its environment when the state predates saved paths
export const purge = (path: string, n = stateAt(path)) => purgeAll([{ path, name: n }]);

// purge for any number of worktrees, looking at the machine's processes and builds once
export function purgeAll(ws: Place[]) {
  if (!ws.length) return;
  if (ws.some((w) => !isAbsolute(w.path))) die('purge needs an absolute worktree path');
  for (const w of ws) remoteForget(w.path);
  stopWorktrees(ws);
  const envs = ws.flatMap((w) => w.name ?? []);
  const paths = envs.flatMap(purgeDevices);
  for (const d of derivedData()) if (ws.some((w) => d.workspace.startsWith(`${w.path}/`))) paths.push(d.dir);
  trash(paths);
  const repos = new Set(envs.map((n) => get(n, 'repo')));
  for (const n of envs) rmSync(join(WT_HOME, n), { recursive: true, force: true });
  for (const rp of registry) if (rp.repo && repos.has(rp.repo)) baseSync(rp);
}
