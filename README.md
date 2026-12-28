# MinimalGit for Orca

MinimalGit will be an Orca sidebar plugin that shows a commit graph and runs the branch, tag, worktree and repository settings actions you use most.

> **In development.** Nothing below "Planned" works yet. The plugin currently opens a placeholder panel that only checks the connection to its worker, so there is no reason to install it.

## Planned

- A commit graph of the repository in the focused Orca workspace, for local repositories and repositories on SSH hosts.
- Pushing a branch or a tag without checking it out first.
- Creating, renaming and deleting branches, and creating and deleting tags.
- Editing a repository's user, remote, signing and upstream settings.

Committing, merging, rebasing, stashing, diffs and pull requests are out of scope. The full requirements are in [docs/SPEC.md](docs/SPEC.md) (in Korean).

## Development

You need Node 26 and pnpm. The end-to-end test also needs Chromium: `pnpm exec playwright install chromium`.

```sh
pnpm install
pnpm dev            # the panel in a browser with an in-memory host, no Orca needed
pnpm check          # format, lint and typecheck
pnpm test           # unit, component and worker tests
pnpm test-e2e       # Playwright against the dev server
pnpm build          # build dist/ and check plugin size limits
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

## Acknowledgements

The plugin size check and parts of the Vite config come from [mermaid-studio-orca](https://github.com/dungnt95/mermaid-studio-orca) by dungnt95, by way of [DiagramPad](https://github.com/byron1st/diagrampad-orca-plugin). [docs/VENDORED.md](docs/VENDORED.md) lists what was copied.

## License

[MIT](LICENSE). Third-party licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
