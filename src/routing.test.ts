import { describe, expect, spyOn, test } from "bun:test";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Account, accountDisabled, pinFor } from "./accounts";
import type { QuotaAccount } from "./quota";
import * as quota from "./quota";
import { chooseRoute, routeAfterLimit, routed, routeForStart, routeNew, withProviderFallback } from "./routing";
import { defaults } from "./settings";

const now = Date.parse("2026-11-19T23:15:00Z");
const later = now + 3_600_000;
const claude = (name: string, percents: number[], extra: Partial<QuotaAccount> = {}): QuotaAccount => ({
  agent: "claude",
  name,
  windows: percents.map((percent, index) => ({ label: index ? "wk" : "5h", percent, resetsAt: later })),
  source: "claude-usage",
  ...extra,
});

describe("routing", () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-routing-"));
  const configured: Account[] = [
    { agent: "claude", name: "jenny", home: join(home, "jenny") },
    { agent: "claude", name: "work", home: join(home, "work") },
  ];
  const accounts = [claude("default", [70]), claude("jenny", [50, 38]), claude("work", [0])];

  test("an account name for an agent with only its default login says so", () => {
    const codex = [{ agent: "codex", windows: [], source: "codex" } as unknown as QuotaAccount];
    expect(() => chooseRoute("codex", codex, [], now, "cillian")).toThrow(
      "codex has no named accounts and runs on its default login; drop --account cillian",
    );
  });

  test("the account with the most headroom wins, pinned by its config dir", () => {
    expect(chooseRoute("claude", accounts, configured, now)).toEqual({
      name: "work",
      env: { CLAUDE_CONFIG_DIR: join(home, "work") },
    });
  });

  test("an account at its limit is never chosen, whether a window is full or a run found it spent", () => {
    const full = [claude("jenny", [100, 20]), claude("work", [0], { spentUntil: later })];
    expect(() => chooseRoute("claude", full, configured, now)).toThrow("every claude account is at its limit");
    expect(() => chooseRoute("claude", full, configured, now, "jenny")).toThrow("at its limit");
    // The full window resets, so the account is open again afterwards.
    expect(chooseRoute("claude", full, configured, later + 1).env.CLAUDE_CONFIG_DIR).toBeDefined();
  });

  test("default names the one login of an agent with no accounts listed", () => {
    const one = [{ agent: "claude" as const, windows: [], source: "none" as const }];
    expect(chooseRoute("claude", one, [], now, "default")).toEqual({ env: {} });
  });

  test("an account whose login has ended is never chosen, and naming it says how to sign in", () => {
    const ended = [claude("default", [0], { needsLogin: true }), claude("jenny", [50]), claude("work", [70])];
    expect(chooseRoute("claude", ended, configured, now).name).toBe("jenny");
    expect(() => chooseRoute("claude", ended, configured, now, "default")).toThrow(
      "claude account default is signed out; sign in with claude auth login",
    );
    const all = [claude("jenny", [0], { needsLogin: true })];
    expect(() => chooseRoute("claude", all, configured, now)).toThrow(
      "every claude account is signed out; run kiln login claude jenny",
    );
  });

  test("a disabled account is never chosen, and naming it is refused", () => {
    const off = [claude("default", [0], { disabled: true }), claude("jenny", [50]), claude("work", [70])];
    expect(chooseRoute("claude", off, configured, now).name).toBe("jenny");
    expect(() => chooseRoute("claude", off, configured, now, "default")).toThrow("is disabled in kiln's config");
    expect(() => chooseRoute("claude", [off[0] as QuotaAccount], configured, now)).toThrow(
      "every claude account is disabled",
    );
  });

  test("a directory's pin covers everything under it, the deepest winning, and a pinned run is never moved", async () => {
    const pins = [
      { dir: "/srv/job", agent: "claude" as const, account: "jenny" },
      { dir: "/srv/job/inner", agent: "claude" as const, account: "work" },
    ];
    const settings = { accounts: configured, pins };
    expect(pinFor(settings, "claude", "/srv/job/api")?.account).toBe("jenny");
    expect(pinFor(settings, "claude", "/srv/job/inner/x")?.account).toBe("work");
    expect(pinFor(settings, "claude", "/srv/jobs")).toBeUndefined();
    expect(pinFor(settings, "codex", "/srv/job")).toBeUndefined();
    expect(accountDisabled({ accounts: configured, defaultsOff: ["claude"] }, "claude", "default")).toBe(true);
    expect(accountDisabled({ accounts: configured, defaultsOff: ["claude"] }, "claude", "jenny")).toBe(false);
    await expect(routeNew("claude", settings, { cwd: "/srv/job/api", skip: ["jenny"] })).rejects.toThrow(
      "/srv/job is pinned to claude account jenny, which is at its limit",
    );
  });

  test("--account picks by name and rejects an unknown one", () => {
    expect(chooseRoute("claude", accounts, configured, now, "jenny").env).toEqual({
      CLAUDE_CONFIG_DIR: join(home, "jenny"),
    });
    expect(() => chooseRoute("claude", accounts, configured, now, "nobody")).toThrow("no claude account nobody");
  });

  test("Claude's default account runs with the config dir variable taken away, another agent's with none set", () => {
    const route = chooseRoute("claude", accounts, configured, now, "default");
    expect(route).toEqual({ name: "default", env: {}, unset: "CLAUDE_CONFIG_DIR" });
    expect(routed(["claude", "-p"], route)).toEqual(["env", "-u", "CLAUDE_CONFIG_DIR", "claude", "-p"]);
    const codex: QuotaAccount = { agent: "codex", name: "default", windows: [], source: "none" };
    expect(chooseRoute("codex", [codex], [], now)).toEqual({ name: "default", env: {} });
    expect(routed(["codex"], {})).toEqual(["codex"]);
  });

  test("a single login with no configured accounts needs no pin", () => {
    expect(chooseRoute("claude", [{ agent: "claude", windows: [], source: "none" }], [], now)).toEqual({ env: {} });
  });

  test("accounts a failed run already hit its limit on are skipped", () => {
    expect(chooseRoute("claude", accounts, configured, now, undefined, ["work"]).name).toBe("jenny");
  });

  test("an account left open that this run already tried is not reported as at its limit", () => {
    // A limit that refuses one model leaves the account open, so after this run tried it only the others are spent.
    const mixed = [claude("jenny", [100, 20]), claude("work", [0])];
    expect(() => chooseRoute("claude", mixed, configured, now, undefined, ["work"])).toThrow(
      `every other claude account is at its limit until ${new Date(later).toISOString()}`,
    );
    expect(() => chooseRoute("claude", mixed, configured, now)).not.toThrow();
  });

  test("a full OpenCode Go window never refuses an opencode start, a recorded limit does", () => {
    const go: QuotaAccount = {
      agent: "opencode",
      windows: [{ label: "mo", percent: 100, resetsAt: later }],
      source: "opencode-go",
    };
    expect(chooseRoute("opencode", [go], [], now)).toEqual({ env: {} });
    expect(chooseRoute("opencode", [go], [], now, "default")).toEqual({ env: {} });
    expect(() => chooseRoute("opencode", [{ ...go, spentUntil: later }], [], now)).toThrow(
      "every opencode account is at its limit",
    );
  });

  test("a spent number-less Muse is not chosen", () => {
    const muse: QuotaAccount = { agent: "muse", windows: [], spentUntil: later, source: "none" };
    expect(() => chooseRoute("muse", [muse], [], now)).toThrow("every muse account is at its limit");
  });

  test("Pi accounts route by their own agent dir", () => {
    const configuredPi: Account[] = [{ agent: "pi", name: "work", home: join(home, "pi-work") }];
    const rows: QuotaAccount[] = [
      { agent: "pi", name: "default", windows: [], source: "none" },
      { agent: "pi", name: "work", windows: [], source: "none" },
    ];
    expect(chooseRoute("pi", rows, configuredPi, now, "work")).toEqual({
      name: "work",
      env: { PI_CODING_AGENT_DIR: join(home, "pi-work") },
    });
    expect(chooseRoute("pi", rows, configuredPi, now, "default")).toEqual({ name: "default", env: {} });
  });
});

