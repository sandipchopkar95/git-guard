// End-to-end tests on throwaway repos: a bare "origin", a teammate clone that moves main, and "my" clone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { END, START, writeAgentFiles } from '../src/agents.mjs';
import { checkBehindMain } from '../src/behind-main.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { install, MARKER } from '../src/install.mjs';
import { matchPath } from '../src/paths.mjs';

const BIN = fileURLToPath(new URL('../bin/git-guard.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-guard-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', CI: '' };
function sh(cwd, cmd, args, input) {
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: ENV, input });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const git = (cwd, ...args) => {
    const r = sh(cwd, 'git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args]);
    if (r.code !== 0 && !['push'].includes(args[0])) throw new Error(`git ${args.join(' ')}: ${r.out}`);
    return r;
};
const write = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const sha = (root, ref = 'HEAD') => git(root, 'rev-parse', ref).out.trim();

const CONFIG = {
    sharedPaths: ['src/shared/', 'src/*/steps/'],
    notShared: ['src/shared/clients/'],
    afterMergeCommand: 'npm run test:affected',
    checks: { prePush: [{ name: 'echo check', run: 'node -e "process.exit(0)"' }] },
};
const cfg = normalizeConfig(CONFIG);

let origin, mine, teammate, oldMain;
before(() => {
    origin = path.join(tmp, 'origin.git');
    git(tmp, 'init', '--bare', '-b', 'main', origin);
    teammate = path.join(tmp, 'teammate');
    git(tmp, 'clone', '-q', origin, teammate);
    write(teammate, 'git-guard.config.json', JSON.stringify(CONFIG));
    write(teammate, 'src/shared/util.ts', 'export const a = 1;\n');
    write(teammate, 'src/shared/clients/acme.ts', 'export const b = 1;\n');
    write(teammate, 'src/app/steps/login.ts', 'export const c = 1;\n');
    write(teammate, 'clients/acme.json', '{}\n');
    git(teammate, 'add', '.');
    git(teammate, 'commit', '-qm', 'initial');
    git(teammate, 'push', '-q', 'origin', 'main');

    mine = path.join(tmp, 'mine');
    git(tmp, 'clone', '-q', origin, mine);
    oldMain = sha(mine, 'main'); // branches start here: 1 commit behind once the teammate pushes

    // The teammate moves main on: my clone is now 1 commit behind.
    write(teammate, 'README.md', 'hello\n');
    git(teammate, 'add', '.');
    git(teammate, 'commit', '-qm', 'teammate change');
    git(teammate, 'push', '-q', 'origin', 'main');
    git(mine, 'fetch', '-q', 'origin');
});

function branchWith(name, rel) {
    git(mine, 'switch', '-q', '-C', name, name === 'main' ? 'main' : oldMain);
    write(mine, rel, `// ${name}\n`);
    git(mine, 'add', rel);
    git(mine, 'commit', '-qm', name);
    return sha(mine);
}

describe('paths', () => {
    test('folders, files and globs', () => {
        assert.ok(matchPath('src/shared/util.ts', 'src/shared/'));
        assert.ok(!matchPath('src/sharedx/util.ts', 'src/shared/'));
        assert.ok(matchPath('package.json', 'package.json'));
        assert.ok(matchPath('src/app/steps/login.ts', 'src/*/steps/'));
        assert.ok(!matchPath('src/a/b/steps/login.ts', 'src/*/steps/'));
        assert.ok(matchPath('src/a/b/steps/login.ts', 'src/**/steps/'));
        assert.ok(matchPath('src/steps/login.ts', 'src/**/steps/'));
        assert.ok(matchPath('src\\shared\\util.ts', 'src/shared/'));
    });
});

describe('behind-main check', () => {
    test('behind + shared change = block, listing the shared files', () => {
        const r = checkBehindMain(mine, cfg, [branchWith('shared', 'src/shared/new.ts')], { fetch: false });
        assert.equal(r.status, 'block');
        assert.match(r.lines.join('\n'), /1 commit\(s\) behind origin\/main and changes shared code:\n {4}src\/shared\/new\.ts/);
    });
    test('glob shared path counts', () => {
        assert.equal(checkBehindMain(mine, cfg, [branchWith('steps', 'src/app/steps/new.ts')], { fetch: false }).status, 'block');
    });
    test('behind + client-only change (notShared) = warn', () => {
        assert.equal(checkBehindMain(mine, cfg, [branchWith('client', 'src/shared/clients/new.ts')], { fetch: false }).status, 'warn');
    });
    test('up to date + shared change = ok', () => {
        git(mine, 'switch', '-q', '-C', 'fresh', 'origin/main');
        write(mine, 'src/shared/x.ts', '//\n');
        git(mine, 'add', '.');
        git(mine, 'commit', '-qm', 'fresh');
        assert.equal(checkBehindMain(mine, cfg, [sha(mine)], { fetch: false }).status, 'ok');
    });
    test('mode block blocks any behind branch; mode off never checks', () => {
        const s = branchWith('client2', 'clients/new.json');
        assert.equal(checkBehindMain(mine, normalizeConfig({ ...CONFIG, behindMain: 'block' }), [s], { fetch: false }).status, 'block');
        assert.equal(checkBehindMain(mine, normalizeConfig({ ...CONFIG, behindMain: 'off' }), [s], { fetch: false }).status, 'ok');
    });
});

describe('installed hooks on a real git push', () => {
    before(() => { install(mine, cfg); });

    test('hooks are written, marked and enabled', () => {
        for (const h of ['pre-commit', 'pre-push', 'post-merge', 'post-rewrite']) {
            assert.ok(fs.readFileSync(path.join(mine, '.githooks', h), 'utf8').includes(MARKER));
        }
        assert.equal(git(mine, 'config', 'core.hooksPath').out.trim(), '.githooks');
        assert.match(fs.readFileSync(path.join(mine, '.gitattributes'), 'utf8'), /^\.githooks\/\* text eol=lf$/m);
    });
    test('refuses to overwrite a hook it does not manage, unless --force', () => {
        const other = path.join(tmp, 'other');
        git(tmp, 'clone', '-q', origin, other);
        write(other, '.githooks/pre-push', '#!/bin/sh\necho mine\n');
        assert.throws(() => install(other, cfg), /not managed by git-guard/);
        install(other, cfg, { force: true });
        assert.ok(fs.readFileSync(path.join(other, '.githooks/pre-push'), 'utf8').includes(MARKER));
    });
    test('push to main is blocked', () => {
        branchWith('main', 'clients/direct.json'); // main itself, ahead of origin/main after a merge below
        git(mine, 'merge', '-q', '--no-edit', 'origin/main');
        const r = git(mine, 'push', 'origin', 'main');
        assert.notEqual(r.code, 0);
        assert.match(r.out, /push to main is blocked/);
    });
    test('push of a behind branch that changes shared code is blocked with the merge advice', () => {
        branchWith('feature-shared', 'src/shared/feature.ts');
        const r = git(mine, 'push', 'origin', 'feature-shared');
        assert.notEqual(r.code, 0);
        assert.match(r.out, /push blocked: this branch is 1 commit\(s\) behind origin\/main/);
        assert.match(r.out, /git merge origin\/main/);
        assert.match(r.out, /npm run test:affected/);
    });
    test('after merging main the same branch pushes, and the checks run', () => {
        const m = git(mine, 'merge', '-q', '--no-edit', 'origin/main');
        assert.match(m.out, /git-guard: merged: 1 file\(s\) changed/);
        const r = git(mine, 'push', 'origin', 'feature-shared');
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /git-guard: echo check/);
    });
    test('behind but client-only: pushes with a warning', () => {
        branchWith('feature-client', 'clients/other.json');
        const r = git(mine, 'push', 'origin', 'feature-client');
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /behind origin\/main\. Merge it/);
    });
    test('a failing check blocks the push', () => {
        git(mine, 'switch', '-q', '-C', 'feature-fail', 'origin/main');
        write(mine, 'git-guard.config.json', JSON.stringify({ ...CONFIG, checks: { prePush: [{ name: 'typecheck', run: 'node -e "process.exit(3)"' }] } }));
        git(mine, 'add', 'git-guard.config.json');
        git(mine, 'commit', '-qm', 'fail');
        const r = git(mine, 'push', 'origin', 'feature-fail');
        assert.notEqual(r.code, 0);
        assert.match(r.out, /push blocked: typecheck failed/);
    });
    test('pre-commit blocks a commit on main when blockCommitsOnProtected is on', () => {
        git(mine, 'switch', '-q', '-C', 'main', 'origin/main');
        write(mine, 'git-guard.config.json', JSON.stringify({ ...CONFIG, blockCommitsOnProtected: true }));
        git(mine, 'add', 'git-guard.config.json');
        const r = sh(mine, 'git', ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-qm', 'on main']);
        assert.notEqual(r.code, 0);
        assert.match(r.out, /commit on main is blocked/);
    });
});

