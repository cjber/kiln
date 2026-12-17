/** zoxide's own ranking, best first. Without zoxide the picker simply starts empty and takes a typed path. */
export function rankedDirectories(): string[] {
  if (!Bun.which("zoxide")) return [];
  const listed = Bun.spawnSync(["zoxide", "query", "--list"], { stdout: "pipe", stderr: "ignore" });
  return listed.exitCode === 0 ? listed.stdout.toString().split("\n").filter(Boolean) : [];
}

/** The directories the picker offers: where the user already is first, then zoxide's ranking without it repeated. */
export function suggestedDirectories(here: string, ranked: readonly string[]): string[] {
  return [here, ...ranked.filter((directory) => directory !== here)];
}

export function recordDirectory(path: string): void {
  if (Bun.which("zoxide")) Bun.spawnSync(["zoxide", "add", "--", path], { stderr: "ignore" });
}
