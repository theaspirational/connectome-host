// One Memory Review pass (native or Gap) over scripted replies: a real coordinator and Git bundle, a store that publishes a
// whole plan or nothing of it and refuses the pages it is told to. No model, provider, network or OKFy child. Fictional data.
import '../bundle-memory-host.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { StoredMessage } from '@animalabs/context-manager';
import type { ContentBlock, Membrane, NormalizedMessage, NormalizedRequest } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../../extensions/bundle-memory/coordinator.js';
import { committedDna } from '../../extensions/bundle-memory/dna-in-use.js';
import { readDnaManifest } from '../../extensions/bundle-memory/dna-manifest.js';
import { resolveBundleMemoryConfig } from '../../extensions/bundle-memory/index.js';
import { nativeOpeningFingerprint, type PrivateRoundSend } from '../../extensions/bundle-memory/native-review.js';
import { digest, OkfyWriteRefusedError, type ReviewMemory } from '../../extensions/bundle-memory/okfy.js';
import { runMemoryReview, type NativeReviewPassOptions, type RunMemoryReviewOptions } from '../../extensions/bundle-memory/review-runner.js';
import type { ReviewWriteTrigger } from '../../extensions/bundle-memory/write-origin.js';

export const page = (body: string, head = 'type: Memory\ntitle: Synthetic\ndescription: Synthetic.') => `---\n${head}\n---\n${body}\n`;
export const json = (value: unknown) => JSON.stringify(value);
export const lookup = (queries: string[], shows: string[] = []) =>
  json({ action: 'lookup', candidates: ['c'], queries: queries.map((text) => ({ text })), shows });

export interface Scene {
  /** Files of the bundle besides DNA, one core page and the declared types, by ID. */
  pages?: Record<string, string>;
  /** Over the nativeReview options of the scene (v1TimelineFiles and v1IdleReview.fold on). */
  nativeReview?: Record<string, unknown>;
  config?: Record<string, unknown>;
  rows?: StoredMessage[];
  /** What the store refuses: the page and its content to an OKFy code, with OKFy's words after it where a test needs them, or null. */
  refuse?: (id: string, content: string) => string | null;
}

export const rows = (): StoredMessage[] => [
  { id: 'm1', sequence: 1, participant: 'Ada', content: [{ type: 'text', text: 'We meet on Thursdays.' }], timestamp: new Date('2026-12-16T10:00:00Z') },
  { id: 'm2', sequence: 2, participant: 'PilotAgent', content: [{ type: 'text', text: 'Noted.' }], timestamp: new Date('2026-12-16T11:00:00Z') },
] as unknown as StoredMessage[];

