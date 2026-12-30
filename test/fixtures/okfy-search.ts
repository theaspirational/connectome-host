/**
 * OKFy's real okfy_query handler for tests of the notes search, in one Python process for any number of bundles.
 * Needs OKFY_PUBLICATION_PYTHON (a Python that has okfy and okfy_mcp); without it the callers skip.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { SearchFailedError, type OkfyQuery } from '../../extensions/bundle-memory/notes-scope.js';

export const OKFY_PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
if (OKFY_PYTHON && !existsSync(OKFY_PYTHON)) throw new Error('OKFY_PUBLICATION_PYTHON names no file');

// A bundle without meta/ is enough: the target is made here and not looked up.
const SERVER = `
import json, sys
from pathlib import Path
from types import SimpleNamespace
from okfy.bundle import Bundle
from okfy_mcp.handlers import h_query, safe_call
for line in sys.stdin:
    root, args = json.loads(line)
    if 'type' in args: args['type_'] = args.pop('type')
    if isinstance(args.get('exclude_type'), str):  # the published tool takes a list only, which the handler below it does not say
        print(json.dumps({'error': 'E', 'message': 'exclude_type is a list'}), flush=True); continue
    print(json.dumps(safe_call(h_query, SimpleNamespace(is_workspace=False, bundle=Bundle(Path(root)), path=Path(root)), **args)), flush=True)
`;

let child: ChildProcessWithoutNullStreams | undefined;
const waiting: Array<(line: string) => void> = [];

/** okfy_query of the bundle at `root`, as memory-tools.ts asks it. */
export const okfyQuery = (root: string): OkfyQuery => async input => {
  if (!child) {
    child = spawn(OKFY_PYTHON, ['-B', '-c', SERVER]);
    child.stderr.pipe(process.stderr);
    createInterface({ input: child.stdout }).on('line', line => waiting.shift()!(line));
    child.on('close', () => { for (const answer of waiting.splice(0)) answer('{"error": "E", "message": "the test process ended"}'); });
  }
  const answer = JSON.parse(await new Promise<string>(resolve => {
    waiting.push(resolve);
    child!.stdin.write(`${JSON.stringify([root, input])}\n`);
  })) as Record<string, unknown>;
  if (answer.error) throw new SearchFailedError(`OKFy: ${String(answer.message)}`);
  return answer;
};

/** For afterAll. */
export function stopOkfy(): void {
  child?.stdin.end();
  child = undefined;
}
