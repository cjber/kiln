import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/react/test-utils";
import { act, useEffect, useState } from "react";
import { App, ageColor } from "./app";
import { pullRequests } from "./dashboard";
import type { Session } from "./sessions";
import { defaults } from "./settings";
import { color } from "./tui";

test("the compact task list advances elapsed update time while discovery is stalled", async () => {
  const now = Date.now();
  const sessions: Session[] = [
    {
      agent: "codex",
      cwd: "/tmp/project",
      title: "Fix task discovery",
      startedAt: now,
      lastActiveAt: now - 8_000,
      activity: "working",
      place: { kind: "kiln", name: "task" },
    },
  ];
  const clock = spyOn(Date, "now").mockReturnValue(now);
  let loads = 0;
  let setup!: Awaited<ReturnType<typeof testRender>>;
  try {
    await act(async () => {
      setup = await testRender(
        <App
          initialSettings={{ ...defaults, cloud: false }}
          onQuit={() => {}}
          loadSessions={async () => (++loads === 1 ? sessions : new Promise<Session[]>(() => {}))}
          loadQuota={async () => []}
        />,
        { width: 70, height: 12 },
      );
    });
    await setup.waitForFrame((frame) => frame.includes("8s"));
    expect(setup.captureCharFrame()).toContain("Fix task discovery");
    expect(setup.captureCharFrame()).not.toContain("where");
    clock.mockReturnValue(now + 65_000);
    await act(async () => {
      await setup.mockInput.pressKeys(["r"]);
      await Bun.sleep(1_100);
    });
    await setup.waitForFrame((frame) => frame.includes("1m"));
  } finally {
    clock.mockRestore();
    if (setup)
      await act(async () => {
        setup.renderer.destroy();
      });
  }
});

test("the selected session stays visible when a cloud list is taller than the terminal", async () => {
  const sessions: Session[] = Array.from({ length: 25 }, (_, index) => ({
    agent: "claude",
    cwd: "/tmp",
    startedAt: Date.now(),
    place: { kind: "cloud", id: `cse_${index}`, title: `cloud-row-${String(index).padStart(2, "0")}` },
  }));
  let setup!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    setup = await testRender(
      <App
        initialSettings={{ ...defaults, cloud: false }}
        onQuit={() => {}}
        loadSessions={async () => sessions}
        loadQuota={async () => []}
      />,
      { width: 90, height: 10 },
    );
  });
  try {
    await setup.waitForFrame((frame) => frame.includes("cloud-row-00"));
    await act(async () => {
      await setup.mockInput.pressKeys(Array(20).fill("j"));
    });
    await setup.waitForFrame((frame) => frame.includes("cloud-row-20"));
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("cloud-row-00");
    expect(frame).toContain("q quit");
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});

test("time since latest activity fades from green to grey", () => {
  const now = 10_000_000;
  expect([30, 300, 1_800, 7_200].map((seconds) => ageColor(now - seconds * 1_000, now))).toEqual([
    color.green,
    color.teal,
    color.fgDim,
    color.comment,
  ]);
  expect(ageColor(undefined, now)).toBe(color.comment);
});

async function frameAfter(sessions: Session[], size: { width: number; height: number }, keys: string[], until: string) {
  let setup!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    setup = await testRender(
      <App
        initialSettings={{ ...defaults, cloud: false }}
        onQuit={() => {}}
        loadSessions={async () => sessions}
        loadQuota={async () => []}
      />,
      size,
    );
  });
  try {
    await setup.waitForFrame((frame) => frame.includes("kiln"));
    await Bun.sleep(50);
    await act(async () => {
      for (const key of keys) await setup.mockInput.pressKeys([key]);
    });
    await setup.waitForFrame((frame) => frame.includes(until));
    return setup.captureCharFrame();
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
}

const waitingSession: Session = {
  agent: "codex",
  cwd: "/home/demo/code/atlas",
  title: "Review changes",
  startedAt: Date.now(),
  lastActiveAt: Date.now(),
  activity: "waiting",
  place: { kind: "kiln", name: "atlas" },
};

test("with nothing to select the hints drop row keys, and a kept filter offers esc clear", async () => {
  const empty = await frameAfter([], { width: 100, height: 8 }, [], "no agents running");
  expect(empty).not.toContain("need input");
  expect(empty).toContain("n new · / filter · q quit");
  expect(empty).not.toContain("enter open");
  const unmatched = await frameAfter(
    [waitingSession],
    { width: 100, height: 8 },
    ["/", "z", "z", "RETURN"],
    "no sessions match",
  );
  expect(unmatched).toContain("esc clear · n new · / filter · q quit");
  expect(unmatched).not.toContain("j/k move");
});

test("a narrow terminal keeps the waiting count, the typed query and the way out of each prompt", async () => {
  const size = { width: 40, height: 10 };
  expect(await frameAfter([waitingSession], size, [], "need input")).toContain("1 need input");
  expect(await frameAfter([waitingSession], size, ["/", "a", "t", "l"], "/atl")).toContain("esc clear");
  expect(await frameAfter([waitingSession], size, ["n"], "esc cancel")).toContain("enter dir");
  expect(await frameAfter([waitingSession], size, ["x"], "y confirms")).toContain("else cancels");
});

