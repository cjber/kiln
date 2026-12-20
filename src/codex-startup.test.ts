import { expect, test } from "bun:test";

import { codexStartupBlocker } from "./codex-startup";

test("only Codex's own startup prompts are blockers", () => {
  expect(
    codexStartupBlocker(
      "Folder access\n\nTrust this folder? Codex can read, edit, and run files here, subject to your permission settings.\nTrust and continue",
    ),
  ).toEqual({
    kind: "workspace-trust",
    reason: "Codex is waiting at the workspace trust prompt; answer it in a Codex terminal in this folder",
  });
  expect(
    codexStartupBlocker(
      "Hooks need review\n2 hooks are new or changed.\nTrust all and continue\nContinue without trusting (hooks won't run)",
    ),
  ).toEqual({
    kind: "hooks",
    reason: "Codex is waiting at the hook review prompt; review its hooks in a Codex terminal before retrying",
  });
  expect(
    codexStartupBlocker(
      "Background server has incompatible feature settings\nRestart with these settings\nRun without daemon this time",
    ),
  ).toEqual({
    kind: "daemon",
    reason: "Codex is waiting at the daemon compatibility prompt; choose how to restart its background server",
  });
  expect(codexStartupBlocker("Codex couldn't start because another Codex process is using its local data.")).toEqual({
    kind: "daemon-conflict",
    reason: "another Codex process is using its local data; close that Codex process before retrying",
  });
  expect(codexStartupBlocker("Working on the task\nTrust is important\nHooks ran 3 commands")).toBeUndefined();
  expect(codexStartupBlocker("Review which hooks need review before merging this PR")).toBeUndefined();
  expect(
    codexStartupBlocker("Our prompt quotes Trust this folder? Codex can read, edit, and run files here."),
  ).toBeUndefined();
});
