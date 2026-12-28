# MinimalGit for Orca

MinimalGit will be an Orca sidebar plugin that shows a commit graph and runs the branch, tag, worktree and repository settings actions you use most.

> **In development.** The plugin shows the commit graph of the repository in the focused Orca workspace, on this machine, on an SSH host or on a paired Orca server, with commit details, search, and a refresh that fetches every remote. Its context menus create, rename and delete branches, and create and delete tags, and push a branch or a tag without checking it out. They also switch to a branch, a tag or a commit, and update a branch from its upstream when that needs no merge. A click on the label of another worktree opens its Orca workspace. Nothing below "Planned" works yet.

## Planned

- Editing a repository's user, remote, signing and upstream settings.

Committing, merging, rebasing, stashing, diffs and pull requests are out of scope. The full requirements are in [docs/SPEC.md](docs/SPEC.md) (in Korean).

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
