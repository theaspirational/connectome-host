/**
 * One Review plan on the private OKFy connection (publication-link.ts): every change is a step in OKFy's one private
 * clone, and the plan is published as one commit or not at all. Used only under the extension's `gitPublication` option.
 *
 * What OKFy does (213d8aee), only when it is started with `OKFY_PUBLICATION_SCRATCH`:
 *
 *  1. `okfy_plan_begin` `{ plan_id, actor, label?, span?, watch }` clones the verified branch HEAD and answers `{ version: 1,
 *     effect: "open", plan_id, ref, old, watched }`; `watched` is every page of the watched folders (core/) in the staged view, byte for byte.
 *  2. `okfy_write` and `okfy_reorganize` take `plan_id`, and their `operation_id` is the step's ID. They answer
 *     `{ effect: "staged" | "no-op", persisted: false, channel: "plan", plan_id, step, operation_id, request, bases,
 *     versions, replayed, watched }`, or a refusal, after which the earlier steps are still staged.
 *  3. `okfy_show` and `okfy_links` take `plan_id` and then read the staged view.
 *  4. `okfy_plan_publish` `{ plan_id, steps }`, `steps` being every staged step in order. With the writer lock held and
 *     the one commit built, OKFy sends `okfy/publication-ready` on the same stdio and waits. Only an answer
 *     `{ attempt }` lets it go on, to `okfy/publication-record` with the intent and then to the refs. A plan whose
 *     pages all end as they began is answered "no-op", with no `ready`.
 *  5. `okfy_plan_discard` `{ plan_id }`.
 *
 * What the Host relies on: OKFy publishes nothing of a plan without the attempt that `ready` answers with, and nothing of
 * that attempt without the stored intent. So until `ready` nothing here is durable or live, and a plan with no stored
 * intent had no effect, whatever became of the child, the call or its answer. Nothing is ever sent twice.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BRANCH_REF_RE, digest, GIT_ID_RE, SHA256_RE } from './digests.js';
import { OkfyWriteRefusedError } from './okfy.js';
import { planRequestSha256, type PublicationIntent, type PublicationJournal } from './publication-journal.js';

export const PLAN_BEGIN_TOOL = 'okfy_plan_begin';
export const PLAN_PUBLISH_TOOL = 'okfy_plan_publish';
export const PLAN_DISCARD_TOOL = 'okfy_plan_discard';

export type Fields = Record<string, unknown>;
/** `value` as a record of fields, or null. */
export const fields = (value: unknown): Fields | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : null;
export const hasExactly = (value: Fields | null, keys: readonly string[]): value is Fields =>
  value !== null && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** OKFy answered the plan as committed, and the Host's own check of that answer failed: no interruption. */
export class AnswerCheckError extends Error {}

/** A core/ page of the staged view. */
export interface StagedCorePage { path: string; sha256: string; content: string }

/** What a step did to its pages. `effect` false: OKFy answered "no-op", the pages are as requested already. */
export interface StagedStep { effect: boolean; versions: ReadonlyMap<string, string> }

/** What the plan runs on. */
export interface PlanConnection {
  call(tool: string, input: Fields): Promise<string>;
  journal(): PublicationJournal | null;
  /** The child gave no answer, or one that is not of the plan: it is to be drained and replaced. */
  lost(): void;
}

function readCore(value: unknown): StagedCorePage[] {
  const pages = Array.isArray(value) ? value.map(fields) : [null];
  const ok = pages.every(page => hasExactly(page, ['path', 'sha256', 'content']) && typeof page.path === 'string' &&
    /^core\/.+\.md$/.test(page.path) && typeof page.content === 'string' && digest(page.content) === page.sha256) &&
    new Set(pages.map(page => page!.path)).size === pages.length;
  if (!ok) throw new Error('OKFy gave no staged core of the known form');
  return pages as unknown as StagedCorePage[];
}

const digests = (core: readonly StagedCorePage[]) => Object.fromEntries(core.map(page => [page.path, page.sha256]));

