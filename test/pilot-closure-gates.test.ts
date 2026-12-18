// The Pilot closure scripts (scripts/pilot/closure) fail closed. Each case runs the
// real script, or check.sh's own gate functions, on a small fixture, with a positive
// control beside it, so a FAIL is the mutation's and not the fixture's. Offline: bash,
// git, node, npm and python3 only; nothing is installed or fetched, and Bun is a fake
// that prints what a run would.
// Regressions of the closure check: a gate that read green after a failing command, a test
// gate that ignored the exit and a missing fail count, ambient pip/npm settings that
// moved an install, a closure run against another commit's Host, and the actual-shell
// variables check.sh never forwarded. Also cover candidate code that ran after its
// admission failed (and a partial run that read as the verdict), a stock differential
// that passed an aborted run, a node_modules/.bin link outside custody, and tool
// version probes that read the account's npm config.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const DIR = join(ROOT, 'scripts/pilot/closure');
const CHECK = join(DIR, 'check.sh');
const LIB = join(DIR, 'lib.sh');
const scratch = mkdtempSync(join(tmpdir(), 'pilot-closure-gates-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const fresh = (label: string) => { const d = join(scratch, `${label}-${n++}`); mkdirSync(d, { recursive: true }); return d; };
const which = (cmd: string) => spawnSync('bash', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim();
const PATH = process.env.PATH ?? '/usr/bin:/bin';
const write = (path: string, text: string, mode?: number) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  if (mode) chmodSync(path, mode);
};
const bash = (script: string, env: Record<string, string> = {}) =>
  spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH, ...env } });
const sha256File = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const pins = JSON.parse(readFileSync(join(DIR, 'pins.json'), 'utf8'));

/**
 * A fake bun: answers --version/--revision, and otherwise appends its arguments to
 * `<path>.calls`, prints `output` and exits `code`.
 */
function fakeBun(dir: string, output: string, code = 0): string {
  const path = join(dir, 'fake-bun');
  write(`${path}.out`, output);
  write(path, `#!/bin/bash\ncase "$1" in --version) echo 1.4.4; exit 0;; --revision) echo 1.4.4+fake; exit 0;; esac\n` +
    `echo "$*" >> ${JSON.stringify(`${path}.calls`)}\ncat ${JSON.stringify(`${path}.out`)}\nexit ${code}\n`, 0o755);
  return path;
}
const bunCalls = (bun: string) => existsSync(`${bun}.calls`) ? readFileSync(`${bun}.calls`, 'utf8') : '';

/** A materialized-looking directory: receipt, the closure's own listing, a venv python, a host. */
function materialized(): string {
  const out = fresh('out');
  const base = realpathSync(which('python3'));
  write(join(out, 'receipt.json'), JSON.stringify({ okfy: { repo: '/nonexistent' }, closure: { path: 'fixture' }, host: { commit: 'fixture' },
    python: { base: { path: base, realpath: base, sha256: sha256File(base) } } }));
  const listing = bash(`source ${JSON.stringify(LIB)}; closure_listing "$CLOSURE_DIR"`);
  expect(listing.status).toBe(0);
  write(join(out, 'closure.ls-tree'), listing.stdout);
  mkdirSync(join(out, 'okfy-venv/bin'), { recursive: true });
  symlinkSync(which('python3'), join(out, 'okfy-venv/bin/python'));
  write(join(out, 'host/package.json'), JSON.stringify({ name: 'fixture-host', private: true }));
  return out;
}