export function scene(input: Scene = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bm-review-pass-'));
  const bundle = join(dir, 'bundle');
  const file = (id: string) => join(bundle, `${id}.md`);
  const put = (id: string, content: string) => { mkdirSync(dirname(file(id)), { recursive: true }); writeFileSync(file(id), content); };
  put('dna/10-fixture', 'Synthetic DNA.\n');
  put('core/standing', page('A fictional team.'));
  put('meta/extraction-plan', '---\ntype: ExtractionPlan\ntypes: [Memory, timeline]\n---\nSynthetic plan.\n');
  mkdirSync(join(bundle, 'notes'), { recursive: true });
  for (const [id, content] of Object.entries(input.pages ?? {})) put(id, content);
  const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], {
    env: { PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'synthetic@example.invalid' }, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'seed');
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath: bundle, dnaSha256: readDnaManifest(bundle).sha256, readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, v1Handoff: true, v1Timeline: true, v1TimelineFiles: true,
      v1IdleReview: { fold: true }, ...input.nativeReview },
    ...input.config,
  }));
  // As the strategy does when it reads the memory state.
  if (coordinator.config.gitPublication) coordinator.installDna(committedDna(coordinator.store, coordinator.store.gitHead(), null, null).dna!);
  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error('fixture DNA unverified');
  const core = coordinator.loadDiskCore(dna.text);
  coordinator.installActiveCore(core, dna.sha256);
  coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
  const text = (id: string): string | null => (existsSync(file(id)) ? readFileSync(file(id), 'utf8') : null);
  const sha = (id: string): string => { const now = text(id); return now === null ? 'absent' : digest(now); };
  /** The steps each plan tried, published or not. */
  const plans: string[][] = [];
  const corePages = (staged: ReadonlyMap<string, string>) => {
    const ids = new Set([...coordinator.loadDiskCore(dna.text).files.map((f) => f.relativePath.replace(/\.md$/, '')),
      ...[...staged.keys()].filter((id) => id.startsWith('core/'))]);
    return [...ids].sort().map((id) => { const content = staged.get(id) ?? text(id)!; return { path: `${id}.md`, sha256: digest(content), content }; });
  };
  coordinator.reviewMemory = {
    publications: {},
    async readNote() { return ''; },
    async query(q: string) { return { query: q, results: [], omitted: [] }; },
    async show(id: string, options?: { maxChars?: number }) {
      const content = text(id);
      if (content === null) return { id, exists: false, truncated: false };
      const max = options?.maxChars ?? 8000;
      return { id, exists: true, content: content.slice(0, max), sha256: digest(content), truncated: content.length > max, commit: git('rev-parse', 'HEAD') };
    },
    async takesOrigin() { return false; },
    async openPlan() {
      const staged = new Map<string, string>();
      const steps: string[] = [];
      plans.push(steps);
      return {
        get core() { return corePages(staged); },
        version: (id: string) => (staged.has(id) ? digest(staged.get(id)!) : undefined),
        async write(id: string, content: string, base: string, _evidence: unknown, operationId: string) {
          steps.push(id);
          const refused = input.refuse?.(id, content) ?? (sha(id) !== base ? 'E_WRITE_BASE_MOVED' : null);
          const [code, said = 'synthetic'] = refused?.split(/: (.*)/s) ?? [];
          if (code) throw new OkfyWriteRefusedError(operationId, `${code}: synthetic`, { code, message: `${code}: ${said}` });
          staged.set(id, content);
          return true;
        },
        async publish(authorize: () => boolean, opened: () => void) {
          if (!authorize()) throw new Error('not authorized');
          opened();
          for (const [id, content] of staged) put(id, content);
          git('add', '-A');
          git('commit', '-qm', 'plan');
          return { commit: git('rev-parse', 'HEAD') };
        },
        async discard() {},
      };
    },
    async close() {},
  } as unknown as ReviewMemory;

  const messages = input.rows ?? rows();
  const prefix = messages.map((m) => ({ participant: m.participant, content: m.content })) as NormalizedMessage[];
  const compiled = {
    messages: prefix,
    provenance: { branch: { name: 'main' }, messages: messages.map((m) => ({ kind: 'raw', bodies: [{ messageId: m.id, sequence: m.sequence, complete: true }] })) },
  } as unknown as NonNullable<NativeReviewPassOptions['compiled']>;
  const run = async (trigger: ReviewWriteTrigger, replies: string[], over: Partial<RunMemoryReviewOptions> = {},
    nativeOver: Partial<NativeReviewPassOptions> = {}) => {
    /** What the Host said before each reply: the opening message first, then each answer. */
    const said: string[] = [];
    const next = (tail: readonly NormalizedMessage[]): ContentBlock[] => {
      said.push((tail.at(-1)!.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n'));
      const reply = replies.shift();
      if (reply === undefined) throw new Error('no scripted reply');
      return [{ type: 'text', text: reply }];
    };
    const base = {
      messages, reviewedThroughSequence: 0, model: 'mock', estimateTokens: () => 10,
      revalidateBeforeWrite: () => ({ ok: true }), writeJournal: { save() {} },
      timelineFile: { session: 'synthetic-session', branch: 'main' }, writeOrigin: { trigger, fromSequence: 1, throughSequence: messages.at(-1)!.sequence },
    };
    const result = await runMemoryReview(coordinator, trigger === 'gap' ? {
      ...base, reviewedThroughSequence: 99,
      membrane: { complete: async (request: NormalizedRequest) => ({ content: next(request.messages) }) } as unknown as Membrane,
      late: { transcript: 'SOURCE', maxTokens: 64, ceilingTokens: 10_000_000, outputReserveTokens: 0, estimateRequestTokens: () => 10 },
      ...over,
    } : {
      ...base, membrane: null as never,
      native: {
        compiled, openedFingerprint: nativeOpeningFingerprint(prefix, compiled),
        prefix: { messages: prefix, system: '', assistantParticipant: 'PilotAgent', config: { model: 'mock', maxTokens: 64 } },
        sendRound: (async (tail: readonly NormalizedMessage[]) =>
          ({ kind: 'response', content: next(tail), fidelity: { established: true, altered: [] } })) as unknown as PrivateRoundSend,
        ceiling: { ok: true, ceilingTokens: 10_000_000, configuredLimitTokens: 10_000_000, overrideActive: false },
        outputReserveTokens: 0, estimateRequestTokens: () => 10, branch: { name: 'main' }, fence: 'f', handoff: true, handoffRecord: true,
        ...nativeOver,
      },
      ...over,
    });
    return { result, said, left: replies.length };
  };
  /** The IDs of the timeline pages on disk. */
  const timeline = () => git('ls-files', 'notes/timeline').split('\n').filter(Boolean).map((path) => path.replace(/\.md$/, ''));
  return { run, coordinator, bundle, git, put, text, sha, plans, timeline, close: () => rmSync(dir, { recursive: true, force: true }) };
}
export type ReviewScene = ReturnType<typeof scene>;
