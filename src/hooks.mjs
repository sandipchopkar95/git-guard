// What each git hook does. Every function returns the exit code for git (0 = go on, 1 = block).
import fs from 'node:fs';
import path from 'node:path';
import { checkBehindMain } from './behind-main.mjs';
import { runCommands } from './commands.mjs';
import { changedFiles, currentBranch, git } from './git.mjs';
import { detectProject } from './detect.mjs';
import { isShared, matchPath } from './paths.mjs';
import { allTasks, pendingRequired } from './tasks.mjs';

/** Is this branch name protected? protectedBranches may use * (e.g. "release/*"). */
export const isProtected = (branch, cfg) => cfg.protectedBranches.some((p) => matchPath(branch, p));

const say = (line) => console.log(`git-guard: ${line}`);
const shout = (line) => console.error(`✗ git-guard: ${line}`);

function mergeAdvice(cfg) {
    return [
        `Bring ${cfg.mainBranch} in first, then push again:`,
        `    git fetch ${cfg.remote} ${cfg.mainBranch}`,
        `    git merge ${cfg.remote}/${cfg.mainBranch}      (resolve any conflict by keeping both sides' intent)`,
        ...(cfg.afterMergeCommand ? [`    ${cfg.afterMergeCommand}`] : []),
        '    git push',
    ];
}

/** The required setup tasks not done yet (ids). */
export function setupPending(root, cfg) {
    return pendingRequired(allTasks(root, cfg, detectProject(root))).map((t) => t.id);
}

function setupReminder(pending) {
    return `setup is not finished (${pending.join(', ')}). Ask your AI agent (Claude Code, Copilot, …) to run "npx git-guard setup" and follow it.`;
}

/** pre-push: stdin lines are "<local ref> <local sha> <remote ref> <remote sha>". */
export function prePush(root, cfg, input) {
    const refs = input.split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 4);
    for (const [, , remoteRef] of refs) {
        const branch = remoteRef.startsWith('refs/heads/') ? remoteRef.slice('refs/heads/'.length) : null;
        if (branch && isProtected(branch, cfg)) {
            shout(`push to ${branch} is blocked. Push your branch and open a pull request into ${cfg.mainBranch}.`);
            return 1;
        }
    }

    const shas = refs.filter(([localRef]) => localRef.startsWith('refs/heads/')).map(([, sha]) => sha);
    if (shas.length === 0) return 0; // only tags or deletions

    const pending = setupPending(root, cfg);
    if (pending.length && cfg.requireSetup) {
        shout(`push blocked: ${setupReminder(pending)}`);
        return 1;
    }
    if (pending.length) say(setupReminder(pending));

    const behind = checkBehindMain(root, cfg, shas);
    if (behind.status === 'block') {
        shout(`push blocked: ${behind.lines[0]}`);
        for (const l of behind.lines.slice(1)) console.error(l);
        console.error(['', 'A teammate\'s change may collide with yours.', ...mergeAdvice(cfg), ''].join('\n'));
        return 1;
    }
    for (const l of behind.lines) say(l);

    const failed = runCommands(root, cfg.checks.prePush);
    if (failed.length) {
        shout(`push blocked: ${failed.join(', ')} failed. Fix the failures above; do not bypass with --no-verify.`);
        return 1;
    }
    const infoFailed = runCommands(root, cfg.info.prePush);
    if (infoFailed.length) say(`(information only, not blocking) ${infoFailed.join(', ')} failed`);
    return 0;
}

export function preCommit(root, cfg) {
    if (cfg.blockCommitsOnProtected) {
        const branch = currentBranch(root);
        if (branch && isProtected(branch, cfg)) {
            shout(`commit on ${branch} is blocked. Create a branch first: git switch -c <name>`);
            return 1;
        }
    }
    const failed = runCommands(root, cfg.checks.preCommit);
    if (failed.length) {
        shout(`commit blocked: ${failed.join(', ')} failed. Fix the failures above; do not bypass with --no-verify.`);
        return 1;
    }
    return 0;
}

/** post-merge (after pull/merge) and post-rewrite (after rebase; "amend" is ignored). Never blocks. */
export function postMerge(root, cfg, kind = 'merge') {
    if (kind === 'amend') return 0;
    const gitDir = git(root, ['rev-parse', '--git-dir']).out;
    const hasOrig = gitDir && fs.existsSync(path.resolve(root, gitDir, 'ORIG_HEAD'));
    const changed = hasOrig ? changedFiles(root, 'ORIG_HEAD', 'HEAD') : [];
    const shared = changed.filter((f) => isShared(f, cfg));

    say(`${kind === 'rebase' ? 'rebased' : 'merged'}: ${changed.length} file(s) changed${shared.length ? `, ${shared.length} of them shared code` : ''}.`);
    for (const f of shared.slice(0, 15)) console.log(`    ${f}`);
    if (shared.length > 15) console.log(`    … and ${shared.length - 15} more`);
    if (changed.length && cfg.afterMergeCommand) say(`run the affected tests before calling the work done: ${cfg.afterMergeCommand}`);
    runCommands(root, cfg.info.postMerge);
    const pending = setupPending(root, cfg);
    if (pending.length) say(setupReminder(pending));
    return 0;
}

/** Lists conflicted files (shared ones marked) and the rule for resolving them. Returns the number of conflicted files. */
export function conflicts(root, cfg) {
    const files = git(root, ['diff', '--name-only', '--diff-filter=U']).out.split('\n').filter(Boolean);
    if (!files.length) {
        say('no conflicted files.');
        return 0;
    }
    say(`${files.length} conflicted file(s):`);
    for (const f of files) console.log(`    ${f}${isShared(f, cfg) ? '   ← shared code' : ''}`);
    console.log([
        '',
        'Resolve each file by keeping both sides:',
        '  1. Read both versions (git diff, or the <<<<<<< ======= >>>>>>> blocks).',
        '  2. State what each side intended, in one sentence each.',
        '  3. Write a version that keeps both intentions. Never take one side blindly',
        '     (no git checkout --ours/--theirs, no -X ours/theirs, no deleting the other side).',
        '     If the two intentions really contradict each other, stop and ask the user.',
        '  4. git add <file>, then: npx git-guard run checks',
        ...(cfg.afterMergeCommand ? [`  5. After committing the merge: ${cfg.afterMergeCommand}`] : []),
    ].join('\n'));
    return files.length;
}
