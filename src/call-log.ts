import { appendFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** As headless.log's, and about what the call ledger and /bug read back. */
export const CALL_LOG_MAX_BYTES = 64 * 1024 * 1024;

/** Where a writer's rows go. */
export interface CallLog {
  /** The file the next row goes to. */
  readonly path: string;
  append(line: string): void;
}

/** A log that stays in the one file. */
export function fileCallLog(path: string): CallLog {
  return { path, append: (line) => appendFileSync(path, line) };
}

/** One process's call log, which all its writers share. The row that takes a
 *  file to `maxBytes` is its last, so a file ends at most one row (16 MiB)
 *  past that, and `path` never changes between a writer's look at it and its
 *  next append: appends are synchronous, and only an append moves it. Every
 *  file is named `llm-calls.<iso>.jsonl` by the time it was begun, and the
 *  names sort in the order of writing, even if the clock steps back. */
export class RotatingCallLog implements CallLog {
  /** This process's files, oldest first. One nothing was written to isn't on disk. */
  readonly paths: string[] = [];
  private begunAt = 0;

  constructor(private readonly dataDir: string, private readonly maxBytes = CALL_LOG_MAX_BYTES) {
    this.begin();
  }

  get path(): string {
    return this.paths[this.paths.length - 1]!;
  }

  append(line: string): void {
    appendFileSync(this.path, line);
    let size = 0;
    // The row is written: a failed look at the size mustn't say otherwise.
    try { size = statSync(this.path).size; } catch { }
    if (size >= this.maxBytes) this.begin();
  }

  private begin(): void {
    this.begunAt = Math.max(Date.now(), this.begunAt + 1);
    this.paths.push(join(this.dataDir, `llm-calls.${new Date(this.begunAt).toISOString().replace(/[:.]/g, '-')}.jsonl`));
  }
}
