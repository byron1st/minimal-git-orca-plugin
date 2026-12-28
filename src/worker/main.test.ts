import { mountWorker } from "orca/testing";
import { expect, test } from "vitest";
import * as main from "./main";

test("answers app.ping", async () => {
  const worker = await mountWorker(main);
  expect(await worker.request("app.ping")).toEqual({ ok: true });
});
