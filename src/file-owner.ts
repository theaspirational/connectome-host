import type { BigIntStats, Stats } from 'node:fs';

/** Windows' stat has no owner and no real mode. Who may open a file there is what the access list of its directory says, and
 *  that of a user's profile, where an install keeps everything, names that user, the system and the administrators. So what
 *  POSIX asks of a stat passes there. */
const WINDOWS = process.platform === 'win32';

/** Whether the file is this process's user's. */
export const isOwn = (stat: Stats | BigIntStats): boolean => WINDOWS || Number(stat.uid) === process.getuid?.();

/** Whether the mode has any of `bits`. */
export const modeAllows = (stat: Stats, bits: number): boolean => !WINDOWS && (stat.mode & bits) !== 0;

/** Whether the mode is exactly `mode`. */
export const hasMode = (stat: Stats, mode: number): boolean => WINDOWS || (stat.mode & 0o7777) === mode;