describe('agent files', () => {
    test('creates, appends and updates only its own block', () => {
        const root = path.join(tmp, 'agents');
        fs.mkdirSync(root);
        write(root, 'CLAUDE.md', '# Project rules\r\n\r\nKeep this.\r\n');
        const first = writeAgentFiles(root, cfg);
        assert.deepEqual(first.map((r) => r.action), ['created', 'appended', 'created']);
        const claude = fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
        assert.ok(claude.startsWith('# Project rules\r\n\r\nKeep this.\r\n'));
        assert.ok(!/[^\r]\n/.test(claude), 'keeps CRLF line endings');
        assert.match(claude, /`src\/shared\/`, `src\/\*\/steps\/` \(except `src\/shared\/clients\/`\)/);
        assert.deepEqual(writeAgentFiles(root, cfg).map((r) => r.action), ['unchanged', 'unchanged', 'unchanged']);
        const changed = normalizeConfig({ ...CONFIG, mainBranch: 'develop' });
        assert.deepEqual(writeAgentFiles(root, changed).map((r) => r.action), ['updated', 'updated', 'updated']);
        const text = fs.readFileSync(path.join(root, '.github/copilot-instructions.md'), 'utf8');
        assert.equal(text.split(START).length, 2);
        assert.equal(text.split(END).length, 2);
        assert.match(text, /Never push to `develop`/);
    });
});

