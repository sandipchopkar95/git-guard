import { spawnSync } from 'node:child_process';

/** Runs each { name, run } command in the repo root with the platform shell. Returns the names that failed. */
export function runCommands(root, list, log = console.log) {
    const failed = [];
    for (const c of list) {
        log(`git-guard: ${c.name}`);
        const r = spawnSync(c.run, { cwd: root, shell: true, stdio: ['ignore', 'inherit', 'inherit'] });
        if (r.status !== 0) failed.push(c.name);
    }
    return failed;
}
