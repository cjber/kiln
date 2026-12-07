import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { claudeSpentUntil, clearSpent, codexSpentUntil, recordSpent, spentUntil } from "./spent";

test("clearing a provider reset only forgets the selected account", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-spent-"));
  try {
    const path = join(dir, "spent.json");
    recordSpent("claude", "work", 100, path);
    recordSpent("claude", "personal", 200, path);
    expect(clearSpent("claude", "work", path)).toBe(true);
    expect(clearSpent("claude", "work", path)).toBe(false);
    expect(spentUntil("claude", "work", 0, path)).toBeUndefined();
    expect(spentUntil("claude", "personal", 0, path)).toBe(200);
    recordSpent("claude", "work", 300, path);
    expect(spentUntil("claude", "work", 0, path)).toBe(300);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a newer reading of the refused Claude window releases a recorded limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-spent-"));
  try {
    const path = join(dir, "spent.json");
    const resetsAt = 20_000;
    const meter = { label: "wk", percent: 1, resetsAt: resetsAt + 393 };
    recordSpent("claude", "work", resetsAt, path, { observedAt: 100, window: "wk" });
    expect(JSON.parse(readFileSync(path, "utf8"))["claude:work"]).toBe(resetsAt);
    expect(claudeSpentUntil("work", 200, [meter], 99, path)).toBe(resetsAt);
    expect(claudeSpentUntil("work", 200, [{ ...meter, label: "5h" }], 150, path)).toBe(resetsAt);
    expect(claudeSpentUntil("work", 200, [{ ...meter, resetsAt: resetsAt + 1000 }], 150, path)).toBe(resetsAt);
    expect(claudeSpentUntil("work", 200, [{ ...meter, percent: 100 }], 150, path)).toBe(resetsAt);
    expect(claudeSpentUntil("work", 200, [meter], 150, path)).toBeUndefined();
    expect(spentUntil("claude", "work", 200, path)).toBeUndefined();

    recordSpent("claude", "work", resetsAt, path);
    expect(claudeSpentUntil("work", 200, [meter], 150, path)).toBe(resetsAt);
    recordSpent("claude", "work", resetsAt, path, { observedAt: 180, window: "wk" });
    expect(claudeSpentUntil("work", 200, [meter], 150, path)).toBe(resetsAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh reading of the refused Codex meter releases a recorded limit after its reset changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-spent-"));
  try {
    const path = join(dir, "spent.json");
    const resetsAt = 20_000;
    const meter = { label: "wk", percent: 0, resetsAt: 40_000 };
    recordSpent("codex", "work", resetsAt, path);
    expect(codexSpentUntil("work", 200, [meter], 150, path)).toBe(resetsAt);

    recordSpent("codex", "work", resetsAt, path, { observedAt: 100, window: "wk" });
    expect(codexSpentUntil("work", 200, [meter], 99, path)).toBe(resetsAt);
    expect(codexSpentUntil("work", 200, [meter], undefined, path)).toBe(resetsAt);
    expect(codexSpentUntil("work", 200, [{ ...meter, label: "5h" }], 150, path)).toBe(resetsAt);
    expect(codexSpentUntil("work", 200, [{ ...meter, percent: 100 }], 150, path)).toBe(resetsAt);
    expect(codexSpentUntil("work", 200, [meter], 150, path)).toBeUndefined();
    expect(spentUntil("codex", "work", 200, path)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
