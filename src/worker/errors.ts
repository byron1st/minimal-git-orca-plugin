import type { HostErrorCode } from "orca/worker";
import type { AppError, ErrorCode } from "../protocol";

const MAX_DETAIL_BYTES = 64 * 1024;

/**
 * An expected failure on its way to the panel. `message` is for the log: which command failed and how. `interrupted`
 * tells that Git was started and nobody saw it end, so it can have done its work, or still do it.
 */
export class AppFailure extends Error {
  constructor(
    readonly error: AppError,
    context: string,
    readonly interrupted = false,
  ) {
    super(context);
  }
}

/** An error that Orca passes to the panel with its code: a bug in the caller, or a request nobody waits for. */
export function hostError(code: HostErrorCode, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Hides the user info of every URL in `text`. After a `user:` up to the last `@`, because a
 * password can contain a `/` or an `@`. That can hide a part of the path too. The second step is for `user:secret@host`
 * without a scheme, or with a mistyped one such as `https:/`.
 */
export function maskCredentials(text: string): string {
  return text
    .replace(/\S+/g, (word) => upToLastAt(word, (part) => part.replace(/:\/\/([^\s/:]*:\S*|[^\s/]*)@/g, "://***@")))
    .replace(/(^|[\s'"/@])[^\s'"/@:]*:[^\s'"/]*@/g, "$1***@");
}

/**
 * The same for a text that is one URL as a whole, so that a space does not end it. It can have another URL in its path.
 */
export function maskUrl(url: string): string {
  return upToLastAt(url, (part) => part.replace(/:\/\/([^/:]*:.*|[^/]*)@/gs, "://***@")).replace(
    /(^|[/@])[^/@:]*:[^/]*@/g,
    "$1***@",
  );
}

/** What comes after the last `@` has nothing to hide, and to look there for another one takes minutes in a long text. */
function upToLastAt(text: string, mask: (part: string) => string): string {
  const end = text.lastIndexOf("@") + 1;
  return mask(text.slice(0, end)) + text.slice(end);
}

/** Makes what a program printed safe to show and to log: masked first, so that the cut cannot split a URL. */
export function toDetail(output: string): string {
  const bytes = Buffer.from(maskCredentials(output).trim());
  return bytes.length <= MAX_DETAIL_BYTES
    ? bytes.toString()
    : new TextDecoder().decode(bytes.subarray(0, MAX_DETAIL_BYTES), { stream: true });
}

/**
 * The same for the output of a Git command, which can have that of an `ssh` in it. That names the user of the URL when
 * the sign-in fails. `git` is the same for everyone.
 */
export function toGitDetail(output: string): string {
  return toDetail(output.replace(/^(?!git@[^\s@]+: )\S+@(?=[^\s@]+: Permission denied)/gm, "***@"));
}

/** Git has no machine format for these failures. The texts are those of `LC_ALL=C`. */
const GIT_FAILURES: { pattern: RegExp; code: ErrorCode; message: string }[] = [
  {
    pattern: /not a git repository|cannot change to|must be run in a work tree/,
    code: "not_a_repo",
    message: "This workspace is not in a Git repository.",
  },
  {
    pattern: /\.lock': File exists|could not lock config file (?!.*(Permission denied|Read-only file system))/,
    code: "repo_locked",
    message: "Another Git process is using this repository.",
  },
  {
    pattern:
      /cannot switch branch (while|in the middle)|resolve your current index first|because you have unmerged files|have not concluded your (merge|cherry-pick)/,
    code: "git_failed",
    message: "A merge, a rebase or something like it is not finished in this worktree. End it in a terminal first.",
  },
  {
    pattern: /Authentication failed|could not read (Username|Password)|Permission denied \(/,
    code: "auth_failed",
    message: "The remote did not accept the Git login of the machine with this repository.",
  },
  {
    pattern:
      /Could not resolve host|Failed to connect|Connection (refused|timed out)|Operation timed out|Network is unreachable|No route to host/,
    code: "git_failed",
    message: "The remote could not be reached.",
  },
  {
    pattern: /unable to sign the tag/,
    code: "git_failed",
    message: "Git could not sign the tag, so there is no new tag.",
  },
  {
    pattern: /failed to sign/,
    code: "git_failed",
    message: "Git could not sign the commit.",
  },
  {
    pattern: /Please tell me who you are|empty ident name|auto-detect email/,
    code: "git_failed",
    message: "Git needs a user name and an email for this repository.",
  },
];

/** For a failure that none of the patterns knows. */
export const UNKNOWN_FAILURE = "Git could not complete the request.";

/** Turns what a failed Git command printed into an error for the panel. */
export function classifyGitFailure(stderr: string): AppError {
  const known = GIT_FAILURES.find(({ pattern }) => pattern.test(stderr));
  return {
    code: known?.code ?? "git_failed",
    message: known?.message ?? UNKNOWN_FAILURE,
    detail: toGitDetail(stderr),
  };
}
