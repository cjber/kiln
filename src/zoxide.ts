/** zoxide's own ranking, best first. Without zoxide the picker simply starts empty and takes a typed path. */
export function rankedDirectories(): string[] {
  if (!Bun.which("zoxide")) return [];
  const listed = Bun.spawnSync(["zoxide", "query", "--list"], { stdout: "pipe", stderr: "ignore" });
  return listed.exitCode === 0 ? listed.stdout.toString().split("\n").filter(Boolean) : [];
}

/** The directories the picker offers: where the user already is first, in order, then zoxide's ranking, each once. */
export function suggestedDirectories(here: readonly string[], ranked: readonly string[]): string[] {
  return [...new Set([...here, ...ranked])];
}

export function recordDirectory(path: string): void {
  if (Bun.which("zoxide")) Bun.spawnSync(["zoxide", "add", "--", path], { stderr: "ignore" });
}
