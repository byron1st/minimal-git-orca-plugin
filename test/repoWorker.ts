import { mockHost, mountWorker, type TestWorker } from "orca/testing";
import type { Result } from "../src/protocol";
import * as main from "../src/worker/main";
import { fakeOrca, fakeSsh } from "./fakePrograms";
import { initRepo, type TestRepo } from "./gitRepo";

export const here = { workspaceId: "w0" };

/** A worker whose workspace is the repository. `calls` gets what it asks the editor of Orca to open. */
export async function mount(
  repo: TestRepo,
  calls: unknown[] = [],
  { refuseOpen = false, hostId = "local" }: { refuseOpen?: boolean; hostId?: string } = {},
): Promise<TestWorker> {
  const workspaces = [{ id: "w0", kind: "worktree", name: "w0", branch: null, path: repo.path, hostId }];
  return mountWorker(main, {
    host: mockHost({
      results: {
        "workspace.list": { workspaces, truncated: false },
        "editor.open": (params: unknown) => {
          if (refuseOpen) throw new Error("no editor");
          calls.push(params);
          return { opened: true };
        },
      },
    }),
  });
}

export function valueOf<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}\n${result.error.detail}`);
  return result.value;
}

/** As `mount`, with the repository on an SSH host. Every command goes through a shell of its own there. */
export async function mountOverSsh(repo: TestRepo, calls?: unknown[]): Promise<TestWorker> {
  fakeOrca({ hosts: [{ id: "ssh:t1", name: "build-01" }] });
  fakeSsh();
  return mount(repo, calls, { hostId: "ssh:t1" });
}

/** A repository with one commit of these files. */
export function repoWith(files: Record<string, string> = { file: "one\n" }): TestRepo {
  const repo = initRepo();
  repo.git("config", "user.name", "Ada");
  repo.git("config", "user.email", "ada@example.com");
  for (const [name, content] of Object.entries(files)) repo.write(name, content);
  repo.git("add", ".");
  repo.commit("first");
  return repo;
}
