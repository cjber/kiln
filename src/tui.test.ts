import { expect, test } from "bun:test";
import { createKeyReader } from "tui";
import { displayWidth, isTyped, padToWidth, shifted } from "./tui";

test("displayWidth counts wide CJK and fullwidth characters as two columns", () => {
  expect(displayWidth("abc")).toBe(3);
  expect(displayWidth("日本語")).toBe(6);
  expect(displayWidth("a日本b")).toBe(6);
  expect(displayWidth("ｆｕｌｌ")).toBe(8);
});

test("padToWidth pads by columns, not code units", () => {
  expect(padToWidth("日本語", 8)).toBe("日本語  ");
  expect(padToWidth("abc", 3)).toBe("abc");
  expect(padToWidth("abc", 1)).toBe("abc");
});

test("displayWidth counts emoji presentation symbols as two columns", () => {
  expect(displayWidth("Ship 🚀 the release notes ✅")).toBe(28);
  expect(displayWidth("⌚☀️")).toBe(4);
});

test("a capital letter counts as shifted whether or not the terminal reports Shift", () => {
  const [plain, kitty, lower, digit] = createKeyReader().read("G\x1b[103;2uga1");
  expect([plain, kitty, lower, digit].map((key) => key && shifted(key))).toEqual([true, true, false, false]);
});

test("pointer motion and focus changes are not typed keys", () => {
  const keys = createKeyReader().read("\x1b[<35;10;5M\x1b[Ix");
  expect(keys.map((key) => [key.name, isTyped(key)])).toEqual([
    ["mouse", false],
    ["focus", false],
    ["char", true],
  ]);
});
