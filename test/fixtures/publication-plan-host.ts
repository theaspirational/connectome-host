// A Host's Review writer over a scripted OKFy child (okfy-plan-stdio.py), a real Chronicle store and a real Git bundle, for
// test/bundle-memory-publication-plan.test.ts. Run as a program it applies one plan and is killed where it is told to, as a
// Host that is really lost. Fictional data only; no provider, network or credentials.
import { PROGRAMS, PYTHON } from './programs.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { BundleMemoryCoordinator } from '../../extensions/bundle-memory/coordinator.js';
import { digest, openReviewMemory } from '../../extensions/bundle-memory/okfy.js';
import type { PublicationAttempt } from '../../extensions/bundle-memory/publication-journal.js';
import {
  applyConfirmedReviewWrites, type ConfirmedReviewWrite, type RunMemoryReviewOptions,
} from '../../extensions/bundle-memory/review-runner.js';
import { BundleMemoryStrategy } from '../../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig, type ReviewWriteJournal } from '../../extensions/bundle-memory/types.js';

export const page = (body: string) => `---\ntype: Memory\ntitle: Synthetic\ndescription: Synthetic.\n---\n${body}\n`;

export interface World {
  root: string; bundle: string; git(...args: string[]): string; head(): string; commits(): number;
  text(id: string): string; sha(id: string): string; exists(id: string): boolean;
  /** The next faults of the child, first the next one; null: a publication with none. */
  faults(...next: Array<string | null>): void;
  calls(): Array<Record<string, any>>;
}

export function world(root: string): World {
  const bundle = join(root, 'bundle');
  const file = (id: string) => join(bundle, `${id}.md`);
  const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', env: childEnv(root), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  return {
    root, bundle, git, head: () => git('rev-parse', 'refs/heads/main'), commits: () => Number(git('rev-list', '--count', 'main')),
    text: id => readFileSync(file(id), 'utf8'), sha: id => digest(readFileSync(file(id), 'utf8')), exists: id => existsSync(file(id)),
    faults: (...next) => writeFileSync(join(root, 'faults'), JSON.stringify(next)),
    calls: () => existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [],
  };
}

const childEnv = (root: string) => ({
  ...PROGRAMS, HOME: root, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  FAULTS: join(root, 'faults'), LOCKED: join(root, 'locked'), CALLS: join(root, 'calls'),
});

export function provision(root: string): World {
  const w = world(root);
  const files: Record<string, string> = {
    'dna/10-fixture.md': 'Synthetic DNA.\n', 'core/standing.md': page('A fictional team.'), 'core/second.md': page('Another fictional fact.'),
    'notes/tea.md': page('Fictional tea.'), 'notes/draft.md': page('A fictional draft about notes/tea.'), 'notes/plain.md': page('Plain.'),
    'meta/memory.jsonl': '', 'log.md': '# Log\n' };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(w.bundle, path)), { recursive: true });
    writeFileSync(join(w.bundle, path), content);
  }
  w.git('init', '-q', '-b', 'main');
  w.git('add', '-A');
  w.git('commit', '-qm', 'Synthetic seed');
  return w;
}

export async function startHost(w: World, over: { env?: Record<string, string>; timeoutMs?: number; config?: Record<string, unknown>; contextTokens?: number } = {}) {
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath: w.bundle, gitPublication: true, ...over.config }));
  if (over.contextTokens) coordinator.recipeContextTokens = over.contextTokens;
  const notices: string[] = [];
  coordinator.bindRuntime('Synthetic', (kind, _agent, message) => { notices.push(`${kind}: ${message}`); });
  const strategy = new BundleMemoryStrategy(coordinator, 'synthetic-model');
  const path = join(w.root, 'store');
  const store = existsSync(path) ? JsStore.open({ path }) : JsStore.create({ path });
  coordinator.reviewOpener = () => openReviewMemory({
    id: 'memory', command: PYTHON, args: ['-B', join(import.meta.dir, 'okfy-plan-stdio.py'), 'serve', w.bundle],
    env: { ...childEnv(w.root), ...over.env }, requestTimeoutMs: over.timeoutMs ?? 30_000,
  }, { journal: () => coordinator.publications, scratch: join(w.root, 'scratch'), ledgerBeforeWrite: async () => await coordinator.ledgerBeforeWrite?.() ?? null });
  await strategy.initialize({ store, namespace: 'plan', messageStore: { getAll: () => [] } } as never);
  coordinator.reviewMemory = await coordinator.reviewOpener();
  // As the module does once the client is open: the first look, which confirms the bundle ahead of any plan.
  await strategy.releasePublications();
  const inner = strategy as unknown as { saveReviewWriteJournal(j: ReviewWriteJournal | null): void; publicationRetry: { at: number } };
  let stopped = false;
  return {
    w, coordinator, strategy, store, notices, journal: coordinator.publications!, held: () => coordinator.hasUnreconciledWrite(),
    attempts: () => [...(coordinator.publications as unknown as { attempts: Map<string, PublicationAttempt> }).attempts.values()],
    plan: () => strategy.getReviewWriteHold(),
    /** One plan as the runner applies it once its writes are resolved. */
    review: (writes: ConfirmedReviewWrite[], options: Partial<RunMemoryReviewOptions> = {}) => {
      const dna = coordinator.refreshAndVerifyDna();
      if (!dna.ok) throw new Error(dna.reason);
      return applyConfirmedReviewWrites({
        coordinator, dnaText: dna.text, currentGen: coordinator.getActiveGeneration(), pending: coordinator.getPendingGeneration(), sharedNote: undefined,
        maxSafeSequence: strategy.getReviewedThroughSequence(), sourceDigest: digest('source'), reviewedCount: 1, writes, provenance: [], zeroEffectRefusal: {},
        options: { messages: [], reviewedThroughSequence: strategy.getReviewedThroughSequence(), anchor: 0, membrane: null as never, model: 'synthetic-model',
          estimateTokens: () => 1, writeJournal: { save: journal => inner.saveReviewWriteJournal(journal) }, ...options },
      });
    },
    /** The look after a pass, and the ones the tick would make, as if their pauses were over. */
    look: async () => { inner.publicationRetry.at = 1; await strategy.releasePublications(); await strategy.releasePublications(); },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      coordinator.setStopped(true);
      await strategy.releasePublications();
      strategy.detach();
      await coordinator.closeReviewWriter();
      store.close();
    },
  };
}
export type PlanHost = Awaited<ReturnType<typeof startHost>>;

export const create = (path: string, body: string): ConfirmedReviewWrite => ({ path, mode: 'create', base: 'absent', content: page(body) });
export const update = (w: World, path: string, body: string): ConfirmedReviewWrite => ({ path, mode: 'update', base: w.sha(path), content: page(body) });

if (import.meta.main) {
  const [, , root, point] = process.argv;
  const w = world(root!);
  const h = await startHost(w);
  const end = () => process.kill(process.pid, 'SIGKILL');
  let saves = 0;
  const inner = h.strategy as unknown as { saveReviewWriteJournal(j: ReviewWriteJournal | null): void };
  await h.review([create('notes/lost', 'Lost.'), update(w, 'core/standing', 'Lost core.')], {
    revalidateBeforeWrite: () => { if (point === 'staging') end(); return { ok: true }; },
    revalidateAtDispatch: () => ({ ok: true }),
    writeJournal: { save: (journal) => {
      if (point === 'attempt' && ++saves === 2) end();
      inner.saveReviewWriteJournal(journal);
      if (point === 'attempt-saved' && saves++ === 1) end();
    } },
  });
  end();
}
