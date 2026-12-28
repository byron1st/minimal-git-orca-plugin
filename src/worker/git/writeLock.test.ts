import { setImmediate } from "node:timers/promises";
import { expect, test } from "vitest";
import { withWriteLock } from "./writeLock";

/** An action that runs until `finish` is called, and notes when it starts. */
function action(name: string, started: string[]) {
  let finish: () => void = () => undefined;
  const ended = new Promise<string>((resolve) => (finish = () => resolve(name)));
  const run = () => {
    started.push(name);
    return ended;
  };
  return { run, finish };
}

const options = { timeoutMs: 10_000 };

test("runs actions of one repository in order, and those of another one at the same time", async () => {
  const started: string[] = [];
  const [a, b, other] = ["a", "b", "other"].map((name) => action(name, started));
  const first = withWriteLock("order", options, a.run);
  const second = withWriteLock("order", options, b.run);
  void withWriteLock("elsewhere", options, other.run);
  await setImmediate();
  expect(started).toEqual(["a", "other"]);
  a.finish();
  expect(await first).toBe("a");
  await setImmediate();
  expect(started).toEqual(["a", "other", "b"]);
  b.finish();
  expect(await second).toBe("b");
  other.finish();
});

test("a failed action lets the next one run", async () => {
  await expect(withWriteLock("fail", options, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
  expect(await withWriteLock("fail", options, async () => "next")).toBe("next");
});

test("an action that is cancelled or times out while it waits never runs, and holds up nobody", async () => {
  const started: string[] = [];
  const [running, cancelled, late, next] = ["running", "cancelled", "late", "next"].map((name) =>
    action(name, started),
  );
  const controller = new AbortController();
  const first = withWriteLock("wait", options, running.run);
  const second = withWriteLock("wait", { ...options, signal: controller.signal }, cancelled.run);
  const third = withWriteLock("wait", { timeoutMs: 20 }, late.run);
  const fourth = withWriteLock("wait", options, next.run);
  controller.abort();
  await expect(second).rejects.toMatchObject({ code: "cancelled" });
  await expect(third).rejects.toMatchObject({ error: { code: "repo_locked" } });
  // The one after them still waits for the one that runs.
  expect(started).toEqual(["running"]);
  running.finish();
  await first;
  next.finish();
  expect(await fourth).toBe("next");
  expect(started).toEqual(["running", "next"]);
});

test("an abort does not stop an action that has started", async () => {
  const started: string[] = [];
  const { run, finish } = action("a", started);
  const controller = new AbortController();
  const running = withWriteLock("started", { ...options, signal: controller.signal }, run);
  await setImmediate();
  controller.abort();
  finish();
  expect(await running).toBe("a");
});

test("an action that is cancelled before it asks for its turn never runs, and holds up nobody", async () => {
  const started: string[] = [];
  const signal = AbortSignal.abort();
  await expect(withWriteLock("aborted", { ...options, signal }, action("a", started).run)).rejects.toMatchObject({
    code: "cancelled",
  });
  expect(started).toEqual([]);
  expect(await withWriteLock("aborted", options, async () => "next")).toBe("next");
});
