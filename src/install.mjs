// Writes the hook scripts into hooksDir and points git at them (core.hooksPath).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './git.mjs';

export const MARKER = '# managed by git-guard';

/** hook name → blocks when git-guard is missing? */
export const HOOKS = {
    'pre-commit': true,
    'pre-push': true,
    'post-merge': false,
    'post-rewrite': false,
};

const BIN = fileURLToPath(new URL('../bin/git-guard.mjs', import.meta.url));
const PKG_NAME = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;
const slash = (p) => p.split(path.sep).join('/');

function hookScript(name, binExpr, blocking) {
    return [
        '#!/bin/sh',
        `${MARKER}: regenerate with \`npx git-guard install\`; settings live in git-guard.config.json, not here.`,
        `bin=${binExpr}`,
        'if [ ! -f "$bin" ]; then',
        `    echo "git-guard: not installed in this clone (run npm install). ${blocking ? `${name} blocked.` : 'Skipped.'}"`,
        `    exit ${blocking ? 1 : 0}`,
        'fi',
        `exec node "$bin" hook ${name} "$@"`,
        '',
    ].join('\n');
}

export function install(root, cfg, { force = false } = {}) {
    // Prefer the stable node_modules/<name>/ path: with pnpm the real file sits in a versioned folder
    // (node_modules/.pnpm/<name>@<version>/…), which would change the committed hooks on every upgrade.
    const stable = path.join(root, 'node_modules', ...PKG_NAME.split('/'), 'bin', 'git-guard.mjs');
    const rel = slash(path.relative(root, fs.existsSync(stable) ? stable : BIN));
    const inside = !rel.startsWith('..') && !path.isAbsolute(rel);
    // Inside the repo (node_modules): the same committed file works for everyone.
    // Outside (global install, local development): an absolute path that only works on this machine.
    const binExpr = inside ? `"$(git rev-parse --show-toplevel)/${rel}"` : `"${slash(BIN)}"`;

    const dir = path.join(root, cfg.hooksDir);
    const foreign = Object.keys(HOOKS).filter((h) => {
        const file = path.join(dir, h);
        return fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(MARKER);
    });
    if (foreign.length && !force) {
        throw new Error(
            `git-guard: ${cfg.hooksDir}/${foreign.join(', ')} already exist and are not managed by git-guard. ` +
            'Move their logic into git-guard.config.json (checks / info), then run: npx git-guard install --force',
        );
    }

    fs.mkdirSync(dir, { recursive: true });
    for (const [name, blocking] of Object.entries(HOOKS)) {
        const file = path.join(dir, name);
        fs.writeFileSync(file, hookScript(name, binExpr, blocking));
        try { fs.chmodSync(file, 0o755); } catch { /* Windows: not needed */ }
    }
    const hooksPath = slash(cfg.hooksDir);
    const set = git(root, ['config', 'core.hooksPath', hooksPath]);
    if (!set.ok) throw new Error(`git-guard: could not set core.hooksPath (${set.err})`);

    // Hook scripts must keep LF line endings on every OS (CRLF breaks /bin/sh).
    const attrFile = path.join(root, '.gitattributes');
    const attrLine = `${hooksPath}/* text eol=lf`;
    const attrs = fs.existsSync(attrFile) ? fs.readFileSync(attrFile, 'utf8') : '';
    if (!attrs.split(/\r?\n/).includes(attrLine)) {
        fs.writeFileSync(attrFile, `${attrs}${attrs && !attrs.endsWith('\n') ? '\n' : ''}${attrLine}\n`);
    }
    return { dir: hooksPath, hooks: Object.keys(HOOKS), portable: inside };
}
