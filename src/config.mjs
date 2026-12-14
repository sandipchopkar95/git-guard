import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_FILE = 'git-guard.config.json';

export const BEHIND_MAIN_MODES = ['off', 'warn', 'block-shared', 'block'];

export const DEFAULTS = {
    remote: 'origin',
    mainBranch: 'main',
    protectedBranches: [],          // empty = [mainBranch]
    sharedPaths: [],
    notShared: [],
    behindMain: 'block-shared',     // off | warn | block-shared | block
    blockCommitsOnProtected: false,
    checks: { preCommit: [], prePush: [] },
    info: { prePush: [], postMerge: [] },
    afterMergeCommand: '',
    agentFiles: ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md'],
    hooksDir: '.githooks',
};

/** The starting config written by `git-guard init`. */
export const TEMPLATE = {
    $comment: 'git-guard settings. Docs: README of @mrrsoft/git-guard. A path ending in / is a folder; * and ** are allowed.',
    remote: 'origin',
    mainBranch: 'main',
    sharedPaths: [],
    notShared: [],
    behindMain: 'block-shared',
    checks: {
        preCommit: [],
        prePush: [],
    },
    info: { prePush: [], postMerge: [] },
    afterMergeCommand: '',
    agentFiles: DEFAULTS.agentFiles,
};

function fail(msg) {
    throw new Error(`git-guard: ${CONFIG_FILE}: ${msg}`);
}

function stringList(value, name) {
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) fail(`"${name}" must be a list of strings`);
    return value;
}

function commandList(value, name) {
    if (!Array.isArray(value)) fail(`"${name}" must be a list of { "name", "run" }`);
    for (const c of value) {
        if (!c || typeof c.name !== 'string' || typeof c.run !== 'string') fail(`every entry of "${name}" needs a "name" and a "run" string`);
    }
    return value;
}

export function normalizeConfig(raw = {}) {
    const cfg = {
        ...DEFAULTS,
        ...raw,
        checks: { ...DEFAULTS.checks, ...(raw.checks ?? {}) },
        info: { ...DEFAULTS.info, ...(raw.info ?? {}) },
    };
    for (const key of ['remote', 'mainBranch', 'afterMergeCommand', 'hooksDir']) {
        if (typeof cfg[key] !== 'string') fail(`"${key}" must be a string`);
    }
    for (const key of ['protectedBranches', 'sharedPaths', 'notShared', 'agentFiles']) stringList(cfg[key], key);
    if (!BEHIND_MAIN_MODES.includes(cfg.behindMain)) fail(`"behindMain" must be one of ${BEHIND_MAIN_MODES.join(', ')}`);
    commandList(cfg.checks.preCommit, 'checks.preCommit');
    commandList(cfg.checks.prePush, 'checks.prePush');
    commandList(cfg.info.prePush, 'info.prePush');
    commandList(cfg.info.postMerge, 'info.postMerge');
    if (cfg.protectedBranches.length === 0) cfg.protectedBranches = [cfg.mainBranch];
    return cfg;
}

export function configPath(root) {
    return path.join(root, CONFIG_FILE);
}

export function loadConfig(root) {
    const file = configPath(root);
    if (!fs.existsSync(file)) throw new Error(`git-guard: ${CONFIG_FILE} not found in ${root}. Run: npx git-guard init`);
    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        fail(`not valid JSON (${e.message})`);
    }
    return normalizeConfig(raw);
}
