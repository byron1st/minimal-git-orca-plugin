import { AppFailure } from "../errors";
import { changeRepo, writeGit, type Limits } from "./change";
import { fullName, orNameTaken, readObjectId, requireNewName } from "./refName";
import type { Repo } from "./repo";

/** Makes an annotated tag with the message, or a lightweight one when that is blank. Returns its object id. */
export async function createTag(
  repo: Repo,
  { name, commit, message }: { name: string; commit: string; message: string },
  { deadline, signal }: Limits,
): Promise<string> {
  return changeRepo(repo, { deadline, signal }, async () => {
    await requireNewName(repo, "tag", name, { signal });
    // With `tag.gpgSign`, a tag without a message would open an editor for one, so that needs `--no-sign`. The
    // clean-up that Git does otherwise drops the lines that start with `#`.
    const [kind, stdin] =
      message.trim() === "" ? [["--no-sign"], undefined] : [["--cleanup=whitespace", "-F", "-"], message];
    await orNameTaken(writeGit(repo, ["tag", ...kind, "--", name, commit], { deadline, stdin }));
    try {
      return await readObjectId(repo, fullName("tag", name));
    } catch (cause) {
      // The tag is made, so whatever went wrong here is no failure to make it.
      if (!(cause instanceof AppFailure)) throw cause;
      throw new AppFailure({ ...cause.error, unsettled: true }, cause.message);
    }
  });
}
