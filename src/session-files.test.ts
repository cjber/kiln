import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubBytes, githubFile, present, sentFiles, serveFile, sharedFile, textFiles } from "./session-files";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

test("text names Markdown images and absolute image paths, never a URL's path or a relative one", () => {
  const files = textFiles(
    [
      "Saved /home/me/shots/after.png. And ![before](/home/me/shots/before.jpg).",
      "![chart](https://github.com/me/app/blob/main/docs/chart.png?raw=true)",
      "![badge](https://img.shields.io/badge/ok-green.svg) see https://example.com/a/b.png and ./local.png",
      "/home/me/shots/after.png again, /etc/../root/x.png and //host/y.png",
    ].join("\n"),
  );
  expect(files).toEqual([
    { ref: "/home/me/shots/before.jpg", name: "before.jpg", image: true, via: "host" },
    {
      ref: "https://github.com/me/app/blob/main/docs/chart.png?raw=true",
      name: "chart.png",
      image: true,
      via: "host",
    },
    { ref: "https://img.shields.io/badge/ok-green.svg", name: "ok-green.svg", image: true, via: "web" },
    { ref: "/home/me/shots/after.png", name: "after.png", image: true, via: "host" },
  ]);
});

test("a URL that does not parse names nothing, and a long blob of text scans in linear time", () => {
  expect(textFiles("![x](https://[bad) ![y](https://%zz/a.png) ![z](https://) /home/me/a.png")).toEqual([
    { ref: "/home/me/a.png", name: "a.png", image: true, via: "host" },
  ]);
  const started = performance.now();
  textFiles(`${"+/a".repeat(200_000)} ${"![".repeat(100_000)}`);
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("a sent file may be any type, but only a full path on this computer", () => {
  expect(sentFiles({ files: ["/tmp/report.md", "/tmp/shot.webp", "relative.png", "https://x.dev/a.png", 3] })).toEqual([
    { ref: "/tmp/report.md", name: "report.md", image: false, via: "host" },
    { ref: "/tmp/shot.webp", name: "shot.webp", image: true, via: "host" },
  ]);
  // Only a Markdown image is a URL, and only an image is named in text.
  expect(sharedFile("/tmp/report.md")).toBeUndefined();
  expect(sharedFile("http://example.com/a.png")).toBeUndefined();
  expect(sharedFile("/tmp/a/../b.png")).toBeUndefined();
});

test("GitHub file URLs parse to a repository and the segments after it", () => {
  expect(githubFile("https://github.com/me/app/blob/cb/feature/docs/a.png?raw=true")).toEqual({
    owner: "me",
    repo: "app",
    rest: ["cb", "feature", "docs", "a.png"],
  });
  expect(githubFile("https://raw.githubusercontent.com/me/app/main/a.png")).toEqual({
    owner: "me",
    repo: "app",
    rest: ["main", "a.png"],
  });
  for (const url of [
    "https://github.com/me/app/issues/1",
    "https://github.com/user-attachments/assets/abc",
    "https://github.com:444/me/app/blob/main/a.png",
    "https://raw.githubusercontent.com/me/app/main/",
    "http://raw.githubusercontent.com/me/app/main/a.png",
  ])
    expect(githubFile(url)).toBeUndefined();
});

test("a GitHub image is fetched through gh, trying each split for a branch with slashes", async () => {
  const calls: string[][] = [];
  const bytes = await githubBytes("https://github.com/me/app/blob/cb/feature/docs/a.png?raw=true", async (args) => {
    calls.push(args);
    return args[3]?.includes("ref=cb%2Ffeature") ? new Uint8Array([1]) : undefined;
  });
  expect(bytes).toEqual(new Uint8Array([1]));
  expect(calls.map((args) => args[3])).toEqual([
    "repos/me/app/contents/feature/docs/a.png?ref=cb",
    "repos/me/app/contents/docs/a.png?ref=cb%2Ffeature",
  ]);
  expect(
    await githubBytes("https://github.com/me/app/blob/%ZZ/a.png", async () => new Uint8Array([1])),
  ).toBeUndefined();
  expect(calls[0]?.slice(0, 3)).toEqual(["api", "-H", "Accept: application/vnd.github.raw"]);
});

test("images are downscaled to webp, a fake image is refused, and only a sent file downloads", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kiln-files-test-"));
  directories.push(directory);
  const big = join(directory, "big.png");
  const pixel = await new Bun.Image(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ),
  )
    .resize(3000, 1000)
    .png()
    .bytes();
  writeFileSync(big, pixel);
  const served = await serveFile({ ref: big, name: "big.png", image: true, via: "host" });
  if (served.kind !== "image") throw new Error(`not served: ${JSON.stringify(served)}`);
  expect(await new Bun.Image(served.bytes).metadata()).toEqual({ width: 2048, height: 683, format: "webp" });
  const fake = join(directory, "fake.png");
  writeFileSync(fake, "not an image");
  expect(await serveFile({ ref: fake, name: "fake.png", image: true, via: "host" })).toMatchObject({ status: 415 });
  expect(
    await serveFile({ ref: join(directory, "gone.png"), name: "gone.png", image: true, via: "host" }),
  ).toMatchObject({ status: 404 });
  const report = join(directory, "report.md");
  writeFileSync(report, "# report");
  const download = await serveFile({ ref: report, name: "report.md", image: false, via: "host" });
  if (download.kind !== "download") throw new Error(`not served: ${JSON.stringify(download)}`);
  expect(await new Response(download.body).text()).toBe("# report");
  // A link at a named path is refused, so swapping the file for a link cannot serve some other file.
  const link = join(directory, "link.md");
  symlinkSync(report, link);
  expect(await serveFile({ ref: link, name: "link.md", image: false, via: "host" })).toMatchObject({ status: 404 });
  expect(present([{ ref: report, name: "report.md", image: false, via: "host" }])[0]?.version).toMatch(/^[\d.]+:8$/);
  expect(await serveFile({ ref: "https://x.dev/a.png", name: "a.png", image: true, via: "web" })).toMatchObject({
    status: 400,
  });
});
