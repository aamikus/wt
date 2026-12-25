import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ageMs, clean, type Facts, type Io } from '../src/clean.ts';
import { registry, type RepoProfile } from '../src/profile.ts';
import type { WorktreeEntry } from '../src/inspect.ts';
import { field, payload } from '../src/hooks.ts';
import { upRequest } from '../src/up.ts';
import { completions } from '../src/complete.ts';
import { changedFiles } from '../src/turbo.ts';

// real paths, as git and desktop sessions report them
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'wt-git-')));

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  if (r.exitCode) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function commit(cwd: string, file: string) {
  writeFileSync(join(cwd, file), file);
  git(cwd, 'add', file);
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', file);
  return git(cwd, 'rev-parse', 'HEAD');
}

// a clone of a bare origin with main pushed; worktrees go under .worktrees
function repo() {
  const d = tmp();
  git(d, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(d, 'clone', '-q', join(d, 'origin.git'), 'repo');
  const r = join(d, 'repo');
  git(r, 'checkout', '-q', '-b', 'main');
  commit(r, 'base');
  git(r, 'push', '-q', '-u', 'origin', 'main');
  git(r, 'remote', 'set-head', 'origin', 'main');
  return r;
}

const wtDir = (r: string, n: string) => join(r, '.worktrees', n);

function worktree(r: string, n: string) {
  git(r, 'worktree', 'add', '-q', '-b', n, wtDir(r, n), 'main');
  return wtDir(r, n);
}

function io() {
  let text = '';
  const o: Io & { text: () => string } = {
    out: (s) => void (text += s),
    err: (s) => void (text += s),
    color: false,
    text: () => text,
  };
  return o;
}

const row = (text: string, kind: string, name: string) =>
  text
    .split('\n')
    .find((l) => new RegExp(`^${kind}\\s+${name}\\s`).test(l.trim()))
    ?.replace(/\s+/g, ' ')
    .trim();

describe('clean', () => {
  let r: string;
  let facts: Partial<Facts>;
  const home = process.env.WT_HOME!;
  const pruned = (text: string, name: string) => new RegExp(`^○ ${name} `, 'm').test(text);
  const locks = () => git(r, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('locked'));

  beforeAll(() => {
    r = repo();
    // merged by ancestry
    commit(worktree(r, 'merged'), 'm');
    git(r, 'merge', '-q', '--ff-only', 'merged');
    // squash-merged: main holds the same change as a different commit
    commit(worktree(r, 'squashed'), 's');
    git(r, 'cherry-pick', '-n', 'squashed');
    git(r, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'squash');
    git(r, 'push', '-q', 'origin', 'main');
    // never pushed
    commit(worktree(r, 'local'), 'l');
    // merged but dirty, and merged but someone works in it
    worktree(r, 'dirty');
    writeFileSync(join(wtDir(r, 'dirty'), 'scratch'), 'x');
    worktree(r, 'busy');
    worktree(r, 'agent');
    // its pull request was squash-merged and main moved on; the other one got a commit after that
    commit(worktree(r, 'pr'), 'p');
    commit(worktree(r, 'pr-more'), 'q');
    // a leftover dir that is not a worktree, and an environment whose worktree is gone
    mkdirSync(wtDir(r, 'orphan'), { recursive: true });
    mkdirSync(join(home, 'ghost'), { recursive: true });
    writeFileSync(join(home, 'ghost/repo'), `${r}\n`);
    // environments whose whole repo is gone, and one on a volume that is not mounted
    for (const [n, at] of [['lost-1', '/nowhere/a'], ['lost-2', '/nowhere/b'], ['away', '/Volumes/wt-no-such-volume/a']]) {
      mkdirSync(join(home, n), { recursive: true });
      writeFileSync(join(home, n, 'repo'), `${at}\n`);
      writeFileSync(join(home, n, 'path'), `${at}/.worktrees/${n}\n`);
    }
    writeFileSync(join(home, 'repos'), `${r}\n/nowhere/a\n${r}\n`);
    // DerivedData whose workspaces are gone: a stale one, and a builder's build cache
    const dd = tmp();
    mkdirSync(join(dd, 'Stale-abc'));
    mkdirSync(join(dd, 'wt-builder'));
    registry.push({ repo: '/nowhere', mobile: { builderDerived: join(dd, 'wt-builder') } } as unknown as RepoProfile);
    facts = {
      procs: [
        { pid: '7', ppid: '5', cmd: 'agy', tty: '??', cwd: wtDir(r, 'agent'), own: false },
        // a server nobody runs any more and one of wt's own keep nothing
        { pid: '8', ppid: '1', cmd: 'node', tty: '??', cwd: wtDir(r, 'merged'), own: false },
        { pid: '9', ppid: '5', cmd: 'node', tty: 'ttys001', cwd: wtDir(r, 'squashed'), own: true },
      ],
      derived: ['Stale-abc', 'wt-builder'].map((d) => ({ dir: join(dd, d), workspace: join(dd, 'gone', d, 'App.xcworkspace') })),
      prs: (branch) =>
        branch === 'pr' ? [{ number: 5, headRefOid: git(r, 'rev-parse', 'pr'), mergeCommit: { oid: git(r, 'rev-parse', 'origin/main') }, mergedAt: '2020-01-01T00:00:00Z' }]
        : branch === 'pr-more' ? [{ number: 6, headRefOid: git(r, 'rev-parse', 'main'), mergeCommit: { oid: git(r, 'rev-parse', 'origin/main') }, mergedAt: '2020-01-01T00:00:00Z' }]
        : [],
      sessions: [{ title: 'busy one', cwd: wtDir(r, 'busy'), branches: [], folders: [], active: 0 }],
    };
  });

  afterAll(() => {
    registry.pop();
  });

  test('the dry run keeps worktrees in use, lists what prune and the leftovers would take, and changes nothing', async () => {
    const o = io();
    expect(await clean(['--no-fetch', '--min-age=0s'], r, o, facts)).toBe(0);
    const t = o.text();
    expect(t).toContain('dry run — nothing will change');
    expect(row(t, 'worktree', 'busy')).toBe('worktree busy in use — session "busy one" is not archived');
    expect(row(t, 'worktree', 'agent')).toBe('worktree agent in use — agy (pid 7) is running in it');
    for (const n of ['merged', 'squashed']) expect(pruned(t, n)).toBe(true);
    for (const n of ['local', 'dirty', 'busy', 'agent']) expect(pruned(t, n)).toBe(false);
    expect(pruned(t, 'pr')).toBe(true);
    expect(pruned(t, 'merged') && row(t, 'worktree', 'merged')).toBeUndefined();
    expect(row(t, 'worktree', 'local')).toBe('worktree local 1 commit not in origin/main');
    expect(row(t, 'worktree', 'pr-more')).toBe('worktree pr-more 1 commit not in origin/main');
    expect(row(t, 'worktree', 'dirty')).toBe('worktree dirty 1 uncommitted: scratch');
    expect(row(t, 'wt env', '2')).toBe('wt env 2 of deleted repos lost-1, lost-2');
    expect(row(t, 'orphan dir', 'orphan')).toStartWith('orphan dir orphan not a git worktree,');
    expect(row(t, 'wt env', 'ghost')).toStartWith('wt env ghost worktree gone');
    expect(row(t, 'derived', 'Stale-abc')).toBeDefined();
    expect(row(t, 'derived', 'wt-builder')).toBeUndefined();
    expect(existsSync(wtDir(r, 'merged'))).toBe(true);
    expect(locks()).toEqual([]);
  });

  test('scan mode refuses when the session files cannot be read', async () => {
    const o = io();
    expect(await clean(['--no-fetch'], r, o, { ...facts, sessions: undefined })).toBe(1);
    expect(o.text()).toContain('cannot read desktop sessions');
  });

  test('a named dirty worktree is refused, then removed with --force', async () => {
    expect(await clean(['dirty'], r, io(), facts)).toBe(1);
    expect(existsSync(wtDir(r, 'dirty'))).toBe(true);
    expect(await clean(['dirty', '--force'], r, io(), facts)).toBe(0);
    expect(existsSync(wtDir(r, 'dirty'))).toBe(false);
  });

  test('an unknown name is refused', async () => {
    const o = io();
    expect(await clean(['nope'], r, o, facts)).toBe(1);
    expect(o.text()).toContain('No branch named nope');
  });

  test('--yes removes the merged worktrees and leftovers, keeps the rest, and leaves no lock', async () => {
    expect(await clean(['--yes', '--no-fetch', '--min-age=0s'], r, io(), facts)).toBe(0);
    for (const gone of ['merged', 'squashed', 'orphan', 'pr']) expect(existsSync(wtDir(r, gone))).toBe(false);
    for (const kept of ['local', 'busy', 'agent', 'pr-more']) expect(existsSync(wtDir(r, kept))).toBe(true);
    const branches = git(r, 'for-each-ref', '--format=%(refname:short)', 'refs/heads');
    expect(branches.split('\n').sort()).toEqual(['agent', 'busy', 'local', 'main', 'pr-more']);
    for (const gone of ['ghost', 'lost-1', 'lost-2']) expect(existsSync(join(home, gone))).toBe(false);
    expect(existsSync(join(home, 'away'))).toBe(true);
    expect(readFileSync(join(home, 'repos'), 'utf8')).toBe(`${r}\n`);
    expect(existsSync(facts.derived![0].dir)).toBe(false);
    expect(existsSync(facts.derived![1].dir)).toBe(true);
    expect(locks()).toEqual([]);
  }, 20_000);
});

describe('clean and merged pull requests', () => {
  const pr = (r: string, branch: string, more: object = {}) => ({ number: 7, headRefOid: git(r, 'rev-parse', branch), mergeCommit: { oid: git(r, 'rev-parse', 'origin/main') }, mergedAt: '2020-01-01T00:00:00Z', ...more });
  const none: Partial<Facts> = { procs: [], derived: [], sessions: [] };
  const run = async (r: string, prs: Facts['prs'], args = ['--yes', '--min-age=0s'], more: Partial<Facts> = {}) => {
    const o = io();
    await clean(['--no-fetch', ...args], r, o, { ...none, prs, ...more });
    return o.text();
  };
  const has = (r: string, b: string) => git(r, 'branch', '--list', b) !== '';

  test('a new worktree on a branch merged long ago stays until it is old enough itself', async () => {
    const r = repo();
    for (const n of ['one', 'two', 'three']) commit(worktree(r, n), n);
    const t = await run(r, (b) => [pr(r, b)], ['--yes']);
    for (const n of ['one', 'two', 'three']) {
      expect(row(t, 'worktree', n)).toBe(`worktree ${n} younger than 1d`);
      expect(existsSync(wtDir(r, n))).toBe(true);
    }
  });

  test('one goes only when its merge commit is on main, whatever branch it was merged into', async () => {
    const r = repo();
    for (const n of ['landed', 'waiting', 'unknown', 'undated']) commit(worktree(r, n), n);
    const more: Record<string, object> = { landed: {}, waiting: { mergeCommit: { oid: git(r, 'rev-parse', 'waiting') } }, unknown: { mergeCommit: null }, undated: { mergedAt: '' } };
    const t = await run(r, (b) => [pr(r, b, more[b])]);
    expect(existsSync(wtDir(r, 'landed'))).toBe(false);
    expect(has(r, 'landed')).toBe(false);
    for (const n of ['waiting', 'unknown']) expect(row(t, 'worktree', n)).toBe(`worktree ${n} 1 commit not in origin/main`);
    expect(existsSync(wtDir(r, 'undated'))).toBe(true);
  });

  test('a worktree switched to another branch meanwhile stays', async () => {
    const r = repo();
    commit(worktree(r, 'old-name'), 'o');
    await run(r, (b) => {
      const merged = [pr(r, b)];
      git(wtDir(r, b), 'checkout', '-q', '-b', 'new-name');
      return merged;
    });
    expect(existsSync(wtDir(r, 'old-name'))).toBe(true);
  });

  test('work that starts while GitHub is asked keeps the worktree and its branch', async () => {
    const r = repo();
    commit(worktree(r, 'racy'), 'a');
    const t = await run(r, (b) => {
      const merged = [pr(r, b)];
      commit(wtDir(r, b), 'later');
      return merged;
    });
    expect(row(t, 'worktree', 'racy')).toBe('worktree racy changed while this ran');
    expect(existsSync(join(wtDir(r, 'racy'), 'later'))).toBe(true);
  });

  test('GitHub out of reach, a dirty tree and a hidden untracked file all keep it', async () => {
    const r = repo();
    commit(worktree(r, 'done'), 'd');
    const t = await run(r, () => undefined);
    expect(t).toContain('GitHub cannot be asked');
    git(r, 'config', 'status.showUntrackedFiles', 'no');
    writeFileSync(join(wtDir(r, 'done'), 'note'), 'x');
    expect(row(await run(r, (b) => [pr(r, b)]), 'worktree', 'done')).toBe('worktree done 1 uncommitted: note');
    expect(existsSync(wtDir(r, 'done'))).toBe(true);
  });

  test('ages read as wtcore reads them, and anything else is refused', async () => {
    expect(['0', '30m', '1d', '3days', '2 weeks', '1h30m'].map((s) => ageMs(s)! / 60_000)).toEqual([0, 30, 1440, 4320, 20160, 90]);
    for (const s of ['', 'soon', '3', '1d!', '5ms']) expect(ageMs(s)).toBeUndefined();
    expect(await clean(['--min-age=soon'], repo(), io(), none)).toBe(2);
  });
});

describe('changed files', () => {
  const save = (cwd: string, files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(cwd, f, '..'), { recursive: true });
      writeFileSync(join(cwd, f), text);
    }
  };
  const record = (cwd: string, files: Record<string, string>) => {
    save(cwd, files);
    git(cwd, 'add', ...Object.keys(files));
    git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'change');
  };
  const changed = async (cwd: string) =>
    (await changedFiles(cwd, git(cwd, 'merge-base', 'HEAD', 'origin/main'), 'origin/main'))?.sort();

  // a branch and a pushed main that both changed apps/mobile/shared since they parted
  function diverged() {
    const r = repo();
    record(r, { 'apps/mobile/shared': 'base' });
    git(r, 'push', '-q', 'origin', 'main');
    const p = worktree(r, 'feature');
    record(p, { 'apps/mobile/x': 'branch', 'apps/mobile/shared': 'branch' });
    record(r, { 'apps/backend/y': 'main', 'apps/mobile/shared': 'main' });
    git(r, 'push', '-q', 'origin', 'main');
    return p;
  }

  const conflict = (p: string) => {
    expect(() => git(p, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', 'origin/main')).toThrow();
    expect(git(p, 'diff', '--name-only', '--diff-filter=U')).toBe('apps/mobile/shared');
  };

  test("a merge stopped on conflicts does not count main's files as the branch's", async () => {
    const p = diverged();
    conflict(p);
    expect(await changed(p)).toEqual(['apps/mobile/shared', 'apps/mobile/x']);
  });

  test('a file both sides changed counts while its resolution differs from main', async () => {
    const p = diverged();
    conflict(p);
    save(p, { 'apps/mobile/shared': 'both' });
    git(p, 'add', 'apps/mobile/shared');
    expect(await changed(p)).toEqual(['apps/mobile/shared', 'apps/mobile/x']);
    git(p, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'merge');
    expect(await changed(p)).toEqual(['apps/mobile/shared', 'apps/mobile/x']);
  });

  test('without a merge, committed, uncommitted and untracked branch edits count and unmerged main changes do not', async () => {
    const p = diverged();
    save(p, { 'apps/mobile/x': 'edited', base: 'edited', 'apps/mobile/new': 'untracked' });
    expect(await changed(p)).toEqual(['apps/mobile/new', 'apps/mobile/shared', 'apps/mobile/x', 'base']);
  });
});

