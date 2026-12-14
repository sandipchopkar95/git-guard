#!/usr/bin/env node
// git-guard command line. Run `git-guard help` for the commands.
import fs from 'node:fs';
import path from 'node:path';
import { writeAgentFiles } from '../src/agents.mjs';
import { checkBehindMain } from '../src/behind-main.mjs';
import { CONFIG_FILE, configPath, loadConfig, TEMPLATE } from '../src/config.mjs';
import { repoRoot } from '../src/git.mjs';
import { postMerge, preCommit, prePush } from '../src/hooks.mjs';
import { doctor, install } from '../src/install.mjs';

const HELP = `git-guard: git hooks that keep a shared repo safe for people and AI agents.

  git-guard init                write ${CONFIG_FILE}, add "prepare": "git-guard install" to package.json, install
  git-guard install [--force]   write the hooks and set core.hooksPath (skipped when CI is set)
  git-guard agents              write the git rules block into the agent files (AGENTS.md, CLAUDE.md, …)
  git-guard doctor              check the installation
  git-guard check behind-main [<sha>…] [--no-fetch] [--main-ref <ref>]
                                the behind-main check alone (exit 1 = would block)
  git-guard hook <name> [args]  run by the hook scripts: pre-commit, pre-push, post-merge, post-rewrite
`;

function readStdin() {
    try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function addPrepareScript(root) {
    const file = path.join(root, 'package.json');
    if (!fs.existsSync(file)) return 'no package.json: run `npx git-guard install` after each clone';
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    pkg.scripts ??= {};
    const prepare = pkg.scripts.prepare ?? '';
    if (prepare.includes('git-guard install')) return 'package.json already runs git-guard install';
    pkg.scripts.prepare = prepare ? `${prepare} && git-guard install` : 'git-guard install';
    fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
    return `package.json "prepare" is now: ${pkg.scripts.prepare}`;
}

function main(argv) {
    const [cmd, ...rest] = argv;
    const flags = new Set(rest.filter((a) => a.startsWith('--')));
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); return 0; }

    const root = repoRoot();

    if (cmd === 'init') {
        if (fs.existsSync(configPath(root))) console.log(`${CONFIG_FILE} already exists: kept`);
        else { fs.writeFileSync(configPath(root), `${JSON.stringify(TEMPLATE, null, 2)}\n`); console.log(`wrote ${CONFIG_FILE}: fill in sharedPaths and checks`); }
        console.log(addPrepareScript(root));
        return main(['install', ...rest]);
    }

    const cfg = loadConfig(root);

    switch (cmd) {
        case 'install': {
            if (process.env.CI && !flags.has('--force')) { console.log('git-guard: CI detected, hooks not installed'); return 0; }
            const r = install(root, cfg, { force: flags.has('--force') });
            console.log(`git-guard: hooks on (${r.hooks.join(', ')} in ${r.dir})`);
            if (!r.portable) console.log('git-guard: git-guard is not in this repo\'s node_modules, so the hooks point at this machine only. Add it as a devDependency before committing them.');
            return 0;
        }
        case 'agents': {
            for (const r of writeAgentFiles(root, cfg)) console.log(`git-guard: ${r.file}: ${r.action}`);
            return 0;
        }
        case 'doctor': {
            const problems = doctor(root, cfg);
            if (!problems.length) { console.log('git-guard: all good'); return 0; }
            for (const p of problems) console.log(`✗ ${p}`);
            return 1;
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