/** `{ page: digest or "absent" }`. */
function readVersions(value: unknown): Map<string, string> {
  const entries = Object.entries(fields(value) ?? { '': null });
  if (!entries.every(([, v]) => typeof v === 'string' && (v === 'absent' || SHA256_RE.test(v)))) {
    throw new Error('OKFy gave no page versions of the known form');
  }
  return new Map(entries as Array<[string, string]>);
}

export class PublicationPlan {
  /** staging -> publishing -> ready (the one `ready` was asked) -> closed; nothing goes back. */
  private phase: 'staging' | 'publishing' | 'ready' | 'closed' = 'staging';
  private readonly steps: string[] = [];
  /** The request of each step that had an effect, in order. */
  private readonly requests: string[] = [];
  private readonly bases = new Map<string, string>();
  private readonly versions = new Map<string, string>();
  private authorize: () => boolean = () => false;
  private opened: () => void = () => {};
  private attempt: string | null = null;
  /** What `ready` said; the intent must be of the same. */
  private announced: Pick<PublicationIntent, 'operation_id' | 'ref' | 'old' | 'new' | 'request'> | null = null;

  private constructor(readonly id: string, private readonly on: PlanConnection, private readonly ref: string,
    private readonly old: string, private pages: StagedCorePage[]) {}

  static async begin(id: string, input: Fields, on: PlanConnection): Promise<PublicationPlan> {
    const said = await ask(on, id, PLAN_BEGIN_TOOL, { ...input, watch: ['core/'], plan_id: id });
    try {
      if (said.version !== 1 || said.effect !== 'open' || said.plan_id !== id || typeof said.ref !== 'string' || !BRANCH_REF_RE.test(said.ref) ||
          typeof said.old !== 'string' || !GIT_ID_RE.test(said.old)) throw new Error('OKFy opened no plan of the known form');
      return new PublicationPlan(id, on, said.ref, said.old, readCore(said.watched));
    } catch (err) {
      // Whatever plan it has open now is not this one.
      on.lost();
      throw nothingPublished(id, err);
    }
  }

  /** Whether its clone is still there in the process that made it. */
  get open(): boolean { return this.phase !== 'closed'; }

  /** Every core/ page as it is after the steps so far. Staged only: none of it is live. */
  get core(): readonly StagedCorePage[] { return this.pages; }

  /** A page's version after the steps so far, or undefined: no step changed it. */
  version(id: string): string | undefined { return this.versions.get(id); }

  /** A read of the staged view. */
  async read(tool: string, input: Fields): Promise<string> {
    this.staging();
    try {
      return await this.on.call(tool, { ...input, plan_id: this.id });
    } catch (err) {
      this.fail();
      throw nothingPublished(this.id, err);
    }
  }

  /** One change, after the ones before it. `bases`: every page it may change, as sent. Throws when it is not staged. */
  async step(tool: string, input: Fields, bases: Readonly<Record<string, string>>): Promise<StagedStep> {
    this.staging();
    const operationId = String(input.operation_id);
    const said = await ask(this.on, operationId, tool, { ...input, plan_id: this.id });
    try {
      if ((said.effect !== 'staged' && said.effect !== 'no-op') || said.persisted !== false || said.channel !== 'plan' ||
          said.plan_id !== this.id || said.operation_id !== operationId || said.step !== this.steps.length + 1 || said.replayed !== false ||
          typeof said.request !== 'string' || !SHA256_RE.test(said.request)) throw new Error('OKFy gave no answer of the known form to a step');
      const [from, to, core] = [readVersions(said.bases), readVersions(said.versions), readCore(said.watched)];
      if (!isDeepStrictEqual(Object.fromEntries(from), { ...bases })) throw new Error('OKFy staged a step on other bases');
      if ([...to.keys()].some(id => !from.has(id))) throw new Error('OKFy changed a page that the step does not name');
      for (const id of from.keys()) if (!to.has(id)) to.set(id, 'absent');
      const effect = said.effect === 'staged';
      const expected = digests(this.pages);
      for (const [id, version] of to) {
        if ((this.versions.get(id) ?? from.get(id)) !== from.get(id)) throw new Error('OKFy staged a step on another version than the one before it left');
        if (!effect && version !== from.get(id)) throw new Error('OKFy changed a page in a step without effect');
        if (!id.startsWith('core/')) continue;
        if (version === 'absent') delete expected[`${id}.md`];
        else expected[`${id}.md`] = version;
      }
      if (effect && [...to].every(([id, version]) => version === from.get(id))) throw new Error('OKFy staged a step that changed nothing');
      if (!isDeepStrictEqual(digests(core), expected)) throw new Error('the staged core is not what the steps so far make of it');
      this.steps.push(operationId);
      if (effect) {
        this.requests.push(said.request);
        for (const [id, version] of to) {
          if (!this.bases.has(id)) this.bases.set(id, from.get(id)!);
          this.versions.set(id, version);
        }
        this.pages = core;
      }
      return { effect, versions: to };
    } catch (err) {
      this.fail();
      throw nothingPublished(operationId, err);
    }
  }

