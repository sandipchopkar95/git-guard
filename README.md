# git-guard

Git hooks that keep a shared repository safe when several people **and their AI agents** (Claude Code, GitHub Copilot, Cursor, Codex, …) push to it.

No dependencies, Node 20+, Windows / macOS / Linux. No editor plugin: the rules are plain git hooks, so they apply to whoever runs `git commit` / `git push`, a person or an agent.

## Install it with your AI agent (recommended)

Paste this into Claude Code or GitHub Copilot (agent mode) in your project:

> Install git-guard in this repository: run `npm install --save-dev git-guardrails`, then `npx git-guard setup`, and do the tasks it prints, in order. Write every script for this project (read its code first), ask me where a task says ASK THE USER, and rerun `npx git-guard setup` until it says "Setup finished". Then show me what changed.

`git-guard setup` does the generic parts itself and hands the project-specific parts to the agent:

| Task | Level | Who does it |
|---|---|---|
| `hooks`: install the git hooks | required | git-guard |
| `branches`: which branch pull requests merge into (`main`, `master`, `develop`, …) and which nobody pushes to | required | git-guard starts from the remote's default branch; agent **asks you** to confirm |
| `agents`: git rules in `CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md` | required | git-guard |
| `shared-paths`: which folders are shared code | required | agent proposes from the code, **asks you**, writes the config |
| `checks`: a fast checks script for **this** project (typecheck, lint, the project's own guards) | required | agent writes it (or reuses an existing script), runs it once |
| `affected`: an affected-tests script for **this** project (changed files → the tests they can break) | recommended | agent writes it or wires the one you have, **asks you** about test groups, proves it on a scratch change |
| `ci`: GitHub Actions workflow running the checks | recommended | **asks you**, then `git-guard generate ci` |
| `codeowners`: reviewers for shared code | optional | **asks you** who, then `git-guard generate codeowners` |
| `pr-template`: pull request checklist | optional | **asks you**, then `git-guard generate pr-template` |

Each task is checked from the files, not from memory: a script named in the config that does not exist, an npm script that is missing, or a shared path that is not in the repo shows as broken (`!`). A task the team does not want goes in `"skip"` in the config. Until every task is done or skipped:

- the agent files carry a line "git-guard setup is not finished", so every agent session sees it;
- `npm install`, pushes and merges print a reminder; with `"requireSetup": true` pushes are blocked;
- `npx git-guard doctor` exits 1.

The project-specific scripts live in the project (for example `scripts/git-guard/`), never in this package: each project's checks and test selection are its own.

## What the hooks do

| When | What happens |
|---|---|
| `git push` to `mainBranch` or any of `protectedBranches` | **Blocked**: push a branch and open a pull request |
| `git push` from a branch **behind `origin/main` that changes shared code** | **Blocked**, with the shared files listed and the fix: merge main, run the affected tests, push again |
| `git push` from a branch behind main that changes only non-shared code | Allowed, with a warning |
| `git push` | `checks.prePush` run (a failure blocks the push), then `info.prePush` (information only, e.g. the affected-tests plan) |
| `git commit` | `checks.preCommit` run; optionally no commits on `main` (`blockCommitsOnProtected`) |
| after `git pull` / `merge` / `rebase` | What came in, which of it is shared code, and `afterMergeCommand` to run |
| merge conflict | `npx git-guard conflicts`: the conflicted files, shared ones marked, and the rule: keep both sides' intent, never take one side blindly |

How "shared" is decided: git lists the files your branch changed (`git diff --name-only <merge-base> <your commit>`), and each path is matched against `sharedPaths` / `notShared`. git-guard does not read imports; working out which **tests** a change affects is the job of the project's affected-tests script.

What it does **not** do: resolve merge conflicts for you, or stop someone who runs `git push --no-verify`. Pair it with GitHub branch protection on `main` (required pull request, required check, code-owner review) for the server-side lock.

## Manual setup

```sh
npm install --save-dev git-guardrails
npx git-guard setup        # rerun after each change until "Setup finished"
```

`setup` creates `git-guard.config.json`, adds `"prepare": "git-guard install || exit 0"` to `package.json` (teammates get the hooks at their next `npm install`; it never fails an install outside git, in CI or without dev dependencies), installs the hooks and writes the agent rules. Commit the config, `.githooks/`, `.gitattributes`, `package.json`, the agent files and your scripts.

A project that already has hooks in `.githooks/`: move what they do into `checks` / `info`, then `npx git-guard install --force`.

## git-guard.config.json

```jsonc
{
  "remote": "origin",
  "mainBranch": "main",
  "protectedBranches": [],             // empty = [mainBranch]; * allowed: ["develop", "main", "release/*"]
  "branchesConfirmed": true,           // setup asks you about the branches until this is true
  "sharedPaths": ["src/core/", "src/*/steps/", "package.json"],
  "notShared": ["src/core/clients/"],  // exceptions inside sharedPaths
  "behindMain": "block-shared",        // off | warn | block-shared | block
  "blockCommitsOnProtected": false,
  "checks": {                          // blocking
    "preCommit": [],
    "prePush": [{ "name": "typecheck + lint", "run": "node scripts/git-guard/checks.mjs" }]
  },
  "info": {                            // information only
    "prePush": [{ "name": "tests this change affects", "run": "node scripts/git-guard/affected.mjs --list" }],
    "postMerge": []
  },
  "afterMergeCommand": "npm run test:affected",
  "agentFiles": ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"],
  "hooksDir": ".githooks",
  "owners": ["@org/core-team"],        // for generate codeowners
  "skip": [],                          // setup tasks the team decided against: affected, ci, codeowners, pr-template
  "requireSetup": false                // true: block pushes until the required setup tasks are done
}
```

Paths: `folder/` = the folder and everything in it, `file.json` = one file, `*` = one folder level, `**` = any depth. Commands run from the repo root with the platform shell (cmd on Windows): keep each to one command and put anything longer in a script. A full example: `examples/artifi-playwright.config.json`.

## Commands

```
git-guard setup [--json]          start here (alias: init); rerun until "Setup finished"
git-guard install [--force]       write the hooks, set core.hooksPath (never fails npm install)
git-guard agents                  rewrite the rules block in the agent files
git-guard generate <ci|codeowners|pr-template> [--force]
git-guard run <checks|info|pre-commit>   run the configured commands (CI uses run checks)
git-guard conflicts               conflicted files and how to resolve them (exit 1 while any exist)
git-guard doctor                  setup status (exit 1 when a required task is not done)
git-guard check behind-main [<sha>…] [--no-fetch] [--main-ref <ref>]
git-guard hook <name>             called by the hook scripts
```

## AI agents

| Agent | Reads |
|---|---|
| Claude Code | `CLAUDE.md` |
| GitHub Copilot (VS Code agent mode, coding agent) | `.github/copilot-instructions.md`, `AGENTS.md` |
| Cursor, Codex and others | `AGENTS.md` |

Only the marked block (`<!-- git-guard:start -->` … `<!-- git-guard:end -->`) is git-guard's; the rest of each file and its line endings are kept.

## Developing git-guard

```sh
npm test    # end-to-end tests on throwaway repos: real git push through the hooks, and the full setup flow
```

Published on npm as `git-guardrails` (the command is still `git-guard`): `npm install --save-dev git-guardrails`. Or straight from GitHub at a fixed tag: `npm install --save-dev github:sandipchopkar95/git-guard#v0.3.4`.

Up to v0.3.2 the package was `@sandipkmif/git-guard`, which is now deprecated. To switch: `npm uninstall @sandipkmif/git-guard`, `npm install --save-dev git-guardrails`, then `npx git-guard setup` to rewrite the hooks in `.githooks/`, and commit them.

## License

MIT
