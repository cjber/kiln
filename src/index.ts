import { syncBundledSkills } from "./bundled-skills";
import { runCli } from "./cli";
import { loadSettings, type Settings } from "./settings";

const cliResult = await runCli(process.argv.slice(2));
if (typeof cliResult === "number") process.exit(cliResult);

// A broken settings file is reported before the TUI takes the screen, not as a silent fallback to defaults.
let settings: Settings;
try {
  settings = loadSettings();
} catch (error) {
  console.error(`kiln: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const skillProblems = syncBundledSkills();
// A missing browser or a typo in dashboard_window must not stop kiln, so a failed spawn is dropped.
void import("./dashboard-open").then(({ openDashboard }) => openDashboard(settings.dashboardWindow)).catch(() => {});
const { runKilnApp } = await import("./app");
const { quit, done } = runKilnApp({
  initialSettings: settings,
  initialNotice: skillProblems.join("; "),
  ...(cliResult === "orchestrator" ? { initialView: "orchestrator" as const } : {}),
});
process.once("SIGINT", () => quit());
process.once("SIGTERM", () => quit());
process.once("SIGHUP", () => quit());
process.exit(await done);
