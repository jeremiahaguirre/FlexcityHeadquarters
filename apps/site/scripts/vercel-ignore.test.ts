import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';

const { matchesGlob } = posix;
import { afterEach, describe, expect, it } from 'vitest';

/**
 * vercel-ignore.sh (vercel.json's ignoreCommand), run against throwaway repositories laid out like this
 * one: exit 0 skips the Vercel build, exit 1 builds. And vercel.json keeps CI-only stack branches from
 * creating deployments at all.
 */
const SITE = resolve(__dirname, '..');
const SCRIPT = join(SITE, 'scripts/vercel-ignore.sh');
let repo = '';

const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd: repo, stdio: 'pipe' }).toString().trim();
const write = (file: string, text: string) => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};
const commit = (file: string, text: string) => {
  write(file, text);
  git('add', '-A');
  git('commit', '-q', '-m', file);
  return git('rev-parse', 'HEAD');
};
/** Runs the script from apps/site, as Vercel does, and returns its exit code. */
const run = (env: Record<string, string>) => {
  // The script itself stays outside the throwaway repository, so it is never part of a diff.
  const vars: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: repo, GIT_CONFIG_NOSYSTEM: '1', ...env };
  const r = spawnSync('bash', [SCRIPT], { cwd: join(repo, 'apps/site'), env: vars as unknown as NodeJS.ProcessEnv, encoding: 'utf8' });
  return r.status;
};

/** main with the site, another app and the root manifests; returns main's first commit. */
function setup() {
  repo = mkdtempSync(join(tmpdir(), 'vercel-ignore-'));
  git('init', '-q');
  write('apps/web/page.ts', 'web 1');
  write('package.json', '{}');
  write('package-lock.json', '{}');
  return commit('apps/site/page.tsx', 'site 1');
}

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('vercel-ignore.sh, preview branches', () => {
  it('never builds a merge/stack-* branch, even when it changes the site', () => {
    setup();
    git('switch', '-q', '-c', 'merge/stack-7');
    commit('apps/site/page.tsx', 'site 2');
    expect(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'merge/stack-7' })).toBe(0);
  });

  it('skips a new branch that changes only other apps (no previous deploy to compare with)', () => {
    setup();
    git('switch', '-q', '-c', 'sec/thing');
    commit('apps/web/page.ts', 'web 2');
    expect(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'sec/thing' })).toBe(0);
  });

  it('compares with the merge base, so site changes on main after the branch point do not count', () => {
    setup();
    git('switch', '-q', '-c', 'ui/thing');
    commit('apps/web/page.ts', 'web 2');
    git('switch', '-q', 'main');
    commit('apps/site/page.tsx', 'site on main');
    git('switch', '-q', 'ui/thing');
    expect(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'ui/thing' })).toBe(0);
  });

  it.each([
    ['the site', 'apps/site/page.tsx'],
    ['the root lockfile', 'package-lock.json'],
    ['the root package.json', 'package.json'],
  ])('builds a branch that changes %s', (_what, file) => {
    setup();
    git('switch', '-q', '-c', 'site/thing');
    commit(file, 'changed');
    expect(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'site/thing' })).toBe(1);
  });

  it('with no main to compare with, falls back to the branch\'s previous deploy, and builds when it can\'t tell', () => {
    setup();
    git('branch', '-q', '-m', 'main', 'trunk');
    git('switch', '-q', '-c', 'x/thing');
    const prev = commit('apps/web/page.ts', 'web 2');
    commit('apps/web/page.ts', 'web 3');
    expect(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'x/thing', VERCEL_GIT_PREVIOUS_SHA: prev })).toBe(0);
    expect(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'x/thing' })).toBe(1);
  });

  // Vercel's clone is shallow and holds only the branch it builds: main has to be fetched, and the
  // branch's own history deepened, before there is a merge base to compare with.
  it.each([
    ['changes the site', 'apps/site/page.tsx', 1],
    ['changes only another app', 'apps/web/page.ts', 0],
  ])('in a shallow, single-branch clone, decides correctly for a branch that %s', (_what, file, code) => {
    setup();
    git('switch', '-q', '-c', 'ui/deep');
    commit(file, 'changed 1');
    commit('apps/web/other.ts', 'later commit');
    git('switch', '-q', 'main');
    commit('apps/site/page.tsx', 'site on main');
    const source = repo;
    const clone = mkdtempSync(join(tmpdir(), 'vercel-ignore-clone-'));
    try {
      git('clone', '-q', '--depth=1', '--branch', 'ui/deep', `file://${source}`, clone);
      repo = clone;
      expect(git('rev-parse', '--is-shallow-repository')).toBe('true');
      expect(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'ui/deep' })).toBe(code);
    } finally {
      repo = source;
      rmSync(clone, { recursive: true, force: true });
    }
  });

  it('builds when a shallow clone has no remote to fetch from', () => {
    setup();
    git('switch', '-q', '-c', 'ui/deep');
    commit('apps/web/page.ts', 'web 2');
    const source = repo;
    const clone = mkdtempSync(join(tmpdir(), 'vercel-ignore-clone-'));
    try {
      git('clone', '-q', '--depth=1', '--branch', 'ui/deep', `file://${source}`, clone);
      repo = clone;
      git('remote', 'remove', 'origin');
      expect(run({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'ui/deep' })).toBe(1);
    } finally {
      repo = source;
      rmSync(clone, { recursive: true, force: true });
    }
  });
});