test("Space expands children, turns the cursor into the open mark and gives both rows a detail line", async () => {
  const sessions: Session[] = [
    {
      agent: "codex",
      id: "parent",
      title: "Review changes",
      cwd: "/tmp/atlas",
      startedAt: 1,
      activity: "working",
      place: { kind: "kiln", name: "parent" },
    },
    {
      agent: "codex",
      id: "child",
      parentSessionId: "parent",
      title: "Check tests",
      cwd: "/tmp/atlas",
      startedAt: 2,
      activity: "working",
      place: { kind: "kiln", name: "child" },
    },
  ];
  let setup!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    setup = await testRender(
      <App
        initialSettings={{ ...defaults, cloud: false }}
        onQuit={() => {}}
        loadSessions={async () => sessions}
        loadQuota={async () => []}
      />,
      { width: 100, height: 12 },
    );
  });
  try {
    await setup.waitForFrame((frame) => frame.includes("Review changes"));
    let frame = setup.captureCharFrame();
    expect(frame).not.toContain("Check tests");
    expect(frame.split("\n").find((line) => line.includes("Review changes"))).toMatch(/›.*Review changes 1/);
    expect(frame).not.toContain("no PR yet");

    await act(async () => {
      await setup.mockInput.pressKeys([" "]);
    });
    await setup.waitForFrame((frame) => frame.includes("Check tests"));
    frame = setup.captureCharFrame();
    expect(frame.split("\n").find((line) => line.includes("Review changes"))).toContain("⌄");
    // Only the expanded row shows its detail line; its collapsed child does not.
    expect(frame).toContain("    atlas · /tmp/atlas · no PR yet");
    expect(frame).not.toContain("      atlas · /tmp/atlas · no PR yet");

    await act(async () => {
      await setup.mockInput.pressKeys([" "]);
    });
    await setup.waitForFrame((frame) => !frame.includes("Check tests"));
    expect(setup.captureCharFrame()).not.toContain("⌄");
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});

test("rows on a branch with a pull request show its number and stage dot, the expanded row lists it, and the details line its checks", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kiln-app-pr-"));
  mkdirSync(join(directory, ".git"));
  writeFileSync(join(directory, ".git", "HEAD"), "ref: refs/heads/cb/retry\n");
  const sessions: Session[] = [
    {
      agent: "claude",
      cwd: directory,
      title: "Fix retry backoff",
      startedAt: Date.now(),
      activity: "idle",
      place: { kind: "kiln", name: "retry" },
    },
  ];
  const prs = pullRequests({
    gh: true,
    exec: async () =>
      JSON.stringify([
        {
          number: 212,
          url: "https://github.com/o/r/pull/212",
          state: "OPEN",
          isDraft: false,
          additions: 1,
          deletions: 1,
          labels: [],
          statusCheckRollup: [
            { status: "COMPLETED", conclusion: "SUCCESS" },
            { status: "COMPLETED", conclusion: "FAILURE" },
          ],
        },
      ]),
  });
  let setup!: Awaited<ReturnType<typeof testRender>>;
  try {
    await act(async () => {
      setup = await testRender(
        <App
          initialSettings={{ ...defaults, cloud: false }}
          onQuit={() => {}}
          loadSessions={async () => sessions}
          loadQuota={async () => []}
          prs={prs}
        />,
        { width: 100, height: 10 },
      );
    });
    await act(async () => {
      await Bun.sleep(50);
      await setup.mockInput.pressKeys(["r"]);
      await Bun.sleep(100);
    });
    await setup.waitForFrame((frame) => frame.includes("#212 ●"));
    expect(setup.captureCharFrame()).toContain("PR #212 failing (1 passed, 1 failed)");
    await act(async () => {
      await setup.mockInput.pressKeys([" "]);
    });
    await setup.waitForFrame((frame) => frame.includes("· #212 ●"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
    if (setup)
      await act(async () => {
        setup.renderer.destroy();
      });
  }
});

/** A parent that renders often and passes a new quota reader each time, as the default reader is on every render. */
function Rerendering({ loadSessions }: { loadSessions: () => Promise<Session[]> }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => setTick((tick) => tick + 1), 20);
    return () => clearInterval(interval);
  }, []);
  return (
    <App
      initialSettings={{ ...defaults, cloud: false }}
      onQuit={() => {}}
      loadSessions={loadSessions}
      loadQuota={async () => []}
    />
  );
}

test("a render does not start another refresh", async () => {
  let loads = 0;
  const loadSessions = async (): Promise<Session[]> => {
    loads++;
    return [];
  };
  let setup!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    setup = await testRender(<Rerendering loadSessions={loadSessions} />, { width: 70, height: 12 });
  });
  try {
    await act(async () => {
      await Bun.sleep(1_000);
    });
    // The first refresh, and none other before the two-second interval.
    expect(loads).toBe(1);
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});

test("a refresh asked for during another reads again once that one ends", async () => {
  let loads = 0;
  const loadSessions = async (): Promise<Session[]> => {
    loads++;
    if (loads === 1) await Bun.sleep(300);
    return [];
  };
  let setup!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    setup = await testRender(
      <App
        initialSettings={{ ...defaults, cloud: false }}
        onQuit={() => {}}
        loadSessions={loadSessions}
        loadQuota={async () => []}
      />,
      { width: 70, height: 12 },
    );
  });
  try {
    await act(async () => {
      await Bun.sleep(100);
      await setup.mockInput.pressKeys(["r"]);
      await Bun.sleep(600);
    });
    // The first refresh, then the one "r" asked for, both before the two-second interval.
    expect(loads).toBe(2);
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});
