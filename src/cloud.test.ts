import { expect, test } from "bun:test";
import { homedir } from "node:os";

import { cloudCache } from "./cloud";
import type { Session } from "./sessions";

const row: Session = {
  agent: "claude",
  cwd: homedir(),
  startedAt: 0,
  place: { kind: "cloud", id: "cse_123", title: "Update search" },
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("slow cloud discovery never blocks reads or overlaps; refreshes are cached for 60 seconds", async () => {
  let clock = 0;
  let calls = 0;
  let complete: (sessions: Session[]) => void = () => {};
  const read = cloudCache(
    () => {
      calls++;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
    () => clock,
  );
  expect(read().sessions).toEqual([]);
  await settle();
  clock = 90_000;
  expect(read().sessions).toEqual([]);
  expect(calls).toBe(1);
  complete([row]);
  await settle();
  expect(read(false).sessions).toHaveLength(1);
  clock = 30_000;
  read();
  expect(calls).toBe(1);
  clock = 60_000;
  read();
  await settle();
  expect(calls).toBe(2);
  complete([]);
  await settle();
});

test("a failed refresh retains rows, reports the fault and waits before retrying", async () => {
  let clock = 0;
  let calls = 0;
  const read = cloudCache(
    async () => {
      calls++;
      if (calls > 1) throw new Error("offline");
      return [row];
    },
    () => clock,
  );
  read();
  await settle();
  clock = 60_000;
  read();
  await settle();
  expect(read().sessions).toHaveLength(1);
  expect(read().problem).toContain("offline");
  expect(calls).toBe(2);
});