describe('cli', () => {
    test('doctor says "not ready" while setup tasks are open', () => {
        git(mine, 'checkout', '-q', '--', 'git-guard.config.json');
        git(mine, 'reset', '-q');
        git(mine, 'switch', '-q', '-C', 'main', 'origin/main');
        const r = sh(mine, process.execPath, [BIN, 'doctor']);
        assert.equal(r.code, 1, r.out);
        assert.match(r.out, /✓ hooks/);
        assert.match(r.out, /✗ agents \(required\)/);
        assert.match(r.out, /not ready/);
    });
    test('check behind-main exits 1 when it would block', () => {
        const s = branchWith('cli-shared', 'src/shared/cli.ts');
        const r = sh(mine, process.execPath, [BIN, 'check', 'behind-main', s, '--no-fetch']);
        assert.equal(r.code, 1, r.out);
        assert.match(r.out, /block/);
    });
    test('a bad config gives a clear error', () => {
        const root = path.join(tmp, 'bad');
        git(tmp, 'init', '-q', root);
        write(root, 'git-guard.config.json', '{"behindMain":"maybe"}');
        const r = sh(root, process.execPath, [BIN, 'doctor']);
        assert.equal(r.code, 1);
        assert.match(r.out, /"behindMain" must be one of/);
    });
});

