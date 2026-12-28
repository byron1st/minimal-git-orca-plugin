import { once } from "node:events";
import { lstatSync, mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { AppFailure, hostError, toDetail, toGitDetail } from "../errors";
import { runProcess, type Outcome, type ProcessOptions } from "./process";
import { commandName, timeoutFailure, type Runner } from "./runner";

/** Printed before Git starts. What comes earlier is noise from the startup files of the login shell. */
const MARKER = "--minimal-git-output--";

/** Longer than `ConnectTimeout`, which does not count the sign-in and the start of the login shell. */
const OPEN_TIMEOUT_MS = 25_000;

/** The connections that are being opened, by host. */
const opening = new Map<string, Promise<void>>();

/** Runs the `git` of an SSH host. `host` is what `ssh` takes: a name from the SSH config, or `user@address`. */
export function sshRunner(host: string): Runner {
  return {
    async run(argv, { cwd, env, timeoutMs, signal, stdin }) {
      const deadline = performance.now() + timeoutMs;
      const variables = Object.entries(env).map(([name, value]) => `${name}=${value}`);
      const command = `printf %s ${quote(MARKER)}; ${["env", ...variables, "git", "-C", cwd, ...argv].map(quote).join(" ")}`;
      const name = `git ${commandName(argv)} on ${host}`;
      await connect(host, signal);
      const timeLeft = Math.max(1, deadline - performance.now());
      const outcome = await ssh([], host, [command], { name, timeoutMs: timeLeft, signal, stdin });
      switch (outcome.kind) {
        case "exited": {
          const { exitCode, stdout, stderr } = outcome;
          const start = stdout.indexOf(MARKER);
          // Over 128 without the marker: ssh itself was stopped by a signal.
          // `git config` ends with 255 too, and then it has written nothing. Other lines, and
          // those about a `.gitconfig`, can be of the startup files.
          const isOfGit =
            start !== -1 &&
            commandName(argv) === "config" &&
            /(^|\n)error: could not (lock|write) config file (.*\/)?config(: .*)?\n*$/.test(stderr);
          const isLost = exitCode === 255 && !isOfGit;
          if (isLost || (start === -1 && exitCode > 128)) throw lostConnection(host, outcome, name);
          if (start === -1) {
            throw unreachable(
              host,
              "The server did not run the command.",
              `${name} exited with ${exitCode}`,
              `${stdout.toString()}\n${stderr}`,
            );
          }
          // Of the shell or of `env`; Git itself does not use it.
          if (exitCode === 127) {
            throw new AppFailure(
              { code: "git_missing", message: "Git is not installed.", detail: toDetail(stderr) },
              `git was not found on ${host}`,
            );
          }
          return { exitCode, stdout: stdout.subarray(start + MARKER.length).toString(), stderr };
        }
        case "timed out":
          // The network under the connection can be gone. Then every later command would hang in it too.
          await leaveConnection(host);
          if (outcome.stdout.includes(MARKER)) throw timeoutFailure(argv, timeoutMs);
          throw lostConnection(host, outcome, name);
        case "not started":
          throw connectionFailure(host, outcome, name);
        default: {
          const _exhaustive: never = outcome;
          return _exhaustive;
        }
      }
    },
  };
}

/**
 * Makes sure that there is one connection to the host for all commands to use. Commands that start at the same time
 * without one would each sign in. It also keeps the connection out of the process group of a command, so stopping that
 * command never cuts the others off.
 */
async function connect(host: string, signal?: AbortSignal): Promise<void> {
  const name = `connecting to ${host}`;
  const check = await ssh(["-O", "check"], host, [], { name, timeoutMs: 2_000, signal });
  if (check.kind === "exited" && check.exitCode === 0) return;

  let connection = opening.get(host);
  if (!connection) {
    connection = open(host, name).finally(() => opening.delete(host));
    opening.set(host, connection);
  }
  // Others can wait for it too, so `signal` ends only this wait.
  const waiting = new AbortController();
  const cancelled = signal && once(signal, "abort", { signal: waiting.signal });
  try {
    await Promise.race([connection, ...(cancelled ? [cancelled] : [])]);
  } finally {
    waiting.abort();
    cancelled?.catch(() => undefined);
  }
  if (signal?.aborted) throw hostError("cancelled", `${name} was cancelled`);
}

async function open(host: string, name: string): Promise<void> {
  const outcome = await ssh(["-o", "ControlMaster=auto"], host, ["true"], { name, timeoutMs: OPEN_TIMEOUT_MS });
  // Any other exit code is the server's, and the next command finds out what is wrong.
  if (outcome.kind !== "exited" || outcome.exitCode === 255) throw connectionFailure(host, outcome, name);
}

/** The command was sent, and even without any output nobody knows how far it got. */
function lostConnection(host: string, outcome: Outcome, name: string): AppFailure {
  const { error, message } = connectionFailure(host, outcome, name);
  return new AppFailure(error, message, true);
}

function connectionFailure(host: string, outcome: Outcome, name: string): AppFailure {
  switch (outcome.kind) {
    case "exited": {
      const { exitCode, stdout, stderr } = outcome;
      const hasStarted = stdout.includes(MARKER);
      // From then on it can be Git that was not let in, by the server of a remote.
      const output = hasStarted ? toGitDetail(stderr) : stderr;
      return unreachable(host, explain(stderr, hasStarted), `${name} exited with ${exitCode}`, output);
    }
    case "timed out":
      return unreachable(host, "The server did not answer in time.", `${name} timed out`);
    case "not started":
      return unreachable(host, "The ssh program could not be started.", name, outcome.cause.message);
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

/**
 * Makes a word of the remote command that every login shell passes on unchanged. Between single quotes a backslash means
 * itself for sh, bash and zsh but not for fish, so it goes outside of them, as the single quote does.
 */
export function quote(word: string): string {
  return `'${word.replace(/['\\]/g, (character) => `'\\${character}'`)}'`;
}

/** Of an option that is given twice, ssh takes the first, so `flags` win. */
async function ssh(flags: string[], host: string, command: string[], options: Omit<ProcessOptions, "env">) {
  // `ssh` would take it for an option in some versions, even after `--`.
  if (host === "" || host.startsWith("-")) {
    throw new AppFailure(
      { code: "host_unsupported", message: "The name of this SSH host cannot be used with ssh." },
      "the name of the SSH host is empty or starts with a dash",
    );
  }
  const settings = {
    BatchMode: "yes",
    ConnectTimeout: "15",
    // Ends a connection whose network is gone. A command without a time limit would wait in it forever.
    ServerAliveInterval: "15",
    ServerAliveCountMax: "4",
    // Uses an open connection. Only `open` makes one that others can use.
    ControlMaster: "no",
    ControlPersist: "300",
    // What the SSH config can set up for a terminal. The ports would be taken from the user's own connection.
    ClearAllForwardings: "yes",
    RemoteCommand: "none",
    RequestTTY: "no",
    ControlPath: `${privateFolder(`/tmp/minimal-git-${userInfo().uid}`)}/%C`,
  };
  const args = Object.entries(settings).flatMap(([name, value]) => ["-o", `${name}=${value}`]);
  // BatchMode does not reach the ssh that a ProxyJump starts; this does.
  const env = { ...process.env, SSH_ASKPASS_REQUIRE: "never" };
  return runProcess("ssh", [...flags, ...args, "--", host, ...command], { ...options, env });
}

/**
 * Makes the folder for the sockets of the connections. Whoever can open one of those has our access to the host. The
 * folder is not in `os.tmpdir()`, because that path is so long on macOS that a socket in it goes over the limit of 104
 * bytes: `%C` has 40 characters, and ssh adds 17 while it makes the socket.
 */
export function privateFolder(path: string): string {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
  }
  // Everyone can write in `/tmp`, so someone else can have been there first.
  const found = lstatSync(path);
  if (!found.isDirectory() || found.uid !== userInfo().uid || (found.mode & 0o077) !== 0) {
    throw new AppFailure(
      { code: "git_failed", message: `${path} must be a folder that only you can open. Remove it, then try again.` },
      `${path} is not a private folder`,
    );
  }
  return path;
}

/** Makes the next command open a new connection. Commands that still run in this one go on. */
async function leaveConnection(host: string): Promise<void> {
  // The outcome does not matter: without an open connection there is nothing to leave.
  await ssh(["-O", "stop"], host, [], { name: `leaving the connection to ${host}`, timeoutMs: 2_000 });
}

function unreachable(host: string, message: string, context: string, output = ""): AppFailure {
  const command = `ssh -o BatchMode=yes ${/^[\w.@:-]+$/.test(host) ? host : quote(host)} true`;
  const detail = toDetail(output) || undefined;
  return new AppFailure({ code: "host_unreachable", message, detail, command }, `${context}: no connection to ${host}`);
}

/** The words of OpenSSH, which it does not translate. */
const CAUSES: { pattern: RegExp; message: string }[] = [
  {
    pattern: /Permission denied \([^)]*(password|keyboard-interactive)/,
    message: "SSH asked for a password, and MinimalGit only signs in with keys.",
  },
  {
    pattern: /Permission denied|Too many authentication failures/,
    message: "The server did not accept an SSH key of this machine.",
  },
  {
    pattern: /REMOTE HOST IDENTIFICATION HAS CHANGED/,
    message: "The host key of the server is not the one that SSH knows.",
  },
  { pattern: /Host key verification failed/, message: "SSH does not know the host key of the server yet." },
  { pattern: /Could not resolve hostname/, message: "SSH cannot find a server with this name." },
  { pattern: /Connection refused/, message: "The server refused the connection." },
  { pattern: /timed out/, message: "The server did not answer in time." },
  { pattern: /No route to host|Network is unreachable/, message: "There is no network connection to the server." },
];

function explain(stderr: string, hasStarted: boolean): string {
  // Git was already running, so words like these can be its own, about a remote.
  if (hasStarted) return "The SSH connection was lost.";
  return CAUSES.find(({ pattern }) => pattern.test(stderr))?.message ?? "The SSH connection failed.";
}
