# MinimalGit for Orca

Orca sidebar plugin that shows a commit graph and runs the branch, tag, worktree and repository settings actions people use most, for local repositories and repositories on SSH hosts.
Stack: TypeScript (strict), React 19, Vite 8 (panel and worker bundled separately), system `git` and `ssh`, pnpm 12.30.1, Node 26.
Status: the panel shows the commit graph of the focused workspace, commit details, search, and a refresh that fetches every remote and compares tags. Two more tabs list the branches and the tags, with a filter, their state on the remote and the actions of their labels. It creates, renames and deletes branches and creates and deletes tags, and it pushes a branch or a tag without a checkout. It switches to a branch, a remote branch, a tag or a commit, updates a branch from its upstream (fast-forward only), and opens the workspace of another worktree. The settings screen changes the user, signing, remotes and upstreams of the repository and opens its config file. It merges, rebases, cherry-picks and reverts onto the current branch, shows an operation or unresolved conflicts until they are continued, skipped or aborted, and saves, applies, drops and branches from a stash. The row of the uncommitted changes opens a screen that lists the changed files, opens them in the editor, stages and unstages them, commits what is staged, and discards changes. All of that works for repositories on this machine, on SSH hosts and on paired Orca servers. Not built yet: FR-13 of `docs/SPEC.md` (interactive rebase). There is no release yet.

## Key Requirements

- Minimal Dependencies: Prefer the standard library over external ones. `react` and `react-dom` are the only runtime packages.
- User-Driven Checkout: Working files change only when the user picks an action that changes them: checkout, "update current branch", merge, rebase, cherry-pick, revert, stash or discard. Staging and committing leave them alone. Push, tag and branch actions never need a checkout.
- Git-Native Only: Offer only what Git supports. Never imitate a missing operation (moving a tag, renaming a remote branch) with several commands.
- Small Scope: Commits are made from whole files. Diff, staging parts of a file, amend, PR/MR and CI views are out of scope. So is everything under "이후 후보" (later candidates) in `docs/SPEC.md`.
- Fast Graph: With 10,000 commits, first view within 1s locally and 3s over an open SSH connection; lane layout within 100ms.
- Stateless Worker: Orca stops an idle worker and restarts it on the next request, so losing its memory must be harmless.
- Install Size: Stay inside Orca limits (2000 files, 50 MiB total).

## Core Commands

- `pnpm format`: Format every file with Prettier.
- `pnpm format:check`: Check formatting without writing (CI).
- `pnpm lint`: Run ESLint.
- `pnpm typecheck`: Run `tsc --noEmit`.
- `pnpm check`: `format` + `lint` + `typecheck`. Run after every TS/React change.
- `pnpm test`: Run Vitest (projects `panel` in jsdom, `node` for everything else).
- `pnpm test-e2e`: Run Playwright (Chromium) against the Vite dev server with `devHost`.
- `pnpm coverage`: Vitest with coverage.
- `pnpm build`: Typecheck, build `dist/`, then regenerate `THIRD_PARTY_NOTICES.md`.
- `pnpm dev`: Start the panel on the Vite dev server (in-memory `devHost`, no Orca needed).
- `pnpm plugin-validate`: Validate `orca-plugin.json` with the Orca CLI.
- `pnpm plugin-load`: Load this repo into Orca as a dev plugin. Needs the owner's approval; never run it for them.
- `pnpm plugin-logs`: Print the logs of the installed plugin.

## Architecture Overview