describe('setup flow on a fresh project (what the AI agent goes through)', () => {
    let root;
    const gg = (...args) => sh(root, process.execPath, [BIN, ...args]);
    const readCfg = () => JSON.parse(fs.readFileSync(path.join(root, 'git-guard.config.json'), 'utf8'));
    const saveCfg = (patch) => write(root, 'git-guard.config.json', JSON.stringify({ ...readCfg(), ...patch }, null, 2));

    before(() => {
        root = path.join(tmp, 'fresh');
        git(tmp, 'init', '-q', '-b', 'main', root); // a project that has never seen git-guard
        git(root, 'remote', 'add', 'origin', origin);
        write(root, 'package.json', JSON.stringify({ name: 'fresh', scripts: { typecheck: 'tsc --noEmit', test: 'playwright test' } }, null, 2));
        write(root, 'tsconfig.json', '{}');
        write(root, 'playwright.config.ts', 'export default {};');
        write(root, 'src/core/base.ts', '//');
        write(root, 'src/features/a/a.ts', '//');
        write(root, 'CLAUDE.md', '# Our rules\n');
    });

    test('first run: creates the config, prepare script, hooks and agent rules, and lists project-specific tasks', () => {
        const r = gg('setup');
        assert.equal(r.code, 0, r.out);
        assert.ok(fs.existsSync(path.join(root, 'git-guard.config.json')));
        assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.prepare, 'git-guard install || exit 0');
        assert.equal(git(root, 'config', 'core.hooksPath').out.trim(), '.githooks');
        assert.match(r.out, /TO DO — for the AI agent/);
        assert.match(r.out, /Main and protected branches confirmed \[branches, required\] — missing: not confirmed yet/);
        assert.match(r.out, /ASK THE USER, showing what was detected: \(1\) Which branch do feature branches/);
        assert.equal(readCfg().branchesConfirmed, false);
        assert.match(r.out, /language: TypeScript/);
        assert.match(r.out, /test runner: playwright/);
        assert.match(r.out, /folders in src\/: src\/core\/ src\/features\//);
        assert.match(r.out, /Shared code paths .*\n.*\n.*\n {3}ASK THE USER/);
        assert.match(r.out, /Pre-push checks script .*missing/);
        assert.match(r.out, /Candidates found in this repo: package.json script: npm run typecheck; the project/);
        assert.match(r.out, /Affected-tests script/);
        const claude = fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
        assert.ok(claude.startsWith('# Our rules\n'));
        assert.match(claude, /git-guard setup is not finished/);
    });
    test('doctor is "not ready" and a push only reminds (requireSetup off)', () => {
        assert.equal(gg('doctor').code, 1);
    });
    test('the user confirms the branches', () => {
        saveCfg({ branchesConfirmed: true });
        assert.match(gg('setup').out, /✓ branches .*main: main; protected: main/);
    });
    test('a configured script that does not exist is reported as broken', () => {
        saveCfg({ sharedPaths: ['src/core/', 'src/missing/'], checks: { preCommit: [], prePush: [{ name: 'checks', run: 'node scripts/git-guard/checks.mjs' }] } });
        const r = gg('setup');
        assert.match(r.out, /! shared-paths .*not found in the repo: src\/missing\//);
        assert.match(r.out, /! checks .*scripts\/git-guard\/checks\.mjs does not exist/);
    });
    test('affected: an npm script that is not in package.json is broken', () => {
        saveCfg({ sharedPaths: ['src/core/'], afterMergeCommand: 'npm run test:affected', info: { prePush: [{ name: 'affected', run: 'node scripts/git-guard/affected.mjs --list' }], postMerge: [] } });
        write(root, 'scripts/git-guard/checks.mjs', 'console.log("✓ ok")');
        write(root, 'scripts/git-guard/affected.mjs', 'console.log("Run plan:")');
        const r = gg('setup');
        assert.match(r.out, /✓ checks/);
        assert.match(r.out, /! affected .*package\.json has no "test:affected" script/);
    });
    test('generate: codeowners needs owners; ci and pr-template are written from the config', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        pkg.scripts['test:affected'] = 'node scripts/git-guard/affected.mjs';
        write(root, 'package.json', JSON.stringify(pkg, null, 2));
        const no = gg('generate', 'codeowners');
        assert.equal(no.code, 1);
        assert.match(no.out, /"owners" is empty/);
        write(root, 'src/core/clients/acme.ts', '//');
        saveCfg({ owners: ['@org/core'], notShared: ['src/core/clients/'] });
        assert.equal(gg('generate', 'codeowners').code, 0);
        const co = fs.readFileSync(path.join(root, '.github/CODEOWNERS'), 'utf8');
        assert.match(co, /^\/src\/core\/ @org\/core$/m);
        assert.match(co, /^\/src\/core\/clients\/$/m);
        assert.equal(gg('generate', 'ci').code, 0);
        const ci = fs.readFileSync(path.join(root, '.github/workflows/git-guard.yml'), 'utf8');
        assert.match(ci, /run: npm ci/);
        assert.match(ci, /run: npx git-guard run checks/);
        assert.match(ci, /run: npx git-guard run info/);
        assert.equal(gg('generate', 'pr-template').code, 0);
        assert.match(fs.readFileSync(path.join(root, '.github/pull_request_template.md'), 'utf8'), /npm run test:affected/);
        assert.equal(gg('generate', 'pr-template').code, 1, 'does not overwrite an existing template');
    });
    test('all tasks done: "Setup finished", the reminder leaves the agent files, doctor is ready', () => {
        const r = gg('setup');
        assert.match(r.out, /9 of 9 tasks done\. Setup finished\./, r.out);
        assert.doesNotMatch(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), /setup is not finished/);
        assert.equal(gg('doctor').code, 0);
        const j = JSON.parse(gg('setup', '--json').out);
        assert.equal(j.finished, true);
        assert.equal(j.tasks.length, 9);
    });
    test('a skipped optional task counts as decided', () => {
        fs.rmSync(path.join(root, '.github/pull_request_template.md'));
        assert.doesNotMatch(gg("setup").out, /tasks done\. Setup finished/);
        saveCfg({ skip: ['pr-template'] });
        assert.match(gg("setup").out, /tasks done\. Setup finished/);
    });
    test('run checks runs checks.prePush', () => {
        const r = gg('run', 'checks');
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /✓ ok/);
    });
});

