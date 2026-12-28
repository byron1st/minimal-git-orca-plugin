import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { newPath } from "./gitRepo";

/** Puts a shell script before the program `name`, until the test ends. */
export function fakeProgram(name: string, script: string): void {
  const folder = newPath("bin");
  mkdirSync(folder);
  writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(folder, name), 0o755);
  vi.stubEnv("PATH", `${folder}:${process.env.PATH}`);
}

/**
 * An `ssh` whose hosts are all this machine: it gives the command to a shell, as sshd does. `script` runs before that
 * and knows `$host`, `$command` and `$control`, which is what follows `-O`. Returns the calls so far, as
 * `host|options|command`, without the checks for an open connection. The first call only opens that: its command is
 * `true`.
 */
export function fakeSsh(script = "", shell = "/bin/sh"): () => string[] {
  const log = newPath("log");
  fakeProgram(
    "ssh",
    `options=; control=; connection=${log}-connection
while [ "$1" != -- ]; do [ "$1" = -O ] && control=$2; options="$options $1"; shift; done
host=$2; command=$3
[ "$control" = check ] && { [ -e "$connection" ]; exit; }
[ "$control" = stop ] && rm -f "$connection"
printf '%s|%s|%s\\0' "$host" "$options" "$command" >> ${log}
${script}
[ -n "$control" ] && exit
[ "$command" = true ] && echo > "$connection"
exec ${shell} -c "$command"`,
  );
  return () => (existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : []);
}

/**
 * An `orca` command that prints these lists. A worktree list is by environment id; an environment without one fails.
 * Returns the calls so far.
 */
export function fakeOrca(lists: {
  hosts?: unknown;
  environments?: unknown;
  worktrees?: Record<string, unknown>;
}): () => string[] {
  const { hosts = [], environments = [], worktrees = {} } = lists;
  const folder = newPath("answers");
  mkdirSync(folder);
  const answer = (name: string, result: unknown) =>
    writeFileSync(join(folder, name), JSON.stringify({ ok: true, result }));
  answer("host list --json", { hosts });
  answer("environment list --json", { environments });
  for (const [id, rows] of Object.entries(worktrees)) {
    answer(`worktree list --environment ${id} --json`, { worktrees: rows });
  }
  fakeProgram(
    "orca",
    `echo "$*" >> ${folder}/log
cat "${folder}/$*" 2>/dev/null || { echo "no answer, s3cret-output" >&2; exit 1; }`,
  );
  return () => (existsSync(join(folder, "log")) ? readFileSync(join(folder, "log"), "utf8").trim().split("\n") : []);
}
