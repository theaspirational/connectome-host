/**
 * The ordinary notes reads under the extension's `gitPublication` option
 * (EQN70 A4.4): memory-tools.ts answers okfy_show, okfy_query and
 * okfy_overview here, from Git alone. The working tree is never read, so a
 * draft, the index or a write that is under way is never shown. Only a search
 * asks OKFy, which is given the commit to search and reads it from Git too.
 *
 * One request is one tool call
 *
 *  1. The branch the bundle has checked out is read once from the symbolic HEAD,
 *     as OKFy's `publication.py` does, and that branch is resolved once, to a
 *     commit. "main" here and in the names below is that branch, whatever it is
 *     called. All that the answer holds (pages, list, search, links) is that
 *     commit's, read by confirmed-reads.ts, and the answer names it (`commit`).
 *     HEAD is not looked at again, so one that moves meanwhile does not mix two
 *     versions. The next call resolves both again: two calls can be of two
 *     versions, and say so.
 *  2. Only the version `main` names now is served. A next page of okfy_overview
 *     (`offset` above 0) must give the `commit` of the page before, and is served only when
 *     that is still the commit of `main`. When it is another commit or none is
 *     given, the call succeeds with `status: "restart"`, a `reason` and the
 *     request to start again from the first page. It holds no contents and no
 *     empty list, which could be taken for "nothing found". The given ID is
 *     only compared: Git is never asked about it, so an older version, which
 *     can have notes deleted since, is not shown.
 *  3. Nothing is kept between calls: no pin, file or state, and no count of
 *     restarts.
 *
 * A search is not refused for lack of OKFy: when OKFy gives no answer, does not
 * know how to search a commit, or finds an object of it damaged, the call says
 * that the search did not run, and the other two reads go on without OKFy.
 *
 * When `main` cannot be read the notes are unavailable, never absent, and there
 * is no other source to fall back to. So it is with a detached HEAD, or one that
 * names something else than a branch (`refs/heads/`): no other branch is guessed.
 *
 * OKFy's epoch (`epoch` in an answer) is information beside the read
 *
 *  `refs/okfy/epoch` names a blob with the last attempt and the commit it
 *  published (OKFy `publication.py`, b6ed8e2f). It never decides what is read or
 *  whether. `on-main`: that commit is in the history of `main`, which may have
 *  gone on since. `mismatch`: it is not. `none`: nothing was published this way.
 *  `unverified`: the last attempt was fenced (which says nothing about `main`),
 *  or the record or the history cannot be read. The two refs are not read in one
 *  instant, so a publication that lands meanwhile can show a mismatch once. This is no
 *  recovery check: publication-link.ts settles attempts, by OKFy's own.
 */
import { isUtf8 } from 'node:buffer';
import { BundleStore } from './bundle-store.js';
import { bindConfirmedReads, type ConfirmedRead } from './confirmed-reads.js';
import { GIT_ID_RE } from './digests.js';
import type { FactsOption } from './facts-read.js';
import { askFacts, FACTS_TOOL_NAME } from './facts-tool.js';
import { askRules, RULES_TOOL_NAME } from './rules-read.js';
import type { Facts } from './facts.js';
import { FactsKept } from './notes-scope.js';
import type { OkfyQuery } from './notes-scope.js';

const BRANCHES = 'refs/heads/';
const EPOCH = 'refs/okfy/epoch';
/** Far above any epoch record. */
const MAX_EPOCH_BYTES = 4096;

export type EpochStatus = { status: 'on-main' | 'mismatch'; commit: string } | { status: 'none' | 'unverified' };

const failed = (text: string) => ({ text: `Bundle memory: ${text}`, isError: true });
/** A next page that cannot be served. It does not name the commit of `main`: only a first page gives one to go on with. */
const restart = (reason: 'commit-not-current' | 'commit-missing', epoch: EpochStatus) => ({
  text: JSON.stringify({
    scope: 'notes', status: 'restart', reason, epoch,
    notice: `${reason === 'commit-missing' ? 'A next page needs the commit of the page before'
      : 'The notes are at another commit than the page before'}, so this page is not given; that says nothing about which notes exist. ` +
      'Drop the pages read so far and start again from the first page: the same call without offset and commit.',
  }),
  isError: false,
});
const notNow = (why: string) => failed(`the notes cannot be read now (${why}); this does not say that a note is absent`);

