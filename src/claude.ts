// all wt knows of Claude: the sessions its desktop app and its cli keep, one set per profile
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HOME } from './env.ts';
import { under } from './procs.ts';
import { capture, lines } from './util.ts';

export interface Session {
  title: string;
  cwd: string;
  branches: string[];
  // folders its shell works in, which can differ from cwd
  folders: string[];
  // when it last did something or was looked at, in epoch seconds
  active: number;
}

// the existing `sub` folders of every directory in parent named prefix*, one per profile
const profileDirs = (parent: string, prefix: string, sub: string) =>
  existsSync(parent)
    ? readdirSync(parent)
        .filter((d) => d.startsWith(prefix))
        .map((d) => join(parent, d, sub))
        .filter((d) => existsSync(d))
    : [];

const APP_SUPPORT = 'Library/Application Support';
const SESSIONS = 'claude-code-sessions';
// the desktop sessions' folders, as a message names them
export const SESSIONS_AT = `~/${APP_SUPPORT}/Claude*/${SESSIONS}`;

export const sessionDirs = (home = HOME) => profileDirs(join(home, APP_SUPPORT), 'Claude', SESSIONS);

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

// desktop sessions of every app profile say when they last acted or were focused; a cli
// session's transcript sits under its starting directory, so only one started in dir is found
export function sessionAt(dir: string, home = HOME) {
  // one profile's unreadable file must not hide the other profiles' sessions
  const desk = sessionDirs(home)
    .flatMap((d) => readSessions([d]) ?? [])
    .filter((s) => under(s.cwd, dir) || s.folders.some((f) => under(f, dir)))
    .map((s) => s.active);
  const cli = profileDirs(home, '.claude', join('projects', dir.replace(/[^A-Za-z0-9]/g, '-'))).flatMap((t) =>
    readdirSync(t, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => statSync(join(t, f)).mtimeMs / 1000),
  );
  return Math.floor(Math.max(0, ...desk, ...cli));
}
