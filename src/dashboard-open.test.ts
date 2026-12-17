import { expect, test } from "bun:test";
import { openDashboard } from "./dashboard-open";

const window = ["chrome", "--app={url}"];
const desktop = { WAYLAND_DISPLAY: "wayland-1" };

test("opens a window when the dashboard runs with no page open", async () => {
  const spawned: string[][] = [];
  await openDashboard(window, { env: desktop, spawn: (argv) => spawned.push(argv), status: async () => 0 });
  expect(spawned).toEqual([["chrome", "--app=http://127.0.0.1:7438/"]]);
});

test("starts the server first when nothing answers, then opens the window", async () => {
  const spawned: string[][] = [];
  let up = false;
  await openDashboard(window, {
    env: desktop,
    spawn: (argv) => {
      spawned.push(argv);
      up = true;
    },
    status: async () => (up ? 0 : undefined),
  });
  expect(spawned[0]?.slice(-3)).toEqual(["dashboard", "--port", "7438"]);
  expect(spawned[1]).toEqual(["chrome", "--app=http://127.0.0.1:7438/"]);
});

test("leaves an open page alone, and opens nothing without a desktop or a command", async () => {
  const spawned: string[][] = [];
  const spawn = (argv: string[]) => spawned.push(argv);
  await openDashboard(window, { env: desktop, spawn, status: async () => 1 });
  await openDashboard(window, { env: {}, spawn, status: async () => 0 });
  await openDashboard([], { env: desktop, spawn, status: async () => 0 });
  expect(spawned).toEqual([]);
});
