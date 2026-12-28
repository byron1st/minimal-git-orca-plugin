/**
 * Local stand-in for `orca/testing`, whose runtime ships with the Orca CLI (`orca plugin test`) and is not on
 * npm. Vitest aliases `orca/testing` here; the types stay those of `.orca-types/orca-testing`. It covers only
 * what the tests use: anything else throws instead of passing silently.
 */
import type { MockHost, MockHostOptions, MountWorkerOptions, TestWorker, WorkerModule } from "orca/testing";
import type { OrcaWorkerApi } from "orca/worker";

type Handler = (input: unknown, context: unknown) => unknown;

const answers = new WeakMap<MockHost, Record<string, unknown>>();

/** Supports `results` only. A method without a result rejects with `unknown_method`. */
export function mockHost({ results = {}, ...others }: MockHostOptions = {}): MockHost {
  const [unsupported] = Object.keys(others);
  if (unsupported) throw new Error(`test/orcaTesting.ts does not support mockHost({ ${unsupported} }) yet`);
  const host = strict("MockHost", {}) as unknown as MockHost;
  answers.set(host, results);
  return host;
}

export async function mountWorker(
  module: WorkerModule,
  { host = mockHost(), ...others }: MountWorkerOptions = {},
): Promise<TestWorker> {
  const [unsupported] = Object.keys(others);
  if (unsupported) throw new Error(`test/orcaTesting.ts does not support mountWorker({ ${unsupported} }) yet`);
  const handlers = new Map<string, Handler>();
  const logs: string[] = [];
  const orca = strict("orca", {
    host: strict("orca.host", {
      async call(method: string, params?: unknown): Promise<unknown> {
        const results = answers.get(host) ?? {};
        if (!(method in results)) throw Object.assign(new Error(`No result for ${method}`), { code: "unknown_method" });
        const result = results[method];
        return typeof result === "function" ? result(params) : result;
      },
    }),
    log: (message: string) => void logs.push(message),
    panels: strict("orca.panels", {
      handle(name: string, handler: Handler) {
        handlers.set(name, handler);
        return { dispose: () => handlers.delete(name) };
      },
    }),
  }) as unknown as OrcaWorkerApi;

  if (!module.default) throw new Error("The worker has no default export");
  await module.default(orca);

  return strict("TestWorker", {
    host,
    logs,
    async request(name: string, input?: unknown): Promise<unknown> {
      const handler = handlers.get(name);
      if (!handler) throw Object.assign(new Error(`No handler for ${name}`), { code: "unknown_method" });
      const context = {
        panel: { id: "panel-1", surface: "panel", contributionId: "graph" },
        signal: new AbortController().signal,
      };
      return handler(input, context);
    },
  }) as unknown as TestWorker;
}

/** Throws on members the stand-in does not have. `then` stays undefined so the object can be awaited. */
function strict<T extends object>(label: string, target: T): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      if (key in object || key === "then" || typeof key === "symbol") return Reflect.get(object, key, receiver);
      throw new Error(`test/orcaTesting.ts does not support ${label}.${key} yet`);
    },
  });
}