  /**
   * Publish every step as one commit. `authorize`: asked once, while OKFy holds the writer lock with the finished commit,
   * and with nothing awaited between its answer and the durable attempt. `opened`: called when the attempt is on disk and
   * before OKFy has it; a throw withdraws it. Null: every page ends as it began, so there was nothing to commit.
   * OkfyWriteRefusedError: proven without effect. Any other error: published or not, only the attempt can tell.
   */
  async publish(authorize: () => boolean, opened: () => void): Promise<{ commit: string } | null> {
    this.staging();
    [this.authorize, this.opened, this.phase] = [authorize, opened, 'publishing'];
    let said: Fields | null = null;
    let failure: unknown;
    try {
      said = fields(JSON.parse(await this.on.call(PLAN_PUBLISH_TOOL, { plan_id: this.id, steps: this.steps })));
    } catch (err) {
      // Not a cancellation: the child may still be at work. It gets no attempt and no record from here on.
      failure = err;
    }
    this.phase = 'closed';
    if (!said) this.on.lost();
    const journal = this.on.journal();
    const intent = this.attempt === null ? null : journal?.get(this.attempt)?.intent ?? null;
    const changed = [...this.versions].filter(([id, version]) => version !== this.bases.get(id));
    const claimed = said !== null && !said.error && said.effect === 'committed';
    if (intent === null) {
      if (this.attempt !== null) {
        if (!journal) throw new Error('the memory store was closed under an open attempt');
        if (!journal.get(this.attempt)?.withdrawn) {
          journal.withdraw(this.attempt, claimed ? 'uncertain' : said === null ? 'lost' : undefined);
        }
      }
      if (claimed) throw new Error('OKFy reported a publication that it did not announce');
      if (said !== null && !said.error && said.effect === 'no-op' && said.persisted === false && said.operation_id === this.id &&
          this.attempt === null && changed.length === 0) return null;
      throw refusal(this.id, said) ?? nothingPublished(this.id, failure ?? 'OKFy published nothing');
    }
    // OKFy's own words say what stood in the way. No code with them: it was no page of the plan.
    if (intent.outcome === 'not-published') {
      throw nothingPublished(this.id, `the publication was fenced${typeof said?.message === 'string' && said.message ? `: ${said.message}` : ''}`);
    }
    if (intent.outcome !== 'published') throw failure ?? new Error('the publication is not settled');
    if (intent.phase !== 'settled') throw new Error(`published, but its files are ${intent.phase}`);
    if (!claimed) throw failure ?? new Error('published, but OKFy did not confirm it');
    const checked = ((): boolean => {
      try {
        const [from, to] = [readVersions(said!.bases), readVersions(said!.versions)];
        return said!.operation_id === this.id && said!.commit === intent.new &&
          [...from.keys(), ...to.keys()].every(id => this.bases.has(id)) &&
          changed.every(([id, version]) => from.get(id) === this.bases.get(id) && (to.get(id) ?? 'absent') === version);
      } catch {
        return false;
      }
    })();
    if (!checked) throw new AnswerCheckError('the answer names another commit or other pages than the publication');
    return { commit: intent.new };
  }