/** The real check.sh, as a caller runs it. */
function check(out: string, gates: string[], env: Record<string, string> = {}) {
  const r = spawnSync('bash', [CHECK, out, ...gates], {
    encoding: 'utf8', env: { PATH, PILOT_ALLOW_TOOL_DRIFT: '1', ...env },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * check.sh's own gate functions on a fixture, past admission (which a fixture can't pass:
 * it would need a whole install): what each gate decides from its inputs, and the verdict
 * line for exactly these gates.
 */
function gates(out: string, names: string[], env: Record<string, string> = {}) {
  const r = spawnSync('bash', ['-c', `source ${JSON.stringify(CHECK)}; load_tree "$1"; shift; plan=("$@"); run_gates "$@"; verdict`,
    '_', out, ...names], { encoding: 'utf8', env: { PATH, PILOT_ALLOW_TOOL_DRIFT: '1', ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('check.sh: a gate passes only if every command in it succeeds', () => {
  function withAf(out: string, dist: string) {
    const af = join(out, 'host/node_modules/@animalabs/agent-framework');
    write(join(af, 'package.json'), JSON.stringify({ name: '@animalabs/agent-framework', version: '0.34.0', type: 'module',
      exports: { '.': { bun: './src/index.ts', default: './dist/src/index.js' } } }));
    write(join(af, 'src/index.ts'), 'export class AgentFramework { openPrivateMainRound() {} }\n');
    write(join(af, 'dist/src/index.js'), dist);
    write(join(af, 'dist/src/code-execution/quickjs.wasm'), '');
  }

  test('control: an importable AF dist with the seam passes resolution', () => {
    const out = materialized();
    withAf(out, 'export class AgentFramework { openPrivateMainRound() {} }\n');
    const r = gates(out, ['resolution'], { BUN: fakeBun(out, 'bun: fixture\n') });
    expect(r.stdout).toContain('RESULT resolution pass');
    expect(r.status).toBe(0);
  });

  test('an AF dist that throws on import fails resolution, though the last command (the wasm check) passes', () => {
    const out = materialized();
    withAf(out, 'throw new Error("resolution marker");\n');
    const r = gates(out, ['resolution'], { BUN: fakeBun(out, 'bun: fixture\n') });
    expect(r.stderr).toContain('resolution marker');
    expect(r.stdout).toContain('RESULT resolution FAIL');
    expect(r.stdout).not.toContain('RESULT all pass');
    expect(r.status).toBe(1);
  });

  test('a failing execution gate does not stop the next one, and the run fails', () => {
    const out = materialized();
    withAf(out, 'throw new Error("resolution marker");\n');
    const r = gates(out, ['resolution', 'native-controls'], { BUN: fakeBun(out, ' 5 pass\n 1 skip\n 0 fail\n') });
    expect(r.stdout).toContain('RESULT resolution FAIL');
    expect(r.stdout).toContain('RESULT native-controls pass');
    expect(r.stdout).toContain('RESULT FAIL: 1 gate(s) failed, 0 not run');
    expect(r.status).toBe(1);
  });
});

describe('check.sh: admission runs first, and nothing of the candidate runs after it fails', () => {
  test('a tree that fails host-source: its AF is never imported and Bun never runs a test', () => {
    const out = materialized();
    const mark = join(out, 'imported.mark');
    const af = join(out, 'host/node_modules/@animalabs/agent-framework');
    write(join(af, 'package.json'), JSON.stringify({ name: '@animalabs/agent-framework', version: '0.34.0', type: 'module', exports: { '.': './index.js' } }));
    write(join(af, 'index.js'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(mark)}, 'imported');\n`);
    write(join(out, 'host/.env'), '# synthetic fixture\n');
    const bun = fakeBun(out, ' 5 pass\n 1 skip\n 0 fail\n');
    const r = check(out, ['resolution', 'native-controls', 'stock-differential'], { BUN: bun });
    expect(r.stdout).toContain('RESULT host-source FAIL');
    for (const g of ['tree', 'stack-bytes', 'python', 'resolution', 'native-controls', 'stock-differential']) {
      expect(r.stdout).toContain(`RESULT ${g} NOT RUN (admission gate host-source failed: no candidate code runs)`);
    }
    expect(r.stdout).toContain('RESULT FAIL: 1 gate(s) failed, 6 not run');
    expect(r.status).toBe(1);
    expect(existsSync(mark)).toBe(false);
    expect(bunCalls(bun)).toBe('');
  });

  test('with no gate names: every gate after the failed admission gate is NOT RUN', () => {
    const out = materialized();
    const r = check(out, [], { BUN: fakeBun(out, '') });
    const results = r.stdout.split('\n').filter(l => l.startsWith('RESULT '));
    expect(results[0]).toBe('RESULT host-source FAIL');
    expect(results.slice(1, -1).every(l => l.includes(' NOT RUN '))).toBe(true);
    expect(results).toHaveLength(12);
    expect(r.status).toBe(1);
  });

  test('an unknown gate is refused before any probe or gate', () => {
    const out = materialized();
    const bun = fakeBun(out, '');
    const r = check(out, ['native-controls', 'no-such-gate'], { BUN: bun });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unknown gate no-such-gate');
    expect(r.stdout).not.toContain('RESULT');
  });

  // The plan and the verdict, with every gate replaced by a stub that records it ran.
  function planned(names: string[], failing = '') {
    const log = join(fresh('plan'), 'ran');
    const r = spawnSync('bash', ['-c', `source ${JSON.stringify(CHECK)}
      stub() { echo "$1" >> "$LOG"; [[ "$1" != "$FAILING" ]]; }
      for g in "\${ADMISSION[@]}" "\${EXECUTION[@]}"; do eval "gate_$g() { stub $g; }"; done
      plan_gates "$@"; run_gates "\${plan[@]}"; verdict`, '_', ...names], { encoding: 'utf8', env: { PATH, LOG: log, FAILING: failing } });
    return { ...r, ran: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
  }
  const ADMISSION = ['host-source', 'tree', 'stack-bytes', 'python'];
  const EXECUTION = ['resolution', 'types-host', 'types-bundle-memory', 'native-controls', 'native-okfy', 'pilot-provision', 'stock-differential'];

  test('control: no gate names runs every gate in order, and only that is "all pass"', () => {
    const r = planned([]);
    expect(r.ran).toEqual([...ADMISSION, ...EXECUTION]);
    expect(r.stdout).toContain('RESULT all pass: the candidate is what its pins say');
    expect(r.status).toBe(0);
  });

  test('named execution gates run after the whole admission; passing, they say partial, not all pass', () => {
    const r = planned(['native-okfy', 'resolution', 'native-okfy']);
    expect(r.ran).toEqual([...ADMISSION, 'resolution', 'native-okfy']);
    expect(r.stdout).not.toContain('RESULT all pass');
    expect(r.stdout).toContain('RESULT partial check passes (host-source tree stack-bytes python resolution native-okfy): not the candidate verdict');
    expect(r.status).toBe(0);
  });

  test('an admission gate alone is no verdict either', () => {
    const r = planned(['tree']);
    expect(r.ran).toEqual(ADMISSION);
    expect(r.stdout).toContain('RESULT partial check passes');
    expect(r.stdout).not.toContain('RESULT all pass');
  });

  test('the first failing admission gate stops the run: nothing after it starts', () => {
    const r = planned([], 'stack-bytes');
    expect(r.ran).toEqual(['host-source', 'tree', 'stack-bytes']);
    expect(r.stdout).toContain('RESULT stack-bytes FAIL');
    expect(r.stdout).toContain('RESULT python NOT RUN');
    expect(r.stdout).toContain('RESULT stock-differential NOT RUN');
    expect(r.stdout).toContain('RESULT FAIL: 1 gate(s) failed, 8 not run');
    expect(r.status).toBe(1);
  });

  test('a failing execution gate stops nothing', () => {
    const r = planned([], 'resolution');
    expect(r.ran).toEqual([...ADMISSION, ...EXECUTION]);
    expect(r.stdout).toContain('RESULT FAIL: 1 gate(s) failed, 0 not run');
    expect(r.status).toBe(1);
  });
});

describe('check.sh: a test gate needs exit 0, the exact counts and an explicit "0 fail"', () => {
  for (const [label, output, code, verdict] of [
    ['control: 5 pass, 1 skip, 0 fail, exit 0', ' 5 pass\n 1 skip\n 0 fail\n', 0, 'pass'],
    ['the right counts but a failing exit', ' 5 pass\n 1 skip\n 0 fail\n', 1, 'FAIL'],
    ['no fail count at all (a crashed run)', ' 5 pass\n 1 skip\n', 0, 'FAIL'],
    ['one more skip than the gate expects', ' 5 pass\n 2 skip\n 0 fail\n', 0, 'FAIL'],
    ['a target case missing (4 pass)', ' 4 pass\n 1 skip\n 0 fail\n', 0, 'FAIL'],
    ['two summaries (two runs in one)', ' 5 pass\n 1 skip\n 0 fail\n 5 pass\n 1 skip\n 0 fail\n', 0, 'FAIL'],
  ] as const) {
    test(`${label}: native-controls ${verdict}`, () => {
      const out = materialized();
      const r = gates(out, ['native-controls'], { BUN: fakeBun(out, output, code) });
      expect(r.stdout).toContain(`RESULT native-controls ${verdict}`);
      expect(r.status).toBe(verdict === 'pass' ? 0 : 1);
    });
  }
});

describe('check.sh stock-differential: exactly the listed outcomes, from one complete run', () => {
  type Case = { describe: string; test: string; file: string };
  const h = pins.hostCompatibility as { knownFailures: Case[]; controls: Case[] };
  const line = (outcome: string, t: Case) => `(${outcome}) ${t.describe} > ${t.test} [12.34ms]`;
  const files = new Set([...h.knownFailures, ...h.controls].map(t => t.file)).size;
  const outcomes = [...h.knownFailures.map(t => line('fail', t)), ...h.controls.map(t => line('pass', t))];
  const summary = (pass: number, fail: number, ran: number) =>
    ` ${pass} pass\n 307 filtered out\n ${fail} fail\n 84 expect() calls\nRan ${ran} tests across ${files} files. [71.55s]\n`;
  const complete = summary(h.controls.length, h.knownFailures.length, outcomes.length);
  const run = (output: string, code: number) => {
    const out = materialized();
    return gates(out, ['stock-differential'], { BUN: fakeBun(out, output, code) });
  };

  test('control: every listed outcome once, the complete summary, exit 1', () => {
    const r = run(`${outcomes.join('\n')}\n\n${complete}`, 1);
    expect(r.stderr).toContain(`${h.knownFailures.length} listed stock Host tests fail here and ${h.controls.length} controls pass`);
    expect(r.stdout).toContain('RESULT stock-differential pass');
    expect(r.status).toBe(0);
  });

  for (const [label, output, code, reason] of [
    ['the outcome lines of a run that aborted before its summary (exit 2)', `${outcomes.join('\n')}\n`, 2, 'runner summary: 0'],
    ['the right lines and summary, but exit 0', `${outcomes.join('\n')}\n\n${complete}`, 0, 'runner exit 0, want 1'],
    ['the right lines and summary, but a runner error exit', `${outcomes.join('\n')}\n\n${complete}`, 2, 'runner exit 2, want 1'],
    ['a listed failure missing', `${outcomes.slice(1).join('\n')}\n\n${summary(h.controls.length, h.knownFailures.length - 1, outcomes.length - 1)}`, 1, 'got not run'],
    ['a listed failure that passes', `${['(pass)' + outcomes[0]!.slice(6), ...outcomes.slice(1)].join('\n')}\n\n${summary(h.controls.length + 1, h.knownFailures.length - 1, outcomes.length)}`, 1, 'expected fail, got pass'],
    ['a control that fails', `${[...outcomes.slice(0, -1), '(fail)' + outcomes.at(-1)!.slice(6)].join('\n')}\n\n${summary(h.controls.length - 1, h.knownFailures.length + 1, outcomes.length)}`, 1, 'expected pass, got fail'],
    ['an unlisted case', `${[...outcomes, '(fail) somewhere > something else [1.00ms]'].join('\n')}\n\n${summary(h.controls.length, h.knownFailures.length + 1, outcomes.length + 1)}`, 1, 'not listed in hostCompatibility: somewhere > something else'],
    ['a case reported twice', `${[...outcomes, outcomes[0]!].join('\n')}\n\n${complete}`, 1, 'reported more than once'],
    ['a summary that disagrees with the lines', `${outcomes.join('\n')}\n\n${summary(h.controls.length + 1, h.knownFailures.length, outcomes.length)}`, 1, 'runner summary pass'],
    ['two summaries', `${outcomes.join('\n')}\n\n${complete}${complete}`, 1, 'runner summary: 2'],
    ['a skipped case in the summary', `${outcomes.join('\n')}\n\n 1 skip\n${complete}`, 1, 'runner summary skip 1'],
    ['an unhandled error between tests', `${outcomes.join('\n')}\n# Unhandled error between tests\n\n${complete}`, 1, 'unhandled error'],
  ] as const) {
    test(`${label}: FAIL`, () => {
      const r = run(output, code);
      expect(r.stderr).toContain(reason);
      expect(r.stdout).toContain('RESULT stock-differential FAIL');
      expect(r.status).toBe(1);
    });
  }
});

describe('node_modules custody: file bytes, and every link, mode and type', () => {
  // A small node_modules with a .bin link, as npm makes them, and a receipt of it.
  function nodeModules() {
    const dir = fresh('nm');
    const nm = join(dir, 'node_modules');
    write(join(nm, 'typescript/bin/tsc'), '#!/usr/bin/env node\nrequire("../lib/tsc.js");\n', 0o755);
    write(join(nm, 'typescript/lib/tsc.js'), 'console.log("tsc");\n');
    mkdirSync(join(nm, '.bin'));
    symlinkSync('../typescript/bin/tsc', join(nm, '.bin/tsc'));
    const digests = bash(`source ${JSON.stringify(LIB)}; tree_digest ${JSON.stringify(nm)}; entries_digest ${JSON.stringify(nm)}`);
    const [files, entries] = digests.stdout.trim().split('\n');
    write(join(dir, 'receipt.json'), JSON.stringify({ nodeModulesDigest: files, nodeModulesEntriesDigest: entries }));
    return { nm, receipt: join(dir, 'receipt.json') };
  }
  const custody = (t: { nm: string; receipt: string }) =>
    bash(`source ${JSON.stringify(LIB)}; node_modules_custody ${JSON.stringify(t.nm)} ${JSON.stringify(t.receipt)}`);

  test('control: as recorded, passes', () => {
    const r = custody(nodeModules());
    expect(r.stderr).toContain('every link stays inside');
    expect(r.status).toBe(0);
  });

  test('the .bin/tsc link removed: the file digest is unchanged, and custody fails', () => {
    const t = nodeModules();
    rmSync(join(t.nm, '.bin/tsc'));
    const r = custody(t);
    expect(r.stderr).toContain('node_modules digest'); // the regular-file digest still matches...
    expect(r.stderr).toContain('entries (types, modes, link targets) digest'); // ...the entries don't
    expect(r.status).toBe(1);
  });

  test('the .bin/tsc link pointed at a compiler outside node_modules fails', () => {
    const t = nodeModules();
    const planted = join(fresh('planted'), 'tsc');
    write(planted, '#!/bin/sh\necho planted\n', 0o755);
    rmSync(join(t.nm, '.bin/tsc'));
    symlinkSync(planted, join(t.nm, '.bin/tsc'));
    const r = custody(t);
    expect(r.stderr).toContain('entries (types, modes, link targets) digest');
    expect(r.status).toBe(1);
  });

  test('an executable bit dropped fails', () => {
    const t = nodeModules();
    chmodSync(join(t.nm, 'typescript/bin/tsc'), 0o644);
    expect(custody(t).status).toBe(1);
  });

  test('a link that leaves node_modules fails, even if recorded that way', () => {
    const t = nodeModules();
    symlinkSync('/usr/bin/env', join(t.nm, '.bin/escape'));
    const recorded = bash(`source ${JSON.stringify(LIB)}; entries_digest ${JSON.stringify(t.nm)}`).stdout.trim();
    const receipt = JSON.parse(readFileSync(t.receipt, 'utf8'));
    writeFileSync(t.receipt, JSON.stringify({ ...receipt, nodeModulesEntriesDigest: recorded }));
    const r = custody(t);
    expect(r.stderr).toContain('node_modules links that leave it or lead nowhere: .bin/escape -> /usr/bin/env');
    expect(r.status).toBe(1);
  });
});

describe('check.sh: the venv interpreter is the receipt\'s base Python, and nothing in the venv runs to check it', () => {
  test('a venv bin/python that is not the receipt\'s base interpreter is refused before any gate', () => {
    const out = materialized();
    rmSync(join(out, 'okfy-venv/bin/python'));
    const other = join(fresh('other-python'), 'python');
    write(other, '#!/bin/sh\necho 3.12\n', 0o755);
    symlinkSync(other, join(out, 'okfy-venv/bin/python'));
    const r = check(out, ['python'], { BUN: fakeBun(out, '') });
    expect(r.stderr).toContain("does not resolve to the receipt's base interpreter");
    expect(r.stdout).not.toContain('RESULT');
    expect(r.status).toBe(1);
  });

  test('a base interpreter whose bytes differ from the receipt is refused before any gate', () => {
    const out = materialized();
    const receipt = JSON.parse(readFileSync(join(out, 'receipt.json'), 'utf8'));
    receipt.python.base.sha256 = '0'.repeat(64);
    writeFileSync(join(out, 'receipt.json'), JSON.stringify(receipt));
    const r = check(out, ['python'], { BUN: fakeBun(out, '') });
    expect(r.stderr).toContain("differs from the receipt's");
    expect(r.stdout).not.toContain('RESULT');
    expect(r.status).toBe(1);
  });

  test('a .pth in the venv does not run during the check, and fails the python gate', () => {
    const out = materialized();
    rmSync(join(out, 'okfy-venv'), { recursive: true });
    expect(spawnSync(which('python3'), ['-I', '-m', 'venv', '--without-pip', join(out, 'okfy-venv')]).status).toBe(0);
    const site = spawnSync(join(out, 'okfy-venv/bin/python'), ['-I', '-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])'], { encoding: 'utf8' }).stdout.trim();
    const mark = join(out, 'pth.mark');
    // Proof that this .pth runs whenever the venv's interpreter starts with site:
    write(join(site, 'zz-probe.pth'), `import os; open(${JSON.stringify(mark)}, "w").write("pth ran")\n`);
    spawnSync(join(out, 'okfy-venv/bin/python'), ['-I', '-c', 'pass']);
    expect(existsSync(mark)).toBe(true);
    rmSync(mark);
    write(join(out, 'okfy-pip-report.json'), '{"install": []}');
    const r = gates(out, ['python'], { BUN: fakeBun(out, '') });
    expect(r.stderr).toContain('zz-probe.pth: a .pth file can put another path in front of the venv');
    expect(r.stdout).toContain('RESULT python FAIL');
    expect(existsSync(mark)).toBe(false);
  });
});

describe('the tool version probes see only a private HOME and npm config', () => {
  test('npm, bun and python are asked from an empty directory, with private config, Python isolated without site', () => {
    const dir = fresh('probe');
    const bin = join(dir, 'bin');
    const record = (name: string, answer: string) => write(join(bin, name),
      `#!/bin/bash\nprintf '%s\\n' "${name} cwd=$PWD home=$HOME user=\${npm_config_userconfig:-} global=\${npm_config_globalconfig:-} tmp=\${TMPDIR:-} args=$*" >> ${JSON.stringify(join(dir, 'seen'))}\necho ${answer}\n`, 0o755);
    record('npm', '10.9.9');
    record('bun', '1.4.4');
    record('python', '3.12');
    const s = join(dir, 'scratch');
    const r = spawnSync('bash', ['-c', `source ${JSON.stringify(LIB)}; check_tools "$1"`, '_', s], { encoding: 'utf8',
      cwd: dir, env: { PATH: `${bin}:${PATH}`, BUN: join(bin, 'bun'), PYTHON: join(bin, 'python'), PILOT_ALLOW_TOOL_DRIFT: '1' } });
    expect(r.stderr).toContain('tools: node');
    expect(r.status).toBe(0);
    const seen = readFileSync(join(dir, 'seen'), 'utf8');
    const common = `cwd=${s}/cwd home=${s}/home user=${s}/npmrc-user global=${s}/npmrc-global tmp=${s}/tmp`;
    expect(seen).toContain(`npm ${common} args=--prefix ${s}/cwd --version`);
    expect(seen).toContain(`bun ${common} args=--version`);
    expect(seen).toContain(`python ${common} args=-I -S -c`);
  });
});

describe('check.sh: the optional actual-shell case is forwarded, or reported as skipped', () => {
  function withProvisionStub(out: string) {
    write(join(out, 'host/scripts/pilot/check-bundle-memory.sh'),
      'echo "forwarded root=${TERMINAL_SESSIONS_ROOT:-} node=${TERMINAL_SESSIONS_NODE:-}"\n' +
      'if [[ -n "${TERMINAL_SESSIONS_ROOT:-}" && -n "${TERMINAL_SESSIONS_NODE:-}" ]]; then printf " 35 pass\\n 0 fail\\n"; ' +
      'else printf " 34 pass\\n 1 skip\\n 0 fail\\n"; fi\n');
  }

  test('without the variables: 34 pass and the skip, said to be not established', () => {
    const out = materialized();
    withProvisionStub(out);
    const r = gates(out, ['pilot-provision'], { BUN: fakeBun(out, '') });
    expect(r.stdout).toContain('RESULT pilot-provision pass');
    expect(r.stderr).toContain('forwarded root= node=');
    expect(r.stderr).toContain('actual-shell case skipped');
  });

  test('with both: they reach check-bundle-memory.sh, and the case must run (35 pass, no skip)', () => {
    const out = materialized();
    withProvisionStub(out);
    const shellRoot = fresh('shell-root');
    const node = which('node');
    const r = gates(out, ['pilot-provision'], { BUN: fakeBun(out, ''), TERMINAL_SESSIONS_ROOT: shellRoot, TERMINAL_SESSIONS_NODE: node });
    expect(r.stderr).toContain(`forwarded root=${shellRoot} node=${node}`);
    expect(r.stdout).toContain('RESULT pilot-provision pass');
    expect(r.stderr).not.toContain('actual-shell case skipped');
  });

  test('with only one of them: refused before any gate', () => {
    const out = materialized();
    withProvisionStub(out);
    const r = check(out, ['pilot-provision'], { BUN: fakeBun(out, ''), TERMINAL_SESSIONS_ROOT: fresh('shell-root') });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('TERMINAL_SESSIONS_NODE must be');
    expect(r.stdout).not.toContain('RESULT');
  });
});

describe('check.sh checks only a tree its own closure made', () => {
  test('a different closure listing is refused before any gate', () => {
    const out = materialized();
    appendFileSync(join(out, 'closure.ls-tree'), 'extra.sh\t0000000000000000000000000000000000000000\n');
    const r = check(out, ['native-controls'], { BUN: fakeBun(out, ' 5 pass\n 1 skip\n 0 fail\n') });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not the closure that made');
    expect(r.stdout).not.toContain('RESULT');
  });

  test('a tree from before closure listings is refused', () => {
    const out = materialized();
    rmSync(join(out, 'closure.ls-tree'));
    const r = check(out, ['native-controls'], { BUN: fakeBun(out, ' 5 pass\n 1 skip\n 0 fail\n') });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('has no closure.ls-tree');
  });
});

describe('the closure scripts see only the variables they document', () => {
  test('PIP_*, npm_config_*, PYTHON*, NODE_OPTIONS, BUN_* and HOME are dropped; the documented inputs stay', () => {
    const dir = fresh('env');
    const probe = join(dir, 'probe.sh');
    write(probe, `source ${JSON.stringify(LIB)}\nclean_env "$0" "$@"\nenv | sort\necho "args:$*"\n`);
    const r = spawnSync('bash', [probe, 'one', 'two words'], { encoding: 'utf8', env: {
      PATH, HOME: dir, PIP_TARGET: join(dir, 'leak'), PIP_INDEX_URL: 'http://127.0.0.1:9/', PIP_CONFIG_FILE: join(dir, 'pip.conf'),
      npm_config_prefix: join(dir, 'npm'), npm_config_registry: 'http://127.0.0.1:9/', PYTHONPATH: dir, PYTHONHOME: dir,
      NODE_OPTIONS: '--require=/nonexistent', BUN_INSTALL: dir, VIRTUAL_ENV: dir, GIT_DIR: dir,
      BUN: '/opt/bun', AF_REPO: '/af', PILOT_OFFLINE: '1', TERMINAL_SESSIONS_ROOT: '/ts', HTTPS_PROXY: 'http://proxy:3128',
    } });
    expect(r.status).toBe(0);
    const env = Object.fromEntries(r.stdout.trim().split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    for (const leaked of ['HOME', 'PIP_TARGET', 'PIP_INDEX_URL', 'PIP_CONFIG_FILE', 'npm_config_prefix', 'npm_config_registry',
      'PYTHONPATH', 'PYTHONHOME', 'NODE_OPTIONS', 'BUN_INSTALL', 'VIRTUAL_ENV', 'GIT_DIR', 'PILOT_CLEAN_ENV']) {
      expect(env[leaked]).toBeUndefined();
    }
    expect(env).toMatchObject({ PATH, BUN: '/opt/bun', AF_REPO: '/af', PILOT_OFFLINE: '1', TERMINAL_SESSIONS_ROOT: '/ts', HTTPS_PROXY: 'http://proxy:3128' });
    expect(r.stdout).toContain('args:one two words');
  });
});

describe('materialize.sh runs only the closure its Host commit carries', () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } });
    expect(r.status).toBe(0);
    return r.stdout.trim();
  };
  // A Host repository: a commit without the closure, then one with it.
  const repo = fresh('host-repo');
  git(repo, 'init', '-q');
  write(join(repo, 'README.md'), 'fixture\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'before the closure');
  const before = git(repo, 'rev-parse', 'HEAD');
  cpSync(DIR, join(repo, 'scripts/pilot/closure'), { recursive: true });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'closure');
  const materialize = join(repo, 'scripts/pilot/closure/materialize.sh');
  const run = (env: Record<string, string>) => {
    const out = join(fresh('mat'), 'out');
    const r = spawnSync('bash', [materialize, out], { encoding: 'utf8', env: {
      PATH, AF_REPO: join(repo, 'no-af'), PYTHON: 'python3', BUN: fakeBun(fresh('bun'), ''), PILOT_ALLOW_TOOL_DRIFT: '1',
      PILOT_CACHE: fresh('cache'), ...env } });
    return { ...r, out };
  };

  test('control: the clean commit passes provenance (and stops later, at the missing AF repository)', () => {
    const r = run({});
    expect(r.stderr).toContain('pilot-closure: closure ');
    expect(r.stderr).toContain('does not contain commit');
    expect(r.status).toBe(1);
  });

  test('a Host commit without the closure is refused before the output directory exists', () => {
    const r = run({ HOST_REV: before });
    expect(r.stderr).toContain('has no scripts/pilot/closure');
    expect(existsSync(r.out)).toBe(false);
  });

  test('a closure that differs from the commit (edited pins) is refused before the output directory exists', () => {
    const pins = join(repo, 'scripts/pilot/closure/pins.json');
    const original = readFileSync(pins, 'utf8');
    try {
      // An edit the closure's own tree no longer matches: the pinned Context Manager version.
      const cm = `"${JSON.parse(original).npm['@animalabs/context-manager'].version}"`;
      expect(original).toContain(cm);
      writeFileSync(pins, original.replace(cm, '"0.0.1"'));
      const r = run({});
      expect(r.stderr).toContain('differs from');
      expect(existsSync(r.out)).toBe(false);
    } finally {
      writeFileSync(pins, original);
    }
  });
});

describe('okfy-venv-check.py: the venv is exactly the active pinned requirements', () => {
  const VERIFY = join(DIR, 'okfy-venv-check.py');
  const REQS = join(DIR, 'okfy-requirements.txt');
  const reqs = readFileSync(REQS, 'utf8').replace(/\s*\\\n\s*/g, ' ').split('\n').filter(l => l && !l.startsWith('#'))
    .map(l => ({ name: l.split('==')[0]!, version: l.split('==')[1]!.split(/[ ;]/)[0]!, win32Only: /sys_platform == 'win32'/.test(l) }));
  const b64 = (data: string) => createHash('sha256').update(data).digest('base64url');
  function venv(): { dir: string; python: string; site: string } {
    const dir = fresh('venv');
    const made = spawnSync(which('python3'), ['-I', '-m', 'venv', '--without-pip', dir], { encoding: 'utf8' });
    expect(made.status).toBe(0);
    const site = spawnSync(join(dir, 'bin/python'), ['-I', '-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])'], { encoding: 'utf8' }).stdout.trim();
    return { dir, python: join(dir, 'bin/python'), site };
  }
  function dist(site: string, name: string, version: string) {
    const info = join(site, `${name.replace(/-/g, '_')}-${version}.dist-info`);
    const metadata = `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`;
    write(join(info, 'METADATA'), metadata);
    write(join(info, 'RECORD'), `${name.replace(/-/g, '_')}-${version}.dist-info/METADATA,sha256=${b64(metadata)},${metadata.length}\n` +
      `${name.replace(/-/g, '_')}-${version}.dist-info/RECORD,,\n`);
    return info;
  }
  /** As check.sh and materialize.sh run it: the base interpreter, -I -S, naming the venv. */
  const verify = (venvDir: string, python = which('python3'), flags = ['-I', '-S']) =>
    spawnSync(python, [...flags, VERIFY, venvDir, REQS], { encoding: 'utf8', env: { PATH } });
  const full = () => {
    const v = venv();
    for (const r of reqs) if (!r.win32Only) dist(v.site, r.name, r.version);
    return v;
  };

  test('an empty venv (pip installed elsewhere, e.g. PIP_TARGET) fails, naming what is missing', () => {
    const r = verify(venv().dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('mcp==1.28.1 is an active requirement but not installed in the venv');
  });

  test('control: every active requirement at its pinned version passes, win32-only ones skipped by marker', () => {
    const r = verify(full().dir);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const inventory = JSON.parse(r.stdout);
    expect(inventory.activeRequirements).toBe(reqs.filter(q => !q.win32Only).length);
    expect(inventory.skippedByMarker).toEqual(['colorama', 'pywin32']);
  });

  test('an extra distribution fails', () => {
    const v = full();
    dist(v.site, 'surprise', '1.0');
    const r = verify(v.dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('surprise 1.0 is installed but not an active requirement');
  });

  test('a different version fails', () => {
    const v = venv();
    for (const r of reqs) if (!r.win32Only) dist(v.site, r.name, r.name === 'mcp' ? '1.30.0' : r.version);
    const r = verify(v.dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('mcp 1.30.0, pinned 1.28.1');
  });

  test('a file changed after install fails its RECORD hash', () => {
    const v = full();
    const info = join(v.site, 'pydantic-2.13.4.dist-info');
    appendFileSync(join(info, 'METADATA'), 'Summary: changed\n');
    const r = verify(v.dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('differs from its RECORD hash');
  });

  test('a .pth file fails (it can put another path in front of the venv)', () => {
    const v = full();
    write(join(v.site, 'elsewhere.pth'), '/tmp\n');
    const r = verify(v.dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('elsewhere.pth');
  });

  test('a .pth line does not run during the check (no site), and fails it', () => {
    const v = full();
    const mark = join(v.dir, 'pth.mark');
    write(join(v.site, 'zz-probe.pth'), `import os; open(${JSON.stringify(mark)}, "w").write("pth ran")\n`);
    const r = verify(v.dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('zz-probe.pth: a .pth file');
    expect(existsSync(mark)).toBe(false);
  });

  test('a run with site enabled is refused: in the venv\'s interpreter, site has already run its .pth files', () => {
    const v = full();
    const own = verify(v.dir, v.python, ['-I']);
    expect(own.status).toBe(1);
    expect(own.stderr).toContain('run with -I -S');
    expect(own.stderr).toContain('is a venv interpreter; run the base interpreter');
    const base = verify(v.dir, which('python3'), ['-I']);
    expect(base.status).toBe(1);
    expect(base.stderr).toContain('run with -I -S');
  });

  test('a directory that is not a venv fails', () => {
    const r = verify(fresh('not-a-venv'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not a venv');
  });

  test('a venv that puts the system site-packages on its path fails', () => {
    const v = full();
    const cfg = join(v.dir, 'pyvenv.cfg');
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('include-system-site-packages = false', 'include-system-site-packages = true'));
    const r = verify(v.dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('puts the system site-packages');
  });
});