export class MainReads {
  private readonly bundle: BundleStore;
  private readonly facts: FactsKept | undefined;

  /** `facts`: the option of that name, for a search (searchNotes) and the facts tool. */
  constructor(root: string, facts?: FactsOption) {
    this.facts = facts && new FactsKept(facts);
    // The DNA is neither read nor served here.
    this.bundle = new BundleStore({ bundlePath: root, dnaSha256: '' });
  }

  /** `okfy`: asked by a search only. Rejects with its SearchFailedError. `timelineTool`: the agent has it too (searchNotes). */
  async call(tool: string, input: Record<string, unknown>, okfy: OkfyQuery, timelineTool = false): Promise<{ text: string; isError: boolean }> {
    const paged = tool === 'okfy_overview';
    let args = input;
    let asked: string | undefined;
    if (paged && input.commit !== undefined) {
      const { commit, ...rest } = input;
      if (typeof commit !== 'string' || !GIT_ID_RE.test(commit) || rest.offset === undefined) {
        return failed('commit must be the full commit ID of the page before, given with its next offset');
      }
      asked = commit;
      args = rest;
    }
    const { offset } = args;
    const nextPage = paged && typeof offset === 'number' && offset > 0;
    let branch: string;
    let commit: string;
    let tree: string;
    let epoch: EpochStatus;
    try {
      const head = this.head();
      if (head === null) return notNow("the bundle's HEAD is detached, so no branch is checked out");
      if (!head.startsWith(BRANCHES)) return notNow("the bundle's HEAD does not name a branch");
      branch = head.slice(BRANCHES.length);
      const refs = this.refs(head);
      const found = refs.get(head);
      if (!found) return notNow(`the checked-out branch ${branch} has no readable commit`);
      commit = found;
      const at = this.treeOf(commit);
      if (at === null) return notNow(`the commit of ${branch} is missing or unreadable`);
      tree = at;
      epoch = this.epoch(refs.get(EPOCH), commit);
    } catch {
      return notNow('the bundle repository gave no answer');
    }
    if (asked !== undefined && asked !== commit) return restart('commit-not-current', epoch);
    if (asked === undefined && nextPage) return restart('commit-missing', epoch);
    const bound = bindConfirmedReads(this.bundle, { commit, tree }, this.facts !== undefined);
    if (bound.status !== 'bound') return { text: bound.reason, isError: true };
    if ((tool === FACTS_TOOL_NAME || (tool === RULES_TOOL_NAME && this.facts?.option.rules)) && this.facts) {
      const facts = bound.reads.facts(this.facts);
      bound.reads.end();
      if (facts.status !== 'answered') return { text: facts.reason, isError: true };
      const answer = (tool === RULES_TOOL_NAME ? askRules : askFacts)(facts.answer, input, Date.now());
      return typeof answer === 'string' ? failed(`${tool}: ${answer}`) : { text: JSON.stringify({ ...answer, commit }), isError: false };
    }
    const read: ConfirmedRead = tool === 'okfy_query' ? await bound.reads.search(args, okfy, timelineTool, this.facts) : bound.reads.read(tool, args);
    bound.reads.end();
    if (read.status === 'answered') {
      return { text: JSON.stringify({ ...read.answer, commit, epoch }), isError: false };
    }
    if (read.status === 'absent') return failed(`there is no note ${read.id} in commit ${commit} of ${branch} (epoch: ${epoch.status})`);
    return { text: read.reason, isError: true };
  }