  /** Give the plan up. Nothing of it was published; a child that does not confirm it is replaced. */
  async discard(): Promise<void> {
    if (this.phase !== 'staging') return;
    this.phase = 'closed';
    const said = await this.on.call(PLAN_DISCARD_TOOL, { plan_id: this.id }).then(text => fields(JSON.parse(text)), () => null).catch(() => null);
    if (said?.effect !== 'discarded') this.on.lost();
  }

  /** OKFy's `okfy/publication-ready`: the durable attempt, or a throw. Asked once, only while `publish` waits. */
  ready(value: unknown): string {
    if (this.phase !== 'publishing') throw new Error('no plan waits for this');
    this.phase = 'ready';
    const said = fields(value);
    const next = said?.new;
    if (!hasExactly(said, ['version', 'plan_id', 'ref', 'old', 'new', 'steps', 'watched', 'request']) || said.version !== 1 ||
        said.plan_id !== this.id || said.ref !== this.ref || said.old !== this.old ||
        typeof next !== 'string' || !GIT_ID_RE.test(next) || next.length !== this.old.length || next === this.old ||
        !isDeepStrictEqual(said.steps, this.steps) || !isDeepStrictEqual(said.watched, digests(this.pages)) ||
        said.request !== planRequestSha256(this.bases, this.requests) ||
        ![...this.versions].some(([id, version]) => version !== this.bases.get(id))) {
      throw new Error('this is not the plan that was staged');
    }
    if (!this.authorize()) throw new Error('the Review may not publish any more');
    const journal = this.on.journal();
    if (!journal) throw new Error('the memory store is not open');
    const attempt = randomUUID();
    journal.open(attempt, this.id);
    this.attempt = attempt;
    this.announced = { operation_id: this.id, ref: this.ref, old: this.old, new: next, request: said.request };
    try {
      this.opened();
    } catch (err) {
      journal.withdraw(attempt);
      throw err;
    }
    return attempt;
  }

  /** Whether this first intent is the one `ready` announced, and the plan still waits for it. */
  takes(attempt: string, intent: Fields): boolean {
    return this.phase === 'ready' && this.attempt === attempt && this.announced !== null && intent.version === 2 &&
      Object.entries(this.announced).every(([key, value]) => intent[key] === value);
  }

  private staging(): void {
    if (this.phase !== 'staging') throw nothingPublished(this.id, 'the plan is closed');
  }

  private fail(): void {
    this.phase = 'closed';
    this.on.lost();
  }
}

/** OKFy's answer without an error, or a throw that says nothing was published: before `ready` nothing can be. */
async function ask(on: PlanConnection, operationId: string, tool: string, input: Fields): Promise<Fields> {
  let said: Fields | null;
  try {
    said = fields(JSON.parse(await on.call(tool, input)));
  } catch (err) {
    on.lost();
    throw nothingPublished(operationId, err);
  }
  const refused = refusal(operationId, said);
  if (refused) throw refused;
  if (said) return said;
  on.lost();
  throw nothingPublished(operationId, 'missing OKFy result');
}

/** An answer with an error, as a refusal; only an explicit one names its code. */
function refusal(operationId: string, said: Fields | null): OkfyWriteRefusedError | null {
  if (typeof said?.error !== 'string' || said.error === '') return null;
  return new OkfyWriteRefusedError(operationId, typeof said.message === 'string' && said.message ? said.message : said.error,
    said.effect === 'refused' ? { code: said.error, message: said.message } : undefined);
}

function nothingPublished(operationId: string, why: unknown): OkfyWriteRefusedError {
  return why instanceof OkfyWriteRefusedError ? why
    : new OkfyWriteRefusedError(operationId, `${why instanceof Error ? why.message : why}; nothing was published`);
}
