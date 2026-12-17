import { expect, test } from "bun:test";
import { suggestedDirectories } from "./zoxide";

test("the directory the user is in leads the picker and is not listed twice", () => {
  expect(suggestedDirectories("/work/b", ["/work/a", "/work/b", "/work/c"])).toEqual(["/work/b", "/work/a", "/work/c"]);
  expect(suggestedDirectories("/work/new", [])).toEqual(["/work/new"]);
});
