import { readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { availableMemory } from "./room";

const MIB = 1024 * 1024;
const POWER_SUPPLY = "/sys/class/power_supply";

function readSysfs(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

function batteryLevel(): number | undefined {
  let entries: string[];
  try {
    entries = readdirSync(POWER_SUPPLY);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const path = `${POWER_SUPPLY}/${entry}`;
    if (
      readSysfs(`${path}/scope`) === "Device" ||
      readSysfs(`${path}/type`) !== "Battery" ||
      readSysfs(`${path}/status`) !== "Discharging"
    )
      continue;
    const capacity = readSysfs(`${path}/capacity`);
    if (!capacity) continue;
    const value = Number(capacity);
    if (Number.isFinite(value)) return value;
  }
  return undefined;
}

export function capacity(): {
  device: number;
  memory: number;
  disk: number;
  cores: number;
  busy: number;
  battery?: number;
} {
  const filesystem = statfsSync(process.cwd());
  const battery = batteryLevel();
  return {
    device: statSync(".").dev,
    memory: availableMemory() / MIB,
    disk: (Number(filesystem.bavail) * Number(filesystem.bsize)) / MIB,
    cores: availableParallelism(),
    busy: loadavg()[0],
    ...(battery === undefined ? {} : { battery }),
  };
}
