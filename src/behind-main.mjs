// Is the pushed work behind main, and does it change shared code?
// A shared change made on an old main can silently undo or collide with a teammate's shared fix. Merging main first
// brings any conflict to light on the author's machine, where the tests can be run, instead of in the pull request.
import { changedFiles, git, ZERO_SHA } from './git.mjs';
import { isShared } from './paths.mjs';

/**
 * @returns {{ status: 'ok'|'warn'|'block'|'skipped', lines: string[], ref: string }}
 *   lines: what to print (without prefix)
 */
export function checkBehindMain(root, cfg, shas, { fetch = true, mainRef } = {}) {
    const ref = mainRef ?? `${cfg.remote}/${cfg.mainBranch}`;
    if (cfg.behindMain === 'off') return { status: 'ok', lines: [], ref };

    if (fetch && !mainRef && !git(root, ['fetch', cfg.remote, cfg.mainBranch, '--quiet']).ok) {
        return { status: 'skipped', lines: [`could not fetch ${ref} (offline?): behind-main check skipped`], ref };
    }
    if (!git(root, ['rev-parse', '--verify', '--quiet', ref]).ok) {
        return { status: 'skipped', lines: [`${ref} not found: behind-main check skipped`], ref };
    }

    const list = shas.filter((s) => s && !ZERO_SHA.test(s));
    if (list.length === 0) list.push('HEAD');

    let status = 'ok';
    const lines = [];
    for (const sha of list) {
        const behind = Number(git(root, ['rev-list', '--count', `${sha}..${ref}`]).out || 0);
        if (!behind) continue;
        const base = git(root, ['merge-base', sha, ref]);
        if (!base.ok) continue;
        const shared = changedFiles(root, base.out, sha).filter((f) => isShared(f, cfg));
        const block = cfg.behindMain === 'block' || (cfg.behindMain === 'block-shared' && shared.length > 0);
        if (block) {
            status = 'block';
            lines.push(`this branch is ${behind} commit(s) behind ${ref}${shared.length ? ' and changes shared code:' : '.'}`);
            for (const f of shared.slice(0, 15)) lines.push(`    ${f}`);
            if (shared.length > 15) lines.push(`    … and ${shared.length - 15} more`);
        } else {
            if (status === 'ok') status = 'warn';
            lines.push(`this branch is ${behind} commit(s) behind ${ref}. Merge it before the pull request is merged.`);
        }
    }
    return { status, lines, ref };
}