- `orca-plugin.json`: Manifest: one HTML panel (`graph`), the worker `main`, two view settings, three capabilities.
- `dist/`: Committed build output: `panel/` and `worker/main.mjs`.
- `src/protocol.ts`: The only panel ↔ worker contract: request names, inputs and outputs.
- `src/worker/`: Node side. `main.ts` registers request handlers and checks their input; `workspaces.ts` turns a workspace id into a `Repo`, remembers those on other hosts, and opens the workspace of another worktree, or the config file in that of the main one, after checking that the folder still belongs to the repository; `orcaCli.ts` asks the `orca` command about hosts and paired servers; `errors.ts` classifies failures and masks credentials.
- `src/worker/exec/`: `Runner`, which runs `git` on the machine that holds the repository: `local.ts` here, `ssh.ts` on a host over one lasting connection. Both spawn through `process.ts`.
- `src/worker/git/`: Git commands and their parsers, one file per topic. Reads go through `readGit` in `repo.ts` and never contact a remote; commands that do go through `runRemoteGit`. Whatever changes the repository runs inside `withWriteLock` (`writeLock.ts`); branch and tag actions do so through `changeRepo`, and what changes files (`switch.ts`, `update.ts`, `history.ts`, `conflicts.ts`, `stash.ts`, and also `changes.ts`, `commitStaged.ts` and `discard.ts`) through `changeFiles` (both in `change.ts`): it never stops Git halfway, so at the deadline it answers `unsettled` while Git goes on and keeps the lock, and `onLate` logs how it ended. Switch and update go through `runOnFiles` in `workingTree.ts`. Before Git touches a file, it looks for locked refs and for submodule folders that Git would delete; afterwards it reads HEAD and says what really happened: files in the way (`dirty_conflict`), files that changed although HEAD did not, or a success with a `warning`. Merge, rebase, cherry-pick, revert, continue, skip, abort, conflict resolve and stash use `runHistory`, on which `runOnFiles` is built and which leaves it to the caller to read what happened: a conflict or an empty cherry-pick is `stopped`, and any other failure that leaves the operation in progress (a hook, a signature) is `stopped` with its `error`. `operation.ts` reads the operation from the files in the Git folder of the worktree with one `git grep --no-index`; its `token` stands for what the user saw, and continue, skip, abort and resolve do nothing when it has changed. `history.ts` reviews and starts the four actions and ends an operation, `conflicts.ts` marks a file resolved or takes one side, and `stash.ts` lists and changes stashes. `status.ts` is the only reader of `git status`; it lists every untracked file, and the fingerprint covers the state of each file, not their number. `changes.ts` sorts the changes into staged, unstaged and untracked, and stages and unstages; `commitStaged.ts` commits only on the branch that the panel shows and when HEAD and what is staged are still what the `token` stands for, and never sets `LITERAL_PATHS`, because a hook would inherit it; `discard.ts` compares the contents of the files with those the user confirmed, and then, right before its first command, refuses when something else is in the place of a deleted file. It restores before it deletes, unless a new file is in the way of that, and compares the second half again in between. Git overwrites ignored files without a word in all of these, so `written.ts` works out which paths an action writes, also on the way, and `inTheWay.ts` finds what is on disk there; a prediction can miss a case, so say what a failed command has really done. A path of the repository goes to Git with `LITERAL_PATHS`, or `[id].tsx` would also match `i.tsx`. Where a hook or a filter would inherit that, as in `git restore`, write `:(literal)` before the path. An action that was cut off (timeout, lost connection) fails with `unsettled: true`, because Git may still finish it: never report it as undone. One that worked but left something behind (`Done` in `src/protocol.ts`) succeeds with a `warning`. `deleteRef.ts` deletes only the object id that the user confirmed. Every `git push` goes through `runPush` in `push.ts`, which pushes one ref whatever the push settings say, and reads its `--porcelain` lines; a force push sends the reviewed object id with a lease on the reviewed remote one. `config.ts` reads the settings with their origin and is the only file with the keys' rules, and `remoteConfig.ts` changes remotes; both compare what the user saw first and run Git through `runSteps`, which finds out after a failure how much was done. A value counts as the repository's own only when it is in its config file itself, not in an included one. A URL leaves the worker only through `maskUrl`. `fetchRemote` in `remote.ts` rewrites configured refspecs so that a refresh never overwrites a local tag or branch.
- `src/graph/layout.ts`: Pure function from commits to lanes and lines. It continues an earlier layout, so rows that are already drawn never move.
- `src/panel/`: React UI. `host/` is the only layer that touches `window.orca`: `types.ts` (`PanelHost`), `orcaHost.ts`, `devHost.ts` (dev server and E2E). Orca keeps the id of some workspaces (those of paired servers) from panels, so the panel asks the worker with `workspace.focused`.
- `src/panel/host/devData.ts`: The `orders-api` repository of the design screens. `?scenario=` opens a variant (`detached`, `large`, `fetch-partial`, `stale`, `unreachable`, `lease-stale`, `push-diverged`, `behind`, `dirty`, `update-diverged`, `worktree-unlisted`, `refs` with the branches and tags of the design screens that list them, `no-tags`, `no-remote`, `settings-read-only`, `settings-moved`, `merging`, `rebasing`, `empty-pick`, `partial`, `many`, `clean`, `commit-hook`, `no-identity`, `staged-moved`, `discard-moved`, `stashes`, `stash-conflicts`, …; see `devHost.ts`). Branch, tag, settings (`devSettings.ts`) and changed file actions (`devChanges.ts`) change it in memory until the page reloads.
- `src/panel/state/`: `repository.ts` follows the workspace, reads pages and checks for changes, rests ten times as long as a check took, and, without that rest, waits longer after each failure in a row before it connects again to a host that could not be reached (`intervalOf`); `search.ts`, `commit.ts` and `refresh.ts` run their own requests and drop late answers; `dialogWork.ts` runs the requests of an open dialog and reads the repository again after every change; `push.ts` pushes a branch or a tag for a dialog, and `move.ts` switches, updates and opens a worktree for one; `operation.ts` names the operation and whether the repository is busy; `targets.ts` describes what a menu or dialog is about; `settings.ts` reads the repository settings and changes those without a dialog; `refs.ts` turns the state into the sections and rows of the lists, filters them, and says how a branch or a tag compares with its remote; `picks.ts` keeps which changed files are selected; `messages.ts` keeps what is typed for the next commit; `files.ts` opens a file and copies its path for the screens that list files; `labels.ts` and `viewSettings.ts` (the view settings of Orca, not of Git). Requests go through `ask`.
- `src/panel/components/`: `RepositoryView.tsx` holds the open tab, menu or dialog, the filters of the lists, the settings screen that covers all of that, and what is typed there and not saved; the graph stays mounted and hidden behind a list, so that it keeps its scroll position; `RefList.tsx` is the list of the branches or of the tags, and draws only the rows near the visible part; `Menu.tsx` and `Dialog.tsx` are the shared frames, and `floating.ts` places and closes a menu or the `WorktreePopover.tsx` (a dialog that asks something new needs a new `key`, so that a double click cannot confirm it); `RefDialog.tsx` picks the dialog of an action and keeps the state it was opened with; `PushDialog.tsx` leads from the choice of a remote to the review of a force push; `MoveDialogs.tsx` has the dialogs of a switch, an update and another worktree; `SettingsView.tsx` is the settings screen and `RemoteDialogs.tsx` has its dialogs; `ProblemDialog.tsx` says what went wrong and offers the next step. `FileList.tsx` lists the files that a dialog is about. `HistoryDialog.tsx` reviews a merge, rebase, cherry-pick or revert; `OperationStrip.tsx` names the operation in progress; `ConflictsView.tsx` lists conflicted files and finishes the operation; `ChangesView.tsx` covers the graph with the uncommitted changes and the commit message (`messages.ts` keeps the message for each worktree, outside of the React state, so that typing draws no row), and only shows them during an operation; `DiscardDialog.tsx` reviews a discard; `StashesView.tsx` is the fourth tab and `StashDialogs.tsx` confirms a stash action.
- `src/panel/styles/tokens.css`: The only file with colors of our own (lanes and warning).
- `test/`: Vitest setup, the local stand-in for `orca/testing`, `gitRepo.ts` for real repositories isolated from the user's Git config, `fakePrograms.ts` for a fake `ssh` and `orca`, `repoWorker.ts` for a worker on such a repository, `fakeApp.tsx` for the panel on a fake host, and `realApp.tsx` for the panel on the real worker.
- `.orca-types/`: Orca typings, copied from what `orca plugin types <dir>` writes to `<dir>/.orca/types`. Refresh them when `engines.orca` goes up; never edit them.
- Dependency direction: `panel → protocol, graph`; `worker → protocol`. `panel` and `worker` never import each other, `graph` imports nothing, and `worker/git` knows only the `Runner` interface, not whether it runs locally or over SSH.

