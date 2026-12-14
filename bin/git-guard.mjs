#!/usr/bin/env node
// git-guard command line. Run `git-guard help` for the commands.
import fs from 'node:fs';
import path from 'node:path';
import { writeAgentFiles } from '../src/agents.mjs';
import { checkBehindMain } from '../src/behind-main.mjs';
import { runCommands } from '../src/commands.mjs';
import { CONFIG_FILE, configPath, loadConfig, TEMPLATE } from '../src/config.mjs';
import { describeProject, detectBranches, detectProject } from '../src/detect.mjs';
import { generateCi, generateCodeowners, generatePrTemplate } from '../src/generate.mjs';
import { git, repoRoot } from '../src/git.mjs';
import { conflicts, postMerge, preCommit, prePush, setupPending } from '../src/hooks.mjs';
import { install } from '../src/install.mjs';
import { allTasks, instructions, pendingAll, pendingRequired } from '../src/tasks.mjs';

const HELP = `git-guard: git hooks that keep a shared repo safe for people and AI agents.

  git-guard setup [--json]      start here (also: init). Creates the config, installs the hooks, writes the agent
                                rules, then lists what is still to do for THIS project. Rerun until "Setup finished".
  git-guard install [--force]   write the hooks and set core.hooksPath (used by "prepare"; never fails npm install)
  git-guard agents              write the git rules block into the agent files (AGENTS.md, CLAUDE.md, …)
  git-guard generate <ci|codeowners|pr-template> [--force]
                                write a generic file from the config
  git-guard run <checks|info|pre-commit>
                                run the configured commands (checks = checks.prePush, as in CI)
  git-guard conflicts           list conflicted files (shared ones marked) and how to resolve them
  git-guard doctor              check the setup (exit 1 when a required task is not done)
  git-guard check behind-main [<sha>…] [--no-fetch] [--main-ref <ref>]
  git-guard hook <name> [args]  run by the hook scripts: pre-commit, pre-push, post-merge, post-rewrite
`;

const PREPARE = 'git-guard install || exit 0';

