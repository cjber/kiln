import { expect, test } from "bun:test";
import { claudeCloudLink } from "./cloud-links";

test("phone handoffs accept only Claude session ids, never paths", () => {
  expect(claudeCloudLink("cse_example")).toBe("https://claude.ai/code/cse_example");
  expect(claudeCloudLink("../../outside")).toBeUndefined();
});
