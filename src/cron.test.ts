import { afterEach, expect, test } from "bun:test";
import { lastDue, nextDue, parseCron } from "./cron";

const zone = process.env.TZ;
afterEach(() => {
  process.env.TZ = zone ?? "Etc/UTC";
});
const at = (text: string) => new Date(text).getTime();
const next = (expression: string, from: string) => {
  const due = nextDue(parseCron(expression), at(from));
  return due === undefined ? undefined : new Date(due).toISOString();
};

test("fields take lists, ranges, steps and names", () => {
  expect(next("30 1-23/6 * * *", "2026-12-25T07:30:00Z")).toBe("2026-12-25T13:30:00.000Z");
  expect(next("30 4 * * mon,wed,fri", "2026-12-25T04:30:00Z")).toBe("2026-12-28T04:30:00.000Z");
  expect(next("0 6 * * 1-5", "2026-12-25T06:00:00Z")).toBe("2026-12-28T06:00:00.000Z");
  expect(next("0 0 * * 7", "2026-12-25T00:00:00Z")).toBe("2026-12-27T00:00:00.000Z");
  expect(next("*/20 * * jan *", "2026-12-25T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
  expect(next("0 0 29 2 *", "2026-12-25T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
});

test("with both day fields restricted, either one is due", () => {
  expect(next("0 0 13 * fri", "2026-12-25T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
  expect(next("0 0 13 * fri", "2027-01-08T00:00:00Z")).toBe("2027-01-13T00:00:00.000Z");
});

test("a malformed or impossible expression is refused", () => {
  for (const bad of ["* * * *", "60 * * * *", "* 24 * * *", "5-1 * * * *", "*/0 * * * *", "a * * * *", "1,, * * * *"])
    expect(() => parseCron(bad)).toThrow();
  expect(() => parseCron("0 0 31 2 *")).toThrow("never comes");
});

test("only the latest missed time is due, and only after `since`", () => {
  const cron = parseCron("30 */6 * * *");
  const last = lastDue(cron, at("2026-12-20T00:00:00Z"), at("2026-12-25T13:00:00Z"));
  expect(last).toBe(at("2026-12-25T12:30:00Z"));
  expect(lastDue(cron, at("2026-12-25T12:30:00Z"), at("2026-12-25T13:00:00Z"))).toBeUndefined();
  expect(lastDue(cron, at("2026-12-24T23:00:00Z"), at("2026-12-25T00:10:00Z"))).toBeUndefined();
  expect(lastDue(cron, at("2026-12-24T18:00:00Z"), at("2026-12-25T00:10:00Z"))).toBe(at("2026-12-24T18:30:00Z"));
});

test("a daily run survives the clocks changing, once each day", () => {
  process.env.TZ = "Europe/London";
  // 01:30 does not exist on 28 March 2027, and happens twice on 25 October 2026.
  expect(next("30 1 * * *", "2027-03-27T12:00:00Z")).toBe("2027-03-28T01:30:00.000Z");
  const cron = parseCron("30 1 * * *");
  const first = nextDue(cron, at("2026-10-24T12:00:00Z")) ?? 0;
  expect(nextDue(cron, first)).toBe(at("2026-10-26T01:30:00Z"));
});
