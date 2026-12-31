import { join } from 'node:path';

/** What `service install` writes and the supervisor reads. The same rule as contract.ts: added fields keep `v: 1`. */
export interface WindowsUnit {
  v: 1;
  name: string;
  /** The runtime, the install's start.js, the recipe and the host's flags. */
  argv: string[];
  workingDirectory: string;
  dataDir: string;
  log: string;
}

export function windowsUnitDir(home: string, env: Record<string, string | undefined> = process.env): string {
  return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'connectome', 'services');
}

export function readWindowsUnit(text: string): WindowsUnit | { why: string } {
  let unit: Partial<WindowsUnit> | null;
  try {
    unit = JSON.parse(text) as Partial<WindowsUnit> | null;
  } catch {
    return { why: 'it isn\'t JSON' };
  }
  const words = (value: unknown): boolean => typeof value === 'string' && value !== '';
  if (unit?.v !== 1) return { why: 'it has a version this release doesn\'t know' };
  if (!Array.isArray(unit.argv) || unit.argv.length < 3 || !unit.argv.every(words) || !words(unit.name) ||
    !words(unit.workingDirectory) || !words(unit.dataDir) || !words(unit.log)) {
    return { why: 'a field that service install writes is missing or isn\'t what it writes' };
  }
  return unit as WindowsUnit;
}
