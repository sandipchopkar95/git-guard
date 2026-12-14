// What kind of project is this? Facts only, used to write project-specific setup instructions.
import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.mjs';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'test-results', 'playwright-report', 'reports', 'logs']);

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function dirs(root, rel) {
    try {
        return fs.readdirSync(path.join(root, rel), { withFileTypes: true })
            .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !SKIP_DIRS.has(d.name))
            .map((d) => (rel ? `${rel}/${d.name}/` : `${d.name}/`));
    } catch {
        return [];
    }
}

export function detectProject(root) {
    const has = (f) => fs.existsSync(path.join(root, f));
    const files = (() => { try { return fs.readdirSync(root); } catch { return []; } })();
    const pkg = readJson(path.join(root, 'package.json'));
    const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };

    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'bun' : 'npm';
    const runScript = (name) => (pm === 'npm' ? `npm run ${name}` : `${pm} ${name}`);

    const testRunners = [
        ['playwright', /^playwright\.config\.[cm]?[jt]s$/, '@playwright/test'],
        ['vitest', /^vitest\.config\.[cm]?[jt]s$/, 'vitest'],
        ['jest', /^jest\.config\.[cm]?[jt]s(on)?$/, 'jest'],
        ['cypress', /^cypress\.config\.[cm]?[jt]s$/, 'cypress'],
        ['mocha', /^\.mocharc/, 'mocha'],
    ].filter(([, re, dep]) => files.some((f) => re.test(f)) || dep in deps).map(([name]) => name);

    const eslint = files.find((f) => /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\.[a-z]+)?)$/.test(f)) ?? (pkg?.eslintConfig ? 'package.json' : null);

    const top = dirs(root, '');
    const src = has('src') ? [...dirs(root, 'src'), ...dirs(root, 'src').flatMap((d) => dirs(root, d.slice(0, -1)))] : [];

    let workflows = [];
    try { workflows = fs.readdirSync(path.join(root, '.github', 'workflows')).filter((f) => /\.ya?ml$/.test(f)); } catch { /* none */ }

    return {
        packageManager: pm,
        runScript,
        hasPackageJson: !!pkg,
        scripts: pkg?.scripts ?? {},
        typescript: has('tsconfig.json'),
        eslint,
        prettier: files.some((f) => /^\.prettierrc|^prettier\.config/.test(f)),
        testRunners,
        folders: { top, src },
        workflows,
        codeowners: ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'].find(has) ?? null,
        prTemplate: ['.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md', 'pull_request_template.md'].find(has) ?? null,
    };
}

/** One line per fact, for the setup report. */
export function describeProject(p) {
    const scripts = Object.keys(p.scripts);
    return [
        `package manager: ${p.packageManager}${p.hasPackageJson ? '' : ' (no package.json)'}`,
        `language: ${p.typescript ? 'TypeScript (tsconfig.json)' : 'JavaScript / other'}`,
        `lint: ${[p.eslint && `ESLint (${p.eslint})`, p.prettier && 'Prettier'].filter(Boolean).join(', ') || 'none found'}`,
        `test runner: ${p.testRunners.join(', ') || 'none found'}`,
        `package.json scripts: ${scripts.length ? scripts.join(', ') : 'none'}`,
        `top folders: ${p.folders.top.join(' ') || 'none'}`,
        ...(p.folders.src.length ? [`folders in src/: ${p.folders.src.join(' ')}`] : []),
        `CI workflows: ${p.workflows.join(', ') || 'none'}`,
    ];
}

/**
 * The remote's branches and its default branch (from <remote>/HEAD, else a common name that exists).
 * Local refs only: no network. `default` is null when nothing could be found (no fetch yet).
 */
export function detectBranches(root, remote) {
    const r = git(root, ['for-each-ref', '--format=%(refname)', `refs/remotes/${remote}/`]);
    const prefix = `refs/remotes/${remote}/`;
    const branches = r.ok ? r.out.split('\n').filter(Boolean).map((b) => b.slice(prefix.length)).filter((b) => b && b !== 'HEAD') : [];
    const head = git(root, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`]).out;
    const fromHead = head.startsWith(prefix) ? head.slice(prefix.length) : '';
    const def = fromHead || ['main', 'master', 'develop', 'trunk'].find((b) => branches.includes(b)) || null;
    return { default: def, branches, fromHead: !!fromHead };
}