describe('vercel-ignore.sh, production', () => {
  it('builds when the site or the root lockfile changed since the last production deploy, and only then', () => {
    const first = setup();
    commit('apps/web/page.ts', 'web 2');
    expect(run({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main', VERCEL_GIT_PREVIOUS_SHA: first })).toBe(0);
    commit('package-lock.json', '{"changed":true}');
    expect(run({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main', VERCEL_GIT_PREVIOUS_SHA: first })).toBe(1);
    const second = git('rev-parse', 'HEAD');
    commit('apps/site/page.tsx', 'site 2');
    expect(run({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main', VERCEL_GIT_PREVIOUS_SHA: second })).toBe(1);
  });

  it('builds when the previous production commit is missing or unknown, or the environment is not set', () => {
    setup();
    expect(run({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main' })).toBe(1);
    expect(run({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main', VERCEL_GIT_PREVIOUS_SHA: 'f'.repeat(40) })).toBe(1);
    expect(run({ VERCEL_GIT_COMMIT_REF: 'main' })).toBe(1);
  });
});

describe('vercel.json', () => {
  const v = JSON.parse(readFileSync(join(SITE, 'vercel.json'), 'utf8')) as { ignoreCommand: string; git?: { deploymentEnabled?: Record<string, boolean> } };
  const rules = v.git?.deploymentEnabled ?? {};
  /** Vercel's documented rule: minimatch patterns; a branch no rule matches deploys; one matching rule set to true is enough. */
  const deploys = (branch: string) => {
    const hits = Object.entries(rules).filter(([pattern]) => matchesGlob(branch, pattern));
    return hits.length === 0 || hits.some(([, on]) => on);
  };

  it('uses the script for the build decision', () => {
    expect(v.ignoreCommand).toBe('bash scripts/vercel-ignore.sh');
  });

  it.each(['main', 'site/film-naming', 'site/a/b', 'marketing/ad-kit', 'deps/next-16', 'dependabot/npm_and_yarn/next-16.1.0'])('creates deployments for %s', (branch) => {
    expect(deploys(branch)).toBe(true);
  });

  it.each(['merge/stack-7', 'merge/other', 'sec/payroll-approval', 'gaps/holidays', 'ops/ses', 'asvs/v6', 'ui/notice-links', 'fix/thing', 'claude/x', 'wip', 'site', 'mainline'])('creates no deployment for %s', (branch) => {
    expect(deploys(branch)).toBe(false);
  });
});
