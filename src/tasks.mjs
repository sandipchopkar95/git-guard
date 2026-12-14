// The setup tasks: what a project needs before git-guard protects it fully.
// Each task can say whether it is done (from the files, never from memory) and, when it is not, what to do.
// The instructions are written for the AI agent (Claude Code, GitHub Copilot, …) or person running `git-guard setup`:
// generic parts git-guard does itself; project-specific parts (shared paths, checks, affected tests) are written
// for THIS repository by the agent, which asks the user where the decision is theirs.
import fs from 'node:fs';
import path from 'node:path';
import { rulesBlock } from './agents.mjs';
import { git } from './git.mjs';
import { detectBranches } from './detect.mjs';
import { MARKER } from './install.mjs';

export const TASK_IDS = ['hooks', 'branches', 'shared-paths', 'checks', 'affected', 'agents', 'ci', 'codeowners', 'pr-template'];
const LEVEL = {
    hooks: 'required', branches: 'required', 'shared-paths': 'required', checks: 'required', agents: 'required',
    affected: 'recommended', ci: 'recommended', codeowners: 'optional', 'pr-template': 'optional',
};
const TITLE = {
    hooks: 'Git hooks installed',
    branches: 'Main and protected branches confirmed',
    'shared-paths': 'Shared code paths in git-guard.config.json',
    checks: 'Pre-push checks script (project-specific)',
    affected: 'Affected-tests script (project-specific)',
    agents: 'Git rules in the agent files',
    ci: 'CI workflow that runs the checks on pull requests',
    codeowners: 'CODEOWNERS: reviews for shared code',
    'pr-template': 'Pull request template',
};

export const CI_FILE = '.github/workflows/git-guard.yml';

/** Problems with a configured command: a script file or package.json script that does not exist. */
export function commandProblems(root, run, project) {
    const t = run.trim().split(/\s+/);
    const problems = [];
    const needFile = (f) => { if (!fs.existsSync(path.join(root, f))) problems.push(`"${run}": ${f} does not exist`); };
    if (t[0] === 'node' && t[1] && !t[1].startsWith('-')) {
        needFile(t[1]);
    } else if (['npm', 'pnpm', 'yarn', 'bun'].includes(t[0]) && t[1]) {
        const builtIn = ['install', 'i', 'ci', 'exec', 'dlx', 'x', 'add'];
        const name = ['run', 'run-script'].includes(t[1]) ? t[2] : t[0] === 'npm' && !['test', 't', 'start'].includes(t[1]) ? null : t[1] === 't' ? 'test' : t[1];
        if (name && !builtIn.includes(name) && !(name in project.scripts)) problems.push(`"${run}": package.json has no "${name}" script`);
    } else if (/^\.{0,2}\//.test(t[0]) || /\.(mjs|cjs|js|ts|sh|ps1|py)$/.test(t[0])) {
        needFile(t[0]);
    }
    return problems;
}

const allCommandProblems = (root, list, project) => list.flatMap((c) => commandProblems(root, c.run, project));

