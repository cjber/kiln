import { runKilnApp } from "../src/app";
import type { Session } from "../src/sessions";
import { defaults } from "../src/settings";

const state = Bun.env.KILN_E2E_SESSIONS;
if (!state) throw new Error("KILN_E2E_SESSIONS is required");
const { done } = runKilnApp({
  initialSettings: { ...defaults, cloud: false, notifications: false },
  loadQuota: async () => [],
  loadSessions: async () => (await Bun.file(state).json()) as Session[],
});
process.exitCode = await done;