describe('hooks', () => {
  const main = join(import.meta.dir, '../src/main.ts');
  const hook = (event: string, input: object) =>
    Bun.spawnSync([process.execPath, main, 'hook', event], { stdin: Buffer.from(JSON.stringify(input)), env: process.env });

  const alive = (pid: number) => Bun.spawnSync(['kill', '-0', String(pid)]).exitCode === 0;

  test('payload fields: the first non-empty string wins', () => {
    const j = payload('{"worktree_path":"","path":"/p","n":1}');
    expect(field(j, 'worktree_path', 'path')).toBe('/p');
    expect(field(j, 'n')).toBeUndefined();
    expect(payload('not json')).toEqual({});
  });

  test('create prints only the new path, branches off freshly fetched origin, and copies .worktreeinclude', async () => {
    const r = repo();
    writeFileSync(join(r, '.gitignore'), '.env.local\n');
    writeFileSync(join(r, '.env.local'), 'SECRET=1\n');
    writeFileSync(join(r, '.worktreeinclude'), '.env.local\n');
    // origin moves on after the clone last fetched
    const other = join(r, '..', 'other');
    git(join(r, '..'), 'clone', '-q', 'origin.git', 'other');
    const ahead = commit(other, 'ahead');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    const res = hook('create', { name: 'feat', cwd: r });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString()).toBe(`${wtDir(r, 'feat')}\n`);
    expect(git(wtDir(r, 'feat'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
    expect(git(r, 'rev-parse', 'feat')).toBe(ahead);
    // the copy runs as a background post-start hook
    const env = join(wtDir(r, 'feat'), '.env.local');
    for (let i = 0; i < 50 && !existsSync(env); i++) await Bun.sleep(100);
    expect(readFileSync(env, 'utf8')).toBe('SECRET=1\n');
    // the folder of worktrees stays out of the repo's status
    for (let i = 0; i < 50 && !existsSync(wtDir(r, '.gitignore')); i++) await Bun.sleep(100);
    expect(git(r, 'status', '--porcelain')).not.toContain('.worktrees');
  }, 20_000);

  test('create checks out a branch that already exists', () => {
    const r = repo();
    git(r, 'branch', 'old');
    const res = hook('create', { name: 'old', cwd: r });
    expect(res.exitCode).toBe(0);
    expect(git(wtDir(r, 'old'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('old');
  });

  test('remove takes a merged worktree with its branch, and refuses a dirty one but stops what runs in it', async () => {
    const r = repo();
    const merged = worktree(r, 'gone');
    expect(hook('remove', { worktree_path: merged }).exitCode).toBe(0);
    expect(existsSync(merged)).toBe(false);
    expect(git(r, 'branch', '--list', 'gone')).toBe('');
    const dirty = worktree(r, 'kept');
    writeFileSync(join(dirty, 'scratch'), 'x');
    // a server an agent left running in it: its parent is gone and it has no terminal
    const left = Number(Bun.spawnSync(['python3', '-c', 'import subprocess; print(subprocess.Popen(["sleep", "60"], start_new_session=True, stdout=subprocess.DEVNULL).pid)'], { cwd: dirty }).stdout.toString());
    expect(hook('remove', { worktree_path: dirty }).exitCode).toBe(1);
    expect(existsSync(dirty)).toBe(true);
    for (let i = 0; i < 20 && alive(left); i++) await Bun.sleep(100);
    expect(alive(left)).toBe(false);
  });

  test('a prompt wakes an environment the idle watcher stopped, and ignores a worktree without one', () => {
    const r = repo();
    const p = worktree(r, 'sleepy');
    const st = join(process.env.WT_HOME!, 'sleepy');
    mkdirSync(st, { recursive: true });
    for (const [k, v] of [['repo', r], ['path', p], ['profiles', 'bare'], ['asleep', '1']]) writeFileSync(join(st, k), `${v}\n`);
    const res = hook('prompt', { cwd: p });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString()).toContain('restarting in the background');
    expect(existsSync(join(st, 'asleep'))).toBe(false);
    expect(existsSync(join(st, 'active'))).toBe(true);
    const bare = worktree(r, 'plain');
    expect(hook('prompt', { cwd: bare }).stdout.toString()).toBe('');
    expect(existsSync(join(process.env.WT_HOME!, 'plain'))).toBe(false);
  });

  test('create without a name fails', () => {
    const res = hook('create', { cwd: '/tmp' });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toContain('hook create: the payload has no name');
  });
});

describe('discovery', () => {
  const main = join(import.meta.dir, '../src/main.ts');
  const wt = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, main, ...args], { cwd, env: process.env });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  // the rows under a repo's heading
  const section = (text: string, repo: string) => {
    const ls = text.split('\n');
    const i = ls.indexOf(repo);
    if (i < 0) return [];
    const end = ls.indexOf('', i);
    return ls.slice(i + 1, end < 0 ? undefined : end).map((l) => l.trim().replace(/\s+/g, ' '));
  };

  // a worktree another tool made, outside .worktrees
  function foreign(name: string) {
    const r = repo();
    const p = join(r, '..', 'elsewhere', name);
    git(r, 'worktree', 'add', '-q', '-b', name, p, 'main');
    return { r, p };
  }

  test('ls lists a worktree wt keeps no state for once wt has run in its repo', () => {
    const { r } = foreign('disc-ls');
    const away = tmp();
    expect(section(wt(away, 'ls').out, r)).toEqual([]);
    expect(wt(r, 'ls').code).toBe(0);
    expect(section(wt(away, 'ls').out, r)).toEqual(['disc-ls - - not set up']);
  }, 20_000);

  test('ls --json gives each worktree with its environment, or none', () => {
    const { r, p } = foreign('disc-json');
    mkdirSync(join(r, 'x/.git'), { recursive: true });
    const st = join(process.env.WT_HOME!, 'disc-json-env');
    mkdirSync(st, { recursive: true });
    for (const [k, v] of [['repo', r], ['path', `${r}/x`], ['profiles', 'code'], ['setup', '0'], ['asleep', '1700000000']]) writeFileSync(join(st, k), `${v}\n`);
    const res = wt(r, 'ls', '--json');
    expect(res.code).toBe(0);
    const data = JSON.parse(res.out) as { worktrees: WorktreeEntry[]; bases: unknown[] };
    expect(data.worktrees.find((w) => w.name === 'disc-json')).toEqual({
      repo: r,
      name: 'disc-json',
      path: p,
      branch: 'disc-json',
      head: git(p, 'rev-parse', 'HEAD'),
      detached: false,
      profiles: [],
      setup: null,
      asleep: null,
      services: [],
    });
    expect(data.worktrees.find((w) => w.name === 'disc-json-env')).toEqual({
      repo: r,
      name: 'disc-json-env',
      path: `${r}/x`,
      profiles: ['code'],
      setup: 'ok',
      asleep: 1700000000,
      services: [],
    });
    expect(data.bases).toEqual([]);
  }, 20_000);

  test('the main checkout resolves from inside it, a non-repo does not', () => {
    const { r } = foreign('disc-none');
    expect(wt(r, 'path').out).toBe(`${r}\n`);
    mkdirSync(join(r, 'sub'));
    expect(wt(join(r, 'sub'), 'path').out).toBe(`${r}\n`);
    expect(wt(tmp(), 'path').code).toBe(1);
  });

  test('git discovers arbitrary paths with duplicate basenames and slash-containing branches', () => {
    const r = repo();
    const first = join(tmp(), 'first', 'apps');
    const second = join(tmp(), 'second', 'apps');
    git(r, 'worktree', 'add', '-q', '-b', 'feature/first', first, 'main');
    git(r, 'worktree', 'add', '-q', '-b', 'feature/second', second, 'main');
    const data = JSON.parse(wt(r, 'ls', '--json').out) as { worktrees: WorktreeEntry[] };
    const entries = data.worktrees.filter((w) => w.repo === r);
    expect(entries).toHaveLength(2);
    expect(entries.find((w) => w.path === first)?.branch).toBe('feature/first');
    expect(entries.find((w) => w.path === second)?.branch).toBe('feature/second');
    expect(new Set(entries.map((w) => w.name)).size).toBe(2);
    expect(wt(r, 'ls').out).toContain('feature/first');
    expect(wt(r, 'path', 'feature/second').out).toBe(`${second}\n`);
    expect(wt(tmp(), 'path', 'feature/second').out).toBe(`${second}\n`);
    mkdirSync(join(first, 'nested'));
    expect(wt(join(first, 'nested'), 'path').out).toBe(`${first}\n`);
    expect(wt(r, 'path', 'apps').code).toBe(1);
  });

  test('unknown selectors fail instead of inventing a worktree path', () => {
    const { r } = foreign('known-selector');
    const result = wt(r, 'path', 'unknown-selector');
    expect(result.code).toBe(1);
    expect(result.err).toContain('unknown worktree');
  });

  test('saved environments are joined by path without duplicating git entries', () => {
    const { r, p } = foreign('joined-path');
    const st = join(process.env.WT_HOME!, 'saved-environment');
    mkdirSync(st, { recursive: true });
    for (const [k, v] of [['repo', r], ['path', p], ['profiles', 'code'], ['setup', '0']]) writeFileSync(join(st, k), `${v}\n`);
    const data = JSON.parse(wt(r, 'ls', '--json').out) as { worktrees: WorktreeEntry[] };
    expect(data.worktrees.filter((w) => w.path === p)).toHaveLength(1);
    expect(data.worktrees.find((w) => w.path === p)?.name).toBe('saved-environment');
    expect(wt(r, 'path', 'joined-path').out).toBe(`${p}\n`);
  });

  test('up selects checkout app services instead of inventing another worktree', () => {
    const r = repo();
    const p = worktree(r, 'service-selection');
    mkdirSync(join(p, 'apps', 'retell'), { recursive: true });
    writeFileSync(join(p, 'apps', 'retell', 'package.json'), JSON.stringify({ name: '@test/retell', scripts: { dev: 'next dev' } }));
    registry.push({
      repo: r, name: 'service-selection', profiles: { code: [] }, services: {}, logs: 'turbo',
      setup: async () => 0,
      dev: () => '',
    });
    const selected = upRequest(['retell'], p);
    expect(selected.w.path).toBe(p);
    expect(selected.profs).toEqual(['retell']);
    expect(selected.rp.services.retell.pkg).toBe('@test/retell');
    expect(() => upRequest(['typo-service'], p)).toThrow('unknown profile or service');
    expect(upRequest(['service-selection', 'retell'], r).w.path).toBe(p);
    const main = upRequest(['code'], r);
    expect(main.w).toMatchObject({ repo: r, path: r, name: basename(r) });
    expect(main.profs).toEqual(['code']);
  });

  test('completion offers the current repo only: worktrees by ls label, the profile builder hidden, and inside a worktree only its keywords for up', () => {
    const r = repo();
    const other = repo();
    const p = worktree(r, 'complete-here');
    const renamed = wtDir(r, 'complete-dir');
    git(r, 'worktree', 'add', '-q', '-b', 'complete/branch', renamed, 'main');
    const builder = join(tmp(), 'builder');
    git(r, 'worktree', 'add', '-q', '--detach', builder, 'main');
    const base = join(tmp(), 'base');
    git(r, 'worktree', 'add', '-q', '--detach', base, 'main');
    worktree(other, 'complete-elsewhere');
    registry.push({
      repo: r, name: 'complete', profiles: { ios: ['sim'] }, services: { sim: { device: 'sim' } }, logs: 'turbo', base,
      setup: async () => 0,
      dev: () => '',
      mobile: { builder } as RepoProfile['mobile'],
    });
    expect(completions(['cd'], r).sort()).toEqual(['complete-here', 'complete/branch']);
    expect(completions(['up'], r)).toEqual(['complete/branch', 'complete-here', 'bare', 'code', 'ios']);
    expect(completions(['up'], p)).toEqual(['bare', 'code', 'ios']);
    expect(completions(['up', 'ios'], p)).toEqual(['bare', 'code']);
    expect(completions(['up', 'complete/branch'], r)).toEqual(['bare', 'code', 'ios']);
    expect(completions(['cd'], p).sort()).toEqual(['complete-here', 'complete/branch']);
  });

  test('a worktree directory named after its repo, as codex lays them out, is named after its parent', () => {
    const r = repo();
    const p = join(tmp(), 'feature-x', basename(r));
    git(r, 'worktree', 'add', '-q', '-b', 'codex/feature-x', p, 'main');
    expect(wt(r, 'path', 'feature-x').out).toBe(`${p}\n`);
  });

  test('git metadata survives detached, locked and missing worktree directories', () => {
    const r = repo();
    const p = join(tmp(), 'space in path');
    git(r, 'worktree', 'add', '-q', '--detach', p, 'main');
    git(r, 'worktree', 'lock', '--reason', 'test lock', p);
    const first = JSON.parse(wt(r, 'ls', '--json').out) as { worktrees: WorktreeEntry[] };
    expect(first.worktrees.find((w) => w.path === p)).toMatchObject({ detached: true, locked: 'test lock', head: git(r, 'rev-parse', 'HEAD') });
    git(r, 'worktree', 'unlock', p);
    rmSync(p, { recursive: true });
    const next = JSON.parse(wt(r, 'ls', '--json').out) as { worktrees: WorktreeEntry[] };
    expect(next.worktrees.find((w) => w.path === p)?.prunable).toBeString();
  });

  test('a bare repository owns its linked worktrees without a .git directory assumption', () => {
    const r = repo();
    const bare = join(r, '..', 'origin.git');
    const p = join(tmp(), 'bare-linked');
    git(bare, 'worktree', 'add', '-q', '-b', 'bare/feature', p, 'main');
    expect(wt(p, 'path').out).toBe(`${p}\n`);
    expect(wt(p, 'path', 'bare/feature').out).toBe(`${p}\n`);
  });
});
