import type { PluginRequestInput, PluginRequestOutput } from "orca";
import type {
  AppError,
  Origin,
  RemoteSettings,
  RepoSettings,
  Result,
  SeenRemote,
  Setting,
  SettingKey,
} from "../../protocol";
import type { DevRepository, ServedRepository } from "./devData";

type SettingsRequest =
  "settings.read" | "settings.write" | "remote.add" | "remote.edit" | "remote.remove" | "branch.follow" | "config.open";
type SettingsAnswers = {
  [K in SettingsRequest]: (input: PluginRequestInput<K>) => Promise<PluginRequestOutput<K>>;
};

/** What a key has besides the value in the repository: one below it, or one above it that makes it read-only. */
type Layer = { value: string; origin: Origin };

const GLOBAL: Origin = { scope: "global", file: "/home/mina/.gitconfig" };

const remote = (name: string, url: string, more: Partial<RemoteSettings> = {}): RemoteSettings => ({
  name,
  urls: [url],
  pushUrls: [],
  isMasked: url.includes("***"),
  canChangeUrl: true,
  origin: null,
  ...more,
});

/** The settings on the design screen. */
export type DevSettings = {
  own: Partial<Record<SettingKey, string[]>>;
  inherited: Partial<Record<SettingKey, Layer>>;
  above: Partial<Record<SettingKey, Layer>>;
  remotes: RemoteSettings[];
  /** Those whose upstream another file sets. */
  readOnlyBranches?: string[];
};

export const designSettings = (): DevSettings => ({
  own: { "user.email": ["mina@orders.example"], "user.signingkey": ["~/.ssh/id_ed25519.pub"] },
  inherited: {
    "user.name": { value: "Mina Park", origin: GLOBAL },
    "user.email": { value: "mina@home.example", origin: GLOBAL },
    "commit.gpgsign": { value: "true", origin: GLOBAL },
    "gpg.format": { value: "ssh", origin: GLOBAL },
  },
  above: {},
  remotes: [
    remote("origin", "git@github.com:acme/orders-api.git"),
    remote("mirror", "https://***@git.example/orders-api.git", {
      pushUrls: ["ssh://***@push.git.example/orders-api.git"],
    }),
  ],
});

/** Every reason why something cannot be changed here. */
export const readOnlySettings = (): DevSettings => ({
  ...designSettings(),
  above: {
    "user.email": {
      value: "mina@team.example",
      origin: { scope: "include", file: "/home/mina/work/teams/orders/gitconfig-with-a-long-name.inc" },
    },
    "commit.gpgsign": { value: "false", origin: { scope: "worktree", file: "/code/orders-api/.git/config.worktree" } },
    "gpg.format": { value: "openpgp", origin: { scope: "command" } },
  },
  remotes: [
    remote("origin", "git@github.com:acme/orders-api.git", {
      urls: ["git@github.com:acme/orders-api.git", "/srv/backup/orders-api.git"],
      canChangeUrl: false,
    }),
    remote("shared", "/srv/shared.git", { canChangeUrl: false, origin: GLOBAL }),
  ],
  readOnlyBranches: ["develop"],
});