describe('install never breaks npm install', () => {
    test('outside a git repo, without a config, and in CI it exits 0', () => {
        const plain = fs.mkdtempSync(path.join(tmp, 'plain-'));
        assert.equal(sh(plain, process.execPath, [BIN, 'install']).code, 0);
        const noCfg = path.join(tmp, 'nocfg');
        git(tmp, 'init', '-q', noCfg);
        const r = sh(noCfg, process.execPath, [BIN, 'install']);
        assert.equal(r.code, 0);
        assert.match(r.out, /run "npx git-guard setup"/);
        const ci = spawnSync(process.execPath, [BIN, 'install'], { cwd: noCfg, encoding: 'utf8', env: { ...ENV, CI: 'true' } });
        assert.equal(ci.status, 0);
        assert.match(ci.stdout, /CI detected/);
    });
    test('hooks use the stable node_modules/<name>/ path when it exists (pnpm, symlinks)', () => {
        const root = path.join(tmp, 'pnpm');
        git(tmp, 'init', '-q', root);
        write(root, 'node_modules/@sandipkmif/git-guard/bin/git-guard.mjs', '// stand-in');
        install(root, cfg);
        assert.match(fs.readFileSync(path.join(root, '.githooks/pre-push'), 'utf8'), /bin="\$\(git rev-parse --show-toplevel\)\/node_modules\/@sandipkmif\/git-guard\/bin\/git-guard\.mjs"/);
    });
});

