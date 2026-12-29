import { dirname, isAbsolute, join, normalize, resolve } from "node:path/posix";
import { basename, delimiter, dirname as dirname$1, isAbsolute as isAbsolute$1, join as join$1 } from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { constants, homedir, userInfo } from "node:os";
import { once } from "node:events";
import { accessSync, constants as constants$1, lstatSync, mkdirSync, statSync } from "node:fs";
// src/protocol.ts
/** The oldest Git that works: `git worktree list --porcelain -z` needs it. */
var MIN_GIT = {
	major: 2,
	minor: 36
};
/** The largest `limit` of `graph.page`. */
var MAX_PAGE_COMMITS = 1e3;
/** The largest `limit` of `graph.search`. */
var MAX_SEARCH_COMMITS = 5e3;
/** The settings that can be changed here. */
var SETTING_KEYS = [
	"user.name",
	"user.email",
	"commit.gpgsign",
	"gpg.format",
	"user.signingkey"
];
/** What Git knows as `gpg.format`. */
var SIGNING_FORMATS = [
	"openpgp",
	"ssh",
	"x509"
];
/** Why a text cannot be the value of a setting, or null. */
function textProblem(text) {
	if (text.trim() === "") return "Enter a value.";
	if (/\p{Cc}/u.test(text)) return "A value cannot have line breaks or other control characters.";
	return null;
}
/** Why a text cannot be the URL of a remote, or null. Git also takes paths. */
function urlProblem(url) {
	if (url === "") return "Enter a URL or a path.";
	if (url.startsWith("-")) return "A URL cannot start with a dash.";
	if (/\p{Cc}/u.test(url)) return "A URL cannot have line breaks or other control characters.";
	if (/(^|[/@])\*\*\*@/.test(url)) return "Enter the sign-in details in the place of ***, or leave them out.";
	if (/:.*\s.*@/.test(url)) return "Write a space as %20.";
	return null;
}
// src/worker/errors.ts
var MAX_DETAIL_BYTES = 65536;
/**
* An expected failure on its way to the panel. `message` is for the log: which command failed and how. `interrupted`
* tells that Git was started and nobody saw it end, so it can have done its work, or still do it.
*/
var AppFailure = class extends Error {
	error;
	interrupted;
	constructor(error, context, interrupted = false) {
		super(context);
		this.error = error;
		this.interrupted = interrupted;
	}
};
/** An error that Orca passes to the panel with its code: a bug in the caller, or a request nobody waits for. */
function hostError(code, message) {
	return Object.assign(new Error(message), { code });
}
/**
* Hides the user info of every URL in `text`. After a `user:` up to the last `@`, because a
* password can contain a `/` or an `@`. That can hide a part of the path too. The second step is for `user:secret@host`
* without a scheme, or with a mistyped one such as `https:/`.
*/
function maskCredentials(text) {
	return text.replace(/\S+/g, (word) => upToLastAt(word, (part) => part.replace(/:\/\/([^\s/:]*:\S*|[^\s/]*)@/g, "://***@"))).replace(/(^|[\s'"/@])[^\s'"/@:]*:[^\s'"/]*@/g, "$1***@");
}
/**
* The same for a text that is one URL as a whole, so that a space does not end it. It can have another URL in its path.
*/
function maskUrl(url) {
	return upToLastAt(url, (part) => part.replace(/:\/\/([^/:]*:.*|[^/]*)@/gs, "://***@")).replace(/(^|[/@])[^/@:]*:[^/]*@/g, "$1***@");
}
/** What comes after the last `@` has nothing to hide, and to look there for another one takes minutes in a long text. */
function upToLastAt(text, mask) {
	const end = text.lastIndexOf("@") + 1;
	return mask(text.slice(0, end)) + text.slice(end);
}
/** Makes what a program printed safe to show and to log: masked first, so that the cut cannot split a URL. */
function toDetail(output) {
	const bytes = Buffer.from(maskCredentials(output).trim());
	return bytes.length <= MAX_DETAIL_BYTES ? bytes.toString() : new TextDecoder().decode(bytes.subarray(0, MAX_DETAIL_BYTES), { stream: true });
}
/**
* The same for the output of a Git command, which can have that of an `ssh` in it. That names the user of the URL when
* the sign-in fails. `git` is the same for everyone.
*/
function toGitDetail(output) {
	return toDetail(output.replace(/^(?!git@[^\s@]+: )\S+@(?=[^\s@]+: Permission denied)/gm, "***@"));
}
/** Git has no machine format for these failures. The texts are those of `LC_ALL=C`. */
var GIT_FAILURES = [
	{
		pattern: /not a git repository|cannot change to|must be run in a work tree/,
		code: "not_a_repo",
		message: "This workspace is not in a Git repository."
	},
	{
		pattern: /\.lock': File exists|could not lock config file (?!.*(Permission denied|Read-only file system))/,
		code: "repo_locked",
		message: "Another Git process is using this repository."
	},
	{
		pattern: /cannot switch branch (while|in the middle)|resolve your current index first|because you have unmerged files|have not concluded your (merge|cherry-pick)/,
		code: "git_failed",
		message: "A merge, a rebase or something like it is not finished in this worktree. End it in a terminal first."
	},
	{
		pattern: /Authentication failed|could not read (Username|Password)|Permission denied \(/,
		code: "auth_failed",
		message: "The remote did not accept the Git login of the machine with this repository."
	},
	{
		pattern: /Could not resolve host|Failed to connect|Connection (refused|timed out)|Operation timed out|Network is unreachable|No route to host/,
		code: "git_failed",
		message: "The remote could not be reached."
	},
	{
		pattern: /unable to sign the tag|failed to sign/,
		code: "git_failed",
		message: "Git could not sign the tag, so there is no new tag."
	},
	{
		pattern: /Please tell me who you are|empty ident name|auto-detect email/,
		code: "git_failed",
		message: "Git needs a user name and an email for this repository."
	}
];
/** Turns what a failed Git command printed into an error for the panel. */
function classifyGitFailure(stderr) {
	const known = GIT_FAILURES.find(({ pattern }) => pattern.test(stderr));
	return {
		code: known?.code ?? "git_failed",
		message: known?.message ?? "Git could not complete the request.",
		detail: toGitDetail(stderr)
	};
}
// src/worker/field.ts
/** Reads a property of a value from outside. Undefined when there is none. */
function field(value, name) {
	return typeof value === "object" && value !== null ? Reflect.get(value, name) : void 0;
}
// src/worker/exec/runner.ts
/** The name of the Git command in `argv`, for error messages: `status` in `-c key=value status`. */
function commandName(argv) {
	if (argv[0] === "-c") return commandName(argv.slice(2));
	return argv[0].startsWith("--config-env=") ? commandName(argv.slice(1)) : argv[0];
}
function timeoutFailure(argv, timeoutMs) {
	return new AppFailure({
		code: "timeout",
		message: `Git did not finish within ${Math.ceil(timeoutMs / 1e3)} seconds.`
	}, `git ${commandName(argv)} timed out after ${timeoutMs} ms`, true);
}
// src/worker/git/repo.ts
/** For every command. Git, ssh and the credential helpers fail instead of asking. */
var BASE_ENV = {
	LC_ALL: "C",
	GIT_TERMINAL_PROMPT: "0",
	GIT_ASKPASS: "",
	SSH_ASKPASS_REQUIRE: "never",
	GCM_INTERACTIVE: "never"
};
/** For every command that changes nothing. */
var READ_OPTIONS = {
	env: {
		...BASE_ENV,
		GIT_OPTIONAL_LOCKS: "0",
		GIT_NO_LAZY_FETCH: "1"
	},
	timeoutMs: 3e4
};
/** Runs a Git command that changes nothing, and returns what it printed. `isSuccess` is that of `runRemoteGit`. */
async function readGit({ runner, cwd }, argv, options = {}, isSuccess) {
	return runGit(runner, argv, {
		...READ_OPTIONS,
		...options,
		cwd
	}, isSuccess);
}
/** Runs a Git command that contacts a remote. `isSuccess` accepts results besides exit code 0. */
async function runRemoteGit({ runner, cwd }, argv, options, isSuccess) {
	return runGit(runner, argv, {
		...options,
		env: BASE_ENV,
		cwd
	}, isSuccess);
}
/** For the functions that choose the environment: `readGit`, `runRemoteGit` and `runOnFiles`. */
async function runGit(runner, argv, options, isSuccess = () => false) {
	const start = performance.now();
	const result = await runner.run(argv, options);
	if (result.exitCode === 0 || isSuccess(result)) return result.stdout;
	throw gitFailure(argv, result, performance.now() - start);
}
/** Describes a Git command that ended without success. */
function gitFailure(argv, { exitCode, stderr }, elapsedMs) {
	const isKilled = exitCode > 128 && exitCode <= 143 && !/^usage: git/m.test(stderr);
	const error = classifyGitFailure(stderr);
	return new AppFailure(isKilled ? {
		...error,
		code: "git_failed",
		message: "Git was stopped before it was done."
	} : error, `git ${commandName(argv)} exited with ${exitCode} after ${Math.round(elapsedMs)} ms`, isKilled);
}
/** Finds the repository that holds the folder `path`. `hostKey` stands for the machine of `runner`. */
async function openRepo(runner, hostKey, path, signal) {
	if (!isAbsolute$1(path)) throw new AppFailure({
		code: "not_a_repo",
		message: "This workspace has no folder."
	}, "the workspace has no path");
	const revParse = async (...options) => {
		return (await readGit({
			runner,
			cwd: path
		}, [
			"rev-parse",
			"--path-format=absolute",
			...options
		], { signal })).replace(/\n$/, "");
	};
	const options = [
		"--show-toplevel",
		"--git-dir",
		"--git-common-dir"
	];
	let paths = (await revParse(...options)).split("\n");
	if (paths.length !== options.length) paths = await Promise.all(options.map((option) => revParse(option)));
	const [cwd, gitDir, commonDir] = paths;
	return {
		runner,
		cwd,
		gitDir,
		commonDir,
		key: `${hostKey}:${commonDir}`
	};
}
/** Rejects when the machine of `runner` has no Git that MinimalGit can use. */
async function requireGit(runner, signal) {
	const required = `MinimalGit needs Git ${MIN_GIT.major}.${MIN_GIT.minor} or later`;
	const { exitCode, stdout, stderr } = await runner.run(["version"], {
		...READ_OPTIONS,
		cwd: "/",
		signal
	}).catch((cause) => {
		if (!(cause instanceof AppFailure) || cause.error.code !== "git_missing") throw cause;
		throw new AppFailure({
			...cause.error,
			message: `${required}, but it is not installed here.`
		}, cause.message);
	});
	const version = /^git version ((\d+)\.(\d+)\S*)/.exec(stdout);
	if (exitCode !== 0 || !version) throw new AppFailure({
		code: "git_missing",
		message: `${required}, but it does not run here.`,
		detail: toDetail(stderr || stdout)
	}, `git version exited with ${exitCode}`);
	const [, found, major, minor] = version;
	if (Number(major) < MIN_GIT.major || Number(major) === MIN_GIT.major && Number(minor) < MIN_GIT.minor) throw new AppFailure({
		code: "git_missing",
		message: `${required}, but found ${found}.`,
		detail: toDetail(stdout),
		gitVersion: found
	}, `git version is ${found}`);
}
// src/worker/git/writeLock.ts
/** By repository key: settles when the last action in the queue has ended. Lives as long as the actions do. */
var queues = /* @__PURE__ */ new Map();
/**
* Runs actions that change the same repository one at a time, in the order they were asked for. An abort or
* `timeoutMs` ends only the wait: such an action never runs, and one that has started is not stopped.
*/
async function withWriteLock(key, { signal, timeoutMs }, run) {
	const before = queues.get(key) ?? Promise.resolve();
	let release = () => void 0;
	const ended = new Promise((resolve) => release = resolve);
	const queue = before.then(() => ended);
	queues.set(key, queue);
	queue.then(() => {
		if (queues.get(key) === queue) queues.delete(key);
	});
	try {
		await waitFor(before, timeoutMs, signal);
		return await run();
	} finally {
		release();
	}
}
function waitFor(turn, timeoutMs, signal) {
	return new Promise((resolve, reject) => {
		const cancel = () => settle(() => reject(hostError("cancelled", "The action was cancelled before its turn")));
		const settle = (finish) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", cancel);
			finish();
		};
		const timer = setTimeout(() => {
			const error = {
				code: "repo_locked",
				message: "Another action is still running in this repository."
			};
			settle(() => reject(new AppFailure(error, `waited ${timeoutMs} ms for the action before`)));
		}, timeoutMs);
		if (signal?.aborted) return cancel();
		signal?.addEventListener("abort", cancel);
		turn.then(() => settle(resolve));
	});
}
// src/worker/git/change.ts
/** For a request that contacts a remote or changes something. */
var REQUEST_TIMEOUT_MS = 11e4;
var requestDeadline = () => performance.now() + REQUEST_TIMEOUT_MS;
/** How much time of a request the wait for other actions leaves for the change itself. */
var RUN_MS = 3e4;
/** Stopping Git in the middle of a change leaves the result unknown, so none starts with less time than this. */
var MIN_RUN_MS = 5e3;
/** Runs `run`, which changes the repository, when no other action does. */
function changeRepo(repo, { deadline, signal }, run) {
	return withWriteLock(repo.key, {
		signal,
		timeoutMs: Math.max(0, deadline - performance.now() - RUN_MS)
	}, run);
}
/**
* The same for a change of the files of a worktree. Stopping that halfway would leave a mix of old and new files, so it
* runs as long as it needs. Only the answer does not wait longer than `deadline`; the next action does.
*/
async function changeFiles(repo, limits, run) {
	let timer;
	const timeUp = new Promise((_, reject) => {
		const error = {
			code: "timeout",
			message: "Git is still at work.",
			unsettled: true
		};
		const giveUp = () => {
			reject(new AppFailure(error, "the change of the files goes on without an answer"));
			limits.onLate?.(change);
		};
		timer = setTimeout(giveUp, limits.deadline - performance.now());
	});
	const change = changeRepo(repo, limits, run);
	try {
		return await Promise.race([change, timeUp]);
	} finally {
		clearTimeout(timer);
	}
}
/** How long a command that changes something may take. Rejects when that is too short to start one. */
function timeToChange(deadline) {
	const left = deadline - performance.now();
	if (left >= MIN_RUN_MS) return left;
	throw new AppFailure({
		code: "timeout",
		message: "Too little time was left, so the change was not started."
	}, `${Math.round(left)} ms are left`);
}
/**
* Runs a Git command that changes refs or settings on the machine of the repository, and contacts no remote. Returns
* what Git had to say although it worked.
*/
async function writeGit({ runner, cwd }, argv, { deadline, stdin }) {
	const env = {
		...BASE_ENV,
		GIT_NO_LAZY_FETCH: "1"
	};
	const start = performance.now();
	return orUnsettled(runner.run(argv, {
		cwd,
		env,
		stdin,
		timeoutMs: timeToChange(deadline)
	}).then((result) => {
		if (result.exitCode !== 0) throw gitFailure(argv, result, performance.now() - start);
		return result.stderr;
	}));
}
/** Joins what two steps of a change have left behind. */
function both({ warning: first }, { warning: second }) {
	if (!first || !second) return first || second ? { warning: first ?? second } : {};
	const join = (key, separator) => [first[key], second[key]].filter(Boolean).join(separator);
	return { warning: {
		...first,
		message: join("message", " "),
		detail: join("detail", "\n\n")
	} };
}
/** For a command that changes something: the error says so when nobody saw the command end. */
async function orUnsettled(command) {
	try {
		return await command;
	} catch (cause) {
		if (!(cause instanceof AppFailure) || !cause.interrupted) throw cause;
		throw new AppFailure({
			...cause.error,
			unsettled: true
		}, cause.message);
	}
}
// src/worker/git/budget.ts
/** Orca refuses responses over 1 MiB. The rest is room for the fields around the long lists. */
var RESPONSE_BUDGET = 921600;
function jsonBytes(value) {
	return Buffer.byteLength(JSON.stringify(value));
}
/** How many of the first `items` fit in `budget` bytes of JSON. */
function fitting(items, budget) {
	let used = 0;
	const end = items.findIndex((item) => (used += jsonBytes(item) + 1) > budget);
	return end === -1 ? items.length : end;
}
// src/worker/git/log.ts
var MAX_TEXT_LENGTH = 500;
/**
* Reads the `format` fields of the commits that `tips` reach. The same tips always give the same order.
* Reads one commit more than `limit`, which tells whether more follow.
*/
async function readFields(repo, format, { tips, skip, limit }, signal) {
	if (tips.length === 0) return [];
	const fields = (await readGit(repo, [
		"log",
		"-z",
		"--date-order",
		`--format=${format.join("%x00")}`,
		"--encoding=UTF-8",
		"--no-show-signature",
		`--skip=${skip}`,
		`--max-count=${limit + 1}`,
		"--stdin"
	], {
		signal,
		stdin: toLines(tips)
	})).split("\0");
	const commits = [];
	for (let index = 0; index + format.length <= fields.length; index += format.length) commits.push(fields.slice(index, index + format.length));
	return commits;
}
var toLines = (hashes) => hashes.map((hash) => `${hash}\n`).join("");
async function readLog(repo, range, signal) {
	const found = (await readFields(repo, [
		"%H",
		"%P",
		"%s",
		"%an",
		"%ct"
	], range, signal)).map(([hash, parents, subject, author, committedAt]) => ({
		hash,
		parents: parents ? parents.split(" ") : [],
		subject: shorten(subject),
		author: shorten(author),
		committedAt: Number(committedAt)
	}));
	const page = found.slice(0, range.limit);
	const commits = page.slice(0, Math.max(1, fitting(page, RESPONSE_BUDGET)));
	return {
		commits,
		done: commits.length === found.length
	};
}
/** Looks for `query` in the messages and hashes of a part of the graph. The commits in `named` match anyway. */
async function searchLog(repo, { query, named, ...range }, signal) {
	const [found, total] = await Promise.all([readFields(repo, ["%H", "%B"], range, signal), range.skip === 0 ? countCommits(repo, range.tips, signal) : null]);
	const text = query.toLowerCase();
	const isHash = /^[0-9a-f]{4,}$/.test(text);
	const scanned = found.slice(0, range.limit);
	return {
		matches: scanned.flatMap(([hash, message]) => message.toLowerCase().includes(text) || isHash && hash.startsWith(text) || named.has(hash) ? hash : []),
		scanned: scanned.length,
		total,
		done: scanned.length === found.length
	};
}
async function countCommits(repo, tips, signal) {
	if (tips.length === 0) return 0;
	return Number(await readGit(repo, [
		"rev-list",
		"--count",
		"--stdin"
	], {
		signal,
		stdin: toLines(tips)
	}));
}
/** The first commits that these arguments of `git rev-list` select, and how many there are. */
async function readCommitList(repo, revisions, signal) {
	const range = [...revisions, "--"];
	const format = [
		"%H",
		"%s",
		"%an"
	];
	const [log, total, isShallow] = await Promise.all([
		readGit(repo, [
			...[
				"log",
				"-z",
				"--date-order",
				`--format=${format.join("%x00")}`,
				"--encoding=UTF-8",
				"--no-show-signature"
			],
			`--max-count=100`,
			...range
		], { signal }),
		readGit(repo, [
			"rev-list",
			"--count",
			...range
		], { signal }),
		readGit(repo, ["rev-parse", "--is-shallow-repository"], { signal })
	]);
	const fields = log.split("\0");
	const commits = [];
	for (let index = 0; index + format.length <= fields.length; index += format.length) {
		const [hash, subject, author] = fields.slice(index, index + format.length);
		commits.push({
			hash,
			subject: shorten(subject),
			author: shorten(author)
		});
	}
	return {
		commits,
		total: Number(total),
		...isShallow.trim() === "true" && { isPartial: true }
	};
}
function shorten(text) {
	return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text;
}
// src/worker/git/worktree.ts
async function listWorktrees(repo, signal) {
	const entries = (await readGit(repo, [
		"worktree",
		"list",
		"--porcelain",
		"-z"
	], { signal })).split("\0\0").filter(Boolean).map((entry) => {
		const attributes = new Map(entry.split("\0").map((attribute) => {
			const [name] = attribute.split(" ", 1);
			return [name, attribute.slice(name.length + 1)];
		}));
		const commit = attributes.get("HEAD") ?? "";
		return {
			path: attributes.get("worktree") ?? "",
			branch: attributes.get("branch")?.replace(/^refs\/heads\//, "") ?? null,
			commit: /^0*$/.test(commit) ? null : commit,
			prunable: attributes.has("prunable"),
			bare: attributes.has("bare")
		};
	});
	if (repo.gitDir === repo.commonDir) entries[0].path = repo.cwd;
	return entries.filter(({ bare }) => !bare).map(({ path, branch, commit, prunable }) => ({
		path,
		branch,
		commit,
		current: path === repo.cwd,
		prunable
	}));
}
/** Where Git notes the branches that a rebase or a bisect moves once it ends. HEAD is detached until then. */
var OPERATION_FILES = [
	"rebase-merge/head-name",
	"rebase-apply/head-name",
	"rebase-merge/update-refs",
	"BISECT_START"
];
/** The branches that a worktree has checked out, or will have when a rebase or a bisect ends, with its path. */
async function listCheckouts(repo, signal) {
	const files = [...OPERATION_FILES, "gitdir"].flatMap((file) => [file, `:(glob)worktrees/*/${file}`]);
	const [worktrees, notes] = await Promise.all([listWorktrees(repo, signal), readGit({
		...repo,
		cwd: repo.commonDir
	}, [...[
		"grep",
		"--no-index",
		"--no-color",
		"--no-line-number",
		"--no-column"
	], ...[
		"-a",
		"-H",
		"-z",
		"-e",
		"",
		"--",
		...files
	]], { signal }, ({ exitCode }) => exitCode === 1)]);
	const lines = notes.split("\n").filter(Boolean).map((line) => line.split("\0", 2));
	const pathOf = (file) => {
		const folder = /^worktrees\/[^/]+/.exec(file)?.[0];
		if (folder === void 0) return repo.gitDir === repo.commonDir ? repo.cwd : dirname(repo.commonDir);
		const [, gitFile = folder] = lines.find(([other]) => other === `${folder}/gitdir`) ?? [];
		return dirname(resolve(repo.commonDir, folder, gitFile));
	};
	return [...worktrees.flatMap(({ branch, path }) => branch === null ? [] : {
		branch,
		path
	}), ...lines.flatMap(([file, text]) => {
		if (file.endsWith("gitdir")) return [];
		if (text.startsWith("refs/heads/")) return {
			branch: text.slice(11),
			path: pathOf(file)
		};
		return file.endsWith("BISECT_START") ? {
			branch: text,
			path: pathOf(file)
		} : [];
	})];
}
/**
* The path of a worktree that has the branch checked out, or will have it when a rebase or a bisect ends. Another
* worktree goes first: `git worktree add --force` can give a branch to more than one.
*/
async function findCheckout(repo, branch, signal) {
	const paths = (await listCheckouts(repo, signal)).filter((each) => each.branch === branch).map(({ path }) => path);
	return paths.find((path) => path !== repo.cwd) ?? paths[0] ?? null;
}
// src/worker/git/remote.ts
/**
* The remotes that have a URL, from the keys of the settings. One whose name has user info in it is left out, because
* the name would have to be shown and sent back.
*/
function remoteNames(keys) {
	const names = keys.flatMap((key) => /^remote\.(.+)\.url$/s.exec(key)?.[1] ?? []);
	return [...new Set(names)].filter((name) => maskUrl(name) === name);
}
async function listRemotes(repo, signal) {
	return remoteNames((await readGit(repo, [
		"config",
		"--list",
		"--name-only",
		"-z"
	], { signal })).split("\0"));
}
var timeLeft = (deadline) => Math.max(1e3, deadline - performance.now());
/** Updates what the settings of the remote name. Never overwrites a local tag, nor a local branch that has other commits. */
async function fetchRemote(repo, remote, deadline, signal) {
	await withWriteLock(repo.key, {
		signal,
		timeoutMs: REQUEST_TIMEOUT_MS
	}, async () => {
		for (const { argv, isForBranches } of await fetchCommands(repo, remote, signal)) await runRemoteGit(repo, argv, { timeoutMs: timeLeft(deadline) }, (result) => keptOnlyOurs(result, isForBranches));
	});
}
/** Gets a commit that is the tip of a branch on the remote, given by its name or address, if it is not here yet. */
async function fetchCommit(repo, remote, commit, deadline, signal) {
	if (!(await readGit(repo, ["cat-file", "--batch-check"], {
		signal,
		stdin: `${commit}\n`
	})).endsWith("missing\n")) return;
	const options = [
		"--no-recurse-submodules",
		"--no-tags",
		"--no-write-fetch-head"
	];
	await withWriteLock(repo.key, {
		signal,
		timeoutMs: timeLeft(deadline)
	}, () => runRemoteGit(repo, [
		"fetch",
		...options,
		"--",
		remote,
		commit
	], { timeoutMs: timeLeft(deadline) }));
}
/** Asks a remote for its tags. Git keeps no record of them. */
async function readRemoteTags(repo, remote, deadline, signal) {
	const tags = (await readRemoteRefs(repo, remote, null, {
		deadline,
		signal
	})).map(({ ref, objectId }) => ({
		name: ref.slice(10),
		objectId
	}));
	const kept = tags.slice(0, fitting(tags, RESPONSE_BUDGET));
	return {
		tags: kept,
		truncated: kept.length < tags.length
	};
}
/** Asks a remote, given by its name or address, where these refs are, by their full names, or all of its tags. Leaves out those it lacks. */
async function readRemoteRefs(repo, remote, refs, { deadline, signal }) {
	return (await runRemoteGit(repo, [
		"ls-remote",
		...refs ? [] : ["--tags"],
		"--refs",
		"--",
		remote,
		...refs ?? []
	], {
		timeoutMs: timeLeft(deadline),
		signal
	})).split("\n").filter(Boolean).map((line) => {
		const [objectId, ref] = line.split("	");
		return {
			ref,
			objectId
		};
	}).filter(({ ref }) => refs === null || refs.includes(ref));
}
async function requireRemote(repo, remote, signal) {
	if ((await listRemotes(repo, signal)).includes(remote)) return;
	throw new AppFailure({
		code: "git_failed",
		message: "This remote does not exist anymore."
	}, "unknown remote");
}
/** What the settings say to fetch from a remote. */
async function readRefspecs(repo, remote, signal) {
	return (await readGit(repo, [
		"config",
		"-z",
		"--get-all",
		`remote.${remote}.fetch`
	], { signal }, ({ exitCode }) => exitCode === 1)).split("\0").filter(Boolean);
}
/**
* Whether Git keeps its record of where `ref` is on the remote in a local branch or tag. After a push it would
* overwrite or delete that one without a check.
*/
async function isTrackedByLocalRef(repo, remote, ref, signal) {
	const refspec = (await readRefspecs(repo, remote, signal)).find((each) => {
		const [before, after] = each.replace(/^\+/, "").split(":")[0].split("*");
		if (destination(each) === "") return false;
		if (after === void 0) return before === ref;
		return ref.length >= before.length + after.length && ref.startsWith(before) && ref.endsWith(after);
	});
	return refspec !== void 0 && /^refs\/(heads|tags)\//.test(localName(refspec, ref));
}
/** The refspecs of the settings, but so that none of them can lose a tag or a commit of a branch that is only here. */
async function fetchCommands(repo, remote, signal) {
	await requireRemote(repo, remote, signal);
	const refspecs = await readRefspecs(repo, remote, signal);
	const fetch = (prune, tags, ...chosen) => [
		...[
			"fetch",
			"--show-forced-updates",
			"--no-recurse-submodules",
			prune,
			"--no-prune-tags",
			tags
		],
		...chosen.length > 0 ? ["--refmap="] : [],
		...[
			"--",
			remote,
			...chosen
		]
	];
	const others = refspecs.filter((refspec) => !destination(refspec).startsWith("refs/tags/"));
	const exclusions = others.filter((refspec) => refspec.startsWith("^"));
	const chosen = others.filter((refspec) => !refspec.startsWith("^"));
	const isSafeToPrune = (refspec) => /^(refs\/remotes\/|$)/.test(destination(refspec));
	if (chosen.every(isSafeToPrune) && (others.length > 0 || refspecs.length === 0)) return [{
		argv: fetch("--prune", "--tags", ...others.length < refspecs.length ? others : []),
		isForBranches: false
	}];
	const isForAll = (refspec) => includesFolder(destination(refspec), "refs/tags/");
	const isForBranches = (refspec) => destination(refspec).startsWith("refs/heads/") || includesFolder(destination(refspec), "refs/heads/");
	const branches = chosen.filter(isForBranches).map((refspec) => isForAll(refspec) ? "refs/heads/*:refs/heads/*" : refspec.replace(/^\+/, ""));
	const isSameName = (refspec) => fullLocalName(refspec.split(":")[0]) === destination(refspec);
	const sameName = branches.filter(isSameName);
	const checkedOut = (sameName.length > 0 ? await listCheckouts(repo, signal) : []).map(({ branch }) => `^refs/heads/${branch}`);
	const command = (prune, isForBranches, group, ...excluded) => group.length > 0 ? [{
		argv: fetch(prune, "--no-tags", ...group, ...exclusions, ...excluded),
		isForBranches
	}] : [];
	const elsewhere = chosen.filter((refspec) => !isForBranches(refspec) && !isSafeToPrune(refspec));
	return [
		...command("--no-prune", false, chosen.filter(isForAll), "^refs/tags/*", "^refs/heads/*"),
		...command("--no-prune", false, elsewhere),
		...command("--prune", false, chosen.filter(isSafeToPrune)),
		...command("--no-prune", true, ["refs/tags/*:refs/tags/*", ...sameName], ...checkedOut),
		...command("--no-prune", true, branches.filter((refspec) => !isSameName(refspec)))
	];
}
/** Whether a pattern such as `refs/*` takes in all of a folder such as `refs/tags/`. */
function includesFolder(pattern, folder) {
	return pattern.includes("*") && folder.startsWith(pattern.slice(0, pattern.indexOf("*")));
}
/** The local side of a refspec such as `+refs/heads/*:refs/remotes/origin/*`, in full. Empty when it has none. */
function destination(refspec) {
	return fullLocalName(refspec.split(":")[1] ?? "");
}
/** How Git reads a short name on the local side. */
function fullLocalName(ref) {
	if (ref === "" || ref.startsWith("refs/")) return ref;
	return /^(heads|tags|remotes)\//.test(ref) ? `refs/${ref}` : `refs/heads/${ref}`;
}
/** Where a refspec that matches `ref` puts it here. */
function localName(refspec, ref) {
	const [before, after = ""] = refspec.replace(/^\+/, "").split(":")[0].split("*");
	return destination(refspec).replace("*", () => ref.slice(before.length, ref.length - after.length));
}
/**
* Git ends with 1 when it keeps a local tag that differs from the remote one, although it fetched all the rest. The
* same goes for a branch.
*/
function keptOnlyOurs({ exitCode, stderr }, isForBranches) {
	const reason = isForBranches ? /\((would clobber existing tag|non-fast-forward)\)$/ : /\(would clobber existing tag\)$/;
	const refused = stderr.split("\n").filter((line) => line.startsWith(" ! "));
	return exitCode === 1 && refused.length > 0 && refused.every((line) => reason.test(line));
}
// src/worker/git/refName.ts
/** The full name, which Git cannot take for an option or for another kind of ref. */
var fullName = (kind, name) => kind === "branch" ? `refs/heads/${name}` : `refs/tags/${name}`;
/** What a local ref points to, by its full name. Empty when there is no such ref. */
async function readObjectId(repo, ref, signal) {
	const isMissing = ({ exitCode }) => exitCode === 1;
	return (await readGit(repo, [
		"rev-parse",
		"--verify",
		"--quiet",
		ref
	], { signal }, isMissing)).trim();
}
/**
* A ref with exactly this name, or null. Not `readObjectId`: on a disk that ignores upper and lower case, that takes the
* file of `feature` for `Feature`. `symref` is the full name of the ref that this one only stands for.
*/
async function findRef(repo, ref, signal) {
	const [, objectId, symref] = (await readGit(repo, [
		"for-each-ref",
		"--format=%(refname) %(objectname) %(symref)",
		ref
	], { signal })).split("\n").map((line) => line.split(" ")).find(([name]) => name === ref) ?? [];
	return objectId ? {
		objectId,
		symref
	} : null;
}
/** Whether Git allows this full name for a ref. */
async function isRefName(repo, ref, signal) {
	if (ref.includes("\0")) return false;
	try {
		await readGit(repo, ["check-ref-format", ref], { signal });
		return true;
	} catch (cause) {
		if (!(cause instanceof AppFailure) || cause.error.code !== "git_failed" || cause.error.detail) throw cause;
		return false;
	}
}
/** Rejects a name that is no ref name. */
async function requireValidName(repo, kind, name, signal) {
	if (!await isRefName(repo, fullName(kind, name), signal)) throw invalidName(kind);
}
/**
* Rejects a name for a new ref that Git does not allow, or that is taken. With `renamed`, that branch makes room for
* the new one.
*/
async function requireNewName(repo, kind, name, { signal, renamed } = {}) {
	if (name.startsWith("-") || name === "HEAD") throw invalidName(kind);
	await requireValidName(repo, kind, name, signal);
	const parts = name.split("/");
	const found = (await readGit(repo, [
		"for-each-ref",
		"--format=%(refname)",
		...parts.map((_, index) => parts.slice(0, index + 1).join("/")).map((prefix) => fullName(kind, prefix))
	], { signal })).split("\n").filter(Boolean).map((ref) => ref.slice(fullName(kind, "").length)).filter((existing) => existing !== renamed);
	if (found.includes(name)) throw nameTaken(`A ${kind} named ${name} already exists.`);
	const inTheWay = found.find((existing) => name.startsWith(`${existing}/`) || existing.startsWith(`${name}/`));
	if (inTheWay !== void 0) throw nameTaken(`The ${kind} ${inTheWay} exists, and Git cannot keep ${name} next to it.`);
}
/** For what the check before could not see: a ref made in between, or a disk that ignores upper and lower case. */
async function orNameTaken(command) {
	try {
		return await command;
	} catch (cause) {
		if (!(cause instanceof AppFailure)) throw cause;
		if (!/already exists|exists; cannot create/.test(cause.error.detail ?? "")) throw cause;
		throw nameTaken("Git found that this name is already taken.", cause.error.detail);
	}
}
function invalidName(kind) {
	return new AppFailure({
		code: "invalid_name",
		message: `Git does not allow this name for a ${kind}.`
	}, `not a name for a ${kind}`);
}
function nameTaken(message, detail) {
	return new AppFailure({
		code: "ref_exists",
		message,
		detail
	}, "the name is taken");
}
// src/worker/git/push.ts
/**
* What Git and the servers say when the connection or a helper breaks. The remote can have done its part before that,
* but not when it is the hook that runs before the push.
*/
var BROKEN_OFF = /(?<!\/pre-push )died of signal|hung up unexpectedly|unexpected disconnect|RPC failed|failed to report status/;
/** Pushes a local branch or tag, and nothing else, to the ref of the same name if that loses nothing by it. */
async function pushRef(repo, { kind, remote, name, objectId }, { deadline, signal }) {
	const ref = fullName(kind, name);
	return changeRepo(repo, {
		deadline,
		signal
	}, async () => {
		await requireRemote(repo, remote, signal);
		await requireValidName(repo, kind, name, signal);
		const upstream = kind === "branch" ? await readUpstream(repo, name, signal) : null;
		let options = [];
		if (kind === "branch" && !(upstream?.remote === remote && upstream.ref === ref)) {
			const { addresses } = await readableAddresses(repo, remote);
			if ((await readAt(repo, addresses, ref, {
				deadline,
				signal
			})).every((each) => each === null)) options = ["--set-upstream"];
		}
		if (await readObjectId(repo, ref, signal) !== objectId) return { kind: "moved" };
		const result = await runPush(repo, {
			remote,
			name,
			ref,
			source: ref,
			options
		}, deadline);
		if (result.kind === "ended") {
			const pushed = describeEnd(result, remote, name);
			const hasNewUpstream = pushed.kind === "pushed" && !pushed.warning && options.length > 0 && upstream !== null;
			return hasNewUpstream ? {
				...pushed,
				hasNewUpstream
			} : pushed;
		}
		if (!isElsewhere(result)) throw refused(result, `${remote} did not accept the push.`);
		const detail = result.lines.join("\n").replaceAll("	", " ");
		if (kind === "branch") throw new AppFailure({
			code: "push_rejected_non_ff",
			message: `${remote} has commits that ${name} does not have.`,
			detail
		}, `${result.context}: no fast-forward`);
		throw new AppFailure({
			code: "tag_exists_remote",
			message: `${remote} already has a different ${name}. Delete the tag from ${remote} first, then push again.`,
			detail
		}, `${result.context}: the remote has another tag`);
	});
}
/** Finds out what a remote branch would lose if the local one of the same name took its place. Changes no ref. */
async function reviewForcePush(repo, { remote, name, objectId }, { deadline, signal }) {
	await requireValidName(repo, "branch", name, signal);
	await requireRemote(repo, remote, signal);
	const ref = fullName("branch", name);
	const { addresses } = await readableAddresses(repo, remote);
	const found = await readAt(repo, addresses, ref, {
		deadline,
		signal
	});
	const [commit] = found;
	if (found.some((each) => each !== commit)) throw new AppFailure({
		code: "git_failed",
		message: `The addresses that ${remote} pushes to do not have the same ${name}, so one check cannot cover them.`
	}, "the push addresses differ");
	if (commit === null) return { kind: "notOnRemote" };
	await fetchCommit(repo, addresses[0], commit, deadline, signal);
	if (await readObjectId(repo, ref, signal) !== objectId) return { kind: "moved" };
	const [lost, ours] = await Promise.all([readCommitList(repo, [
		commit,
		"--not",
		objectId
	], signal), readGit(repo, [
		"rev-list",
		"--count",
		objectId,
		"--not",
		commit,
		"--"
	], { signal })]);
	if (lost.total === 0 || Number(ours) > 0) return {
		kind: "read",
		commit,
		lost
	};
	return {
		kind: "behind",
		ahead: {
			total: lost.total,
			isPartial: lost.isPartial
		}
	};
}
/** Puts `objectId` in the place of the remote branch if that still is at `lease`. The remote compares it too. */
async function forcePush(repo, { remote, name, objectId, lease }, { deadline, signal }) {
	const ref = fullName("branch", name);
	return changeRepo(repo, {
		deadline,
		signal
	}, async () => {
		await requireRemote(repo, remote, signal);
		await requireValidName(repo, "branch", name, signal);
		if (await readObjectId(repo, ref, signal) !== objectId) return { kind: "moved" };
		const result = await runPush(repo, {
			remote,
			name,
			ref,
			source: objectId,
			options: [`--force-with-lease=${ref}:${lease}`]
		}, deadline);
		if (result.kind === "ended") return describeEnd(result, remote, name);
		throw isElsewhere(result) ? stale(result, remote, name) : refused(result, `${remote} did not accept the push.`);
	});
}
/**
* Deletes `ref` on the remote if it still is at `objectId`. The remote compares it too, so a push in the meantime is
* never lost.
*/
async function deleteOnRemote(repo, { remote, ref, name, objectId }, deadline) {
	await requireRemote(repo, remote);
	const result = await runPush(repo, {
		remote,
		name,
		ref,
		source: "",
		options: [`--force-with-lease=${ref}:${objectId}`]
	}, deadline);
	if (result.kind === "ended") return "deleted";
	if (!isElsewhere(result)) throw refused(result, `${remote} did not accept the deletion.`);
	const { addresses, isExact } = await readableAddresses(repo, remote);
	if (isExact) {
		if ((await readAt(repo, addresses, ref, { deadline })).every((each) => each === null)) return "not there";
	}
	throw stale(result, remote, name);
}
/** Runs `git push` for one ref. Rejects with `unsettled` when the remote may have changed without a clear answer. */
async function runPush(repo, { remote, name, ref, source, options }, deadline) {
	const isMirror = await readConfig(repo, [
		"--type=bool",
		"--get",
		`remote.${remote}.mirror`
	]) === "true";
	const isTrackedLocally = await isTrackedByLocalRef(repo, remote, ref);
	const argv = [
		...isMirror ? ["-c", `remote.${remote}.mirror=false`] : [],
		...isTrackedLocally ? [ref, `^${ref}`].flatMap((each) => ["-c", `remote.${remote}.fetch=${each}`]) : [],
		...["push", "--porcelain"],
		...["--no-follow-tags", "--recurse-submodules=no"],
		...[
			...options,
			"--",
			remote,
			`${source}:${ref}`
		]
	];
	const start = performance.now();
	const { runner, cwd } = repo;
	const result = await orUnsettled(runner.run(argv, {
		cwd,
		env: BASE_ENV,
		timeoutMs: timeToChange(deadline)
	}));
	const lines = result.stdout.split("\n").filter((line) => /^[ +*=!-]\t/.test(line) && line.includes(`:${ref}\t`));
	const hasChanged = lines.some((line) => /^[ +*-]/.test(line));
	if (result.exitCode === 0) return {
		kind: "ended",
		hasChanged,
		stderr: result.stderr
	};
	const failure = gitFailure(argv, result, performance.now() - start);
	const detail = toGitDetail(`${result.stderr}\n${result.stdout}`);
	const rejections = lines.filter((line) => line.startsWith("!"));
	if (hasChanged || rejections.length > 0 && BROKEN_OFF.test(detail)) throw new AppFailure({
		code: "git_failed",
		message: `${remote} did not say for sure that it ${source ? "took" : "deleted"} ${name}.`,
		detail,
		unsettled: true
	}, failure.message);
	if (rejections.length > 0) return {
		kind: "rejected",
		lines: rejections,
		detail,
		context: failure.message
	};
	if (failure.interrupted) throw new AppFailure({
		...failure.error,
		detail,
		unsettled: true
	}, failure.message);
	const isStopped = result.exitCode === 1 && /^error: failed to push some refs/m.test(result.stderr);
	if (!isStopped && failure.error.code !== "git_failed") throw new AppFailure({
		...failure.error,
		detail
	}, failure.message);
	if (BROKEN_OFF.test(result.stderr)) throw new AppFailure({
		code: "git_failed",
		message: `The connection to ${remote} was lost.`,
		detail,
		unsettled: true
	}, failure.message);
	throw new AppFailure({
		code: "git_failed",
		message: isStopped ? "Git could not complete the request. A pre-push hook has probably stopped it." : failure.error.message,
		detail
	}, failure.message);
}
/** What a server says when its ref has moved, was made or was deleted while it handled the push. */
var MOVED_MEANWHILE = /cannot lock ref '.*': (is at \S+ but expected|reference already exists|unable to resolve reference)/;
/**
* Whether the remote refused because its ref is not where this push needs it. Git notices that itself, or the server
* does. A server that has a rule against the push does not count.
*/
function isElsewhere({ lines, detail }) {
	return lines.every((line) => /\t\[rejected\] \((fetch first|non-fast-forward|already exists|stale info)\)/.test(line) || /\t\[remote rejected\] \((incorrect old value provided|reference does not exist)\)/.test(line) || MOVED_MEANWHILE.test(line) || /\t\[remote rejected\] \((failed to update ref|reference already exists)\)/.test(line) && MOVED_MEANWHILE.test(detail));
}
function stale({ detail, context }, remote, name) {
	return new AppFailure({
		code: "lease_stale",
		message: `${name} has changed on ${remote} since you checked it.`,
		detail
	}, `${context}: the lease is stale`);
}
/** What the settings name as the upstream of a branch, whether it exists or not. */
async function readUpstream(repo, name, signal) {
	const read = (key) => readConfig(repo, ["--get", `branch.${name}.${key}`], signal);
	const [remote, ref] = await Promise.all([read("remote"), read("merge")]);
	return remote && ref ? {
		remote,
		ref
	} : null;
}
/** A value of the settings. Empty when it is not set. */
async function readConfig(repo, options, signal) {
	const isMissing = ({ exitCode }) => exitCode === 1;
	return (await readGit(repo, ["config", ...options], { signal }, isMissing)).trim();
}
function describeEnd({ hasChanged, stderr }, remote, name) {
	if (!hasChanged) return { kind: "upToDate" };
	if (!stderr.includes("unable to write upstream branch configuration")) return { kind: "pushed" };
	const message = `Git could not make ${remote}/${name} the upstream of ${name}.`;
	return {
		kind: "pushed",
		warning: {
			...classifyGitFailure(stderr),
			message
		}
	};
}
/** For a rejection without a better explanation: by the server, or by Git itself. */
function refused({ lines, detail, context }, message) {
	return lines.some((line) => line.includes("	[remote rejected]")) ? new AppFailure({
		code: "push_rejected_remote",
		message,
		detail
	}, `${context}: the remote rejected it`) : new AppFailure({
		code: "git_failed",
		message: "Git refused to push this.",
		detail
	}, `${context}: rejected`);
}
/** Whether the URL can hold a password or a token. The user name of an SSH address is neither. */
var hasPassword = (url) => /^https?:\/\/[^/]*@/i.test(url) || /^[^/]+:\/\/[^/]*:.*@/.test(url);
/**
* Where to read what `git push` pushes to, which can be other places than where Git fetches from. Not `isExact` when
* that has to be the place to fetch from after all.
*/
async function readableAddresses(repo, remote) {
	const read = async (...options) => (await readGit(repo, [
		"remote",
		"get-url",
		...options,
		"--",
		remote
	])).split("\n").filter(Boolean);
	const [[fetchUrl], pushUrls] = await Promise.all([read(), read("--push", "--all")]);
	const addresses = pushUrls.map((url) => url === fetchUrl ? remote : url);
	return addresses.some(hasPassword) ? {
		addresses: [remote],
		isExact: false
	} : {
		addresses,
		isExact: true
	};
}
/** Where `ref` is at each of the addresses; null for none. */
async function readAt(repo, addresses, ref, limits) {
	return (await Promise.all(addresses.map((address) => readRemoteRefs(repo, address, [ref], limits)))).map(([at]) => at?.objectId ?? null);
}
// src/worker/git/deleteRef.ts
/**
* Deletes a branch or a tag on the remote, on this machine, or both: then first on the remote, and here only when that
* has worked. `settle` turns a failure into a `Result`.
*/
async function deleteRef(repo, { kind, local, remote }, { deadline, signal }, settle) {
	return changeRepo(repo, {
		deadline,
		signal
	}, async () => {
		if (local) await requireDeletable(repo, kind, local, signal);
		if (remote) {
			await requireValidName(repo, kind, remote.name, signal);
			if (await deleteOnRemote(repo, {
				...remote,
				ref: fullName(kind, remote.name)
			}, deadline) === "not there") return { kind: "notOnRemote" };
		}
		if (!local) return { kind: "deleted" };
		if (!remote) return {
			kind: "deleted",
			...await deleteLocal(repo, kind, local, deadline)
		};
		const deleted = await settle(async () => {
			if (kind === "branch") await requireUnused(repo, local.name);
			return deleteLocal(repo, kind, local, deadline);
		});
		return deleted.ok ? {
			kind: "deleted",
			...deleted.value
		} : {
			kind: "keptHere",
			error: deleted.error
		};
	});
}
/** Rejects when the ref is not the one that the user saw, or when a worktree needs it. */
async function requireDeletable(repo, kind, { name, objectId }, signal) {
	await requireValidName(repo, kind, name, signal);
	const current = await readObjectId(repo, fullName(kind, name), signal);
	if (current !== objectId) throw hasChanged(kind, name, current === "");
	if (kind === "branch") await requireUnused(repo, name, signal);
}
/** Rejects when a worktree needs the branch. */
async function requireUnused(repo, name, signal) {
	const checkout = await findCheckout(repo, name, signal);
	if (checkout === null) return;
	throw new AppFailure({
		code: "ref_checked_out",
		message: `${name} is in use in ${checkout}.`
	}, "a worktree uses the branch");
}
async function deleteLocal(repo, kind, { name, objectId }, deadline) {
	try {
		await writeGit(repo, [
			"update-ref",
			"--no-deref",
			"-d",
			fullName(kind, name),
			objectId
		], { deadline });
	} catch (cause) {
		const detail = cause instanceof AppFailure ? cause.error.detail : void 0;
		if (detail && /but expected|unable to resolve reference/.test(detail)) throw hasChanged(kind, name, false);
		throw cause;
	}
	if (kind === "tag") return {};
	try {
		await writeGit(repo, [
			"config",
			"--local",
			"--remove-section",
			`branch.${name}`
		], { deadline });
	} catch (cause) {
		if (!(cause instanceof AppFailure)) throw cause;
		if (/no such section/i.test(cause.error.detail ?? "")) return {};
		const message = cause.error.unsettled ? `It is not known whether the upstream setting of ${name} is still in the Git config.` : `If ${name} had an upstream setting, that is still in the Git config.`;
		return { warning: {
			...cause.error,
			message
		} };
	}
	return {};
}
function hasChanged(kind, name, isGone) {
	return new AppFailure({
		code: "lease_stale",
		message: isGone ? `The local ${kind} ${name} does not exist anymore.` : `The local ${kind} ${name} has moved since you checked it.`
	}, `the ${kind} has changed`);
}
// src/worker/git/branch.ts
/** Checks nothing out and sets no upstream. */
async function createBranch(repo, { name, commit }, { deadline, signal }) {
	await changeRepo(repo, {
		deadline,
		signal
	}, async () => {
		await requireNewName(repo, "branch", name, { signal });
		await orNameTaken(writeGit(repo, [
			"branch",
			"--no-track",
			"--",
			name,
			commit
		], { deadline }));
	});
}
/** Renames the local branch. Its upstream stays the same. */
async function renameBranch(repo, { name, newName }, { deadline, signal }) {
	return changeRepo(repo, {
		deadline,
		signal
	}, async () => {
		await requireValidName(repo, "branch", name, signal);
		await requireNewName(repo, "branch", newName, {
			signal,
			renamed: name
		});
		try {
			await orNameTaken(writeGit(repo, [
				"branch",
				"-m",
				"--",
				name,
				newName
			], { deadline }));
		} catch (cause) {
			const message = cause instanceof AppFailure && whatKeptTheName(name, cause.error);
			if (!message) throw cause;
			return { warning: {
				...cause.error,
				message
			} };
		}
		return {};
	});
}
/** Git renames the ref first, then what refers to it. Returns what it did not get to, or null when it renamed nothing. */
function whatKeptTheName(name, { detail = "" }) {
	if (/branch renamed to .*, but HEAD is not updated/i.test(detail)) return `HEAD of a worktree still points to ${name}. Its settings in the Git config, such as the upstream, did not move either.`;
	if (/branch is renamed, but update of config-file failed/i.test(detail)) return `Its settings in the Git config, such as the upstream, are still those of ${name}.`;
	return null;
}
/**
* The commits of the branches that go which no branch, remote branch or tag reaches afterwards. Rejects when the local
* one cannot be deleted.
*/
async function readLostCommits(repo, { local, remoteBranch }, signal) {
	if (local) await requireDeletable(repo, "branch", local, signal);
	const going = [...local ? [`refs/heads/${local.name}`] : [], ...remoteBranch ? [`refs/remotes/${remoteBranch.remote}/${remoteBranch.branch}`] : []];
	const symbolic = await readGit(repo, [
		"for-each-ref",
		"--format=%(symref)%00%(refname)",
		"refs/heads",
		"refs/remotes",
		"refs/tags"
	], { signal });
	for (const line of symbolic.split("\n")) {
		const [target, ref] = line.split("\0");
		if (ref && going.includes(target)) going.push(ref);
	}
	const staying = [
		["refs/heads/", "--branches"],
		["refs/remotes/", "--remotes"],
		["refs/tags/", "--tags"]
	].flatMap(([prefix, option]) => [...going.filter((ref) => ref.startsWith(prefix)).map((ref) => `--exclude=${ref.slice(prefix.length)}`), option]);
	return readCommitList(repo, [
		...local ? [local.objectId] : [],
		...remoteBranch ? [remoteBranch.commit] : [],
		"--not",
		...staying
	], signal);
}
// src/worker/git/commit.ts
var FORMAT = [
	"%H",
	"%P",
	"%an",
	"%ae",
	"%at",
	"%cn",
	"%ce",
	"%ct",
	"%s",
	"%b"
];
/** Even with six bytes of JSON for each character, a message leaves room for the files. */
var MAX_MESSAGE_LENGTH = 5e4;
async function readCommit(repo, hash, signal) {
	const [output, changes] = await Promise.all([readGit(repo, [
		"log",
		"-1",
		"-z",
		`--format=${FORMAT.join("%x00")}`,
		"--encoding=UTF-8",
		"--no-show-signature",
		hash,
		"--"
	], { signal }), readChanges$1(repo, hash, signal)]);
	if (output === "") throw new AppFailure({
		code: "git_failed",
		message: "This is not a commit."
	}, "the hash names another object");
	const [id, parents, author, authorEmail, authoredAt, committer, committerEmail, committedAt, subject, body] = output.split("\0");
	const details = {
		hash: id,
		parents: parents ? parents.split(" ") : [],
		subject: cut(subject),
		body: cut(body.trimEnd()),
		author: {
			name: cut(author),
			email: cut(authorEmail),
			at: Number(authoredAt)
		},
		committer: {
			name: cut(committer),
			email: cut(committerEmail),
			at: Number(committedAt)
		}
	};
	if (!changes) return {
		...details,
		changes
	};
	const files = changes.files.slice(0, 500);
	const fitted = files.slice(0, fitting(files, RESPONSE_BUDGET - jsonBytes(details)));
	return {
		...details,
		changes: {
			...changes,
			files: fitted
		}
	};
}
function cut(text) {
	return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text;
}
async function readChanges$1(repo, hash, signal) {
	const compare = (...options) => readGit(repo, [
		"diff-tree",
		"-r",
		"-z",
		"--root",
		"--no-commit-id",
		"--diff-merges=first-parent",
		"--ignore-submodules=none",
		"--no-ext-diff",
		"--no-textconv",
		...options,
		hash
	], { signal });
	try {
		return summarize(parseNumstat(await compare("--numstat", "--find-renames")));
	} catch (cause) {
		if (!isMissingObject(cause)) throw cause;
	}
	try {
		return summarize((await compare("--name-only", "--no-renames")).split("\0").filter(Boolean).map((path) => ({
			path,
			lines: "unknown"
		})));
	} catch (cause) {
		if (!isMissingObject(cause)) throw cause;
		return null;
	}
}
/**
* What Git says when GIT_NO_LAZY_FETCH keeps it from fetching an object that a partial clone left out. The words depend
* on the version: 2.56 says `unable to read tree`.
*/
function isMissingObject(cause) {
	return cause instanceof AppFailure && /from promisor remote|lazy fetching disabled|unable to read (tree|[0-9a-f]{40})/.test(cause.error.detail ?? "");
}
/** `added deleted path`, or for a rename `added deleted` and then both paths. Binary files have `-` as numbers. */
function parseNumstat(output) {
	const fields = output.split("\0");
	const files = [];
	for (let index = 0; fields[index]; index++) {
		const [, added, deleted, path] = /^(\S+)\t(\S+)\t(.*)$/s.exec(fields[index]) ?? [];
		const lines = added === "-" ? "binary" : {
			added: Number(added),
			deleted: Number(deleted)
		};
		if (path) files.push({
			path,
			lines
		});
		else files.push({
			oldPath: fields[++index],
			path: fields[++index],
			lines
		});
	}
	return files;
}
function summarize(files) {
	let added = 0;
	let deleted = 0;
	for (const { lines } of files) {
		if (typeof lines === "string") continue;
		added += lines.added;
		deleted += lines.deleted;
	}
	return {
		files,
		fileCount: files.length,
		added,
		deleted
	};
}
// src/worker/git/refs.ts
var FIELDS = [
	"%(refname)",
	"%(objectname)",
	"%(objecttype)",
	"%(*objectname)",
	"%(*objecttype)",
	"%(upstream)",
	"%(upstream:remotename)",
	"%(upstream:remoteref)",
	"%(creatordate:unix)"
];
/**
* Reads all branches and tags, newest first. Counting ahead and behind walks the history of every branch, so it
* happens only with `track`; without it the counts are 0 and `gone` is false.
*/
async function readRefs(repo, { track }, signal) {
	const output = await readGit(repo, [
		"for-each-ref",
		"--sort=refname",
		"--sort=-creatordate",
		`--format=${(track ? [...FIELDS, "%(upstream:track,nobracket)"] : FIELDS).join("%00")}`,
		"refs/heads",
		"refs/remotes",
		"refs/tags"
	], { signal });
	const refs = {
		branches: [],
		remoteBranches: [],
		tags: []
	};
	const nestedTags = [];
	for (const line of output.split("\n").filter(Boolean)) {
		const [ref, objectId, type, peeledId, peeledType, upstream, remote, remoteRef, date, counts = ""] = line.split("\0");
		const at = date === "" ? null : Number(date);
		if (ref.startsWith("refs/heads/")) {
			const branch = {
				name: ref.slice(11),
				commit: objectId,
				at
			};
			if (upstream) branch.upstream = parseUpstream(upstream, remote, remoteRef, counts);
			refs.branches.push(branch);
		} else if (ref.startsWith("refs/remotes/")) refs.remoteBranches.push({
			path: ref.slice(13),
			commit: objectId,
			at
		});
		else {
			const commit = type === "commit" ? objectId : peeledType === "commit" ? peeledId : null;
			const tag = {
				name: ref.slice(10),
				objectId,
				commit,
				at
			};
			if (peeledType === "tag") nestedTags.push(tag);
			refs.tags.push(tag);
		}
	}
	if (nestedTags.length > 0) await peelNestedTags(repo, nestedTags, signal);
	return refs;
}
/** The name of an upstream as the panel knows it, from its full name on the remote. */
var upstreamBranch = (remoteRef) => remoteRef.replace(/^refs\/heads\//, "");
function parseUpstream(ref, remote, remoteRef, counts) {
	return {
		remote: maskUrl(remote),
		branch: upstreamBranch(remoteRef),
		ref,
		gone: counts === "gone",
		ahead: Number(/ahead (\d+)/.exec(counts)?.[1] ?? 0),
		behind: Number(/behind (\d+)/.exec(counts)?.[1] ?? 0)
	};
}
/** Before Git 2.45, `for-each-ref` looks only one step into a tag of a tag. */
async function peelNestedTags(repo, tags, signal) {
	(await readGit(repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
		signal,
		stdin: tags.map(({ objectId }) => `${objectId}^{commit}\n`).join("")
	})).split("\n").forEach((line, index) => {
		const [commit, type] = line.split(" ");
		if (type === "commit") tags[index].commit = commit;
	});
}
/** Splits `origin/feature/x` into remote and branch. A remote name can contain `/`, so the longest match wins. */
function splitRemotePath(path, remotes) {
	const remote = remotes.filter((name) => path.startsWith(`${name}/`)).sort((a, b) => b.length - a.length)[0] ?? path.split("/", 1)[0];
	return {
		remote,
		branch: path.slice(remote.length + 1)
	};
}
// src/worker/git/config.ts
async function readEntries(repo, signal) {
	const read = async (...options) => (await readGit(repo, [
		"config",
		...options,
		"--show-origin",
		"-z",
		"--list"
	], { signal })).split("\0").slice(0, -1);
	const [all, own] = await Promise.all([read("--show-scope"), read("--local", "--no-includes")]);
	const [ownFile] = own;
	const entries = [];
	for (let index = 0; index + 2 < all.length; index += 3) {
		const [scope, file, text] = all.slice(index, index + 3);
		const end = text.indexOf("\n");
		entries.push({
			key: end === -1 ? text : text.slice(0, end),
			value: end === -1 ? null : text.slice(end + 1),
			origin: originOf(scope, file, ownFile)
		});
	}
	return entries;
}
function originOf(scope, file, ownFile) {
	const path = file.replace(/^file:/, "");
	switch (scope) {
		case "local": return file === ownFile ? { scope: "repository" } : {
			scope: "include",
			file: path
		};
		case "worktree":
		case "global":
		case "system": return {
			scope,
			file: path
		};
		default: return { scope: "command" };
	}
}
function byKeyOf(entries) {
	const byKey = /* @__PURE__ */ new Map();
	for (const entry of entries) byKey.set(entry.key, [...byKey.get(entry.key) ?? [], entry]);
	return byKey;
}
var isOwn = ({ origin }) => origin.scope === "repository";
async function readSettings(repo, signal) {
	const [entries, refs] = await Promise.all([readEntries(repo, signal), readGit(repo, [
		"for-each-ref",
		"--format=%(refname)%00%(upstream)",
		"refs/heads",
		"refs/remotes"
	], { signal })]);
	const byKey = byKeyOf(entries);
	const setting = (key) => describeSetting(key, byKey.get(key) ?? []);
	const settings = {
		"user.name": setting("user.name"),
		"user.email": setting("user.email"),
		"commit.gpgsign": setting("commit.gpgsign"),
		"gpg.format": setting("gpg.format"),
		"user.signingkey": setting("user.signingkey")
	};
	const remotes = remoteNames([...byKey.keys()]).map((name) => describeRemote(name, byKey));
	const tracking = new Map(refs.split("\n").flatMap((line) => {
		const [ref, upstream] = line.split("\0");
		return ref ? [[ref, upstream]] : [];
	}));
	const branches = [...tracking].flatMap(([ref, upstream]) => {
		if (!ref.startsWith("refs/heads/")) return [];
		return describeBranch(ref.slice(11), byKey, upstream !== "" && tracking.has(upstream));
	});
	const kept = branches.slice(0, fitting(branches, RESPONSE_BUDGET - jsonBytes([settings, remotes])));
	return {
		settings,
		remotes,
		branches: kept,
		branchesTruncated: kept.length < branches.length
	};
}
function describeSetting(key, entries) {
	const last = entries.at(-1);
	const own = entries.filter(isOwn).map(({ value }) => value);
	if (!last) return {
		value: null,
		origin: null,
		own,
		isReadOnly: false,
		isInvalid: false
	};
	const { origin } = last;
	const value = key === "commit.gpgsign" ? readBoolean(last.value) : last.value;
	return {
		value,
		origin,
		own,
		isReadOnly: [
			"include",
			"worktree",
			"command"
		].includes(origin.scope),
		isInvalid: !isAllowed(key, value)
	};
}
/** `true` or `false` as Git understands the value, or the value itself when it does not. */
function readBoolean(value) {
	if (value === null || /^(true|yes|on)$/i.test(value)) return "true";
	if (/^(false|no|off|)$/i.test(value)) return "false";
	const number = /^\s*[+-]?(0x[\da-f]+|\d+)[kmg]?$/i.exec(value);
	return number ? String(Number(number[1]) !== 0) : value;
}
/** Whether Git can use the value. */
function isAllowed(key, value) {
	if (key === "commit.gpgsign") return value === "true" || value === "false";
	return value !== null && (key !== "gpg.format" || SIGNING_FORMATS.some((format) => format === value));
}
function describeRemote(name, byKey) {
	const read = (key) => byKey.get(`remote.${name}.${key}`) ?? [];
	const [urls, pushUrls] = [read("url"), read("pushurl")].map((entries) => entries.flatMap(({ value }) => value ? [maskUrl(value)] : []));
	const origin = read("url").find((entry) => !isOwn(entry))?.origin ?? null;
	return {
		name,
		urls,
		pushUrls,
		isMasked: read("url").some(({ value }) => value !== null && maskUrl(value) !== value),
		canChangeUrl: origin === null && read("url").length === 1,
		origin
	};
}
function describeBranch(name, byKey, isThere) {
	const [remotes, merges] = ["remote", "merge"].map((key) => byKey.get(`branch.${name}.${key}`) ?? []);
	const [remote, merge] = [remotes, merges].map((entries) => entries.at(-1)?.value);
	const upstream = remote && merge ? {
		remote: maskUrl(remote),
		branch: upstreamBranch(merge)
	} : null;
	const isReadOnly = name === "HEAD" || remotes.length > 1 || merges.length > 1 || ![...remotes, ...merges].every(isOwn);
	return {
		name,
		upstream,
		isGone: upstream !== null && !isThere,
		isReadOnly
	};
}
/** Whether two things are the same as far as JSON can tell. Both have to be made in the same way. */
var isSame = (one, other) => JSON.stringify(one) === JSON.stringify(other);
/** Sets a value in the config file of the repository, or removes it from there, if that still has what the user saw. */
async function writeSetting(repo, { key, seen, value }, limits) {
	return changeRepo(repo, limits, async () => {
		const { own, isReadOnly } = describeSetting(key, byKeyOf(await readEntries(repo, limits.signal)).get(key) ?? []);
		if (isReadOnly || !isSame(own, seen)) return { kind: "moved" };
		const wanted = value === null ? [] : [value];
		if (isSame(own, wanted)) return { kind: "changed" };
		return {
			kind: "changed",
			...await runSteps(repo, [
				"config",
				"--local",
				...value === null ? ["--unset-all", key] : [
					"--replace-all",
					"--",
					key,
					value
				]
			], limits, { isDone: ({ settings }) => isSame(settings[key].own, wanted) })
		};
	});
}
/** Makes a local branch follow a remote one, or nothing, if it still follows what the user saw. */
async function followBranch(repo, { name, seen, upstream }, limits) {
	const { signal } = limits;
	return changeRepo(repo, limits, async () => {
		await requireValidName(repo, "branch", name, signal);
		const [entries, found] = await Promise.all([readEntries(repo, signal), findRef(repo, `refs/heads/${name}`, signal)]);
		const branch = describeBranch(name, byKeyOf(entries), true);
		if (!found || branch.isReadOnly || !isSame(branch.upstream, seen)) return { kind: "moved" };
		if (upstream === null) {
			if (seen === null) return { kind: "changed" };
			return {
				kind: "changed",
				...await runSteps(repo, [
					"branch",
					"--unset-upstream",
					"--",
					name
				], limits, { isDone: ({ branches }) => branches.find((each) => each.name === name)?.upstream === null })
			};
		}
		const path = `${upstream.remote}/${upstream.branch}`;
		await requireValidName(repo, "branch", path, signal);
		if (!await findRef(repo, `refs/remotes/${path}`, signal)) throw new AppFailure({
			code: "git_failed",
			message: `${path} does not exist anymore.`
		}, "no such remote branch");
		return {
			kind: "changed",
			...await runSteps(repo, [
				"branch",
				`--set-upstream-to=refs/remotes/${path}`,
				"--",
				name
			], limits, { isDone: () => false })
		};
	});
}
/**
* Runs a Git command that can change the settings and remote branches in several steps. When it fails, this finds out
* what it has done until then. `isDone` tells whether all that matters is done. `url` is one that Git could print with a
* password in it.
*/
async function runSteps(repo, argv, { deadline }, { isDone, url }) {
	const mask = (text) => toDetail(url === void 0 ? text : text.replaceAll(url, () => maskUrl(url)));
	const before = await readRaw(repo);
	try {
		const notes = await writeGit(repo, argv, { deadline });
		if (argv[0] === "config" || !/^(warning|error|Note): /m.test(notes)) return {};
		return { warning: {
			code: "git_failed",
			message: "Git did it, but it also printed a message.",
			detail: mask(notes)
		} };
	} catch (cause) {
		if (!(cause instanceof AppFailure)) throw cause;
		const { code, message, detail: output, unsettled } = cause.error;
		const detail = output && mask(output);
		const error = {
			...cause.error,
			detail
		};
		const failure = new AppFailure(error, cause.message, cause.interrupted);
		const now = await Promise.all([readRaw(repo), readSettings(repo)]).catch(() => null);
		if (!now) throw new AppFailure({
			...error,
			unsettled: true
		}, `${cause.message}, and the settings are unreadable`);
		const [after, settings] = now;
		if (unsettled) {
			if (!isDone(settings)) throw failure;
			return { warning: {
				code,
				message: `Nobody saw how Git ended, but the settings show that it is done. ${message}`,
				detail
			} };
		}
		if (after === before) throw failure;
		if (isDone(settings)) return { warning: {
			...error,
			message: `Git did not finish all of it. ${error.message}`
		} };
		throw new AppFailure({
			...error,
			message: `${error.message} It had done a part before that.`
		}, cause.message);
	}
}
/** The config file and the remote branches, only to compare them. */
async function readRaw(repo) {
	return (await Promise.all([readGit(repo, [
		"config",
		"--local",
		"--no-includes",
		"--list",
		"-z"
	]), readGit(repo, ["for-each-ref", "refs/remotes"])])).join("\0\0");
}
// src/worker/git/remoteConfig.ts
/** Adds a remote and contacts nobody. */
async function addRemote(repo, { name, url }, limits) {
	return changeRepo(repo, limits, async () => {
		const { remotes } = await readSettings(repo, limits.signal);
		await requireNewRemoteName(repo, name, remotes, limits.signal);
		return orNameTaken(runSteps(repo, [
			"remote",
			"add",
			"--",
			name,
			url
		], limits, {
			isDone: () => false,
			url
		}));
	});
}
/** Renames a remote and replaces its URL, if it is still what the user saw. */
async function editRemote(repo, { seen, name, url }, limits) {
	return changeRepo(repo, limits, async () => {
		const { remotes } = await readSettings(repo, limits.signal);
		const remote = findSeen(remotes, seen);
		if (!remote || url !== null && !remote.canChangeUrl) return { kind: "moved" };
		let renamed = {};
		if (name !== seen.name) {
			await requireNewRemoteName(repo, name, remotes, limits.signal, seen.name);
			renamed = both(await runSteps(repo, [
				"remote",
				"rename",
				"--",
				seen.name,
				name
			], limits, { isDone: () => false }), await findLeftovers(repo, seen.name, remotes));
		}
		if (url === null) return {
			kind: "changed",
			...renamed
		};
		const argv = [
			"config",
			"--local",
			"--replace-all",
			"--",
			`remote.${name}.url`,
			url
		];
		try {
			const replaced = await runSteps(repo, argv, limits, {
				isDone: (now) => maskUrl(url) === url && isSame(now.remotes.find((each) => each.name === name)?.urls, [url]),
				url
			});
			return {
				kind: "changed",
				...both(renamed, replaced)
			};
		} catch (cause) {
			if (name === seen.name || !(cause instanceof AppFailure)) throw cause;
			const { error } = cause;
			const outcome = error.unsettled ? "nobody knows yet whether its URL changed" : "its URL is still the old one";
			const warning = {
				...error,
				message: `The remote has its new name, but ${outcome}. ${error.message}`
			};
			return {
				kind: "changed",
				...both(renamed, { warning })
			};
		}
	});
}
/** Removes a remote with its remote branches and the links to them, if it is still what the user saw. */
async function removeRemote(repo, seen, limits) {
	return changeRepo(repo, limits, async () => {
		const { remotes } = await readSettings(repo, limits.signal);
		if (!findSeen(remotes, seen)) return { kind: "moved" };
		if (seen.name.startsWith("-")) throw invalidName("remote");
		return {
			kind: "changed",
			...both(await runSteps(repo, [
				"remote",
				"remove",
				seen.name
			], limits, { isDone: (now) => now.remotes.every(({ name }) => name !== seen.name) }), await findLeftovers(repo, seen.name, remotes))
		};
	});
}
/**
* A warning when remote branches of `name` are still there after it was removed or renamed. Git only touches those that
* `remote.<name>.fetch` names. `remotes` are those from before.
*/
async function findLeftovers(repo, name, remotes) {
	const others = remotes.filter((each) => each.name.startsWith(`${name}/`)).map((each) => `${each.name}/`);
	try {
		const left = (await readGit(repo, [
			"for-each-ref",
			"--format=%(refname)",
			`refs/remotes/${name}/`
		])).split("\n").filter(Boolean).map((ref) => ref.slice(13)).filter((path) => path !== `${name}/HEAD` && !others.some((folder) => path.startsWith(folder)));
		if (left.length === 0) return {};
		return { warning: {
			code: "git_failed",
			message: `${left.length === 1 ? "1 remote branch is" : `${left.length} remote branches are`} still here under ${name}/. If no other remote uses ${left.length === 1 ? "it" : "them"}, delete ${left.length === 1 ? "it" : "them"} with git branch -dr in a terminal.`,
			detail: toDetail(left.join("\n"))
		} };
	} catch (cause) {
		if (!(cause instanceof AppFailure)) throw cause;
		const message = `Could not check whether remote branches are still here under ${name}/. ${cause.error.message}`;
		return { warning: {
			...cause.error,
			message
		} };
	}
}
function findSeen(remotes, seen) {
	return remotes.find(({ name, urls, pushUrls, origin }) => origin === null && isSame({
		name,
		urls,
		pushUrls
	}, seen));
}
/** Rejects a name that Git does not allow or that is taken. `renamed` is the remote that gets the name. */
async function requireNewRemoteName(repo, name, remotes, signal, renamed) {
	if (name.startsWith("-") || !await isRefName(repo, `refs/remotes/${name}/x`, signal)) throw invalidName("remote");
	if (remotes.some((remote) => remote.name === name)) throw nameTaken(`A remote named ${name} already exists.`);
	const isInside = (inner, outer) => inner.startsWith(`${outer}/`);
	if (renamed !== void 0 && (isInside(name, renamed) || isInside(renamed, name))) throw nameTaken(`Git could mix up the branches of ${renamed} and ${name} while it renames them. Use another name.`);
	const inTheWay = remotes.find((remote) => isInside(remote.name, name) || isInside(name, remote.name));
	if (inTheWay) throw nameTaken(`The remote ${inTheWay.name} exists, and Git would mix up its branches with those of ${name}.`);
	const parts = name.split("/");
	const outer = parts.map((_, index) => `refs/remotes/${parts.slice(0, index + 1).join("/")}`);
	const refs = (await readGit(repo, [
		"for-each-ref",
		"--format=%(refname)",
		...outer
	], { signal })).split("\n");
	const taken = outer.find((ref) => refs.includes(ref))?.slice(13);
	if (taken !== void 0) throw nameTaken(`There is a remote branch named ${taken}, and Git cannot keep those of ${name} next to it.`);
	if (renamed === void 0) return;
	const inside = remotes.find((remote) => isInside(remote.name, renamed));
	if (inside) throw nameTaken(`The remote ${inside.name} is inside ${renamed}, and Git would move its branches too.`);
	if (await readGit(repo, [
		"for-each-ref",
		"--count=1",
		`refs/remotes/${name}`
	], { signal })) throw nameTaken(`There already are remote branches under ${name}/.`);
}
// src/worker/git/status.ts
/** Reads where HEAD is and how many files of the current worktree have uncommitted changes. */
async function readStatus(repo, signal) {
	const output = await readGit(repo, [
		"-c",
		"status.showUntrackedFiles=normal",
		"-c",
		"status.renames=false",
		"status",
		"--porcelain=v2",
		"-z",
		"--branch",
		"--no-ahead-behind"
	], { signal });
	let commit = "";
	let name = "";
	let changedFiles = 0;
	for (const record of output.split("\0")) if (record.startsWith("# branch.oid ")) commit = record.slice(13);
	else if (record.startsWith("# branch.head ")) name = record.slice(14);
	else if (/^[1u?] /.test(record)) changedFiles++;
	if (commit === "(initial)") return {
		head: {
			kind: "unborn",
			name
		},
		changedFiles
	};
	if (name === "(detached)") return {
		head: {
			kind: "detached",
			commit
		},
		changedFiles
	};
	return {
		head: {
			kind: "branch",
			name,
			commit
		},
		changedFiles
	};
}
// src/worker/git/state.ts
async function readState(repo, signal) {
	const snapshot = await readSnapshot(repo, { track: true }, signal);
	const { refs, worktrees, status, remotes } = snapshot;
	const remoteBranches = refs.remoteBranches.map(({ path, commit, at }) => ({
		...splitRemotePath(path, remotes),
		commit,
		at
	})).filter(isBranch);
	let budget = RESPONSE_BUDGET - jsonBytes([
		worktrees,
		remotes,
		status
	]);
	const branches = refs.branches.slice(0, fitting(refs.branches, budget));
	budget -= jsonBytes(branches);
	const forTags = Math.min(jsonBytes(refs.tags), budget / 2);
	const keptRemoteBranches = remoteBranches.slice(0, fitting(remoteBranches, budget - forTags));
	const tags = refs.tags.slice(0, fitting(refs.tags, budget - jsonBytes(keptRemoteBranches)));
	return {
		head: status.head,
		branches,
		branchesTruncated: branches.length < refs.branches.length,
		remoteBranches: keptRemoteBranches,
		remoteBranchesTruncated: keptRemoteBranches.length < remoteBranches.length,
		tags,
		tagsTruncated: tags.length < refs.tags.length,
		worktrees,
		remotes,
		changedFiles: status.changedFiles,
		fingerprint: fingerprintOf(snapshot),
		tips: digest(tipCommits(refs, worktrees))
	};
}
async function readFingerprint(repo, signal) {
	return fingerprintOf(await readSnapshot(repo, { track: false }, signal));
}
async function readGraphPage(repo, { skip, limit }, signal) {
	const { tips } = await readTips(repo, signal);
	return {
		...await readLog(repo, {
			tips,
			skip,
			limit
		}, signal),
		tips: digest(tips)
	};
}
async function searchGraph(repo, input, signal) {
	const { query, skip, limit } = input;
	const [{ refs, tips }, remotes] = await Promise.all([readTips(repo, signal), listRemotes(repo, signal)]);
	return {
		...await searchLog(repo, {
			tips,
			query,
			named: commitsOfRefs(refs, query, remotes),
			skip,
			limit
		}, signal),
		tips: digest(tips)
	};
}
/** `git svn` keeps refs such as `refs/remotes/trunk`, and `HEAD` only names the default branch. */
var isBranch = ({ branch }) => branch !== "" && branch !== "HEAD";
/** The commits with a branch or a tag whose name has `query` in it. */
function commitsOfRefs({ branches, remoteBranches, tags }, query, remotes) {
	const text = query.toLowerCase();
	const refs = [
		...branches,
		...remoteBranches.flatMap(({ path, commit }) => isBranch(splitRemotePath(path, remotes)) ? {
			name: path,
			commit
		} : []),
		...tags
	];
	return new Set(refs.filter(({ name }) => name.toLowerCase().includes(text)).map(({ commit }) => commit));
}
async function readTips(repo, signal) {
	const [refs, worktrees] = await Promise.all([readRefs(repo, { track: false }, signal), listWorktrees(repo, signal)]);
	return {
		refs,
		tips: tipCommits(refs, worktrees)
	};
}
async function readSnapshot(repo, options, signal) {
	const [refs, worktrees, status, remotes] = await Promise.all([
		readRefs(repo, options, signal),
		listWorktrees(repo, signal),
		readStatus(repo, signal),
		listRemotes(repo, signal)
	]);
	return {
		refs,
		worktrees,
		status,
		remotes
	};
}
/** Leaves out ahead, behind and gone: they follow from the refs, and a check does not compute them. */
function fingerprintOf({ refs, worktrees, status, remotes }) {
	return digest([
		refs.branches.map(({ name, commit, upstream }) => [
			name,
			commit,
			upstream && [
				upstream.remote,
				upstream.branch,
				upstream.ref
			]
		]),
		refs.remoteBranches,
		refs.tags,
		worktrees,
		status,
		remotes
	]);
}
/** Where the graph starts. Stashes are in none of these. */
function tipCommits({ branches, remoteBranches, tags }, worktrees) {
	const commits = [
		...branches,
		...remoteBranches,
		...tags,
		...worktrees
	].map(({ commit }) => commit);
	return [...new Set(commits.filter((commit) => commit !== null))].sort();
}
function digest(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
// src/worker/git/workingTree.ts
async function readPlace(repo, signal) {
	const isDetached = ({ exitCode }) => exitCode === 1;
	const [ref, commit] = await Promise.all([readGit(repo, [
		"symbolic-ref",
		"--quiet",
		"HEAD"
	], { signal }, isDetached), readObjectId(repo, "HEAD", signal)]);
	return {
		branch: ref.trim().replace(/^refs\/heads\//, "") || null,
		commit: commit || null
	};
}
/**
* Runs a Git command that changes the files of the worktree, and then HEAD or its branch. For use inside of
* `changeFiles`.
*/
async function runOnFiles(repo, { argv, env, commit, refs, isDone }, deadline) {
	const { cwd } = repo;
	const [before] = await Promise.all([readChanges(repo).catch(() => null), keepSubmodules(repo, commit, deadline)]);
	if (refs.length > 0) {
		const options = {
			cwd,
			env: BASE_ENV,
			stdin: [
				"start",
				...refs,
				"prepare",
				"abort",
				""
			].join("\n"),
			timeoutMs: timeToChange(deadline)
		};
		await orNameTaken(runGit(repo.runner, ["update-ref", "--stdin"], options));
	}
	timeToChange(deadline);
	let stderr = "";
	const failure = await orUnsettled(runGit({ async run(...args) {
		const result = await repo.runner.run(...args);
		stderr = result.stderr;
		return result;
	} }, argv, {
		cwd,
		env: {
			...BASE_ENV,
			GIT_PROGRESS_DELAY: "1000000",
			...env
		},
		timeoutMs: 1e400
	})).then(() => null, (cause) => {
		if (cause instanceof AppFailure) return cause;
		throw cause;
	});
	const place = await readPlace(repo).catch(() => null);
	if (!failure) {
		if (place && !isDone(place)) throw new AppFailure({
			code: "git_failed",
			message: "Something else has changed HEAD at the same time.",
			unsettled: true
		}, "HEAD is not where Git took it");
		if (!/^(error|fatal): |^warning: unable to unlink /m.test(stderr)) return {};
		return { warning: {
			code: "git_failed",
			message: "Git or a hook reported a problem on the way, so some files may not be as they should be.",
			detail: toDetail(stderr)
		} };
	}
	const { code, detail, unsettled } = failure.error;
	if (place && isDone(place)) return { warning: {
		code,
		message: unsettled ? "Nobody saw how Git ended, so a hook of this repository may not have run." : "Git reported a problem at the end. A hook of this repository has probably failed.",
		detail
	} };
	const inTheWay = filesInTheWay(stderr);
	if (inTheWay.files.length > 0) throw new AppFailure({
		code: "dirty_conflict",
		message: "Changes that are not committed are in the way.",
		detail,
		...inTheWay
	}, failure.message);
	if (!place) throw new AppFailure({
		...failure.error,
		unsettled: true
	}, `${failure.message}, and HEAD is unreadable`);
	const isEarly = /index\.lock': File exists|cannot switch branch while|have not concluded your/.test(stderr);
	if (unsettled || isEarly) throw failure;
	const after = await readChanges(repo).catch(() => null);
	if (before !== null && after === before) throw failure;
	throw new AppFailure({
		code: "git_failed",
		message: `Git did not finish: some files ${before !== null && after !== null ? "have" : "may have"} changed while it ran, but HEAD has not. Look at git status in a terminal before you go on.`,
		detail
	}, `${failure.message}, with some files changed`);
}
/** What `git status` lists, only to compare it. */
var readChanges = (repo) => readGit(repo, [
	"status",
	"--porcelain",
	"-z",
	"--untracked-files=all",
	"--no-renames",
	"--ignore-submodules=all"
]);
var SUBMODULE = "160000";
var NOTHING = "000000";
/**
* Rejects when `commit` has a file or a link in the place of a submodule or of a folder around one. Git would delete
* the folder of the submodule then, with all that is in it.
*/
async function keepSubmodules(repo, commit, deadline) {
	const output = await runRemoteGit(repo, [
		"diff-index",
		...[
			"--cached",
			"--raw",
			"-z",
			"--no-renames",
			"--ignore-submodules=none"
		],
		commit,
		"--"
	], { timeoutMs: timeToChange(deadline) });
	const submodules = [];
	const arriving = /* @__PURE__ */ new Set();
	for (const [, theirs, ours, path] of output.matchAll(/:(\d+) (\d+) [^\0]*\0([^\0]*)\0/g)) {
		if (ours === SUBMODULE && theirs !== SUBMODULE) submodules.push(path);
		if (theirs !== NOTHING && theirs !== SUBMODULE) arriving.add(path);
	}
	const isReplaced = (path) => path.split("/").some((_, index, parts) => arriving.has(parts.slice(0, index + 1).join("/")));
	const replaced = submodules.filter(isReplaced);
	if (replaced.length === 0) return;
	const missing = new Set((await readGit(repo, [
		"ls-files",
		"--deleted",
		"-z"
	])).split("\0"));
	const kept = replaced.filter((path) => !missing.has(path));
	if (kept.length === 0) return;
	throw new AppFailure({
		code: "dirty_conflict",
		message: "Git would delete submodule folders with all that is in them.",
		...firstOf(kept),
		areSubmodules: true
	}, "a submodule is in the way");
}
/** The files with changes that Git would have to overwrite. It checks that before it changes a file. */
function filesInTheWay(stderr) {
	const files = /* @__PURE__ */ new Set();
	let isList = false;
	let isCut = false;
	let last = "";
	for (const line of stderr.split("\n")) {
		if (line.startsWith("	")) {
			if (isList) files.add(last = line.slice(1));
			continue;
		}
		if (last && /^(error: |Aborting$)/.test(line)) {
			files.delete(last);
			isCut = true;
		}
		last = "";
		isList = /^error: .*(files would be (overwritten|removed) by|would lose untracked files)/.test(line);
	}
	return isCut ? {
		...firstOf([...files]),
		filesTruncated: true
	} : firstOf([...files]);
}
var firstOf = (files) => ({
	files: files.slice(0, 500),
	...files.length > 500 && { filesTruncated: true }
});
// src/worker/git/switch.ts
/**
* Takes HEAD and the files to `target`. Changes that are not committed come along; when one is in the way, nothing
* happens.
*/
async function switchTo(repo, target, limits) {
	const { deadline, signal } = limits;
	return changeFiles(repo, limits, async () => {
		switch (target.kind) {
			case "branch": {
				await requireValidName(repo, "branch", target.name, signal);
				const found = await findRef(repo, fullName("branch", target.name), signal);
				if (found?.objectId !== target.objectId) return { kind: "moved" };
				return switchToBranch(repo, target.name, found, limits);
			}
			case "remoteBranch": {
				const { remote, branch, commit } = target;
				await requireValidName(repo, "branch", `${remote}/${branch}`, signal);
				if ((await findRef(repo, remoteRef(target), signal))?.objectId !== commit) return { kind: "moved" };
				const local = await findRef(repo, fullName("branch", branch), signal);
				if (local) {
					const switched = await switchToBranch(repo, branch, local, limits);
					return switched.kind === "switched" && local.objectId !== commit ? {
						...switched,
						differs: true
					} : switched;
				}
				await requireNewName(repo, "branch", branch, { signal });
				return {
					kind: "switched",
					...both(await go(repo, {
						kind: "new",
						name: branch,
						commit
					}, limits), await follow(repo, target, deadline))
				};
			}
			case "tag": {
				await requireValidName(repo, "tag", target.name, signal);
				if ((await findRef(repo, fullName("tag", target.name), signal))?.objectId !== target.objectId) return { kind: "moved" };
				const commit = await readObjectId(repo, `${target.objectId}^{commit}`, signal);
				return {
					kind: "switched",
					...await go(repo, {
						kind: "detached",
						name: target.name,
						commit
					}, limits)
				};
			}
			case "commit": {
				const { commit } = target;
				return {
					kind: "switched",
					...await go(repo, {
						kind: "detached",
						name: commit,
						commit
					}, limits)
				};
			}
			case "newBranch": {
				const { name, commit } = target;
				await requireNewName(repo, "branch", name, { signal });
				return {
					kind: "switched",
					...await go(repo, {
						kind: "new",
						name,
						commit
					}, limits)
				};
			}
			default: return target;
		}
	});
}
var remoteRef = ({ remote, branch }) => `refs/remotes/${remote}/${branch}`;
async function switchToBranch(repo, branch, { objectId: commit, symref }, limits) {
	const name = symref.startsWith("refs/heads/") ? symref.slice(11) : branch;
	if (name === "-" || name === "@") throw new AppFailure({
		code: "invalid_name",
		message: `Git cannot switch to a branch with the name ${name}. Rename it first.`
	}, "a name with another meaning");
	if ((await readPlace(repo, limits.signal)).branch === name) return { kind: "switched" };
	const path = await findCheckout(repo, name, limits.signal);
	if (path !== null && path !== repo.cwd) return {
		kind: "elsewhere",
		path
	};
	return {
		kind: "switched",
		...await go(repo, {
			kind: "branch",
			name,
			commit
		}, limits)
	};
}
async function go(repo, goal, { deadline, signal }) {
	const isDone = ({ branch, commit }) => branch === (goal.kind === "detached" ? null : goal.name) && (goal.kind === "branch" || commit === goal.commit);
	const place = await readPlace(repo, signal);
	if (isDone(place)) return {};
	const argv = [
		"switch",
		...[
			"--quiet",
			"--no-guess",
			"--no-recurse-submodules",
			"--no-progress",
			"--no-overwrite-ignore"
		],
		...goal.kind === "new" ? [
			"--no-track",
			"--create",
			goal.name
		] : [],
		...goal.kind === "detached" ? ["--detach"] : [],
		...goal.kind === "branch" ? ["--", goal.name] : [goal.commit]
	];
	const refs = [...place.commit === null ? [] : ["option no-deref", `verify HEAD ${place.commit}`], ...goal.kind === "new" ? [`create ${fullName("branch", goal.name)} ${goal.commit}`] : []];
	return runOnFiles(repo, {
		argv,
		commit: goal.commit,
		refs,
		isDone
	}, deadline);
}
/**
* Makes the new local branch follow the remote one. Not a part of the switch: Git would refuse some links only after it
* has changed the files.
*/
async function follow(repo, target, deadline) {
	const { remote, branch } = target;
	try {
		await writeGit(repo, [
			"branch",
			`--set-upstream-to=${remoteRef(target)}`,
			"--",
			branch
		], { deadline });
		return {};
	} catch (cause) {
		if (!(cause instanceof AppFailure)) throw cause;
		const message = cause.error.unsettled ? `It is not known whether ${branch} follows ${remote}/${branch}.` : `Git could not make ${remote}/${branch} the upstream of ${branch}.`;
		return { warning: {
			...cause.error,
			message
		} };
	}
}
// src/worker/git/tag.ts
/** Makes an annotated tag with the message, or a lightweight one when that is blank. Returns its object id. */
async function createTag(repo, { name, commit, message }, { deadline, signal }) {
	return changeRepo(repo, {
		deadline,
		signal
	}, async () => {
		await requireNewName(repo, "tag", name, { signal });
		const [kind, stdin] = message.trim() === "" ? [["--no-sign"], void 0] : [[
			"--cleanup=whitespace",
			"-F",
			"-"
		], message];
		await orNameTaken(writeGit(repo, [
			"tag",
			...kind,
			"--",
			name,
			commit
		], {
			deadline,
			stdin
		}));
		try {
			return await readObjectId(repo, fullName("tag", name));
		} catch (cause) {
			if (!(cause instanceof AppFailure)) throw cause;
			throw new AppFailure({
				...cause.error,
				unsettled: true
			}, cause.message);
		}
	});
}
// src/worker/git/update.ts
/** What a request still needs when its fetch was stopped, so that it can answer with what is known. */
var ANSWER_MS = 3e3;
/**
* Fetches the upstream of a branch and takes the branch there, if it has no commits of its own. Only for the current
* branch does that change files.
*/
async function updateBranch(repo, { name, objectId, upstream }, limits) {
	const { deadline, signal } = limits;
	return changeFiles(repo, limits, async () => {
		await requireValidName(repo, "branch", name, signal);
		const ref = fullName("branch", name);
		const found = await readTracking(repo, ref, signal);
		if (!(found?.commit === objectId && found.remote === upstream.remote && upstreamBranch(found.remoteRef) === upstream.branch)) return { kind: "moved" };
		const { remote, remoteRef, trackingRef, symref } = found;
		if (symref) throw new AppFailure({
			code: "git_failed",
			message: `${name} only stands for ${symref.replace(/^refs\/heads\//, "")}. Update that branch instead.`
		}, "the branch is a symbolic ref");
		if (remote !== ".") await requireRemote(repo, remote, signal);
		const isCurrent = (await readPlace(repo, signal)).branch === name;
		const path = await findCheckout(repo, name, signal);
		if (path !== null && path !== repo.cwd) return {
			kind: "elsewhere",
			path
		};
		if (path !== null && !isCurrent) throw new AppFailure({
			code: "ref_checked_out",
			message: `A rebase or a bisect of ${name} is not finished in this worktree. End it in a terminal first.`
		}, "this worktree has an operation on the branch");
		const isRecorded = remote !== "." && trackingRef.startsWith("refs/remotes/");
		const readUpstream = () => readObjectId(repo, isRecorded || remote === "." ? trackingRef : "FETCH_HEAD");
		const refspecs = [remoteRef, ...isRecorded ? [`+${remoteRef}:${trackingRef}`] : []];
		const argv = [...[
			"fetch",
			"--show-forced-updates",
			"--no-recurse-submodules",
			"--no-prune",
			"--no-prune-tags",
			"--no-tags"
		], ...[
			"--refmap=",
			"--",
			remote,
			...refspecs
		]];
		try {
			await runRemoteGit(repo, argv, { timeoutMs: timeToChange(deadline - ANSWER_MS) });
		} catch (cause) {
			if (!(cause instanceof AppFailure)) throw cause;
			if (!/couldn't find remote ref/.test(cause.error.detail ?? "")) throw cause;
			const message = `${remote} does not have ${upstream.branch} anymore.`;
			throw new AppFailure({
				...cause.error,
				message
			}, cause.message);
		}
		const [commit, place, now] = await Promise.all([
			readUpstream(),
			readPlace(repo),
			findRef(repo, ref)
		]);
		if (now?.objectId !== objectId || place.branch === name !== isCurrent) return { kind: "moved" };
		const [ahead, behind] = await countBoth(repo, objectId, commit);
		if (behind === 0) return { kind: "upToDate" };
		if (!isCurrent) {
			if (ahead > 0) return {
				kind: "diverged",
				ahead,
				behind
			};
			if (await findCheckout(repo, name) !== null) return { kind: "moved" };
			await writeGit(repo, [
				"update-ref",
				"-m",
				"fetch: fast-forward",
				ref,
				commit,
				objectId
			], { deadline });
			return { kind: "updated" };
		}
		try {
			return {
				kind: "updated",
				...await runOnFiles(repo, {
					argv: [
						...["-c", "advice.diverging=false"],
						`--config-env=branch.${name}.mergeOptions=NO_OPTIONS`,
						...[
							"merge",
							"--quiet",
							"--ff-only",
							"--strategy=ort"
						],
						...[
							"--no-autostash",
							"--no-squash",
							"--no-stat",
							"--no-progress",
							"--no-overwrite-ignore",
							commit
						]
					],
					env: { NO_OPTIONS: "" },
					commit,
					refs: [`update HEAD ${commit} ${objectId}`],
					isDone: (place) => place.branch === name && place.commit === commit
				}, deadline)
			};
		} catch (cause) {
			const detail = cause instanceof AppFailure ? cause.error.detail : void 0;
			if (!detail || !/Not possible to fast-forward|refusing to merge unrelated histories/.test(detail)) throw cause;
			return {
				kind: "diverged",
				ahead,
				behind,
				detail
			};
		}
	});
}
/** Where a local branch is, and what it follows; null when there is no such branch, or when it follows nothing. */
async function readTracking(repo, ref, signal) {
	const [line = ""] = (await readGit(repo, [
		"for-each-ref",
		`--format=${[
			"%(refname)",
			"%(objectname)",
			"%(upstream)",
			"%(upstream:remotename)",
			"%(upstream:remoteref)",
			"%(symref)"
		].join("%00")}`,
		ref
	], { signal })).split("\n");
	const [found, commit, trackingRef, remote, remoteRef, symref] = line.split("\0");
	return found === ref && trackingRef ? {
		commit,
		trackingRef,
		remote,
		remoteRef,
		symref
	} : null;
}
/** The commits that only the branch has, and those that only its upstream has. */
async function countBoth(repo, commit, upstream) {
	const [ahead, behind] = (await readGit(repo, [
		"rev-list",
		"--left-right",
		"--count",
		`${commit}...${upstream}`,
		"--"
	])).trim().split("	").map(Number);
	return [ahead, behind];
}
// src/worker/exec/process.ts
/** How long to wait for the last errors of a program that has ended while something else keeps stderr open. */
var STDERR_GRACE_MS = 100;
/** Runs a program of this machine without a shell. Rejects only with the host error `cancelled`, when `signal` aborts. */
function runProcess(command, args, options) {
	const { name, env, timeoutMs, signal, stdin } = options;
	return new Promise((resolve, reject) => {
		const cancelled = () => hostError("cancelled", `${name} was cancelled`);
		if (signal?.aborted) return reject(cancelled());
		const child = spawn(command, args, {
			env,
			detached: true
		});
		const stdout = [];
		const stderr = [];
		let exit = null;
		let grace;
		const settle = (finish) => {
			clearTimeout(timer);
			clearTimeout(grace);
			signal?.removeEventListener("abort", abort);
			child.stdout.destroy();
			child.stderr.destroy();
			finish();
		};
		const stop = () => {
			if (child.pid === void 0 || child.exitCode !== null) return;
			try {
				process.kill(-child.pid);
			} catch (cause) {
				if (!(cause instanceof Error && "code" in cause && cause.code === "ESRCH")) throw cause;
			}
		};
		const abort = () => {
			stop();
			settle(() => reject(cancelled()));
		};
		const onTimeout = () => {
			stop();
			settle(() => resolve({
				kind: "timed out",
				stdout: Buffer.concat(stdout)
			}));
		};
		const timer = timeoutMs === 1e400 ? void 0 : setTimeout(onTimeout, timeoutMs);
		signal?.addEventListener("abort", abort);
		const conclude = () => {
			if (!exit || !child.stdout.readableEnded) return;
			const { exitCode, killedBy } = exit;
			const finish = () => settle(() => resolve({
				kind: "exited",
				exitCode: exitCode ?? 128 + (killedBy ? constants.signals[killedBy] : 0),
				stdout: Buffer.concat(stdout),
				stderr: Buffer.concat(stderr).toString() || (killedBy ? `${command} was stopped by ${killedBy}` : "")
			}));
			if (child.stderr.readableEnded) finish();
			else grace ??= setTimeout(finish, STDERR_GRACE_MS);
		};
		child.stdout.on("data", (chunk) => stdout.push(chunk));
		child.stderr.on("data", (chunk) => stderr.push(chunk));
		child.stdout.on("end", conclude);
		child.stderr.on("end", conclude);
		child.on("exit", (exitCode, killedBy) => {
			exit = {
				exitCode,
				killedBy
			};
			conclude();
		});
		child.on("error", (cause) => settle(() => resolve({
			kind: "not started",
			cause
		})));
		child.stdin.on("error", () => void 0);
		child.stdin.end(stdin);
	});
}
// src/worker/exec/local.ts
/** Set when Orca was started from a Git hook or alias. They would point every command at that other repository. */
var REPOSITORY_VARIABLES = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE",
	"GIT_PREFIX"
];
/** Runs the `git` of this machine. */
var localRunner = { async run(argv, { cwd, env, ...options }) {
	const inherited = { ...process.env };
	for (const name of REPOSITORY_VARIABLES) delete inherited[name];
	const name = `git ${commandName(argv)}`;
	const outcome = await runProcess("git", [
		"-C",
		cwd,
		...argv
	], {
		...options,
		name,
		env: {
			...inherited,
			...env
		}
	});
	switch (outcome.kind) {
		case "exited": return {
			...outcome,
			stdout: outcome.stdout.toString()
		};
		case "timed out": throw timeoutFailure(argv, options.timeoutMs);
		case "not started":
			if (outcome.cause.code === "ENOENT") throw new AppFailure({
				code: "git_missing",
				message: "Git is not installed."
			}, "git was not found");
			throw new AppFailure({
				code: "git_failed",
				message: "Git could not be started.",
				detail: outcome.cause.message
			}, `${name} did not start`);
		default: return outcome;
	}
} };
// src/worker/exec/ssh.ts
/** Printed before Git starts. What comes earlier is noise from the startup files of the login shell. */
var MARKER = "--minimal-git-output--";
/** Longer than `ConnectTimeout`, which does not count the sign-in and the start of the login shell. */
var OPEN_TIMEOUT_MS = 25e3;
/** The connections that are being opened, by host. */
var opening = /* @__PURE__ */ new Map();
/** Runs the `git` of an SSH host. `host` is what `ssh` takes: a name from the SSH config, or `user@address`. */
function sshRunner(host) {
	return { async run(argv, { cwd, env, timeoutMs, signal, stdin }) {
		const deadline = performance.now() + timeoutMs;
		const variables = Object.entries(env).map(([name, value]) => `${name}=${value}`);
		const command = `printf %s ${quote(MARKER)}; ${[
			"env",
			...variables,
			"git",
			"-C",
			cwd,
			...argv
		].map(quote).join(" ")}`;
		const name = `git ${commandName(argv)} on ${host}`;
		await connect(host, signal);
		const timeLeft = Math.max(1, deadline - performance.now());
		const outcome = await ssh([], host, [command], {
			name,
			timeoutMs: timeLeft,
			signal,
			stdin
		});
		switch (outcome.kind) {
			case "exited": {
				const { exitCode, stdout, stderr } = outcome;
				const start = stdout.indexOf(MARKER);
				const isOfGit = start !== -1 && commandName(argv) === "config" && /(^|\n)error: could not (lock|write) config file (.*\/)?config(: .*)?\n*$/.test(stderr);
				if (exitCode === 255 && !isOfGit || start === -1 && exitCode > 128) throw lostConnection(host, outcome, name);
				if (start === -1) throw unreachable(host, "The server did not run the command.", `${name} exited with ${exitCode}`, `${stdout.toString()}\n${stderr}`);
				if (exitCode === 127) throw new AppFailure({
					code: "git_missing",
					message: "Git is not installed.",
					detail: toDetail(stderr)
				}, `git was not found on ${host}`);
				return {
					exitCode,
					stdout: stdout.subarray(start + 22).toString(),
					stderr
				};
			}
			case "timed out":
				await leaveConnection(host);
				if (outcome.stdout.includes(MARKER)) throw timeoutFailure(argv, timeoutMs);
				throw lostConnection(host, outcome, name);
			case "not started": throw connectionFailure(host, outcome, name);
			default: return outcome;
		}
	} };
}
/**
* Makes sure that there is one connection to the host for all commands to use. Commands that start at the same time
* without one would each sign in. It also keeps the connection out of the process group of a command, so stopping that
* command never cuts the others off.
*/
async function connect(host, signal) {
	const name = `connecting to ${host}`;
	const check = await ssh(["-O", "check"], host, [], {
		name,
		timeoutMs: 2e3,
		signal
	});
	if (check.kind === "exited" && check.exitCode === 0) return;
	let connection = opening.get(host);
	if (!connection) {
		connection = open(host, name).finally(() => opening.delete(host));
		opening.set(host, connection);
	}
	const waiting = new AbortController();
	const cancelled = signal && once(signal, "abort", { signal: waiting.signal });
	try {
		await Promise.race([connection, ...cancelled ? [cancelled] : []]);
	} finally {
		waiting.abort();
		cancelled?.catch(() => void 0);
	}
	if (signal?.aborted) throw hostError("cancelled", `${name} was cancelled`);
}
async function open(host, name) {
	const outcome = await ssh(["-o", "ControlMaster=auto"], host, ["true"], {
		name,
		timeoutMs: OPEN_TIMEOUT_MS
	});
	if (outcome.kind !== "exited" || outcome.exitCode === 255) throw connectionFailure(host, outcome, name);
}
/** The command was sent, and even without any output nobody knows how far it got. */
function lostConnection(host, outcome, name) {
	const { error, message } = connectionFailure(host, outcome, name);
	return new AppFailure(error, message, true);
}
function connectionFailure(host, outcome, name) {
	switch (outcome.kind) {
		case "exited": {
			const { exitCode, stdout, stderr } = outcome;
			const hasStarted = stdout.includes(MARKER);
			const output = hasStarted ? toGitDetail(stderr) : stderr;
			return unreachable(host, explain(stderr, hasStarted), `${name} exited with ${exitCode}`, output);
		}
		case "timed out": return unreachable(host, "The server did not answer in time.", `${name} timed out`);
		case "not started": return unreachable(host, "The ssh program could not be started.", name, outcome.cause.message);
		default: return outcome;
	}
}
/**
* Makes a word of the remote command that every login shell passes on unchanged. Between single quotes a backslash means
* itself for sh, bash and zsh but not for fish, so it goes outside of them, as the single quote does.
*/
function quote(word) {
	return `'${word.replace(/['\\]/g, (character) => `'\\${character}'`)}'`;
}
/** Of an option that is given twice, ssh takes the first, so `flags` win. */
async function ssh(flags, host, command, options) {
	if (host === "" || host.startsWith("-")) throw new AppFailure({
		code: "host_unsupported",
		message: "The name of this SSH host cannot be used with ssh."
	}, "the name of the SSH host is empty or starts with a dash");
	const settings = {
		BatchMode: "yes",
		ConnectTimeout: "15",
		ServerAliveInterval: "15",
		ServerAliveCountMax: "4",
		ControlMaster: "no",
		ControlPersist: "300",
		ClearAllForwardings: "yes",
		RemoteCommand: "none",
		RequestTTY: "no",
		ControlPath: `${privateFolder(`/tmp/minimal-git-${userInfo().uid}`)}/%C`
	};
	const args = Object.entries(settings).flatMap(([name, value]) => ["-o", `${name}=${value}`]);
	const env = {
		...process.env,
		SSH_ASKPASS_REQUIRE: "never"
	};
	return runProcess("ssh", [
		...flags,
		...args,
		"--",
		host,
		...command
	], {
		...options,
		env
	});
}
/**
* Makes the folder for the sockets of the connections. Whoever can open one of those has our access to the host. The
* folder is not in `os.tmpdir()`, because that path is so long on macOS that a socket in it goes over the limit of 104
* bytes: `%C` has 40 characters, and ssh adds 17 while it makes the socket.
*/
function privateFolder(path) {
	try {
		mkdirSync(path, { mode: 448 });
	} catch (cause) {
		if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
	}
	const found = lstatSync(path);
	if (!found.isDirectory() || found.uid !== userInfo().uid || (found.mode & 63) !== 0) throw new AppFailure({
		code: "git_failed",
		message: `${path} must be a folder that only you can open. Remove it, then try again.`
	}, `${path} is not a private folder`);
	return path;
}
/** Makes the next command open a new connection. Commands that still run in this one go on. */
async function leaveConnection(host) {
	await ssh(["-O", "stop"], host, [], {
		name: `leaving the connection to ${host}`,
		timeoutMs: 2e3
	});
}
function unreachable(host, message, context, output = "") {
	const command = `ssh -o BatchMode=yes ${/^[\w.@:-]+$/.test(host) ? host : quote(host)} true`;
	return new AppFailure({
		code: "host_unreachable",
		message,
		detail: toDetail(output) || void 0,
		command
	}, `${context}: no connection to ${host}`);
}
/** The words of OpenSSH, which it does not translate. */
var CAUSES = [
	{
		pattern: /Permission denied \([^)]*(password|keyboard-interactive)/,
		message: "SSH asked for a password, and MinimalGit only signs in with keys."
	},
	{
		pattern: /Permission denied|Too many authentication failures/,
		message: "The server did not accept an SSH key of this machine."
	},
	{
		pattern: /REMOTE HOST IDENTIFICATION HAS CHANGED/,
		message: "The host key of the server is not the one that SSH knows."
	},
	{
		pattern: /Host key verification failed/,
		message: "SSH does not know the host key of the server yet."
	},
	{
		pattern: /Could not resolve hostname/,
		message: "SSH cannot find a server with this name."
	},
	{
		pattern: /Connection refused/,
		message: "The server refused the connection."
	},
	{
		pattern: /timed out/,
		message: "The server did not answer in time."
	},
	{
		pattern: /No route to host|Network is unreachable/,
		message: "There is no network connection to the server."
	}
];
function explain(stderr, hasStarted) {
	if (hasStarted) return "The SSH connection was lost.";
	return CAUSES.find(({ pattern }) => pattern.test(stderr))?.message ?? "The SSH connection failed.";
}
// src/worker/orcaCli.ts
var TIMEOUT_MS = 15e3;
/** The name of an SSH host of Orca, which is also what `ssh` takes. */
async function readHostName(targetId, signal) {
	const row = (await readRows(["host", "list"], "hosts", signal)).find((candidate) => [targetId, `ssh:${targetId}`].includes(textOf(candidate, "id") ?? ""));
	if (row === void 0) throw unsupported("Orca does not list the SSH host of this workspace anymore.", `no SSH host ${targetId}`);
	const name = textOf(row, "name");
	if (!name) throw unsupported("Orca does not say the name of this SSH host.", `SSH host ${targetId} has no name`);
	return name;
}
/** Takes only these fields: the rest of the output is pairing data. */
async function listEnvironments(signal) {
	return (await readRows(["environment", "list"], "environments", signal)).map((row) => {
		const id = textOf(row, "id");
		if (!id) throw unsupported("Orca lists a paired server without an id.", "an environment has no id");
		return {
			id,
			name: textOf(row, "name") || id,
			sshTargetId: textOf(field(row, "orcadDeployment"), "sshTargetId") || null
		};
	});
}
/** The folder of a workspace on a paired server, or null when the server does not have that workspace. */
async function findRemotePath({ id }, workspaceId, signal) {
	const row = (await listRemoteRows(id, signal)).find((candidate) => textOf(candidate, "id") === workspaceId);
	if (row === void 0) return null;
	const path = textOf(row, "path");
	if (!path) throw unsupported("Orca does not say in which folder this workspace is.", "a worktree has no path");
	return path;
}
/** The id of the workspace on a paired server whose folder is the one that `isFolder` knows, or null. */
async function findRemoteWorkspace({ id }, isFolder, signal) {
	return textOf((await listRemoteRows(id, signal)).find((candidate) => isFolder(textOf(candidate, "path") ?? "")), "id") ?? null;
}
var listRemoteRows = (environmentId, signal) => readRows([
	"worktree",
	"list",
	"--environment",
	environmentId
], "worktrees", signal);
/**
* Runs `orca … --json` and returns the list called `key`, which can be in a `result`. What the command prints never goes
* into an error, because it can be pairing data.
*/
async function readRows(argv, key, signal, folders = searchFolders()) {
	const orca = findProgram("orca", folders);
	if (!orca) throw unsupported("The orca command, which knows the other hosts, was not found.", "orca is in no known folder");
	const name = `orca ${argv.slice(0, 2).join(" ")}`;
	const outcome = await runProcess(orca, [...argv, "--json"], {
		name,
		env: process.env,
		timeoutMs: TIMEOUT_MS,
		signal
	});
	if (outcome.kind !== "exited" || outcome.exitCode !== 0) {
		const reason = outcome.kind === "exited" ? `exited with ${outcome.exitCode}` : outcome.kind;
		throw unsupported(`The command "${name}" failed.`, `${name}: ${reason}`);
	}
	const output = parseJson(outcome.stdout.toString());
	const result = field(output, "result") ?? output;
	const rows = Array.isArray(result) ? result : field(result, key);
	if (!Array.isArray(rows)) throw unsupported(`MinimalGit does not understand the answer of "${name}".`, `${name} printed no ${key}`);
	return rows;
}
/** Orca can have been started without the PATH of a terminal, so this also looks where Orca puts its command. */
function searchFolders() {
	return [
		...(process.env.PATH ?? "").split(delimiter),
		"/usr/local/bin",
		join$1(homedir(), ".local/bin"),
		"/Applications/Orca.app/Contents/Resources/bin",
		join$1(homedir(), "Applications/Orca.app/Contents/Resources/bin")
	];
}
function findProgram(name, folders) {
	return folders.filter(isAbsolute$1).map((folder) => join$1(folder, name)).find((path) => {
		try {
			accessSync(path, constants$1.X_OK);
			return statSync(path).isFile();
		} catch {
			return false;
		}
	});
}
/** Returns undefined for what is not JSON. The error of `JSON.parse` would quote the text. */
function parseJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return;
	}
}
function textOf(value, name) {
	const text = field(value, name);
	return typeof text === "string" ? text : void 0;
}
function unsupported(message, context) {
	return new AppFailure({
		code: "host_unsupported",
		message
	}, context);
}
// src/worker/workspaces.ts
var THIS_MACHINE = {
	runner: localRunner,
	key: "local",
	host: null
};
function createWorkspaces(orca) {
	/**
	* Workspaces on other hosts, where looking them up takes `orca` commands and a round trip. Those of this machine are
	* looked up every time: the folder can change at any time.
	*/
	const remembered = /* @__PURE__ */ new Map();
	async function locate(id, signal) {
		const { workspaces, truncated } = await orca.host.call("workspace.list");
		const workspace = workspaces.find((candidate) => candidate.id === id);
		if (!workspace) return locateOnServers(id, `workspace ${id} is not among the ${workspaces.length} of workspace.list${truncated ? " (truncated)" : ""}`, signal);
		const { path, hostId } = workspace;
		if (hostId === null || hostId === "local") return {
			path,
			machine: THIS_MACHINE
		};
		if (hostId.startsWith("ssh:")) return {
			path,
			machine: await sshMachine(hostId.slice(4), signal)
		};
		const environment = (await listEnvironments(signal)).find((each) => hostId === `runtime:${each.id}`);
		if (environment) return {
			path,
			machine: await serverMachine(environment, signal)
		};
		throw new AppFailure({
			code: "host_unsupported",
			message: "MinimalGit does not know the host of this workspace."
		}, `workspace ${id} is on ${hostId}`);
	}
	async function load(id, checksGit, signal) {
		const { path, machine } = await locate(id, signal);
		const { runner, key, host } = machine;
		const workspace = await withHost(host, async () => {
			if (checksGit) await requireGit(runner, signal);
			return {
				repo: await openRepo(runner, key, path, signal),
				host,
				machine: key
			};
		});
		if (host !== null) remembered.set(id, workspace);
		else remembered.delete(id);
		return workspace;
	}
	/**
	* The folders that a worktree of the repository can be listed with, or null when there is no such worktree at `path`.
	* `top` is its folder as Git names it.
	*/
	async function findWorktree({ repo, machine }, path, signal) {
		const target = await openRepo(repo.runner, machine, path, signal).catch((cause) => {
			if (cause instanceof AppFailure && cause.error.code === "not_a_repo") return null;
			throw cause;
		});
		if (target?.key !== repo.key) return null;
		if ((await readGit({
			runner: repo.runner,
			cwd: path
		}, ["rev-parse", "--show-prefix"], { signal })).trim() !== "") return null;
		const folders = [path, target.cwd].map(plainPath);
		return {
			top: target.cwd,
			isFolder: (each) => folders.includes(plainPath(each))
		};
	}
	async function openWorktree(from, path, signal) {
		const worktree = await findWorktree(from, path, signal);
		if (!worktree) return { kind: "gone" };
		const { id: workspaceId, truncated } = await findWorkspaceAt(from.machine, worktree.isFolder, { signal });
		if (workspaceId === null) return {
			kind: "notListed",
			...truncated && { truncated }
		};
		try {
			await orca.host.call("workspace.open", { workspaceId });
		} catch (cause) {
			throw new AppFailure({
				code: "git_failed",
				message: "Orca could not open this workspace.",
				detail: reasonOf(cause)
			}, `workspace.open failed for ${workspaceId}`);
		}
		return { kind: "opened" };
	}
	async function openConfig(from, id, signal) {
		const { commonDir } = from.repo;
		const path = join(commonDir, "config");
		if (basename(commonDir) !== ".git") return {
			kind: "outside",
			path
		};
		try {
			const main = await findWorktree(from, dirname$1(commonDir), signal);
			if (!main || join(main.top, ".git") !== commonDir) return {
				kind: "outside",
				path
			};
			const { id: workspaceId, truncated } = await findWorkspaceAt(from.machine, main.isFolder, {
				preferred: id,
				signal
			});
			if (workspaceId === null) return {
				kind: truncated ? "listTruncated" : "notListed",
				path
			};
			if (workspaceId !== id) await orca.host.call("workspace.open", { workspaceId });
			await orca.host.call("editor.open", {
				workspaceId,
				path: ".git/config"
			});
		} catch (cause) {
			if (signal?.aborted) throw cause;
			orca.log(`config.open: ${reasonOf(cause)}`);
			remembered.delete(id);
			const { message, detail } = cause instanceof AppFailure ? cause.error : { detail: reasonOf(cause) };
			return {
				kind: "refused",
				path,
				detail: [message, detail].filter(Boolean).join("\n")
			};
		}
		return { kind: "opened" };
	}
	/**
	* The id of the workspace in a folder of a machine, or null. If there are several, `preferred` comes first.
	* `truncated`: Orca did not list all of its workspaces.
	*/
	async function findWorkspaceAt(machine, isFolder, { preferred, signal }) {
		const { workspaces, truncated } = await orca.host.call("workspace.list");
		const candidates = workspaces.filter(({ path }) => isFolder(path));
		const onMachine = candidates.filter(({ hostId }) => (hostId ?? THIS_MACHINE.key) === machine);
		const listed = onMachine.find(({ id }) => id === preferred) ?? onMachine[0];
		if (listed) return {
			id: listed.id,
			truncated
		};
		if (machine !== THIS_MACHINE.key) {
			const servers = (await listEnvironments(signal)).filter(({ sshTargetId }) => `ssh:${sshTargetId}` === machine);
			const onServer = candidates.find(({ hostId }) => servers.some(({ id }) => hostId === `runtime:${id}`));
			if (onServer) return {
				id: onServer.id,
				truncated
			};
			for (const server of servers) {
				const id = await findRemoteWorkspace(server, isFolder, signal);
				if (id !== null) return {
					id,
					truncated
				};
			}
		}
		return {
			id: null,
			truncated
		};
	}
	return {
		openWorktree,
		openConfig,
		open: (id, signal) => load(id, true, signal),
		find: async (id, signal) => remembered.get(id) ?? load(id, false, signal),
		forget: (id) => void remembered.delete(id)
	};
}
/** Why a call to Orca failed. */
var reasonOf = (cause) => toDetail(cause instanceof Error ? cause.message : String(cause));
var plainPath = (path) => normalize(path).replace(/(?<=.)\/$/, "");
/** `workspace.list` leaves out the workspaces of paired Orca servers. */
async function locateOnServers(id, context, signal) {
	const environments = await listEnvironments(signal);
	const search = new AbortController();
	const stop = signal ? AbortSignal.any([signal, search.signal]) : search.signal;
	const failures = [];
	const found = await Promise.any(environments.map(async (environment) => {
		const path = await findRemotePath(environment, id, stop).catch((cause) => {
			failures.push({
				name: environment.name,
				reason: String(cause)
			});
			return null;
		});
		if (path === null) throw new Error(`${environment.name} does not have the workspace`);
		return {
			path,
			environment
		};
	})).catch(() => null);
	search.abort();
	if (signal?.aborted) throw hostError("cancelled", "The search for a workspace was cancelled");
	if (found) return {
		path: found.path,
		machine: await serverMachine(found.environment, signal)
	};
	if (failures.length > 0) {
		const [{ name }] = failures;
		const reasons = failures.map((failure) => `${failure.name}: ${failure.reason}`).join("; ");
		throw new AppFailure({
			code: "host_unreachable",
			message: "Orca could not read the workspaces of this paired server.",
			host: name
		}, `${context}, and not every paired server listed its own (${reasons})`);
	}
	throw new AppFailure({
		code: "git_failed",
		message: "Orca does not list this workspace."
	}, context);
}
async function serverMachine({ name, sshTargetId }, signal) {
	if (sshTargetId !== null) return sshMachine(sshTargetId, signal);
	throw new AppFailure({
		code: "host_unsupported",
		message: `MinimalGit reaches a paired Orca server over SSH, and Orca has no SSH host for ${name}.`,
		host: name
	}, `the paired server ${name} has no sshTargetId`);
}
async function sshMachine(targetId, signal) {
	const host = await readHostName(targetId, signal);
	return {
		runner: sshRunner(host),
		key: `ssh:${targetId}`,
		host
	};
}
/** Adds to a failure which host it happened on. */
async function withHost(host, run) {
	try {
		return await run();
	} catch (cause) {
		if (host === null || !(cause instanceof AppFailure)) throw cause;
		throw new AppFailure({
			...cause.error,
			host
		}, cause.message);
	}
}
function describeWorkspace({ repo, host }) {
	const folder = basename(repo.commonDir);
	return {
		name: folder.startsWith(".") ? basename(dirname$1(repo.commonDir)) : folder.replace(/\.git$/, ""),
		key: repo.key,
		host,
		worktreePath: repo.cwd
	};
}
// src/worker/main.ts
/** Git reads `--skip` as a 32-bit number. */
var MAX_SKIP = 2 ** 31 - 1;
/** Registers the request handlers of `src/protocol.ts`. Orca calls it once each time the worker starts. */
function activate(orca) {
	const workspaces = createWorkspaces(orca);
	/** Turns an expected failure of `run` into a `Result`, and logs every failure. */
	async function settle(name, signal, run) {
		try {
			return {
				ok: true,
				value: await run()
			};
		} catch (cause) {
			if (cause instanceof AppFailure) {
				const { code, detail = "" } = cause.error;
				orca.log(`${name}: ${code}: ${cause.message}${detail && `\n${detail}`}`);
				return {
					ok: false,
					error: cause.error
				};
			}
			if (!signal.aborted) orca.log(`${name}: ${maskCredentials(String(cause))}`);
			throw cause;
		}
	}
	/** Logs how a change ended whose request was answered before that. */
	async function logLate(name, signal, change) {
		const result = await settle(`${name}, late`, signal, () => change).catch(() => null);
		if (result?.ok) orca.log(`${name}, late: ${maskCredentials(JSON.stringify(result.value))}`);
	}
	/** Checks the input, finds the workspace, and answers with what `run` makes of them. */
	function answer(name, parse, run, find = workspaces.find) {
		return async (rawInput, { signal }) => {
			const input = parse(rawInput);
			const result = await settle(name, signal, async () => run(await find(input.workspaceId, signal), input, signal));
			if (!result.ok) workspaces.forget(input.workspaceId);
			const warning = result.ok ? field(result.value, "warning") : void 0;
			if (warning !== void 0) orca.log(`${name}, warning: ${maskCredentials(JSON.stringify(warning))}`);
			return result;
		};
	}
	orca.panels.handle("workspace.focused", (_input, { signal }) => settle("workspace.focused", signal, async () => {
		const context = await orca.host.call("workspace.readContext");
		if (!context?.workspaceId) throw new AppFailure({
			code: "git_failed",
			message: "Orca did not say which workspace is focused."
		}, context ? "The workspace has no id" : "No workspace");
		return {
			id: context.workspaceId,
			name: context.displayName
		};
	}));
	orca.panels.handle("repo.open", answer("repo.open", parseWorkspace, describeWorkspace, workspaces.open));
	orca.panels.handle("repo.state", answer("repo.state", parseWorkspace, ({ repo }, _input, signal) => readState(repo, signal)));
	orca.panels.handle("repo.check", answer("repo.check", parseCheck, async ({ repo }, { fingerprint }, signal) => ({ changed: await readFingerprint(repo, signal) !== fingerprint })));
	orca.panels.handle("graph.page", answer("graph.page", (input) => parsePage(input), ({ repo }, input, signal) => readGraphPage(repo, input, signal)));
	orca.panels.handle("graph.search", answer("graph.search", parseSearch, ({ repo }, input, signal) => searchGraph(repo, input, signal)));
	orca.panels.handle("commit.details", answer("commit.details", parseCommit, ({ repo }, { hash }, signal) => readCommit(repo, hash, signal)));
	orca.panels.handle("remote.fetch", answer("remote.fetch", parseRemote, async ({ repo }, { remote, deadline }, signal) => {
		await fetchRemote(repo, remote, deadline, signal);
		const readTags = () => readRemoteTags(repo, remote, deadline, signal);
		return { remoteTags: await settle("remote.fetch, tags", signal, readTags) };
	}));
	orca.panels.handle("remote.tag", answer("remote.tag", parseRemoteTag, async ({ repo }, { remote, name, deadline }, signal) => {
		await requireValidName(repo, "tag", name, signal);
		await requireRemote(repo, remote, signal);
		const [found] = await readRemoteRefs(repo, remote, [fullName("tag", name)], {
			deadline,
			signal
		});
		return { objectId: found?.objectId ?? null };
	}));
	orca.panels.handle("branch.create", answer("branch.create", parseNewRef, async ({ repo }, { deadline, ...branch }, signal) => {
		await createBranch(repo, branch, {
			deadline,
			signal
		});
		return null;
	}));
	orca.panels.handle("branch.rename", answer("branch.rename", parseRename, ({ repo }, { deadline, ...names }, signal) => renameBranch(repo, names, {
		deadline,
		signal
	})));
	orca.panels.handle("branch.update", answer("branch.update", parseUpdate, ({ repo }, { deadline, ...branch }, signal) => updateBranch(repo, branch, {
		deadline,
		signal,
		onLate: (change) => void logLate("branch.update", signal, change)
	})));
	orca.panels.handle("head.switch", answer("head.switch", parseSwitch, ({ repo }, { deadline, target }, signal) => switchTo(repo, target, {
		deadline,
		signal,
		onLate: (change) => void logLate("head.switch", signal, change)
	})));
	orca.panels.handle("worktree.open", answer("worktree.open", parseFolder, (workspace, { path }, signal) => workspaces.openWorktree(workspace, path, signal)));
	orca.panels.handle("branch.lost", answer("branch.lost", parseLost, ({ repo }, input, signal) => readLostCommits(repo, input, signal)));
	orca.panels.handle("tag.create", answer("tag.create", parseNewTag, async ({ repo }, { deadline, ...tag }, signal) => {
		return { objectId: await createTag(repo, tag, {
			deadline,
			signal
		}) };
	}));
	orca.panels.handle("ref.push", answer("ref.push", parseRefPush, ({ repo }, { deadline, ...ref }, signal) => pushRef(repo, ref, {
		deadline,
		signal
	})));
	orca.panels.handle("branch.reviewForcePush", answer("branch.reviewForcePush", parsePush, ({ repo }, { deadline, ...branch }, signal) => reviewForcePush(repo, branch, {
		deadline,
		signal
	})));
	orca.panels.handle("branch.forcePush", answer("branch.forcePush", parseForcePush, ({ repo }, { deadline, ...branch }, signal) => forcePush(repo, branch, {
		deadline,
		signal
	})));
	orca.panels.handle("ref.delete", answer("ref.delete", parseDelete, ({ repo }, { deadline, ...refs }, signal) => deleteRef(repo, refs, {
		deadline,
		signal
	}, (run) => settle("ref.delete, local", signal, run))));
	orca.panels.handle("settings.read", answer("settings.read", parseWorkspace, ({ repo }, _input, signal) => readSettings(repo, signal)));
	orca.panels.handle("settings.write", answer("settings.write", parseSetting, ({ repo }, { deadline, ...setting }, signal) => writeSetting(repo, setting, {
		deadline,
		signal
	})));
	orca.panels.handle("remote.add", answer("remote.add", parseNewRemote, ({ repo }, { deadline, ...remote }, signal) => addRemote(repo, remote, {
		deadline,
		signal
	})));
	orca.panels.handle("remote.edit", answer("remote.edit", parseRemoteEdit, ({ repo }, { deadline, ...edit }, signal) => editRemote(repo, edit, {
		deadline,
		signal
	})));
	orca.panels.handle("remote.remove", answer("remote.remove", parseSeenRemote, ({ repo }, { deadline, seen }, signal) => removeRemote(repo, seen, {
		deadline,
		signal
	})));
	orca.panels.handle("branch.follow", answer("branch.follow", parseFollow, ({ repo }, { deadline, ...branch }, signal) => followBranch(repo, branch, {
		deadline,
		signal
	})));
	orca.panels.handle("config.open", answer("config.open", parseWorkspace, (workspace, { workspaceId }, signal) => workspaces.openConfig(workspace, workspaceId, signal)));
}
function parseWorkspace(input) {
	const workspaceId = field(input, "workspaceId");
	if (typeof workspaceId !== "string" || workspaceId === "") throw invalid("workspaceId");
	return { workspaceId };
}
function parseCheck(input) {
	const fingerprint = field(input, "fingerprint");
	if (typeof fingerprint !== "string") throw invalid("fingerprint");
	return {
		...parseWorkspace(input),
		fingerprint
	};
}
function parsePage(input, maxLimit = MAX_PAGE_COMMITS) {
	const skip = field(input, "skip");
	const limit = field(input, "limit");
	if (!isIntegerBetween(skip, 0, MAX_SKIP)) throw invalid("skip");
	if (!isIntegerBetween(limit, 1, maxLimit)) throw invalid("limit");
	return {
		...parseWorkspace(input),
		skip,
		limit
	};
}
function parseSearch(input) {
	const query = field(input, "query");
	if (typeof query !== "string" || query === "" || query.length > 1e3) throw invalid("query");
	return {
		...parsePage(input, MAX_SEARCH_COMMITS),
		query
	};
}
function parseCommit(input) {
	return {
		...parseWorkspace(input),
		hash: parseHash(input, "hash")
	};
}
function parseHash(input, name) {
	const hash = field(input, name);
	if (!isHash(hash)) throw invalid(name);
	return hash;
}
function parseTimed(input) {
	return {
		...parseWorkspace(input),
		deadline: requestDeadline()
	};
}
function parseRemote(input) {
	return {
		...parseTimed(input),
		remote: parseText(input, "remote")
	};
}
function parseRemoteTag(input) {
	return {
		...parseRemote(input),
		name: parseText(input, "name")
	};
}
function parseNewRef(input) {
	return {
		...parseTimed(input),
		name: parseText(input, "name"),
		commit: parseHash(input, "commit")
	};
}
function parseNewTag(input) {
	const message = field(input, "message");
	if (typeof message !== "string") throw invalid("message");
	return {
		...parseNewRef(input),
		message
	};
}
function parseRename(input) {
	return {
		...parseTimed(input),
		name: parseText(input, "name"),
		newName: parseText(input, "newName")
	};
}
function parseUpdate(input) {
	const upstream = field(input, "upstream");
	return {
		...parseTimed(input),
		...parseRefAt(input),
		upstream: {
			remote: parseText(upstream, "remote"),
			branch: parseText(upstream, "branch")
		}
	};
}
function parseSwitch(input) {
	return {
		...parseTimed(input),
		target: parseSwitchTarget(field(input, "target"))
	};
}
function parseSwitchTarget(value) {
	const kind = field(value, "kind");
	switch (kind) {
		case "branch":
		case "tag": return {
			kind,
			...parseRefAt(value)
		};
		case "remoteBranch": return {
			kind,
			...parseRemoteBranch(value)
		};
		case "commit": return {
			kind,
			commit: parseHash(value, "commit")
		};
		case "newBranch": return {
			kind,
			name: parseText(value, "name"),
			commit: parseHash(value, "commit")
		};
		default: throw invalid("kind");
	}
}
function parseFolder(input) {
	const path = parseText(input, "path");
	if (!isAbsolute(path) || path.includes("\0")) throw invalid("path");
	return {
		...parseWorkspace(input),
		path
	};
}
function parseLost(input) {
	const local = field(input, "local");
	const remoteBranch = field(input, "remoteBranch");
	if (local === null && remoteBranch === null) throw invalid("local and remoteBranch");
	return {
		...parseWorkspace(input),
		local: local === null ? null : parseRefAt(local),
		remoteBranch: remoteBranch === null ? null : parseRemoteBranch(remoteBranch)
	};
}
function parseRemoteBranch(value) {
	return {
		remote: parseText(value, "remote"),
		branch: parseText(value, "branch"),
		commit: parseHash(value, "commit")
	};
}
function parsePush(input) {
	return {
		...parseRemote(input),
		...parseRefAt(input)
	};
}
function parseRefPush(input) {
	return {
		...parsePush(input),
		kind: parseKind(input)
	};
}
function parseForcePush(input) {
	return {
		...parsePush(input),
		lease: parseHash(input, "lease")
	};
}
function parseKind(input) {
	const kind = field(input, "kind");
	if (kind !== "branch" && kind !== "tag") throw invalid("kind");
	return kind;
}
function parseDelete(input) {
	const kind = parseKind(input);
	const local = field(input, "local");
	const remote = field(input, "remote");
	if (local === null && remote === null) throw invalid("local and remote");
	return {
		...parseTimed(input),
		kind,
		local: local === null ? null : parseRefAt(local),
		remote: remote === null ? null : {
			...parseRefAt(remote),
			remote: parseText(remote, "remote")
		}
	};
}
function parseRefAt(value) {
	return {
		name: parseText(value, "name"),
		objectId: parseHash(value, "objectId")
	};
}
function parseSetting(input) {
	const key = SETTING_KEYS.find((each) => each === field(input, "key"));
	if (!key) throw invalid("key");
	const seen = field(input, "seen");
	if (!isListOf(seen, (each) => each === null || typeof each === "string")) throw invalid("seen");
	const value = field(input, "value") === null ? null : parseText(input, "value");
	if (value !== null && (!isAllowed(key, value) || textProblem(value) !== null)) throw invalid("value");
	return {
		...parseTimed(input),
		key,
		seen,
		value
	};
}
function parseNewRemote(input) {
	return {
		...parseTimed(input),
		name: parseText(input, "name"),
		url: parseUrl(input)
	};
}
function parseSeenRemote(input) {
	const seen = field(input, "seen");
	const [urls, pushUrls] = [field(seen, "urls"), field(seen, "pushUrls")];
	const isText = (value) => typeof value === "string";
	if (!isListOf(urls, isText) || !isListOf(pushUrls, isText)) throw invalid("seen");
	return {
		...parseTimed(input),
		seen: {
			name: parseText(seen, "name"),
			urls,
			pushUrls
		}
	};
}
function parseRemoteEdit(input) {
	const url = field(input, "url") === null ? null : parseUrl(input);
	return {
		...parseSeenRemote(input),
		name: parseText(input, "name"),
		url
	};
}
function parseUrl(input) {
	const url = parseText(input, "url");
	if (urlProblem(url) !== null) throw invalid("url");
	return url;
}
function parseFollow(input) {
	return {
		...parseTimed(input),
		name: parseText(input, "name"),
		seen: parseLink(input, "seen"),
		upstream: parseLink(input, "upstream")
	};
}
function parseLink(input, name) {
	const link = field(input, name);
	return link === null ? null : {
		remote: parseText(link, "remote"),
		branch: parseText(link, "branch")
	};
}
function isListOf(value, isItem) {
	return Array.isArray(value) && value.every(isItem);
}
function parseText(input, name) {
	const text = field(input, name);
	if (typeof text !== "string" || text === "") throw invalid(name);
	return text;
}
/** A full SHA-1 or SHA-256 hash. */
function isHash(value) {
	return typeof value === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}
function isIntegerBetween(value, min, max) {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}
function invalid(name) {
	return hostError("invalid_params", `Invalid ${name}`);
}
export { activate as default };