## Code Conventions

- No `any`, tests included. Take unknown values as `unknown` and narrow them.
- Never swallow errors. Turn Git and SSH failures into the error codes of `docs/SPEC.md`; treat unknown ones as `git_failed`. Return them from the worker as `{ ok: false, error: { code, message, detail } }`; do not throw them, because Orca turns unknown codes into `action_failed`.
- Read Git output only from machine formats (`--porcelain`, `--format`, `-z`), and run Git with `LC_ALL=C` and `GIT_TERMINAL_PROMPT=0`. Only `git commit` gets `LC_MESSAGES=C` instead, because its hooks need the locale of the user.
- Pass full ref names (`refs/heads/…`, `refs/tags/…`) to Git and check user input with `git check-ref-format`.
- Colors, radius and fonts use `--orca-*` variables only. The two exceptions, each with a light and a dark value, are the graph lane colors and the warning color, because Orca has no variable for them.
- UI text, code and this file are in English; `docs/SPEC.md` is in Korean.
- Naming: components `PascalCase.tsx`, everything else `camelCase.ts`.
- Source changes ship with a fresh `pnpm build`: commit `dist/` and `THIRD_PARTY_NOTICES.md` in the same commit.

## Testing

- Unit, component and worker: Vitest + Testing Library, `*.test.ts(x)` next to the source. Mock with Vitest `vi`; mount the worker with `mountWorker` from `orca/testing`. A test of the panel and the worker together goes to `test/*.test.tsx` and runs in jsdom.
- `orca/testing` ships with the Orca CLI, not npm, so Vitest maps it to `test/orcaTesting.ts`. Extend that file when a test needs more of it.
- Git behavior: test against real repositories and bare remotes in a temp folder, isolated from the user's global Git config.
- SSH: test with `fakeSsh`, which runs the remote command in a local shell. No test may need a server.
- E2E: Playwright specs in `e2e/`, against the dev server with `devHost`, with zero requests outside localhost.
- Before commit: `pnpm check && pnpm test` (add `pnpm test-e2e` for UI workflow changes).

