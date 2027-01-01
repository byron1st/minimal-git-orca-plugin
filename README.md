# MinimalGit for Orca

MinimalGit is an Orca sidebar plugin that shows a commit graph and runs the branch, tag, worktree and repository settings actions you use most.

> **Not released yet.** Everything below works in this repository, but there is no published version. To try it, load a working copy as described under "Development".

## What it does

It follows the focused Orca workspace, on this machine, on an SSH host or on a paired Orca server.

- **Graph:** commits with their branches, tags and worktrees, commit details, search, and a refresh that fetches every remote and compares its tags.
- **Branches and tags:** create, rename and delete branches, create and delete tags, and push a branch or a tag without checking it out. A force push comes only after a list of what it would remove.
- **Lists:** a tab for the branches and one for the tags, newest first, with a filter and what is not on the remote yet. A click on one shows its commit in the graph.
- **Checkout:** switch to a branch, a tag or a commit, and update a branch from its upstream when that needs no merge.
- **Uncommitted changes:** a click on the first row of the graph lists the staged, unstaged and untracked files. Open them in the Orca editor, stage and unstage them, commit what is staged, or discard changes after a review.
- **Merge, rebase, cherry-pick, revert:** apply a branch, a tag or a commit to the current branch, after a review of what goes where. When Git stops at conflicts, open the files in the Orca editor, mark them resolved, and continue, skip or abort.
- **Stash:** save, apply and delete stashes, and make a branch from one. Your files change only through these actions, a discard and a checkout.
- **Worktrees:** a click on the label of another worktree shows its folder and a button that opens its Orca workspace.
- **Repository settings:** user, signing, remotes, and the upstream of each branch, with where each value comes from. It writes only the config file of the repository, never your global Git settings. Sign-in details in a remote URL stay hidden. A button opens `.git/config` in Orca.

Interactive rebase is planned. Diffs, staging parts of a file, amending commits and pull requests are out of scope. The full requirements are in [docs/SPEC.md](docs/SPEC.md) (in Korean).

## Repositories on other hosts

MinimalGit runs the `git` of the host through your `ssh`, and installs nothing there. It cannot answer questions, so `ssh -o BatchMode=yes <host> git version` has to work in a terminal: with a key instead of a password, a host key that is already known, and Git 2.36 or later on the PATH that SSH commands get. A paired Orca server needs an SSH host in Orca too.

## Development

You need Node 26 and pnpm. The end-to-end test also needs Chromium: `pnpm exec playwright install chromium`.

```sh
pnpm install
pnpm dev            # the panel in a browser with an in-memory host, no Orca needed
pnpm check          # format, lint and typecheck
pnpm test           # unit, component and worker tests
pnpm test-e2e       # Playwright against the dev server
pnpm build          # build dist/ and THIRD_PARTY_NOTICES.md
```

To run your working copy inside Orca:

```sh
pnpm build
orca plugin dev load .               # load as a development plugin (local.minimal-git)
orca plugin logs local.minimal-git   # view logs
orca plugin dev unload .             # remove it again
```

The plugin runs its own Node worker with your user account's access, so Orca asks you to approve it before it loads.

See [AGENTS.md](AGENTS.md) for the architecture and conventions.

## License

[MIT](LICENSE). Third-party licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