describe('conflicts and requireSetup', () => {
    test('conflicts lists conflicted files and marks shared code', () => {
        const root = path.join(tmp, 'conflict');
        git(tmp, 'clone', '-q', origin, root);
        write(root, 'git-guard.config.json', JSON.stringify(CONFIG));
        git(root, 'switch', '-q', '-c', 'a');
        write(root, 'src/shared/util.ts', 'export const a = 2;\n');
        git(root, 'commit', '-qam', 'a');
        git(root, 'switch', '-q', '-c', 'b', 'origin/main');
        write(root, 'src/shared/util.ts', 'export const a = 3;\n');
        git(root, 'commit', '-qam', 'b');
        assert.notEqual(sh(root, 'git', ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'merge', 'a']).code, 0);
        const r = sh(root, process.execPath, [BIN, 'conflicts']);
        assert.equal(r.code, 1);
        assert.match(r.out, /src\/shared\/util\.ts {3}← shared code/);
        assert.match(r.out, /Never take one side blindly/);
        sh(root, 'git', ['merge', '--abort']);
    });
    test('requireSetup: true blocks the push until setup is done', () => {
        const root = path.join(tmp, 'strict');
        git(tmp, 'clone', '-q', origin, root);
        write(root, 'git-guard.config.json', JSON.stringify({ ...CONFIG, requireSetup: true }));
        install(root, normalizeConfig({ ...CONFIG, requireSetup: true }));
        git(root, 'switch', '-q', '-c', 'feature', 'origin/main');
        write(root, 'clients/x.json', '{}');
        git(root, 'add', 'clients/x.json');
        git(root, 'commit', '-qm', 'x');
        const r = git(root, 'push', 'origin', 'feature');
        assert.notEqual(r.code, 0);
        assert.match(r.out, /push blocked: setup is not finished \(agents\)/);
    });
});

describe('branches: not every team merges into main', () => {
    let root;
    const gg = (...args) => sh(root, process.execPath, [BIN, ...args]);
    const readCfg = () => JSON.parse(fs.readFileSync(path.join(root, 'git-guard.config.json'), 'utf8'));
    const saveCfg = (patch) => write(root, 'git-guard.config.json', JSON.stringify({ ...readCfg(), ...patch }, null, 2));

    before(() => {
        // A git-flow remote: default branch develop, releases on main.
        const flow = path.join(tmp, 'flow.git');
        git(tmp, 'init', '--bare', '-q', '-b', 'develop', flow);
        const seed = path.join(tmp, 'flow-seed');
        git(tmp, 'clone', '-q', flow, seed);
        write(seed, 'src/core/a.ts', '//');
        git(seed, 'add', '.');
        git(seed, 'commit', '-qm', 'init');
        git(seed, 'push', '-q', 'origin', 'HEAD:develop', 'HEAD:main');
        root = path.join(tmp, 'flow');
        git(tmp, 'clone', '-q', flow, root);
    });

    test('setup starts from the remote default branch and asks the user to confirm it', () => {
        const r = gg('setup');
        assert.equal(r.code, 0, r.out);
        assert.equal(readCfg().mainBranch, 'develop');
        assert.match(r.out, /mainBranch "develop", origin's default branch; to be confirmed/);
        assert.match(r.out, /origin's default branch is "develop"; branches on origin: develop, main/);
    });
    test('a mainBranch that is not on the remote is broken', () => {
        saveCfg({ mainBranch: 'master', branchesConfirmed: true });
        assert.match(gg('setup').out, /! branches .*mainBranch "master" is not a branch on origin \(it has: develop, main\)/);
    });
    test('protectedBranches accepts patterns: release/* is blocked, a feature branch is not', () => {
        saveCfg({ mainBranch: 'develop', protectedBranches: ['develop', 'main', 'release/*'], behindMain: 'off' });
        install(root, normalizeConfig(readCfg()));
        git(root, 'switch', '-q', '-c', 'release/1.0');
        const blocked = git(root, 'push', 'origin', 'release/1.0');
        assert.notEqual(blocked.code, 0);
        assert.match(blocked.out, /push to release\/1\.0 is blocked\. Push your branch and open a pull request into develop/);
        git(root, 'switch', '-q', '-c', 'feature/x');
        assert.equal(git(root, 'push', '-q', 'origin', 'feature/x').code, 0);
    });
});