/** { status: 'done'|'missing'|'broken'|'skipped', detail } */
export function taskStatus(root, cfg, project, id) {
    if (cfg.skip.includes(id)) return { status: 'skipped', detail: 'listed in "skip" in git-guard.config.json' };
    switch (id) {
        case 'hooks': {
            const hooksPath = git(root, ['config', 'core.hooksPath']).out;
            const want = cfg.hooksDir.split(path.sep).join('/');
            if (hooksPath !== want) return { status: 'missing', detail: `core.hooksPath is "${hooksPath || '(not set)'}"` };
            const bad = ['pre-commit', 'pre-push', 'post-merge', 'post-rewrite'].filter((h) => {
                const f = path.join(root, cfg.hooksDir, h);
                return !fs.existsSync(f) || !fs.readFileSync(f, 'utf8').includes(MARKER);
            });
            return bad.length ? { status: 'missing', detail: `missing or not git-guard's: ${bad.join(', ')}` } : { status: 'done', detail: `${want}/` };
        }
        case 'branches': {
            const b = detectBranches(root, cfg.remote);
            // Only checkable once the remote has been fetched; a brand-new repo has no remote branches yet.
            if (b.branches.length && !b.branches.includes(cfg.mainBranch)) {
                return { status: 'broken', detail: `mainBranch "${cfg.mainBranch}" is not a branch on ${cfg.remote} (it has: ${b.branches.slice(0, 10).join(', ')})` };
            }
            const summary = `main: ${cfg.mainBranch}; protected: ${cfg.protectedBranches.join(', ')}`;
            if (!cfg.branchesConfirmed) return { status: 'missing', detail: `not confirmed yet (${summary}${b.default ? `; ${cfg.remote}'s default branch: ${b.default}` : ''})` };
            return { status: 'done', detail: summary };
        }
        case 'shared-paths': {
            if (!cfg.sharedPaths.length) return { status: 'missing', detail: 'sharedPaths is empty' };
            const gone = [...cfg.sharedPaths, ...cfg.notShared].filter((p) => !/[*?]/.test(p) && !fs.existsSync(path.join(root, p)));
            return gone.length ? { status: 'broken', detail: `not found in the repo: ${gone.join(', ')}` } : { status: 'done', detail: cfg.sharedPaths.join(' ') };
        }
        case 'checks': {
            if (!cfg.checks.prePush.length) return { status: 'missing', detail: 'checks.prePush is empty' };
            const p = allCommandProblems(root, [...cfg.checks.prePush, ...cfg.checks.preCommit], project);
            return p.length ? { status: 'broken', detail: p.join('; ') } : { status: 'done', detail: cfg.checks.prePush.map((c) => c.run).join(' · ') };
        }
        case 'affected': {
            if (!cfg.afterMergeCommand) return { status: 'missing', detail: 'afterMergeCommand is empty' };
            if (!cfg.info.prePush.length) return { status: 'missing', detail: 'info.prePush is empty (the --list plan shown on push)' };
            const p = [...commandProblems(root, cfg.afterMergeCommand, project), ...allCommandProblems(root, cfg.info.prePush, project)];
            return p.length ? { status: 'broken', detail: p.join('; ') } : { status: 'done', detail: cfg.afterMergeCommand };
        }
        case 'agents': {
            // Either version counts: with or without the "setup is not finished" line.
            const blocks = [rulesBlock(cfg, { setupPending: false }), rulesBlock(cfg, { setupPending: true })];
            const stale = cfg.agentFiles.filter((f) => {
                const file = path.join(root, f);
                const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
                return !blocks.some((b) => text.includes(b));
            });
            return stale.length ? { status: 'missing', detail: `missing or out of date: ${stale.join(', ')}` } : { status: 'done', detail: cfg.agentFiles.join(', ') };
        }
        case 'ci': {
            if (fs.existsSync(path.join(root, CI_FILE))) return { status: 'done', detail: CI_FILE };
            const runs = project.workflows.find((w) => /git-guard run checks/.test(fs.readFileSync(path.join(root, '.github', 'workflows', w), 'utf8')));
            return runs ? { status: 'done', detail: `.github/workflows/${runs}` } : { status: 'missing', detail: 'no workflow runs `git-guard run checks`' };
        }
        case 'codeowners': {
            const file = project.codeowners && path.join(root, project.codeowners);
            if (file && fs.readFileSync(file, 'utf8').includes('# git-guard:start')) return { status: 'done', detail: project.codeowners };
            return { status: 'missing', detail: project.codeowners ? `${project.codeowners} has no git-guard block` : 'no CODEOWNERS file' };
        }
        case 'pr-template':
            return project.prTemplate ? { status: 'done', detail: project.prTemplate } : { status: 'missing', detail: 'no pull request template' };
        default:
            return { status: 'missing', detail: 'unknown task' };
    }
}

export function allTasks(root, cfg, project) {
    return TASK_IDS.map((id) => ({ id, level: LEVEL[id], title: TITLE[id], ...taskStatus(root, cfg, project, id) }));
}

/** Required tasks not done yet (skipped counts as done only for tasks that are not required). */
export function pendingRequired(tasks) {
    return tasks.filter((t) => t.level === 'required' && t.status !== 'done');
}
export function pendingAll(tasks) {
    return tasks.filter((t) => t.status !== 'done' && !(t.status === 'skipped' && t.level !== 'required'));
}

// ---------------------------------------------------------------------------------------------------------------
// What to do for each task that is not done. Written for an AI agent; a person can follow it the same way.

export function instructions(id, cfg, project, root = process.cwd()) {
    const r = project.runScript;
    const main = `${cfg.remote}/${cfg.mainBranch}`;
    switch (id) {
        case 'hooks':
            return ['Run: npx git-guard install', 'If it refuses because hooks it did not write exist: read them, move what they do into "checks" / "info" in git-guard.config.json, then run: npx git-guard install --force'];
        case 'branches': {
            const b = detectBranches(root, cfg.remote);
            const listed = b.branches.length ? b.branches.slice(0, 20).join(', ') + (b.branches.length > 20 ? ', …' : '') : '(none fetched yet: run git fetch first)';
            return [
                `Detected: ${cfg.remote}'s default branch is ${b.default ? `"${b.default}"${b.fromHead ? '' : ' (guessed from the branch names)'}` : 'unknown'}; branches on ${cfg.remote}: ${listed}. Confirm with: git remote show ${cfg.remote}`,
                'Teams differ: GitHub flow merges pull requests into main (or master); git-flow merges feature branches into develop and only releases into main.',
                'ASK THE USER, showing what was detected: (1) Which branch do feature branches / pull requests merge into? (2) Which branches must nobody push to directly? (for example main and develop; * is allowed, e.g. "release/*").',
                'Write the answers into git-guard.config.json: "mainBranch" = answer 1 (the behind-main check and merge advice compare against it), "protectedBranches" = answer 2 (empty means [mainBranch]), and "branchesConfirmed": true.',
                'Then run: npx git-guard agents (the rules block names these branches).',
            ];
        }
        case 'shared-paths':
            return [
                'Find the code that many parts of this project depend on: base classes, helpers, fixtures, config, shared steps or components — code where one change can break other people\'s work.',
                'Read the folder structure and the imports (which folders are imported from many places?). Folders that belong to one feature, client or team are NOT shared.',
                'ASK THE USER: show your proposed list and its exceptions, with one line of reason each, and wait for their answer.',
                'Write the answer into git-guard.config.json: "sharedPaths" (a path ending in / is a folder; * and ** allowed) and "notShared" for exceptions inside them.',
            ];
        case 'checks': {
            const existing = Object.keys(project.scripts).filter((s) => /^(typecheck|type-check|tsc|lint|check|check:.+|verify|validate)$/.test(s));
            const ideas = [
                ...existing.map((s) => `package.json script: ${r(s)}`),
                project.typescript && !existing.some((s) => /type|tsc/.test(s)) && 'typecheck: npx tsc --noEmit',
                project.eslint && !existing.includes('lint') && 'lint: npx eslint .',
                'the project\'s own structure or convention guards, if it has any',
            ].filter(Boolean);
            return [
                'Write a checks script for THIS project, for example scripts/git-guard/checks.mjs. It runs before every push and in CI, so it must be fast (aim for under a minute), need no browser, no app server and no network. If the repo already has a script that runs its fast checks together, reuse it instead of writing a new one.',
                `Candidates found in this repo: ${ideas.join('; ')}.`,
                'Unit tests only if they finish in seconds. No end-to-end tests here (those belong in the affected-tests script).',
                'Output: one line per check ("✓ typecheck" / "✗ typecheck failed:" followed by the last ~40 lines of its output). Exit 1 when any check fails, 0 when all pass.',
                'ASK THE USER before adding a new dependency. Reuse what package.json already has.',
                'Wire it in git-guard.config.json: "checks": { "prePush": [{ "name": "<what it checks>", "run": "node scripts/git-guard/checks.mjs" }] }. Optionally add a package.json script for it.',
                'Prove it: run it once and show the user the output.',
            ];
        }
        case 'affected': {
            const existing = Object.keys(project.scripts).filter((s) => /affected|changed|impacted/i.test(s));
            return [
                ...(existing.length ? [`This repo already has: ${existing.map((s) => `${r(s)} (${project.scripts[s]})`).join('; ')}. Read it first: if it fits the contract below (or can with a small option such as --list), wire it instead of writing a new script, and say so to the user.`] : []),
                `Write an affected-tests script for THIS project, for example scripts/git-guard/affected.mjs: given the changes on this branch, it works out which tests can be affected and runs only those.${project.testRunners.length ? ` Test runner here: ${project.testRunners.join(', ')}.` : ''}`,
                `Changed files = git diff --name-only $(git merge-base HEAD ${main}) HEAD, plus uncommitted and untracked files. Accept --base <ref> to compare with another ref.`,
                'Map changed files to tests:',
                '  - a test file → that test file;',
                '  - a source file → every test that imports it, directly or through other files (follow imports transitively; TypeScript: ts.preProcessFile or the compiler API, already available when typescript is installed);',
                `  - shared code (${cfg.sharedPaths.length ? cfg.sharedPaths.join(' ') : 'the sharedPaths in git-guard.config.json'}), test config, package.json, lock file → widen: every test that depends on it, or the whole suite;`,
                '  - anything it cannot place → widen, never drop. Missing a test is worse than running one too many.',
                'Modes: --list prints the plan only (a line "Run plan:" then the files or commands, and why each is included) and exits 0; without --list it runs the plan with the test runner and exits with its exit code.',
                'ASK THE USER: does the project already group tests by client, team or feature (folders, tags)? If so, select by those groups too. Ask before adding any dependency.',
                `Wire it: package.json script "test:affected": "node scripts/git-guard/affected.mjs"; in git-guard.config.json "afterMergeCommand": "${r('test:affected')}" and "info": { "prePush": [{ "name": "tests this change affects", "run": "node scripts/git-guard/affected.mjs --list" }] }.`,
                'Prove it: on a scratch branch change one leaf file (only its tests are listed), then one shared file (the plan widens). Show the user both --list outputs, then undo the scratch changes.',
                'If the user does not want this: add "affected" to "skip" in git-guard.config.json.',
            ];
        }
        case 'agents':
            return ['Run: npx git-guard agents (writes the rules block into ' + cfg.agentFiles.join(', ') + '; rerun after every config change).'];
        case 'ci':
            return [
                'ASK THE USER: should pull requests run the checks in GitHub Actions? (Only the fast checks; no end-to-end tests.)',
                `Yes: npx git-guard generate ci (writes ${CI_FILE}). If the repo already has a CI workflow, add a step "npx git-guard run checks" to it instead.`,
                'No, or not on GitHub: add "ci" to "skip" in git-guard.config.json.',
                'Remind the user that the server-side lock is branch protection on the main branch (require a pull request and this check); git-guard cannot set it.',
            ];
        case 'codeowners':
            return [
                'ASK THE USER: who must review changes to shared code? (GitHub users or teams, e.g. @org/core-team.)',
                'Put them in "owners" in git-guard.config.json, then run: npx git-guard generate codeowners (a marked block in .github/CODEOWNERS; the rest of the file is kept).',
                'Not wanted: add "codeowners" to "skip".',
            ];
        case 'pr-template':
            return [
                'ASK THE USER whether they want a pull request template with the git-guard checklist (merged latest main, checks green, affected tests result).',
                'Yes: npx git-guard generate pr-template. No: add "pr-template" to "skip".',
            ];
        default:
            return [];
    }
}
