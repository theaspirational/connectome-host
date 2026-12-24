/**
 * No correction after a write refusal once a Timeline page of the stretch has landed: the page an earlier pass
 * wrote is kept, so even a zero-effect refusal of this plan's first write is not answered. Mock transport only.
 */
import './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { StoredMessage } from '@animalabs/context-manager';
import { Membrane, type ContentBlock, type NormalizedMessage, type ProviderAdapter } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { nativeOpeningFingerprint, type PrivateRoundSend } from '../extensions/bundle-memory/native-review.js';
import { digest, OkfyWriteRefusedError, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { runMemoryReview, type NativeReviewPassOptions } from '../extensions/bundle-memory/review-runner.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const NOTE = 'notes/meetings-day';
const lookup = JSON.stringify({ action: 'lookup', candidates: ['day'], queries: [{ text: 'day' }], shows: [NOTE] });
const plan = JSON.stringify({ action: 'plan', summary: 'day', candidates: ['day'],
  updates: [{ path: NOTE, mode: 'create', baseSha256: 'absent', content: '---\ntype: note\ntitle: Day\ndescription: Day.\n---\nThursdays.\n' }] });
const noChange = JSON.stringify({ action: 'no_change', summary: 'covered', candidates: [] });

async function scene(earlierPage: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'bm-correction-timeline-'));
  dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes', 'meta']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic DNA.\n');
  writeFileSync(join(bundlePath, 'core/standing.md'), '---\ntype: Memory\ntitle: Standing\ndescription: Synthetic core.\n---\nSynthetic.\n');
  writeFileSync(join(bundlePath, 'meta/extraction-plan.md'), '---\ntype: ExtractionPlan\ntypes: [Memory, timeline]\n---\nSynthetic plan.\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', bundlePath, ...args], {
    env: { PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'synthetic@example.invalid' }, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'seed');
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256,
    readBeforeWrite: { enabled: true, maxRounds: 6, maxReadCalls: 8 }, nativeReview: { enabled: true },
  }));
  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error('fixture DNA unverified');
  const core = coordinator.loadDiskCore(dna.text);
  coordinator.installActiveCore(core, dna.sha256);
  coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
  const writes: string[] = [];
  coordinator.reviewMemory = {
    async readNote() { return ''; },
    async query(q) { return { query: q, results: [], omitted: [] }; },
    async show(id) { return { id, exists: false, truncated: false }; },
    async takesOrigin() { return false; },
    async write(id, content, _base, _evidence, operationId) {
      writes.push(id);
      if (id === NOTE) {
        throw new OkfyWriteRefusedError(operationId!, 'E_FRONTMATTER: synthetic', { code: 'E_FRONTMATTER', message: 'E_FRONTMATTER: synthetic' });
      }
      mkdirSync(dirname(join(bundlePath, `${id}.md`)), { recursive: true });
      writeFileSync(join(bundlePath, `${id}.md`), content);
      git('add', '-A');
      git('commit', '-qm', 'page');
      return { commit: git('rev-parse', 'HEAD'), sha256: digest(content) };
    },
    async close() {},
  } as ReviewMemory;
  const messages = [
    { id: 'm1', sequence: 1, participant: 'Owner', content: [{ type: 'text', text: 'We meet on Thursdays.' }], timestamp: new Date(60_000) },
    { id: 'm2', sequence: 2, participant: 'PilotAgent', content: [{ type: 'text', text: 'Noted.' }], timestamp: new Date(120_000) },
  ] as unknown as StoredMessage[];
  // The request carries both rows whole, so that exposure is proved and a decision reaches its writes.
  const prefix = messages.map((m) => ({ participant: m.participant, content: m.content })) as NormalizedMessage[];
  const compiled = {
    messages: prefix,
    provenance: { branch: { name: 'main' }, messages: messages.map((m) => ({ kind: 'raw', bodies: [{ messageId: m.id, sequence: m.sequence, complete: true }] })) },
  } as unknown as NonNullable<NativeReviewPassOptions['compiled']>;
  const run = async (replies: string[]) => {
    let rounds = 0;
    const send = (async (_tail: readonly NormalizedMessage[]) => {
      rounds++;
      const next = replies.shift();
      if (next === undefined) throw new Error('no scripted reply');
      return { kind: 'response', content: [{ type: 'text', text: next }] as ContentBlock[], fidelity: { established: true, altered: [] } };
    }) as unknown as PrivateRoundSend;
    const result = await runMemoryReview(coordinator, {
      messages, reviewedThroughSequence: 0, model: 'mock', estimateTokens: () => 10,
      membrane: new Membrane({ name: 'unused', supportsModel: () => true } as unknown as ProviderAdapter),
      revalidateBeforeWrite: () => ({ ok: true }),
      writeJournal: { save() {} },
      timelineFile: { session: 'synthetic-session', branch: 'main' },
      native: {
        compiled, openedFingerprint: nativeOpeningFingerprint(prefix, compiled),
        prefix: { messages: prefix, system: '', assistantParticipant: 'PilotAgent', config: { model: 'mock', maxTokens: 64 } },
        sendRound: send,
        ceiling: { ok: true, ceilingTokens: 10_000_000, configuredLimitTokens: 10_000_000, overrideActive: false },
        outputReserveTokens: 0, estimateRequestTokens: () => 10, branch: { name: 'main' }, fence: 'f',
      },
    });
    return { result, rounds };
  };
  if (earlierPage) expect((await run([noChange])).result).toMatchObject({ ok: true });
  writes.length = 0;
  return { run, writes };
}

describe('C5: no correction after a write refusal once the stretch\'s Timeline page has landed', () => {
  test('page kept from an earlier pass: the refusal stands; without one the same refusal is corrected', async () => {
    const kept = await scene(true);
    const after = await kept.run([lookup, plan, plan]);
    expect(after.result).toMatchObject({ ok: false, nativeFailureCode: 'write-refused' });
    expect([after.rounds, kept.writes]).toEqual([2, [NOTE]]);
    expect(after.result).not.toHaveProperty('nativeCorrection');

    const fresh = await scene(false);
    const corrected = await fresh.run([lookup, plan, plan]);
    expect(corrected.result).toMatchObject({ ok: false, nativeCorrection: 'write-refused-okfy-e-frontmatter' });
    expect([corrected.rounds, fresh.writes]).toEqual([3, [NOTE, NOTE]]);
  }, 30_000);
});
