#!/usr/bin/env bun
// Bundle Memory state compatibility fixture, step 1: write previous-version
// state with the real code of one materialized Host tree (the pinned
// previous Host). Synthetic and offline: a freshly provisioned bundle, a
// fictional conversation, a scripted provider. Nothing is copied from a
// live agent.
//
//   bun generate.ts --variant pending|owed|held --host <OUT>/host --okfy-repo <okfy.git> \
//     --okfy-python <OUT>/okfy-venv/bin/python --bun <bun> --out <new dir>
//
// Both variants (asserted here, recorded in <out>/manifest.json):
// - a store created by the real Host entry point (src/index.ts, mock provider);
// - retained Chronicle history: every row stays in the store;
// - a v1 unreviewed gap (review-failed after the bounded attempts), no credit;
// - an active core generation gen.1 activated at a v1 window move (pressure
//   Review that created a core concept and a note through pinned OKFy).
// Then, one of (they cannot stand together: the next ordinary select after a
// credit moves the window and activates the pending generation first):
// - pending: a pending core generation gen.2 (a context-limit pass updated
//   the core concept; credited, staged, not yet activated). The window is over
//   the Review ceiling, so the pass is the bounded recovery lane (source from
//   the anchor through the first complete units), not a v1 window pass: it
//   owes no window move, and the answered exchange after its credit is unreviewed;
// - owed: as pending with a smaller last wake, so the window fits the ceiling and
//   the context-limit pass is a whole-window v1 pass: it credits through the last
//   reply and owes the next window's start (not yet taken when the Host stops);
// - held: an open, persisted v1 pressure episode (one failed attempt,
//   boundary B), its held incoming row stored and not answered.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { childEnv, git, hostCommit, runHostCli, sha256, storePathOf, treeDigest } from './common.ts';
import { answeredOver70, json, loadHost, NATIVE_V1, CONTEXT_BUDGET, openHost, prose, rowWith, text, until, wake, AGENT } from './harness.ts';

const { values: a } = parseArgs({ options: {
  variant: { type: 'string' }, host: { type: 'string' }, 'okfy-repo': { type: 'string' }, 'okfy-python': { type: 'string' }, bun: { type: 'string' }, out: { type: 'string' },
} });
for (const k of ['variant', 'host', 'okfy-repo', 'okfy-python', 'bun', 'out'] as const) if (!a[k]) throw new Error(`--${k} is required`);
const host = resolve(a.host!), out = resolve(a.out!);
const variant = a.variant as 'pending' | 'owed' | 'held';
if (variant !== 'pending' && variant !== 'owed' && variant !== 'held') throw new Error('--variant must be pending, owed or held');
if (existsSync(out)) throw new Error(`--out must not exist: ${out}`);
const log = (s: string) => console.log(`[generate] ${s}`);
const check = (ok: unknown, what: string) => { if (!ok) throw new Error(`generate: expected ${what}`); log(`ok: ${what}`); };

mkdirSync(out);
const env = childEnv(out);
mkdirSync(env.HOME); mkdirSync(env.TMPDIR);
const m = await loadHost(host);
const { provisionBundleMemory } = await import(join(host, 'extensions/bundle-memory/scripts/provision-bundle-memory.ts'));
const agentDir = join(out, 'agent');
const bundle = provisionBundleMemory({ targetDir: agentDir, okfyPython: resolve(a['okfy-python']!), okfyRepo: resolve(a['okfy-repo']!), hostEnv: env });
log(`provisioned ${agentDir} okfyPin=${bundle.okfyPin} dna=${bundle.dnaSha256}`);

// The live v1 shape: native Review with v1Window + v1AutoStart, a 100k limit.
const recipe = JSON.parse(readFileSync(join(agentDir, 'recipe.json'), 'utf8'));
recipe.agent.contextBudgetTokens = CONTEXT_BUDGET;
recipe.agent.maxTokens = 8192;
Object.assign(recipe.extensions['bundle-memory'].config, { readBeforeWrite: { enabled: true }, nativeReview: { ...NATIVE_V1 } });
writeFileSync(join(agentDir, 'recipe-v1.json'), JSON.stringify(recipe, null, 2) + '\n');

