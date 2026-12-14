# git-guard

Git hooks that keep a shared repository safe when several people **and their AI agents** (Claude Code, GitHub Copilot, Cursor, Codex, …) push to it.

No dependencies, Node 20+, works on Windows, macOS and Linux. Needs no editor plugin: the rules are enforced by plain git hooks, so they apply to whoever runs `git commit` / `git push` — a person in a terminal, VS Code, Claude Code or Copilot agent mode.

## What it does

| When | What happens |
|---|---|
| `git push` to `main` (or any protected branch) | **Blocked**: push a branch and open a pull request |
| `git push` from a branch **behind `origin/main` that changes shared code** | **Blocked**, with the shared files listed and the fix: merge main, run the tests, push again |
| `git push` from a branch behind main that changes only non-shared code | Allowed, with a warning |
| `git push` | Your `checks.prePush` commands run (typecheck, lint, …); a failure blocks the push. Then `info.prePush` commands run for information only (for example "tests this change affects") |
| `git commit` | Your `checks.preCommit` commands run; optional block of commits on `main` |
| after `git pull` / `git merge` / `git rebase` | Prints what came in, which of it is shared code, and the command to run (`afterMergeCommand`) |
| `git-guard agents` | Writes the same rules into `AGENTS.md`, `CLAUDE.md` and `.github/copilot-instructions.md`, so agents know them before a hook has to stop them |

Why block "behind main + shared code"? A shared change made on an old `main` can silently undo or collide with a teammate's shared fix. Merging `main` first brings any conflict to light on your machine, where you can run the tests, instead of in the pull request.

What it does **not** do: it does not resolve merge conflicts for you, and a person can still skip local hooks with `--no-verify`. Pair it with GitHub branch protection on `main` (required pull request, required CI check, code-owner review) for the server-side lock.

## Setup in a project

```sh
npm install --save-dev @mrrsoft/git-guard
npx git-guard init      # writes git-guard.config.json, adds "prepare": "git-guard install", installs the hooks
# edit git-guard.config.json (sharedPaths, checks), then:
npx git-guard agents    # rules block for AI agents
npx git-guard doctor    # checks the installation
```

Commit `git-guard.config.json`, the hooks folder (`.githooks/`), `.gitattributes` and the agent files. Every teammate gets the hooks turned on by their next `npm install` (the `prepare` script). Hooks are not installed when `CI` is set.

A project that already has its own hooks in `.githooks/`: move their logic into `checks` / `info`, then `npx git-guard install --force`.

## git-guard.config.json

```jsonc
{
  "remote": "origin",
  "mainBranch": "main",
  "protectedBranches": [],             // empty = [mainBranch]
  "sharedPaths": ["src/core/", "src/*/steps/", "package.json"],
  "notShared": ["src/core/clients/"],  // exceptions inside sharedPaths
  "behindMain": "block-shared",        // off | warn | block-shared | block (block any push from a branch behind main)
  "blockCommitsOnProtected": false,    // true: no commits on main at all
  "checks": {                          // blocking: a non-zero exit stops the commit / push
    "preCommit": [],
    "prePush": [{ "name": "typecheck", "run": "npx tsc --noEmit" }]
  },
  "info": {                            // information only, never blocks
    "prePush": [{ "name": "affected tests", "run": "node scripts/affected.mjs --list" }],
    "postMerge": []
  },
  "afterMergeCommand": "npm run test:affected",
  "agentFiles": ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"],
  "hooksDir": ".githooks"
}
```

Paths: `folder/` = the folder and everything in it, `file.json` = one file, `*` = any name in one folder level, `**` = any depth. Commands run from the repo root with the platform shell (cmd on Windows): keep them to one command, or put anything longer in a script.

## AI agents

The hooks are the enforcement and work for every agent, because every agent commits and pushes through git. `git-guard agents` adds the explanation: a marked block (`<!-- git-guard:start -->` … `<!-- git-guard:end -->`) in each agent file, generated from the config. Only that block is git-guard's; the rest of the file is left alone, and line endings are kept. Rerun it after changing the config.

| Agent | Reads |
|---|---|
| Claude Code | `CLAUDE.md` |
| GitHub Copilot (VS Code agent mode, coding agent) | `.github/copilot-instructions.md`, `AGENTS.md` |
| Cursor, Codex and others | `AGENTS.md` |

## Commands

```
git-guard init                write the config, add the prepare script, install
git-guard install [--force]   write the hooks and set core.hooksPath
git-guard agents              write the rules block into the agent files
git-guard doctor              check the installation (exit 1 on problems)
git-guard check behind-main [<sha>…] [--no-fetch] [--main-ref <ref>]
git-guard hook <name>         called by the hook scripts
```

## Developing git-guard

```sh
npm test    # end-to-end tests on throwaway repos (real git push through the hooks)
```

Publishing inside the organisation (pick one):

- **GitHub Packages**: keep the `@mrrsoft` scope (it must match the GitHub organisation, in lower case), add `"publishConfig": { "registry": "https://npm.pkg.github.com" }` and `"repository"` to `package.json`, then `npm publish`. Consumers add `@mrrsoft:registry=https://npm.pkg.github.com` to their `.npmrc`.
- **Straight from the git repo**, no registry: `npm install --save-dev github:MRRSoft/git-guard#v0.1.0`.
