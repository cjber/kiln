import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agyModel, agyModelGroup, agyQuotaWindows, agyUsage, parseAgyUsage, recordAgyUsage } from "./agy-usage";

test("Antigravity quota captures only the provider buckets", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-agy-usage-"));
  try {
    const path = join(dir, "agy-usage.json");
    const now = Date.parse("2026-11-24T12:00:00Z");
    recordAgyUsage(
      {
        product: "antigravity",
        email: "person@example.test",
        transcript_path: "/some/private/path",
        quota: {
          "gemini-weekly": { remaining_fraction: 0.75, reset_time: "2026-11-24T13:00:00Z" },
          "gemini-rolling": { remaining_amount: 20, reset_in_seconds: 60 },
          "another-weekly": { remaining_fraction: 0, disabled: true },
          "\u001b[5m": { remaining_fraction: 0.5 },
        },
      },
      now,
      path,
    );
    const source = readFileSync(path, "utf8");
    expect(source).not.toContain("person@example.test");
    expect(source).not.toContain("/some/private/path");
    const usage = agyUsage(path);
    expect(usage).toEqual({
      observedAt: now,
      buckets: [
        { id: "gemini-weekly", remainingFraction: 0.75, resetsAt: now + 3_600_000 },
        { id: "gemini-rolling", remainingAmount: 20, resetsAt: now + 60_000 },
        { id: "another-weekly", remainingFraction: 0, disabled: true },
      ],
    });
    if (!usage) throw new Error("No quota observation");
    expect(agyQuotaWindows(usage)).toEqual([{ label: "gemini-weekly", percent: 25, resetsAt: now + 3_600_000 }]);
    recordAgyUsage({ product: "antigravity", quota: {} }, now + 1_000, path);
    expect(agyUsage(path)).toEqual(usage);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unset reset time leaves the bucket current", () => {
  const now = Date.parse("2026-12-02T15:18:14Z");
  const usage = parseAgyUsage(
    {
      product: "antigravity",
      quota: {
        "3p-5h": { remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
        "3p-weekly": { remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
        "gemini-weekly": { remaining_fraction: 0, reset_time: "2026-12-08T08:11:58Z" },
      },
    },
    now,
  );
  expect(usage?.buckets).toEqual([
    { id: "3p-5h", remainingFraction: 1 },
    { id: "3p-weekly", remainingFraction: 1 },
    { id: "gemini-weekly", remainingFraction: 0, resetsAt: Date.parse("2026-12-08T08:11:58Z") },
  ]);
});

test("the model kiln starts agy with is the command's --model, else agy's settings", () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-agy-home-"));
  try {
    expect(agyModel(["agy"], home)).toBeUndefined();
    writeFileSync(join(home, "settings.json"), JSON.stringify({ model: "Gemini 4 Neon (High)" }));
    expect(agyModel(["agy"], home)).toBe("Gemini 4 Neon (High)");
    expect(agyModel(["agy", "--model", "claude-opus-5-5-high"], home)).toBe("claude-opus-5-5-high");
    expect(agyModel(["agy", "--model=gemini-4-hydrogen-low"], home)).toBe("gemini-4-hydrogen-low");
    expect(agyModel(["agy", "--model", "gemini-4-neon-high", "--model", "claude-opus-5-5-high"], home)).toBe(
      "claude-opus-5-5-high",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a model draws on the group its name starts with", () => {
  const buckets = [{ id: "3p-5h" }, { id: "3p-weekly" }, { id: "gemini-5h" }, { id: "gemini-weekly" }];
  expect(agyModelGroup("Gemini 4 Neon (High)", buckets)).toBe("gemini");
  expect(agyModelGroup("gemini-4-neon-high", buckets)).toBe("gemini");
  expect(agyModelGroup("claude-opus-5-5-high", buckets)).toBeUndefined();
  expect(agyModelGroup("Gemini 4 Neon (High)", [{ id: "3p-weekly" }])).toBeUndefined();
});
