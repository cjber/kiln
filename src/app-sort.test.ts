import { expect, test } from "bun:test";
import { createTestApp } from "tui";
import { createApp } from "./app";
import type { Session } from "./sessions";
import { defaults } from "./settings";

function render(props: Parameters<typeof createApp>[0], size: { width: number; height: number }) {
  const app = createApp(props);
  const setup = createTestApp({ ...app, columns: size.width, rows: size.height });
  app.start(setup.frame.redraw);
  return { ...setup, stop: app.stop };
}

function screen(app: ReturnType<typeof render>): string {
  return app.screen().join("\n");
}

async function waitForFrame(app: ReturnType<typeof render>, match: (frame: string) => boolean) {
  for (let tick = 0; tick < 100; tick++) {
    if (match(screen(app))) return;
    await Bun.sleep(10);
  }
  throw new Error(`Frame did not match:\n${screen(app)}`);
}

test("cycling sort keeps the selected session, updates the label and shows activity", async () => {
  const sessions: Session[] = [
    {
      pid: 1,
      title: "project-z",
      agent: "pi",
      cwd: "/z/project-z",
      startedAt: 10,
      lastActiveAt: Date.now(),
      place: { kind: "kiln", name: "z" },
    },
    {
      pid: 2,
      title: "project-a",
      agent: "claude",
      cwd: "/a/project-a",
      startedAt: 20,
      place: { kind: "kiln", name: "a" },
    },
  ];
  let calls = 0;
  let complete!: (rows: Session[]) => void;
  const load = async () =>
    ++calls === 1
      ? sessions
      : new Promise<Session[]>((resolve) => {
          complete = resolve;
        });
  const setup = render(
    {
      initialSettings: { ...defaults, sort: "last_active", cloud: false },
      onQuit: () => {},
      loadSessions: load,
      loadQuota: async () => [],
    },
    { width: 120, height: 12 },
  );
  try {
    await waitForFrame(setup, (frame) => frame.includes("project-z"));
    expect(screen(setup)).toContain("last active");
    expect(screen(setup)).toContain("unknown");
    for (const key of ["o", "o"]) setup.press(key);
    await waitForFrame(setup, (frame) => frame.includes("tasks · harness"));
    const frame = screen(setup);
    expect(frame.split("\n").find((line) => line.includes("›"))).toContain("project-z");
    for (const key of ["r", "k"]) setup.press(key);
    complete(sessions.map((session) => ({ ...session })));
    await waitForFrame(
      setup,
      (frame) =>
        frame
          .split("\n")
          .find((line) => line.includes("›"))
          ?.includes("project-a") ?? false,
    );
    expect(
      setup
        .screen()
        .join("\n")
        .split("\n")
        .find((line) => line.includes("›")),
    ).toContain("project-a");
  } finally {
    setup.stop();
  }
});
