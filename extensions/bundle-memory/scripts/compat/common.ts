// Bundle Memory state compatibility fixture: shared file, process and digest helpers.
// Node builtins only (this file is loaded next to Host trees it does not belong to).
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * Every entry under `dir` (sorted): files by content digest, links by
 * target, directories by name. `LOCK` is listed by type only (Chronicle
 * holds it while open; it is empty).
 */
export function treeDigest(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const rel = relative(dir, p);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) out[rel] = `link:${readlinkSync(p)}`;
      else if (st.isDirectory()) { out[rel + '/'] = 'dir'; walk(p); }
      else out[rel] = `${st.size}:${sha256(readFileSync(p))}`;
    }
  };
  walk(dir);
  return out;
}

/** Differences between two tree digests: added, removed and changed paths. */
export function treeDiff(a: Record<string, string>, b: Record<string, string>): string[] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return keys.filter((k) => a[k] !== b[k]).map((k) => `${a[k] === undefined ? '+' : b[k] === undefined ? '-' : '~'}${k}`);
}

/** The Host's own session store for an agent directory: data/sessions/<active session>. */
export function storePathOf(agentDir: string): string {
  const index = JSON.parse(readFileSync(join(agentDir, 'data/sessions.json'), 'utf8')) as { activeSessionId: string };
  const store = join(agentDir, 'data/sessions', index.activeSessionId);
  if (!index.activeSessionId || !existsSync(join(store, 'MANIFEST'))) throw new Error(`no active session store under ${agentDir}/data`);
  return store;
}

export function git(dir: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' }).trim();
}

/** A clean environment for every child (OKFy stdio, git, the Host CLI). */
export function childEnv(root: string): Record<string, string> {
  return {
    HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', CONNECTOME_UPDATE_CHECK: '0',
  };
}

/**
 * The real Host entry point (`src/index.ts <recipe>`) in batch mode, from the
 * agent directory (Bun reads its `.env`: DATA_DIR, MEMORY_BUNDLE_PATH,
 * OKFY_MEMORY_COMMAND). One stdin line is one ordinary turn on the recipe's
 * mock provider.
 */
export function runHostCli(bun: string, host: string, agentDir: string, recipe: string, input: string, env: Record<string, string>) {
  const r = spawnSync(bun, ['--no-install', join(host, 'src/index.ts'), recipe], {
    cwd: agentDir, env, input, encoding: 'utf8', timeout: 120_000,
  });
  return { status: r.status, signal: r.signal, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** Rebind the path-bound runtime files of a copied agent directory (never its store or bundle). */
export function rebindAgent(agentDir: string, from: string, host: string, okfyPython: string): void {
  const swap = (s: string) => s.split(from).join(agentDir);
  const env = readFileSync(join(agentDir, '.env'), 'utf8');
  writeFileSync(join(agentDir, '.env'), swap(env));
  // The OKFy launcher: this copy's pinned OKFy source, the given (pinned) venv.
  const launcher = readFileSync(join(agentDir, 'okfy-mcp'), 'utf8');
  writeFileSync(join(agentDir, 'okfy-mcp'), swap(launcher).replace(/^exec '[^']+' /m, `exec '${okfyPython}' `), { mode: 0o755 });
  for (const name of ['recipe.json', 'recipe-v1.json']) {
    const p = join(agentDir, name);
    if (!existsSync(p)) continue;
    const r = JSON.parse(swap(readFileSync(p, 'utf8')));
    r.extensions['bundle-memory'].path = join(host, 'extensions/bundle-memory/index.ts');
    writeFileSync(p, JSON.stringify(r, null, 2) + '\n');
  }
}

export function hostCommit(host: string): string {
  const receipt = join(host, '..', 'receipt.json');
  if (existsSync(receipt)) return (JSON.parse(readFileSync(receipt, 'utf8')) as { host: { commit: string } }).host.commit;
  return 'unknown (no receipt.json beside the host tree)';
}

/**
 * Chronicle's authoritative files: the record log, the format MANIFEST, the
 * branch table and the blobs. Chronicle 0.6.0 rewrites its checkpoint files
 * (state.bin, state-indexes.bin) on every open and close, even one that reads
 * nothing and writes nothing, so those are compared logically instead
 * (`logicalDigest`).
 */
export const CHRONICLE_AUTHORITATIVE = (path: string) => /^(MANIFEST|records\.log|branches\.bin|blobs\/)/.test(path);
export const CHRONICLE_CHECKPOINT = (path: string) => /^(state\.bin|state-indexes\.bin|LOCK)$/.test(path);
/** A treeDiff entry's path (without its +/-/~ mark). */
export const diffPath = (entry: string) => entry.slice(1);

/**
 * What the store holds, read through Chronicle itself: its stats, branches,
 * current sequence, and every listed state's value. Opening the store
 * rewrites its checkpoint files: take byte digests before calling this.
 */
export function logicalDigest(JsStore: { open(c: { path: string }): any }, path: string): { digest: string; states: number; sequence: number; perState: Record<string, string> } {
  const s = JsStore.open({ path });
  try {
    const parts: string[] = [JSON.stringify(s.stats()), JSON.stringify(s.listBranches().map((b: { name: string; head: number }) => [b.name, b.head])),
      String(s.currentSequence())];
    const ids = (s.listStates() as Array<{ id: string }>).map((x) => x.id).sort();
    const perState: Record<string, string> = {};
    for (const id of ids) {
      const v: Buffer | null = s.getState(id);
      perState[id] = v === null ? 'null' : sha256(v);
      parts.push(`${id}=${perState[id]}`);
    }
    return { digest: sha256(parts.join('\n')), states: ids.length, sequence: s.currentSequence(), perState };
  } finally { s.close(); }
}