// 0. The real Host entry point creates the session and its store (gen.0).
const first = runHostCli(a.bun!, host, agentDir, './recipe-v1.json', 'SMOKE-0: hello from the synthetic fixture.\n', env);
check(first.status === 0 && first.out.includes('Done.'), `real Host CLI first start exits 0 (status ${first.status})`);
const storePath = storePathOf(agentDir);
log(`store ${storePath}`);

let clock = Date.now();
const h = await openHost(m, { storePath, bundleDir: bundle.bundleDir, launcherPath: bundle.launcherPath, env,
  callsLog: join(out, 'calls-generate.jsonl'), now: () => clock });
const kinds = () => h.scripted.calls.map((c) => c.kind).join(',');
try {
  check(h.strategy.getActiveGeneration().tag === 'gen.0', 'the CLI-created state reopens at gen.0');
  // a. ~34.5k tokens, answered under the 70k admission cap.
  await wake(h, prose('HISTORY-A', 34_500));
  // b. A second ~34.5k wake is over the cap: held; every Review reply is unusable,
  //    the bounded attempts end in a review-failed gap, the window moves, the wake is answered.
  for (let i = 0; i < 12; i++) h.scripted.reviewReplies.push(() => text('not a Review decision'));
  await wake(h, prose('WAKE-B', 34_500), 120_000, async () => {
    clock += 31 * 60_000;
    await h.fw.maintenanceTick();
    await new Promise((r) => setTimeout(r, 200));
  });
  h.scripted.reviewReplies.length = 0;
  log(`after b: calls=${kinds()} gaps=${JSON.stringify(h.strategy.getV1Gaps())}`);
  check(h.strategy.getV1Gaps().length === 1 && h.strategy.getV1Gaps()[0].reason === 'review-failed', 'one review-failed gap');
  check(h.strategy.getReviewedThroughSequence() === 0, 'the gap gives no Review credit');

  // c. Another wake over the cap: pressure Review creates a core concept and a note
  //    through pinned OKFy; credit through B; the window moves and gen.1 activates.
  const coreId = 'core/harbor-standing';
  const noteId = 'notes/harbor-lantern';
  const fm = (title: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic fixture memory.\n---\n`;
  h.scripted.reviewReplies.push(
    json({ action: 'lookup', candidates: ['harbor standing', 'lantern'], queries: [{ text: 'harbor team rhythm' }], shows: [coreId, noteId] }),
    json({ action: 'plan', summary: 'fixture core and note', candidates: ['harbor standing', 'lantern'], updates: [
      { path: coreId, mode: 'create', baseSha256: 'absent', content: `${fm('Harbor standing')}The fictional harbor team meets weekly.\n` },
      { path: noteId, mode: 'create', baseSha256: 'absent', content: `${fm('Harbor lantern')}Lantern code: AMBER-QUARTZ-42.\n` },
    ] }),
  );
  await wake(h, prose('WAKE-C', 34_500), 120_000);
  log(`after c: calls=${kinds()} active=${h.strategy.getActiveGeneration().tag} pending=${h.strategy.getState().pendingGeneration?.tag ?? null} anchor=${h.strategy.getAnchor()} reviewed=${h.strategy.getReviewedThroughSequence()}`);
  if (h.strategy.getActiveGeneration().tag !== 'gen.1') await wake(h, 'SMALL-C2: next question.');
  check(h.strategy.getActiveGeneration().tag === 'gen.1', 'gen.1 active after the pressure Review and window move');
  const coreFile = join(bundle.bundleDir, `${coreId}.md`);
  check(existsSync(coreFile) && existsSync(join(bundle.bundleDir, `${noteId}.md`)), 'OKFy wrote the core concept and the note');

  if (variant === 'pending' || variant === 'owed') {
    // d. The window is answered over 70% without a held turn: a context-limit pass
    //    updates the core concept; credited and staged as pending gen.2 (not activated).
    //    pending: ~84k, over the Review ceiling (a bounded pass); owed: smaller, a whole-window v1 pass.
    await answeredOver70(h, prose('WAKE-D', variant === 'owed' ? 28_000 : 36_000));
    const core = readFileSync(coreFile, 'utf8');
    h.scripted.reviewReplies.push(
      json({ action: 'lookup', candidates: ['harbor standing'], queries: [{ text: 'harbor standing' }], shows: [coreId] }),
      json({ action: 'plan', summary: 'standing change', candidates: ['harbor standing'], updates: [
        { path: coreId, mode: 'update', baseSha256: sha256(core),
          content: core.replace('meets weekly.', 'meets weekly, on Thursdays.') },
      ] }),
    );
    clock += 31 * 60_000;
    await h.fw.maintenanceTick();
    await until(() => h.strategy.getState().pendingGeneration !== null && h.fw.getHostModeStatus().drained,
      () => `the context-limit pass did not stage a pending generation (last assessment ${JSON.stringify(h.strategy.getLastNativeAssessment())})`, 60_000);
    log(`after d: calls=${kinds()} active=${h.strategy.getActiveGeneration().tag} pending=${h.strategy.getState().pendingGeneration?.tag ?? null} reviewed=${h.strategy.getReviewedThroughSequence()}`);
    check(h.strategy.getState().pendingGeneration?.tag === 'gen.2', 'pending gen.2 staged');
    check(h.strategy.getActiveGeneration().tag === 'gen.1', 'gen.1 still active');
    check(readFileSync(coreFile, 'utf8').includes('on Thursdays'), 'OKFy updated the core concept');
    const reply = h.cm.getAllMessages().filter((row: { participant: string }) => row.participant === AGENT).at(-1);
    const whole = h.strategy.getReviewedThroughSequence() >= reply.sequence;
    if (variant === 'owed') check(whole, `the v1 pass credited the whole window through the last reply ${reply.sequence}`);
    else check(!whole, `the bounded pass left the answered exchange after its credit unreviewed (last reply ${reply.sequence})`);
  } else {
    // e. One more wake over the cap: the episode's first attempt fails (an unusable
    //    reply, then its one correction unusable too); the episode stays open across the stop.
    h.scripted.reviewReplies.push(() => text('not a Review decision'), () => text('still not a Review decision'));
    h.fw.pushEvent({ type: 'external-message', source: 'fixture', content: prose('WAKE-E-HELD', 34_500) });
    await until(() => h.strategy.getV1PressureRecovery()?.attempts === 1 && h.scripted.reviewReplies.length === 0,
      'the held episode did not record its first attempt', 60_000);
    await new Promise((r) => setTimeout(r, 1000));
    log(`after e: calls=${kinds()} pressure=${JSON.stringify(h.strategy.getState().v1Pressure)}`);
    check(h.strategy.getState().v1Pressure?.attempts === 1 && h.strategy.getState().v1Pressure?.moveThrough === undefined,
      'open episode, one attempt, not settled');
    const held = rowWith(h, 'WAKE-E-HELD');
    check(held && !h.cm.getAllMessages().some((row: { participant: string; sequence: number }) =>
      row.participant === AGENT && row.sequence > held.sequence), 'the held wake is stored and unanswered');
  }
  log(`turn failures seen (AF inference:failed): ${JSON.stringify(h.failures())}`);
} finally {
  await h.fw.stop();
}

// Record what was written, from a cold reopen with the same code (read only: nothing is pushed).
const r = await openHost(m, { storePath, bundleDir: bundle.bundleDir, launcherPath: bundle.launcherPath, env,
  callsLog: join(out, 'calls-generate-readback.jsonl'), now: () => clock });
const state = structuredClone(r.strategy.getState());
const rows = r.cm.getAllMessages().map((row: { id: string; sequence: number; participant: string; content: unknown }) =>
  ({ id: row.id, sequence: row.sequence, participant: row.participant, sha256: sha256(JSON.stringify(row.content)) }));
await r.fw.stop();
const manifest = {
  fixture: 'bundle-memory-state-compat/1', variant,
  generatedBy: { host: hostCommit(host), hostTree: host },
  agentDir, storePath, bundleDir: bundle.bundleDir, okfyPin: bundle.okfyPin, dnaSha256: bundle.dnaSha256,
  stateId: `agents/${AGENT}/bundle-memory:okfy-state`,
  state, rows,
  bundleHead: git(bundle.bundleDir, env, 'rev-parse', 'HEAD'),
  store: treeDigest(storePath),
};
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
log(`wrote ${join(out, 'manifest.json')}: ${rows.length} rows, active ${state.activeGeneration.tag}, pending ${state.pendingGeneration?.tag}, ` +
  `gaps ${state.v1Gaps?.length ?? 0}, episode attempts ${state.v1Pressure?.attempts}, anchor ${state.anchor}, reviewed ${state.reviewedThroughSequence}`);
process.exit(0);
