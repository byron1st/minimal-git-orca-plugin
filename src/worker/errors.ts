import type { HostErrorCode } from "orca/worker";
import type { AppError, ErrorCode } from "../protocol";

const MAX_DETAIL_BYTES = 64 * 1024;

/** An expected failure on its way to the panel. `message` is for the log: which command failed and how. */
export class AppFailure extends Error {
  constructor(
    readonly error: AppError,
    context: string,
  ) {
    super(context);
  }
}

/** An error that Orca passes to the panel with its code: a bug in the caller, or a request nobody waits for. */
export function hostError(code: HostErrorCode, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Hides the user info of every URL in `text`. */
export function maskCredentials(text: string): string {
  return text.replace(/:\/\/[^\s/]*@/g, "://***@");
}

/** Makes what a program printed safe to show and to log: masked first, so that the cut cannot split a URL. */
export function toDetail(output: string): string {
  const bytes = Buffer.from(maskCredentials(output).trim());
  return bytes.length <= MAX_DETAIL_BYTES
    ? bytes.toString()
    : new TextDecoder().decode(bytes.subarray(0, MAX_DETAIL_BYTES), { stream: true });
}

/** Git has no machine format for these failures. The texts are those of `LC_ALL=C`. */
const GIT_FAILURES: { pattern: RegExp; code: ErrorCode; message: string }[] = [
  {
    pattern: /not a git repository|cannot change to|must be run in a work tree/,
    code: "not_a_repo",
    message: "This workspace is not in a Git repository.",
  },
  {
    pattern: /\.lock': File exists/,
    code: "repo_locked",
    message: "Another Git process is using this repository.",
  },
  {
    pattern: /Authentication failed|could not read (Username|Password)|Permission denied \(/,
    code: "auth_failed",
    message: "The remote did not accept the Git login of this machine.",
  },
];

/** Turns what a failed Git command printed into an error for the panel. */
export function classifyGitFailure(stderr: string): AppError {
  const known = GIT_FAILURES.find(({ pattern }) => pattern.test(stderr));
  return {
    code: known?.code ?? "git_failed",
    message: known?.message ?? "Git could not complete the request.",
    detail: toDetail(stderr),
  };
}
