import { statSync } from "node:fs";
import { basename, normalize } from "node:path";

/**
 * A file a conversation names, as the phone shows it. `host` files come through the phone server: a path on this
 * computer, or a GitHub file fetched with this computer's own `gh` login. `web` images the phone loads itself.
 */
export type SharedFile = { ref: string; name: string; image: boolean; via: "host" | "web" };

const imageName = /\.(?:png|jpe?g|webp|gif)$/i;
/** An absolute image path written in text; the character before it keeps a URL's path from matching. */
const imagePath = /(?<![\w.~:/-])\/[^\s'"`<>()[\]{}|,;*]+\.(?:png|jpe?g|webp|gif)\b/gi;
/** What `imagePath` runs over: one run of path characters at a time, and none longer than a path. */
const pathRun = /(?<![^\s'"`<>()[\]{}|,;*])[^\s'"`<>()[\]{}|,;*]{1,1024}(?![^\s'"`<>()[\]{}|,;*])/g;
// Bounded runs keep a long blob of text (a minified file, base64) from taking quadratic time to scan.
const markdownImage = /!\[[^\]]{0,1024}\]\(\s{0,64}<?([^)\s>]{1,2048})>?(?:\s+"[^"]{0,1024}")?\s{0,64}\)/g;
const githubName = /^[A-Za-z0-9_.-]+$/;

/** A file in a GitHub repository named by a URL: its owner, repository, and the ref and path segments after them. */
export function githubFile(url: string): { owner: string; repo: string; rest: string[] } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) return undefined;
  const parts = parsed.pathname.split("/").slice(1);
  let found: string[] | undefined;
  if (parsed.hostname === "github.com" && (parts[2] === "blob" || parts[2] === "raw"))
    found = [parts[0] ?? "", parts[1] ?? "", ...parts.slice(3)];
  else if (parsed.hostname === "raw.githubusercontent.com") found = parts;
  if (!found) return undefined;
  const [owner = "", repo = "", ...rest] = found;
  if (!githubName.test(owner) || !githubName.test(repo) || rest.length < 2) return undefined;
  // URL parsing has already resolved `..` and percent-encoded `{`, which `gh api` would read as a placeholder.
  if (rest.some((part) => !part)) return undefined;
  return { owner, repo, rest };
}

const fileName = (path: string) => {
  const name = basename(path);
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
};

/** A path or URL as a shared file, or undefined when kiln neither serves it nor lets the phone load it. */
export function sharedFile(ref: string, sent = false): SharedFile | undefined {
  if (ref.startsWith("/")) {
    // A path is served only as written in full, so `..` or a doubled slash never names some other file.
    if (normalize(ref) !== ref) return undefined;
    const image = imageName.test(ref);
    return image || sent ? { ref, name: basename(ref), image, via: "host" } : undefined;
  }
  // A file the agent sends is on this computer; only a Markdown image may be a URL.
  if (sent || !ref.startsWith("https://")) return undefined;
  const url = URL.parse(ref);
  if (!url) return undefined;
  const name = fileName(url.pathname) || "image";
  return { ref, name, image: true, via: githubFile(ref) ? "host" : "web" };
}

/** The images text names: Markdown images and absolute image paths. */
export function textFiles(text: string): SharedFile[] {
  const refs = [
    ...[...text.matchAll(markdownImage)].map((match) => match[1] ?? ""),
    ...[...text.matchAll(pathRun)].flatMap((run) => [...run[0].matchAll(imagePath)].map((match) => match[0])),
  ];
  return unique(refs.flatMap((ref) => sharedFile(ref) ?? []));
}

/** The files a `SendUserFile` call sends: any file, image or not. */
export function sentFiles(input: Record<string, unknown>): SharedFile[] {
  const files = Array.isArray(input.files) ? input.files : [];
  return unique(files.flatMap((path) => (typeof path === "string" ? (sharedFile(path, true) ?? []) : [])));
}

function unique(files: SharedFile[]): SharedFile[] {
  const seen = new Set<string>();
  return files.filter((file) => !seen.has(file.ref) && seen.add(file.ref));
}

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** What the phone is shown: a path that is not on this computer now is left out. */
export const present = (files: readonly SharedFile[]) =>
  files.filter((file) => !file.ref.startsWith("/") || isFile(file.ref));

/** The longest side of an image the phone is sent. */
const imageSide = 2048;
/** A download the phone may take. */
export const downloadLimit = 100 * 1024 * 1024;
/** What a GitHub file may weigh before it is downscaled. */
const fetchLimit = 25 * 1024 * 1024;

export type Served =
  | { kind: "image"; bytes: Uint8Array }
  | { kind: "download"; path: string; name: string }
  | { kind: "refused"; status: number; error: string };

/** Images already downscaled, newest last, so a phone scrolling back does not decode them again. */
const scaled = new Map<string, Uint8Array>();
const scaledLimit = 64 * 1024 * 1024;
let scaledBytes = 0;

function remember(key: string, bytes: Uint8Array) {
  scaled.set(key, bytes);
  scaledBytes += bytes.length;
  for (const [old, value] of scaled) {
    if (scaledBytes <= scaledLimit) break;
    scaled.delete(old);
    scaledBytes -= value.length;
  }
}

/** Downscaled and re-encoded, which also refuses anything that does not decode as an image. */
async function downscale(input: string | Uint8Array): Promise<Uint8Array | undefined> {
  try {
    return await new Bun.Image(input, { maxPixels: 100_000_000 })
      .resize(imageSide, imageSide, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 85 })
      .bytes();
  } catch {
    return undefined;
  }
}

type Run = (args: string[]) => Promise<Uint8Array | undefined>;

const gh: Run = async (args) => {
  const child = Bun.spawn(["gh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => child.kill(), 20_000);
  try {
    const bytes = await new Response(child.stdout).bytes();
    return (await child.exited) === 0 && bytes.length <= fetchLimit ? bytes : undefined;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * A GitHub file's bytes through `gh`, so the login never leaves this computer. A blob URL does not say where a
 * branch name with slashes ends, so each split of the first segments is tried as the ref, shortest first.
 */
export async function githubBytes(url: string, run: Run = gh): Promise<Uint8Array | undefined> {
  const file = githubFile(url);
  if (!file) return undefined;
  for (let split = 1; split < file.rest.length && split <= 4; split++) {
    let ref: string;
    try {
      ref = decodeURIComponent(file.rest.slice(0, split).join("/"));
    } catch {
      return undefined;
    }
    const path = file.rest.slice(split).join("/");
    const bytes = await run([
      "api",
      "-H",
      "Accept: application/vnd.github.raw",
      `repos/${file.owner}/${file.repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
    ]);
    if (bytes) return bytes;
  }
  return undefined;
}

/** The body for one file a session named; the caller has already checked that it did. */
export async function serveFile(file: SharedFile, run: Run = gh): Promise<Served> {
  if (file.via !== "host") return { kind: "refused", status: 400, error: "The phone loads that image itself" };
  if (!file.ref.startsWith("/")) {
    const cached = scaled.get(file.ref);
    if (cached) return { kind: "image", bytes: cached };
    const fetched = await githubBytes(file.ref, run);
    if (!fetched) return { kind: "refused", status: 502, error: "GitHub did not return that image" };
    const bytes = await downscale(fetched);
    if (!bytes) return { kind: "refused", status: 415, error: "That is not an image kiln can show" };
    remember(file.ref, bytes);
    return { kind: "image", bytes };
  }
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(file.ref);
  } catch {
    return { kind: "refused", status: 404, error: "That file is no longer on this computer" };
  }
  if (!info.isFile()) return { kind: "refused", status: 404, error: "That file is no longer on this computer" };
  if (!file.image) {
    if (info.size > downloadLimit)
      return { kind: "refused", status: 413, error: "Files over 100 MB stay on the computer" };
    return { kind: "download", path: file.ref, name: file.name };
  }
  const key = `${file.ref}:${info.mtimeMs}:${info.size}`;
  const cached = scaled.get(key);
  if (cached) return { kind: "image", bytes: cached };
  const bytes = await downscale(file.ref);
  if (!bytes) return { kind: "refused", status: 415, error: "That is not an image kiln can show" };
  remember(key, bytes);
  return { kind: "image", bytes };
}
