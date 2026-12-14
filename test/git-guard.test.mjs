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
    test('doctor reports a healthy install', () => {
        git(mine, 'checkout', '-q', '--', 'git-guard.config.json');
        git(mine, 'reset', '-q');
        git(mine, 'switch', '-q', '-C', 'main', 'origin/main');
        const r = sh(mine, process.execPath, [BIN, 'doctor']);
        assert.equal(r.code, 0, r.out);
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