describe("automatic provider routing", () => {
  const settings = {
    accounts: [],
    agents: { codex: [process.execPath], muse: [process.execPath], opencode: [], agy: [] },
  };
  const spent = [claude("default", [100]), claude("work", [100])];

  test("an uncertain launch is never replayed on another provider", async () => {
    const calls: string[] = [];
    await expect(
      withProviderFallback({ agent: "codex", route: { env: {} } }, settings, { cwd: "/work" }, async ({ agent }) => {
        calls.push(agent);
        throw new Error("could not register the running session");
      }),
    ).rejects.toThrow("could not register");
    expect(calls).toEqual(["codex"]);
  });

  test("a fresh Claude task tries the provider with the most allowance before the rest", async () => {
    const read = spyOn(quota, "readQuota").mockResolvedValue([
      { agent: "codex", windows: [{ label: "wk", percent: 10 }], source: "codex-daemon" },
      { agent: "muse", windows: [{ label: "wk", percent: 20 }], source: "muse-usage" },
    ]);
    try {
      const calls: string[] = [];
      const route: typeof routeNew = async (agent, _, options) => {
        calls.push(agent);
        if (agent === "claude") {
          expect(options?.model).toBe("sonnet");
          return chooseRoute(agent, spent, [], now);
        }
        expect(options?.model).toBeUndefined();
        expect(options).toMatchObject({ cwd: "/work", now, fallback: true });
        if (agent === "codex") throw new Error("all Codex accounts are spent");
        return { env: {}, name: "available" };
      };
      expect(await routeForStart("claude", settings, { cwd: "/work", now, model: "sonnet" }, route)).toEqual({
        agent: "muse",
        route: { name: "available", env: {} },
      });
      expect(calls).toEqual(["claude", "codex", "muse"]);
    } finally {
      read.mockRestore();
    }
  });

  test("auto chooses the provider with the most allowance and says why the rest could not start", async () => {
    const auto = {
      ...settings,
      agents: {
        claude: [process.execPath],
        codex: [process.execPath],
        muse: [process.execPath],
        opencode: [],
        agy: [],
        pi: [],
      },
    };
    const read = spyOn(quota, "readQuota").mockResolvedValue([
      { agent: "claude", windows: [{ label: "wk", percent: 50 }], source: "claude-usage" },
      { agent: "codex", windows: [{ label: "wk", percent: 10 }], source: "codex-daemon" },
      { agent: "muse", windows: [{ label: "wk", percent: 20 }], source: "muse-usage" },
    ]);
    try {
      const calls: string[] = [];
      const route: typeof routeNew = async (agent, _, options) => {
        calls.push(`${agent}:${options?.fallback === true}`);
        if (agent === "claude") return chooseRoute(agent, spent, [], now);
        if (agent === "codex") throw new Error("all Codex accounts are spent");
        return { env: {}, name: "available" };
      };
      expect(await routeForStart("auto", auto, { cwd: "/work", now }, route)).toEqual({
        agent: "muse",
        route: { name: "available", env: {} },
      });
      // Usage orders the providers: Codex has the most headroom, then Muse, then Claude.
      expect(calls).toEqual(["codex:true", "muse:true"]);
      expect(
        (await routeForStart("auto", auto, { cwd: "/work", now }, async () => ({ env: {}, name: "x" }))).agent,
      ).toBe("codex");
      await expect(
        routeForStart("auto", auto, { cwd: "/work", now }, async () => {
          throw new Error("spent");
        }),
      ).rejects.toThrow("no agent can start");
      await expect(routeForStart("auto", auto, { cwd: "/work", requested: "work" }, route)).rejects.toThrow(
        "auto picks the account itself",
      );
    } finally {
      read.mockRestore();
    }
  });

  test("a fresh task preserves explicit account and directory pins, and reports non-quota failures", async () => {
    const route: typeof routeNew = async (agent) => chooseRoute(agent, spent, [], now);
    await expect(routeForStart("claude", settings, { cwd: "/work", requested: "work" }, route)).rejects.toThrow(
      "at its limit",
    );
    await expect(
      routeForStart(
        "claude",
        { ...settings, pins: [{ dir: "/work", agent: "claude", account: "work" }] },
        { cwd: "/work" },
        route,
      ),
    ).rejects.toThrow("at its limit");
    await expect(
      routeForStart("claude", settings, { cwd: "/work" }, async () => {
        throw new Error("sign-in required");
      }),
    ).rejects.toThrow("sign-in required");
  });

  test("a refused Codex session can fall back to Claude when Claude has allowance", async () => {
    const read = spyOn(quota, "readQuota").mockResolvedValue([
      { agent: "claude", windows: [{ label: "5h", percent: 10 }], source: "claude-usage" },
      { agent: "codex", windows: [{ label: "wk", percent: 100 }], source: "codex-daemon" },
    ]);
    try {
      const withClaude = {
        ...settings,
        agents: { ...settings.agents, claude: [process.execPath], pi: [] },
      };
      expect(await routeAfterLimit("codex", withClaude, { cwd: "/work", now, skip: ["default"] })).toEqual({
        agent: "claude",
        route: { env: {} },
      });
    } finally {
      read.mockRestore();
    }
  });

  test("a disabled or spent default Pi account is not started", async () => {
    const read = spyOn(quota, "readQuota").mockResolvedValue([
      { agent: "pi", windows: [], source: "none", spentUntil: later },
    ]);
    try {
      await expect(routeNew("pi", { ...defaults, defaultsOff: ["pi"] }, { now })).rejects.toThrow(
        "every pi account is disabled",
      );
      await expect(routeNew("pi", defaults, { now })).rejects.toThrow("every pi account is at its limit");
    } finally {
      read.mockRestore();
    }
  });

  test("automatic agy needs available quota for the Gemini model it would launch", async () => {
    const row: QuotaAccount = {
      agent: "agy",
      source: "agy-statusline",
      windows: [{ label: "3p-weekly", percent: 20 }],
    };
    const read = spyOn(quota, "readQuota").mockResolvedValue([row]);
    try {
      const ask = () => routeNew("agy", settings, { cwd: "/work", now, fallback: true });
      await expect(ask()).rejects.toThrow("confirmed allowance");
      row.agyGroup = "gemini";
      await expect(ask()).rejects.toThrow("confirmed allowance");
      row.windows.push({ label: "gemini-weekly", percent: 100, resetsAt: later });
      await expect(ask()).rejects.toThrow("at its limit");
      row.windows[1] = { label: "gemini-weekly", percent: 50, resetsAt: later };
      expect(await ask()).toEqual({ env: {} });
    } finally {
      read.mockRestore();
    }
  });

  test("a refused session skips uninstalled and disabled commands and respects permitted destinations", async () => {
    const read = spyOn(quota, "readQuota").mockResolvedValue([
      { agent: "opencode", windows: [{ label: "5h", percent: 40 }], source: "opencode-go" },
      {
        agent: "agy",
        windows: [{ label: "gemini-weekly", percent: 20 }],
        source: "agy-statusline",
        agyGroup: "gemini",
      },
    ]);
    try {
      const chosen: string[] = [];
      const route: typeof routeNew = async (agent) => {
        chosen.push(agent);
        return { env: {} };
      };
      const available = {
        ...settings,
        agents: { codex: ["/missing/kiln-codex"], muse: [], opencode: [process.execPath], agy: [process.execPath] },
      };
      const options = { cwd: "/work", now, skip: ["default"] };
      expect((await routeAfterLimit("claude", available, options, route)).agent).toBe("agy");
      expect(chosen).toEqual(["claude", "agy"]);
      await expect(routeAfterLimit("claude", available, { ...options, fallbacks: ["codex"] }, route)).rejects.toThrow(
        "command unavailable",
      );
    } finally {
      read.mockRestore();
    }
  });
});
