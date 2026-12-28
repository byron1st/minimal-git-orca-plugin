import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, lstatSync, mkdirSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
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
// src/worker/errors.ts
var MAX_DETAIL_BYTES = 65536;
/** An expected failure on its way to the panel. `message` is for the log: which command failed and how. */
var AppFailure = class extends Error {
	error;
	constructor(error, context) {
		super(context);
		this.error = error;
	}
};
/** An error that Orca passes to the panel with its code: a bug in the caller, or a request nobody waits for. */
function hostError(code, message) {
	return Object.assign(new Error(message), { code });
}
/**
* Hides the user info of every URL in `text`. After a `user:` up to the last `@`, because a
* password can contain a `/` or an `@`. That can hide a part of the path too.
*/
function maskCredentials(text) {
	return text.replace(/:\/\/([^\s/:]*:\S*|[^\s/]*)@/g, "://***@");
}
/** Makes what a program printed safe to show and to log: masked first, so that the cut cannot split a URL. */
function toDetail(output) {
	const bytes = Buffer.from(maskCredentials(output).trim());
	return bytes.length <= MAX_DETAIL_BYTES ? bytes.toString() : new TextDecoder().decode(bytes.subarray(0, MAX_DETAIL_BYTES), { stream: true });
}
/** Git has no machine format for these failures. The texts are those of `LC_ALL=C`. */
var GIT_FAILURES = [
	{
		pattern: /not a git repository|cannot change to|must be run in a work tree/,
		code: "not_a_repo",
		message: "This workspace is not in a Git repository."
	},
	{
		pattern: /\.lock': File exists/,
		code: "repo_locked",
		message: "Another Git process is using this repository."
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
	}
];
/** Turns what a failed Git command printed into an error for the panel. */
function classifyGitFailure(stderr) {
	const known = GIT_FAILURES.find(({ pattern }) => pattern.test(stderr));
	return {
		code: known?.code ?? "git_failed",
		message: known?.message ?? "Git could not complete the request.",
		detail: toDetail(stderr)
	};
}
// src/worker/field.ts
/** Reads a property of a value from outside. Undefined when there is none. */
function field(value, name) {
	return typeof value === "object" && value !== null ? Reflect.get(value, name) : void 0;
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
// src/worker/exec/runner.ts
/** The name of the Git command in `argv`, for error messages: `status` in `-c key=value status`. */
function commandName(argv) {
	return argv[0] === "-c" ? commandName(argv.slice(2)) : argv[0];
}
function timeoutFailure(argv, timeoutMs) {
	return new AppFailure({
		code: "timeout",
		message: `Git did not finish within ${Math.ceil(timeoutMs / 1e3)} seconds.`
	}, `git ${commandName(argv)} timed out after ${timeoutMs} ms`);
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
async function runGit(runner, argv, options, isSuccess = () => false) {
	const start = performance.now();
	const result = await runner.run(argv, options);
	if (result.exitCode === 0 || isSuccess(result)) return result.stdout;
	const elapsed = Math.round(performance.now() - start);
	throw new AppFailure(classifyGitFailure(result.stderr), `git ${commandName(argv)} exited with ${result.exitCode} after ${elapsed} ms`);
}
/** Finds the repository that holds the folder `path`. `hostKey` stands for the machine of `runner`. */
async function openRepo(runner, hostKey, path, signal) {
	if (!isAbsolute(path)) throw new AppFailure({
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
	], { signal }), readChanges(repo, hash, signal)]);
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
async function readChanges(repo, hash, signal) {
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
// src/worker/git/remote.ts
/** Names of the remotes that have a URL. */
async function listRemotes(repo, signal) {
	const names = (await readGit(repo, [
		"config",
		"--list",
		"--name-only",
		"-z"
	], { signal })).split("\0").flatMap((key) => /^remote\.(.+)\.url$/s.exec(key)?.[1] ?? []);
	return [...new Set(names)];
}
var REMOTE_TIMEOUT_MS = 11e4;
/** When one request to a remote has to be over, on the clock of `performance.now()`. */
var remoteDeadline = () => performance.now() + REMOTE_TIMEOUT_MS;
var timeLeft = (deadline) => Math.max(1e3, deadline - performance.now());
async function fetchRemote(repo, remote, deadline, signal) {
	await withWriteLock(repo.key, {
		signal,
		timeoutMs: REMOTE_TIMEOUT_MS
	}, async () => {
		for (const argv of await fetchCommands(repo, remote, signal)) await runRemoteGit(repo, argv, { timeoutMs: timeLeft(deadline) }, isOnlyTagClash);
	});
}
/** Asks a remote for its tags. Git keeps no record of them. */
async function readRemoteTags(repo, remote, deadline, signal) {
	const tags = (await runRemoteGit(repo, [
		"ls-remote",
		"--tags",
		"--refs",
		"--",
		remote
	], {
		timeoutMs: timeLeft(deadline),
		signal
	})).split("\n").filter(Boolean).map((line) => {
		const [objectId, ref] = line.split("	");
		return {
			name: ref.slice(10),
			objectId
		};
	});
	const kept = tags.slice(0, fitting(tags, RESPONSE_BUDGET));
	return {
		tags: kept,
		truncated: kept.length < tags.length
	};
}
async function fetchCommands(repo, remote, signal) {
	if (!(await listRemotes(repo, signal)).includes(remote)) throw new AppFailure({
		code: "git_failed",
		message: "This remote does not exist anymore."
	}, "unknown remote");
	const refspecs = (await readGit(repo, [
		"config",
		"-z",
		"--get-all",
		`remote.${remote}.fetch`
	], { signal }, ({ exitCode }) => exitCode === 1)).split("\0").filter(Boolean);
	const fetch = (prune, tags, ...chosen) => [...[
		"fetch",
		"--no-recurse-submodules",
		prune,
		"--no-prune-tags",
		tags,
		"--",
		remote
	], ...chosen];
	const fetchTags = fetch("--no-prune", "--no-tags", "refs/tags/*:refs/tags/*");
	const others = refspecs.filter((refspec) => !destination(refspec).startsWith("refs/tags/"));
	if (others.length === 0 && refspecs.length > 0) return [fetchTags];
	if (others.some((refspec) => isPatternForTags(destination(refspec)))) return [fetch("--no-prune", "--no-tags", ...others, "^refs/tags/*"), fetchTags];
	return [fetch(others.map(destination).every((ref) => ref === "" || ref.startsWith("refs/remotes/")) ? "--prune" : "--no-prune", "--tags", ...others.length < refspecs.length ? others : [])];
}
/** Whether a pattern such as `refs/*` takes in `refs/tags/`. */
function isPatternForTags(ref) {
	return ref.includes("*") && "refs/tags/".startsWith(ref.slice(0, ref.indexOf("*")));
}
/** The local side of a refspec such as `+refs/heads/*:refs/remotes/origin/*`. Empty when it has none. */
function destination(refspec) {
	return refspec.split(":")[1] ?? "";
}
/** Git ends with 1 when it keeps a local tag that differs from the remote one, although it fetched all the rest. */
function isOnlyTagClash({ exitCode, stderr }) {
	const refused = stderr.split("\n").filter((line) => line.startsWith(" ! "));
	return exitCode === 1 && refused.length > 0 && refused.every((line) => line.endsWith("(would clobber existing tag)"));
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
function shorten(text) {
	return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text;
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
	"%(upstream:remoteref)"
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
		const [ref, objectId, type, peeledId, peeledType, upstream, remote, remoteRef, counts = ""] = line.split("\0");
		if (ref.startsWith("refs/heads/")) {
			const branch = {
				name: ref.slice(11),
				commit: objectId
			};
			if (upstream) branch.upstream = parseUpstream(upstream, remote, remoteRef, counts);
			refs.branches.push(branch);
		} else if (ref.startsWith("refs/remotes/")) refs.remoteBranches.push({
			path: ref.slice(13),
			commit: objectId
		});
		else {
			const commit = type === "commit" ? objectId : peeledType === "commit" ? peeledId : null;
			const tag = {
				name: ref.slice(10),
				objectId,
				commit
			};
			if (peeledType === "tag") nestedTags.push(tag);
			refs.tags.push(tag);
		}
	}
	if (nestedTags.length > 0) await peelNestedTags(repo, nestedTags, signal);
	return refs;
}
function parseUpstream(ref, remote, remoteRef, counts) {
	return {
		remote,
		branch: remoteRef.replace(/^refs\/heads\//, ""),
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
// src/worker/git/state.ts
async function readState(repo, signal) {
	const [snapshot, remotes] = await Promise.all([readSnapshot(repo, { track: true }, signal), listRemotes(repo, signal)]);
	const { refs, worktrees, status } = snapshot;
	const remoteBranches = refs.remoteBranches.map(({ path, commit }) => ({
		...splitRemotePath(path, remotes),
		commit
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
	const [refs, worktrees, status] = await Promise.all([
		readRefs(repo, options, signal),
		listWorktrees(repo, signal),
		readStatus(repo, signal)
	]);
	return {
		refs,
		worktrees,
		status
	};
}
/** Leaves out ahead, behind and gone: they follow from the refs, and a check does not compute them. */
function fingerprintOf({ refs, worktrees, status }) {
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
		status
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
		const timer = setTimeout(() => {
			stop();
			settle(() => resolve({
				kind: "timed out",
				stdout: Buffer.concat(stdout)
			}));
		}, timeoutMs);
		signal?.addEventListener("abort", abort);
		const conclude = () => {
			if (!exit || !child.stdout.readableEnded) return;
			const { exitCode, killedBy } = exit;
			const finish = () => settle(() => resolve({
				kind: "exited",
				exitCode: exitCode ?? 128,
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
				if (exitCode === 255) throw connectionFailure(host, outcome, name);
				if (start === -1) throw unreachable(host, "The server did not run the command.", name, `${stdout.toString()}\n${stderr}`);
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
				throw connectionFailure(host, outcome, name);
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
function connectionFailure(host, outcome, name) {
	switch (outcome.kind) {
		case "exited": return unreachable(host, explain(outcome.stderr, outcome.stdout.includes(MARKER)), name, outcome.stderr);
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
	const row = (await readRows([
		"worktree",
		"list",
		"--environment",
		id
	], "worktrees", signal)).find((candidate) => textOf(candidate, "id") === workspaceId);
	if (row === void 0) return null;
	const path = textOf(row, "path");
	if (!path) throw unsupported("Orca does not say in which folder this workspace is.", "a worktree has no path");
	return path;
}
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
		join(homedir(), ".local/bin"),
		"/Applications/Orca.app/Contents/Resources/bin",
		join(homedir(), "Applications/Orca.app/Contents/Resources/bin")
	];
}
function findProgram(name, folders) {
	return folders.filter(isAbsolute).map((folder) => join(folder, name)).find((path) => {
		try {
			accessSync(path, constants.X_OK);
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
				host
			};
		});
		if (host !== null) remembered.set(id, workspace);
		else remembered.delete(id);
		return workspace;
	}
	return {
		open: (id, signal) => load(id, true, signal),
		find: async (id, signal) => remembered.get(id) ?? load(id, false, signal),
		forget: (id) => void remembered.delete(id)
	};
}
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
		name: folder.startsWith(".") ? basename(dirname(repo.commonDir)) : folder.replace(/\.git$/, ""),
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
	/** Checks the input, finds the workspace, and answers with what `run` makes of them. */
	function answer(name, parse, run, find = workspaces.find) {
		return async (rawInput, { signal }) => {
			const input = parse(rawInput);
			const result = await settle(name, signal, async () => run(await find(input.workspaceId, signal), input, signal));
			if (!result.ok) workspaces.forget(input.workspaceId);
			return result;
		};
	}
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
	const hash = field(input, "hash");
	if (!isHash(hash)) throw invalid("hash");
	return {
		...parseWorkspace(input),
		hash
	};
}
/** `deadline` counts from here, because finding the workspace takes a part of the time that Orca gives a request. */
function parseRemote(input) {
	const remote = field(input, "remote");
	if (typeof remote !== "string" || remote === "") throw invalid("remote");
	return {
		...parseWorkspace(input),
		remote,
		deadline: remoteDeadline()
	};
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
