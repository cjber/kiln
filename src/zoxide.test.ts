import { expect, test } from "bun:test";
import { suggestedDirectories } from "./zoxide";

test("the directories the user is in lead the picker in order, each listed once", () => {
  expect(suggestedDirectories(["/work/b", "/work/c"], ["/work/a", "/work/b", "/work/c"])).toEqual([
    "/work/b",
    "/work/c",
    "/work/a",
  ]);
  expect(suggestedDirectories(["/work/new", "/work/new"], [])).toEqual(["/work/new"]);
});
