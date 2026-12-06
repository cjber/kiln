import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createTestApp } from "tui";
import { createSkillsView } from "./skills-view";

test("fast keyboard input creates a project skill, shares it and returns without deleting its files", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kiln-skills-ui-"));
  let edited = "";
  let returned = false;
  const setup = createTestApp({
    ...createSkillsView({
      project: directory,
      onBack: () => {
        returned = true;
      },
      edit: async (path) => {
        edited = path;
      },
      redraw: () => setup.frame.redraw(),
    }),
    columns: 100,
    rows: 14,
  });
  const screen = () => setup.screen().join("\n");
  try {
    expect(screen()).toContain("kiln skills");
    setup.press("p");
    setup.input("ndeploy\r");
    await setImmediate();
    expect(screen()).toContain("deploy");
    expect(screen()).toContain("saved");
    expect(edited).toBe(join(directory, ".agents", "skills", "deploy", "SKILL.md"));
    setup.press("l");
    await setImmediate();
    expect(screen()).toContain("shared with Claude");
    expect(existsSync(join(directory, ".pi", "skills", "deploy", "SKILL.md"))).toBe(true);
    setup.input("xy");
    await setImmediate();
    expect(screen()).toContain("links removed");
    expect(existsSync(edited)).toBe(true);
    setup.press("q");
    expect(returned).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("long skill lists scroll while repair guidance stays visible", () => {
  const skills = Array.from({ length: 30 }, (_, index) => ({
    name: `skill-${index.toString().padStart(2, "0")}`,
    directory: "/unused",
    external: false,
    claude: "conflict" as const,
    pi: "missing" as const,
  }));
  const setup = createTestApp({
    ...createSkillsView({ project: "/unused", onBack: () => {}, edit: async () => {}, loadSkills: () => skills }),
    columns: 70,
    rows: 16,
  });
  expect(setup.screen().join("\n")).toContain("f repair");
  setup.type("j".repeat(29));
  const frame = setup.screen().join("\n");
  expect(frame).toContain("skill-29");
  expect(frame).toContain("f repair");
  expect(frame).toContain("q back");
  expect(frame).toContain("30/30");
});