/** Changes the settings of `repository` in memory, much like the worker does with Git. */
export function settingsAnswers(repository: ServedRepository, settings = designSettings()): SettingsAnswers {
  const ok = <T>(value: T): Result<T> => ({ ok: true, value });
  const refuse = (code: AppError["code"], message: string): Result<never> => ({ ok: false, error: { code, message } });

  function describe(key: SettingKey): Setting {
    const own = settings.own[key] ?? [];
    const above = settings.above[key];
    const mine: Layer | undefined =
      own.length > 0 ? { value: own[own.length - 1], origin: { scope: "repository" } } : undefined;
    const { value = null, origin = null } = above ?? mine ?? settings.inherited[key] ?? {};
    return { value, origin, own, isReadOnly: above !== undefined, isInvalid: false };
  }

  function read(): RepoSettings {
    const { branches, remoteBranches } = repository.state;
    return {
      settings: {
        "user.name": describe("user.name"),
        "user.email": describe("user.email"),
        "commit.gpgsign": describe("commit.gpgsign"),
        "gpg.format": describe("gpg.format"),
        "user.signingkey": describe("user.signingkey"),
      },
      remotes: settings.remotes,
      branches: branches
        .map(({ name, upstream }) => ({
          name,
          upstream: upstream ? { remote: upstream.remote, branch: upstream.branch } : null,
          isGone:
            upstream !== undefined &&
            upstream.remote !== "." &&
            !remoteBranches.some((each) => each.remote === upstream.remote && each.branch === upstream.branch),
          isReadOnly: settings.readOnlyBranches?.includes(name) ?? false,
        }))
        .sort((one, other) => (one.name < other.name ? -1 : 1)),
      branchesTruncated: false,
    };
  }

  function change(state: Partial<DevRepository["state"]>): void {
    repository.state = { ...repository.state, ...state };
    repository.fingerprint += "+";
    repository.tips += "+";
  }

  const mask = (url: string) => url.replace(/:\/\/[^/]*@/, "://***@");

  function refusal(name: string): Result<never> | null {
    if (/[\s~^:?*[\\]|\.\.|^[-/]|\/$/.test(name))
      return refuse("invalid_name", "Git does not allow this name for a remote.");
    return settings.remotes.some((each) => each.name === name)
      ? refuse("ref_exists", `A remote named ${name} already exists.`)
      : null;
  }

  const find = (seen: SeenRemote) =>
    settings.remotes.find(({ name, urls }) => name === seen.name && urls.join("\n") === seen.urls.join("\n"));

  function setRemotes(remotes: RemoteSettings[], state: Partial<DevRepository["state"]> = {}): void {
    settings.remotes = remotes;
    change({ remotes: remotes.map(({ name }) => name), ...state });
  }

  return {
    "settings.read": async () => ok(read()),
    async "settings.write"({ key, seen, value }) {
      const { own, isReadOnly } = describe(key);
      if (isReadOnly || JSON.stringify(own) !== JSON.stringify(seen)) return ok({ kind: "moved" });
      settings.own = { ...settings.own, [key]: value === null ? [] : [value] };
      return ok({ kind: "changed" });
    },
    async "remote.add"({ name, url }) {
      const refused = refusal(name);
      if (refused) return refused;
      setRemotes([...settings.remotes, remote(name, mask(url))]);
      return ok({});
    },
    async "remote.edit"({ seen, name, url }) {
      const found = find(seen);
      if (!found) return ok({ kind: "moved" });
      const refused = name === seen.name ? null : refusal(name);
      if (refused) return refused;
      const rename = <T extends { remote: string }>(each: T): T =>
        each.remote === seen.name ? { ...each, remote: name } : each;
      const { branches, remoteBranches } = repository.state;
      const edited = { ...found, name, ...(url !== null && { urls: [mask(url)], isMasked: mask(url) !== url }) };
      setRemotes(
        settings.remotes.map((each) => (each === found ? edited : each)),
        {
          branches: branches.map((each) => (each.upstream ? { ...each, upstream: rename(each.upstream) } : each)),
          remoteBranches: remoteBranches.map(rename),
        },
      );
      return ok({ kind: "changed" });
    },
    async "remote.remove"({ seen }) {
      const found = find(seen);
      if (!found) return ok({ kind: "moved" });
      const { branches, remoteBranches } = repository.state;
      setRemotes(
        settings.remotes.filter((each) => each !== found),
        {
          branches: branches.map((each) =>
            each.upstream?.remote === seen.name ? { name: each.name, commit: each.commit } : each,
          ),
          remoteBranches: remoteBranches.filter((each) => each.remote !== seen.name),
        },
      );
      return ok({ kind: "changed" });
    },
    async "branch.follow"({ name, seen, upstream }) {
      const { branches } = repository.state;
      const found = branches.find((each) => each.name === name);
      const now = found?.upstream;
      if (!found || now?.remote !== seen?.remote || now?.branch !== seen?.branch) {
        return ok({ kind: "moved" });
      }
      const next = upstream && {
        ...upstream,
        ref: `refs/remotes/${upstream.remote}/${upstream.branch}`,
        gone: false,
        ahead: 0,
        behind: 0,
      };
      change({
        branches: branches.map(({ upstream: before, ...each }) => {
          const kept = each.name === name ? next : before;
          return kept ? { ...each, upstream: kept } : each;
        }),
      });
      return ok({ kind: "changed" });
    },
    "config.open": async () => ok({ kind: "opened" }),
  };
}
