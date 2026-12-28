import type { RemoteTags } from "../../protocol";
import type { PanelHost } from "../host/types";
import { describeFailure, type DialogWork, type Problem } from "./dialogWork";
import { withTag } from "./refresh";
import type { PushTarget } from "./targets";

export type PushContext = {
  host: PanelHost;
  workspaceId: string;
  work: DialogWork;
  onRemoteTags(remote: string, change: (known?: RemoteTags) => RemoteTags): void;
};

/** What a push is compared with: the object that the user sees. */
export const objectIdOf = (target: PushTarget) => (target.kind === "branch" ? target.commit : target.objectId);

/**
 * Pushes one branch or tag, and ends the dialog when that worked. Returns the problem otherwise. `isNew` is for a tag
 * that was made for this push.
 */
export async function pushRef(
  { host, workspaceId, work, onRemoteTags }: PushContext,
  target: PushTarget,
  remote: string,
  { isNew }: { isNew: boolean },
): Promise<Problem | null> {
  const { kind, name } = target;
  const objectId = objectIdOf(target);
  const pushed = await work.change(host.request("ref.push", { workspaceId, kind, name, objectId, remote }));
  if (pushed.ok) {
    if (pushed.value.kind === "moved") {
      const text = `The local ${kind} has moved or is gone. Nothing was pushed. Look at the graph, then push again.`;
      return { title: `${name} changed before it was pushed`, text };
    }
    if (kind === "tag") onRemoteTags(remote, (known) => withTag(known, name, objectId));
    if (pushed.value.kind === "upToDate") work.finish(`${remote} already has ${name}`);
    else {
      const { hasNewUpstream, warning } = pushed.value;
      const link = hasNewUpstream ? `. ${name} now follows ${remote}/${name}` : "";
      work.finish(`Pushed ${name} to ${remote}${link}`, warning);
    }
    return null;
  }

  const { error } = pushed;
  const { message, detail } = error;
  const failure = describeFailure(error, {
    action: `push ${name} to ${remote}`,
    done: `pushed ${name} to ${remote}`,
    remote,
  });
  if (error.unsettled) {
    return isNew ? { ...failure, title: `${name} was created, but nobody knows if it was pushed` } : failure;
  }
  if (isNew) return { title: `${name} was created but not pushed`, text: message, detail, next: "push" };
  switch (error.code) {
    case "push_rejected_non_ff":
      return {
        title: `${remote} has commits that ${name} does not have`,
        text: "Nothing was pushed. You can keep the remote commits, or review them and replace them with yours.",
        detail,
        next: "review force push",
      };
    case "push_rejected_remote":
      return refusedProblem(
        remote,
        `the push ${kind === "branch" ? "to" : "of"} ${name}`,
        "Nothing was pushed.",
        detail,
      );
    case "tag_exists_remote":
      return {
        title: `${remote} already has a different ${name}`,
        text: `Nothing was pushed. Delete the tag from ${remote} first, then push again.`,
        detail,
      };
    default:
      return failure;
  }
}

/** The server has a rule against the push. */
export function refusedProblem(remote: string, what: string, outcome: string, detail?: string): Problem {
  return { title: `${remote} did not accept ${what}`, text: `${outcome} The server gave this reason:`, detail };
}