function readStdin() {
    try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function addPrepareScript(root) {
    const file = path.join(root, 'package.json');
    if (!fs.existsSync(file)) return 'no package.json: teammates run `npx git-guard install` after cloning';
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    pkg.scripts ??= {};
    const prepare = pkg.scripts.prepare ?? '';
    if (prepare.includes('git-guard install')) return null;
    // "|| exit 0": npm install must not fail where git-guard cannot run (production install without dev
    // dependencies, Docker build without .git). Works in sh and in cmd.
    pkg.scripts.prepare = prepare ? `${prepare} && (${PREPARE})` : PREPARE;
    fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
    return `package.json "prepare" is now: ${pkg.scripts.prepare} (turns the hooks on for every teammate at npm install)`;
}

function setup(root, json) {
    const notes = [];
    if (!fs.existsSync(configPath(root))) {
        // Start from the remote's real default branch (main, master, develop, …); the "branches" task has the user confirm it.
        const detected = detectBranches(root, TEMPLATE.remote).default;
        const fresh = { ...TEMPLATE, mainBranch: detected ?? TEMPLATE.mainBranch };
        fs.writeFileSync(configPath(root), `${JSON.stringify(fresh, null, 2)}\n`);
        notes.push(`created ${CONFIG_FILE} (mainBranch "${fresh.mainBranch}"${detected ? `, ${TEMPLATE.remote}'s default branch` : ', a guess: no remote branches found'}; to be confirmed)`);
    }
    const prep = addPrepareScript(root);
    if (prep) notes.push(prep);
    const cfg = loadConfig(root);
    const project = detectProject(root);

    if (!process.env.CI) {
        try { install(root, cfg); } catch (e) { notes.push(e.message.replace(/^git-guard: /, '')); }
    }
    const before = allTasks(root, cfg, project).filter((t) => t.id !== 'agents');
    writeAgentFiles(root, cfg, { setupPending: pendingAll(before).length > 0 });

    const tasks = allTasks(root, cfg, project);
    const open = pendingAll(tasks);
    const finished = open.length === 0;

    if (json) {
        console.log(JSON.stringify({
            finished,
            notes,
            project: describeProject(project),
            tasks: tasks.map((t) => ({ ...t, instructions: t.status === 'done' || t.status === 'skipped' ? [] : instructions(t.id, cfg, project, root) })),
        }, null, 2));
        return 0;
    }

    const out = [];
    for (const n of notes) out.push(`git-guard: ${n}`);
    out.push(`git-guard setup: ${tasks.length - open.length} of ${tasks.length} tasks done.${finished ? ' Setup finished.' : ''}`);
    out.push('');
    for (const t of tasks) {
        const mark = { done: '✓', skipped: '–', missing: '✗', broken: '!' }[t.status];
        out.push(`  ${mark} ${t.id.padEnd(12)} ${t.level.padEnd(11)} ${t.title}: ${t.detail}`);
    }
    if (finished) {
        out.push('', 'Commit git-guard.config.json, the hooks folder, .gitattributes, package.json, the agent files and the scripts you added.');
        out.push('Teammates get the hooks with their next npm install. Rerun `npx git-guard setup` after changing the config.');
        console.log(out.join('\n'));
        return 0;
    }
    out.push(
        '',
        'TO DO — for the AI agent running this (Claude Code, GitHub Copilot, …) or the person setting it up:',
        'Do the tasks below in order. Everything you write must fit THIS repository: read its code and conventions first,',
        'do not paste a generic template. Where a task says ASK THE USER, stop and ask, then continue with their answer.',
        'When done, run `npx git-guard setup` again until it says "Setup finished", then show the user what changed.',
        '',
        'This project:',
        ...describeProject(project).map((l) => `  - ${l}`),
    );
    open.forEach((t, i) => {
        out.push('', `${i + 1}. ${t.title} [${t.id}, ${t.level}] — ${t.status}: ${t.detail}`);
        for (const line of instructions(t.id, cfg, project, root)) out.push(`   ${line}`);
    });
    console.log(out.join('\n'));
    return 0;
}

function main(argv) {
    const [cmd, ...rest] = argv;
    const flags = new Set(rest.filter((a) => a.startsWith('--')));
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); return 0; }

    if (cmd === 'install') {
        // Runs from "prepare" on every npm install: it must never fail the install.
        if (process.env.CI && !flags.has('--force')) { console.log('git-guard: CI detected, hooks not installed'); return 0; }
        let root;
        try { root = repoRoot(); } catch { console.log('git-guard: not a git repository, hooks not installed'); return 0; }
        if (!fs.existsSync(configPath(root))) { console.log(`git-guard: no ${CONFIG_FILE} yet: run "npx git-guard setup"`); return 0; }
        const cfg = loadConfig(root);
        const r = install(root, cfg, { force: flags.has('--force') });
        console.log(`git-guard: hooks on (${r.hooks.join(', ')} in ${r.dir})`);
        if (!r.portable) console.log('git-guard: git-guard is not in this repo\'s node_modules, so the hooks point at this machine only. Add it as a devDependency before committing them.');
        const pending = setupPending(root, cfg);
        if (pending.length) console.log(`git-guard: setup is not finished (${pending.join(', ')}): ask your AI agent to run "npx git-guard setup" and follow it`);
        return 0;
    }

    const root = repoRoot();
    if (cmd === 'setup' || cmd === 'init') return setup(root, flags.has('--json'));

    const cfg = loadConfig(root);
    switch (cmd) {
        case 'agents': {
            const pending = pendingAll(allTasks(root, cfg, detectProject(root)).filter((t) => t.id !== 'agents')).length > 0;
            for (const r of writeAgentFiles(root, cfg, { setupPending: pending })) console.log(`git-guard: ${r.file}: ${r.action}`);
            return 0;
        }
        case 'generate': {
            const project = detectProject(root);
            const what = rest[0];
            const force = flags.has('--force');
            const file = what === 'ci' ? generateCi(root, cfg, project, { force })
                : what === 'codeowners' ? generateCodeowners(root, cfg, project)
                    : what === 'pr-template' ? generatePrTemplate(root, cfg, project, { force })
                        : null;
            if (!file) { console.error(HELP); return 2; }
            console.log(`git-guard: wrote ${file}`);
            return 0;
        }
        case 'run': {
            const list = { checks: cfg.checks.prePush, info: cfg.info.prePush, 'pre-commit': cfg.checks.preCommit }[rest[0]];
            if (!list) { console.error(HELP); return 2; }
            if (!list.length) { console.log(`git-guard: nothing configured for "${rest[0]}"`); return 0; }
            const failed = runCommands(root, list);
            if (failed.length && rest[0] !== 'info') { console.error(`✗ git-guard: ${failed.join(', ')} failed`); return 1; }
            return 0;
        }
        case 'conflicts':
            return conflicts(root, cfg) ? 1 : 0;
        case 'doctor': {
            const tasks = allTasks(root, cfg, detectProject(root));
            for (const t of tasks) console.log(`${{ done: '✓', skipped: '–', missing: '✗', broken: '!' }[t.status]} ${t.id} (${t.level}): ${t.detail}`);
            const problems = [];
            if (!git(root, ['remote', 'get-url', cfg.remote]).ok) problems.push(`remote "${cfg.remote}" not found`);
            if (cfg.behindMain === 'block-shared' && !cfg.sharedPaths.length) problems.push('behindMain is "block-shared" but sharedPaths is empty: pushes behind main are only warned about');
            for (const p of problems) console.log(`! ${p}`);
            const bad = pendingRequired(tasks).length > 0 || tasks.some((t) => t.status === 'broken');
            console.log(bad ? 'git-guard: not ready: run "npx git-guard setup" for what to do' : 'git-guard: ready');
            return bad ? 1 : 0;
        }
        case 'check': {
            if (rest[0] !== 'behind-main') { console.error(HELP); return 2; }
            const i = rest.indexOf('--main-ref');
            const mainRef = i >= 0 ? rest[i + 1] : undefined;
            const shas = rest.slice(1).filter((a, j) => !a.startsWith('--') && (i < 0 || j + 1 !== i + 1));
            const r = checkBehindMain(root, cfg, shas, { fetch: !flags.has('--no-fetch'), mainRef });
            for (const l of r.lines) console.log(`git-guard: ${l}`);
            console.log(`git-guard: ${r.status}`);
            return r.status === 'block' ? 1 : 0;
        }
        case 'hook': {
            const [name, ...args] = rest;
            if (name === 'pre-push') return prePush(root, cfg, readStdin());
            if (name === 'pre-commit') return preCommit(root, cfg);
            if (name === 'post-merge') return postMerge(root, cfg, 'merge');
            if (name === 'post-rewrite') return postMerge(root, cfg, args[0] === 'amend' ? 'amend' : 'rebase');
            console.error(`git-guard: unknown hook "${name}"`);
            return 2;
        }
        default:
            console.error(HELP);
            return 2;
    }
}

try {
    process.exitCode = main(process.argv.slice(2));
} catch (e) {
    console.error(e.message);
    process.exitCode = 1;
}