  /** The facts of the commit that the checked-out branch names now, left out where it is still `known`; null where the notes cannot be read now. */
  factsNow(known?: string): { commit: string; facts?: Facts } | null {
    if (!this.facts) return null;
    try {
      const head = this.head();
      const commit = head?.startsWith(BRANCHES) ? this.refs(head).get(head) : undefined;
      if (!commit) return null;
      if (commit === known) return { commit };
      const tree = this.treeOf(commit);
      const bound = tree && bindConfirmedReads(this.bundle, { commit, tree }, true);
      if (!bound || bound.status !== 'bound') return null;
      const read = bound.reads.facts(this.facts);
      bound.reads.end();
      return read.status === 'answered' ? { commit, facts: read.answer } : null;
    } catch {
      return null;
    }
  }

  /** The full name of the ref HEAD stands for; null when HEAD is detached. Throws when Git cannot say. */
  private head(): string | null {
    const { status, stdout, stderr } = this.bundle.gitAnswer(['symbolic-ref', '-q', 'HEAD']);
    if (status === 1 && stderr === '') return null;
    // A name that is not UTF-8 could be taken for another branch's.
    if (status !== 0 || !isUtf8(stdout)) throw new Error('no usable answer');
    return stdout.toString('utf8').replace(/\n$/, '');
  }

  /** The checked-out branch and the epoch by their exact names, in one look. Git leaves out a ref it cannot read, and warns. */
  private refs(branch: string): Map<string, string> {
    const { stdout, stderr } = this.bundle.gitAnswer(['for-each-ref', '--format=%(refname) %(objectname)', branch, EPOCH]);
    const refs = new Map(stdout.toString('utf8').split('\n').map(line => line.split(' ') as [string, string])
      .filter(([, id]) => id !== undefined && GIT_ID_RE.test(id)));
    // There, but not readable: not the same as none.
    if (!refs.has(EPOCH) && stderr.includes(EPOCH)) refs.set(EPOCH, '');
    return refs;
  }

  /** Whether the history of `main` has this existing commit; null when Git cannot say. */
  private contains(main: string, commit: string): boolean | null {
    const { status, stderr } = this.bundle.gitAnswer(['merge-base', '--is-ancestor', commit, main]);
    // Git also exits with 1 when it could not read a commit on the way, and then says so.
    return status === 0 ? true : status === 1 && stderr === '' ? false : null;
  }

  private treeOf(commit: string): string | null {
    // Of a commit only: `^{tree}` would also follow a tag.
    if (this.object(commit)?.type !== 'commit') return null;
    const tree = this.object(`${commit}^{tree}`);
    return tree?.type === 'tree' ? tree.id : null;
  }

  private object(name: string): { id: string; type: string; size: number } | null {
    const { status, stdout } = this.bundle.gitAnswer(['cat-file', '--batch-check'], `${name}\n`);
    const [id, type, size] = stdout.toString('latin1').trimEnd().split(' ');
    return status === 0 && id && GIT_ID_RE.test(id) && type && /^\d+$/.test(size ?? '') ? { id, type, size: Number(size) } : null;
  }

  private epoch(id: string | undefined, main: string): EpochStatus {
    const unverified = { status: 'unverified' } as const;
    try {
      if (id === undefined) return { status: 'none' };
      const blob = this.object(id);
      if (blob?.type !== 'blob' || blob.size > MAX_EPOCH_BYTES) return unverified;
      const answer = this.bundle.gitAnswer(['cat-file', 'blob', id]);
      const record = JSON.parse(answer.stdout.toString('utf8')) as Record<string, unknown> | null;
      if (answer.status !== 0 || record === null || Object.keys(record).sort().join() !== 'attempt,commit,epoch,outcome') return unverified;
      const { outcome, commit } = record;
      if (outcome !== 'published' || typeof commit !== 'string' || !GIT_ID_RE.test(commit)) return unverified;
      if (commit === main) return { status: 'on-main', commit };
      // A commit Git does not have (pruned, or damage) proves nothing here.
      if (this.object(commit)?.type !== 'commit') return unverified;
      const on = this.contains(main, commit);
      return on === null ? unverified : { status: on ? 'on-main' : 'mismatch', commit };
    } catch {
      return unverified;
    }
  }
}