## Boundaries

- NEVER run `git push --force`; use `--force-with-lease=<ref>:<sha>` after a rejected push and a confirmation.
- NEVER build commands as shell strings; spawn with an argument array. Only the SSH remote command is a string, with every argument POSIX-quoted.
- NEVER let the panel ask for an arbitrary Git command; add a named request to `src/protocol.ts` and validate its input in the worker.
- NEVER show or log credentials in a remote URL; mask user info as `***` in the UI, logs and error messages.
- NEVER ask for, read or store credentials; rely on the SSH keys and credential helpers of the machine that runs Git.
- NEVER log the output of `orca environment list`; it holds pairing data, so read only the fields you need.
- NEVER copy code from another repository, git-control included (it ships no license file); use them only to learn the approach.
- NEVER delete a Git lock file; report `repo_locked`.
- NEVER edit global Git config; write with `git config --local`.
- NEVER insert commit messages, authors or ref names as HTML; render them as React text.
- NEVER call the GitHub or GitLab API, `gh` or `glab` from the plugin; treat them as plain Git remotes.
- NEVER add capabilities beyond `workspace:read`, `workspace:write` and `settings:own`; change `docs/SPEC.md` first.
- NEVER bundle an npm package into the worker; use Node built-ins (the worker build fails otherwise).
- NEVER add Windows or WSL code paths; the plugin targets macOS, and macOS or Linux SSH hosts.
- NEVER rename the CI jobs `Check` and `Test`; they are required status checks.
- NEVER squash or rebase when merging; use merge commits. Feature branches go to `develop`, releases to `main`, both through PRs.
- NEVER gitignore or leave `dist/` stale; rebuild and commit it with the source change.

## References

- [docs/SPEC.md](docs/SPEC.md): Requirements, architecture and decision log (Korean). The owner maintains it.

## Accepted Review Exceptions

### AR-001

- Applies to: `listWorktrees` in `src/worker/git/worktree.ts`, path of the main worktree when read from a linked worktree of a submodule or of a `--separate-git-dir` repository
- Original severity: HIGH
- Accepted behavior: the path is the folder that Git reports, which is not the main worktree
- Basis: out-of-scope: `git worktree list` itself reports the wrong folder, and Git records the right one nowhere for `--separate-git-dir`
- Rationale: both layouts are rare, and every other field is right
- Compensating controls: the path is right when read from the main worktree itself
- Re-open when: an action writes to the reported path without checking it first
- Approved: agent / 2026-12-28
