import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import App from "./App";

test("shows that the worker is connected", async () => {
  render(<App host={{ ping: async () => undefined }} />);
  expect(screen.getByRole("heading", { name: "MinimalGit" })).toBeTruthy();
  expect(await screen.findByText("The plugin worker is connected.")).toBeTruthy();
});

test("reports a worker that does not answer", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const cause = new Error("unavailable");
  render(<App host={{ ping: () => Promise.reject(cause) }} />);
  expect((await screen.findByRole("alert")).textContent).toContain("did not answer");
  expect(log).toHaveBeenCalledWith(expect.any(String), cause);
});
