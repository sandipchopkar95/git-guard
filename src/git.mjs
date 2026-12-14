import { spawnSync } from 'node:child_process';

export const ZERO_SHA = /^0+$/;

/** Runs git and returns { ok, out, err } (never throws). */
export function git(cwd, args) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** The top folder of the git work tree that contains cwd. */
export function repoRoot(cwd = process.cwd()) {
    const r = git(cwd, ['rev-parse', '--show-toplevel']);
    if (!r.ok) throw new Error('git-guard: not inside a git repository');
    return r.out;
}

export function currentBranch(root) {
    return git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).out;
}

export function changedFiles(root, from, to) {
    const r = git(root, ['diff', '--name-only', from, to]);
    return r.ok ? r.out.split('\n').filter(Boolean) : [];
}
