/**
 * The agent's notes/ reads of one Host request, bound to one confirmed commit
 * of the bundle (EQN70 A4.4).
 *
 * Used only under the extension's `gitPublication` option, by the agent's
 * memory tools (main-reads.ts: one request is one tool call, and the version
 * is the commit the checked-out branch names then). It reads Git objects and returns values;
 * it writes nothing and picks no version.
 *
 * Interface for the caller
 *
 *  1. The caller supplies the version it holds as confirmed: the commit and
 *     tree of an accepted `InitialBaseline` (initial-baseline.ts), or those of
 *     a later write it confirmed itself, or the commit it found on the checked-out
 *     branch. Here the branch, HEAD, the index and the working tree are never looked at, so nothing that moves or edits them
 *     changes an answer, and whether the version is still the newest is not
 *     asked here.
 *  2. One `bindConfirmedReads` per request, at its first notes read; every
 *     notes read of the request goes through the one handle, with each `links`
 *     entry followed by a `read` on it; `end()` when the request ends. The
 *     next request binds the version that is confirmed then.
 *  3. Every object is found by its ID and checked against it, from the commit
 *     down to the page, so an answer is the confirmed version's bytes or none.
 *     A search is OKFy's: it is given the commit and checks the pages it reads
 *     the same way, and only pages the confirmed tree has are taken from it.
 *  4. `absent` is said only of a page the confirmed tree was read for and does
 *     not have. `unavailable`: a needed object is missing, unreadable, damaged
 *     or a malformed tree, so nothing is known about the page. The caller must tell the
 *     agent that memory cannot be read now; it may not answer from disk,
 *     another commit, or as if the page did not exist. `refused`: the path or
 *     argument rules of notes-scope.ts, unchanged, or an entry that is not a
 *     plain bounded note (a link, a submodule, too large, not UTF-8).
 *  5. notes/ only. core/ and dna/ are refused, and a page's links to them are
 *     not listed: while a generation is pending, the commit's core/ is the
 *     pending core and not the one the agent runs on. The agent keeps getting
 *     its active core and the verified DNA from the system pack alone; nothing
 *     here activates, stages or shows a pending generation.
 *
 * Limits
 *
 *  Folders are walked by path, and one tree object can be at many paths, so a
 *  few small objects can name exponentially many. Binding therefore stops at
 *  MAX_EXPANDED_PATHS entries, counted once for each path below notes/ that
 *  has them, and at folders more than MAX_FOLDER_DEPTH below notes/. A version
 *  past either limit is unavailable as a whole: a part of it could not say that
 *  a page is absent. Each tree object is read and parsed once. The limit of an
 *  answer (MAX_SCAN_ENTRIES of notes-scope.ts) is lower and unchanged.
 *
 * Callsite: memory-tools.ts, `handleToolCall`, the one place every ordinary
 * okfy_show, okfy_query and okfy_overview passes.
 *
 * Deferred: these keep reading what they read today
 *
 *  - okfy_show's `max_tokens`: OKFy's own rendering; refused here rather than
 *    imitated.
 *  - The Review's private client asks OKFy (okfy.ts `openReviewMemory`): its
 *    query, show and list name the commit (ReviewPublications.head). Its links
 *    and bases before a plan read the files, and the plan's own copy of the
 *    commit checks them again.
 *  - The Host's checks and task lists around a Review (BundleStore `concept*`
 *    in review-runner.ts): they look for what stands in the way of a write in
 *    the files, a draft included, or choose work whose pages are then read by
 *    commit.
 *  - Core and DNA loading (`loadCoreSnapshot`, `loadVerifiedDna`) and write
 *    reconciliation (strategy.ts), which have their own checks.
 *  - The timeline tool (timeline-read.ts), which reads Chronicle, not the bundle.
 */
import { guideHidden } from './guides.js';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import type { BundleStore } from './bundle-store.js';
import { digest, GIT_ID_RE } from './digests.js';
import { pageDates } from './frontmatter-dates.js';
import type { Facts } from './facts.js';
import type { InitialBaseline } from './initial-baseline.js';
import { linkedConceptIds } from './notes-structure.js';
import {
  MAX_FILE_BYTES, noteId, notesAnswer, NotesReadRefusedError, pageSections, refuse, searchNotes, shownNoteId, shownPart, type FactsAsked, type FactsKept, type NoteSource, type OkfyQuery,
} from './notes-scope.js';

/** Why there is no answer. */
export type NoConfirmedAnswer = { status: 'refused' | 'unavailable'; reason: string };
export type ConfirmedRead =
  | { status: 'answered'; answer: object }
  | { status: 'absent'; id: string }
  | NoConfirmedAnswer;

/** The answer of an okfy_show. */
export interface ConfirmedNote {
  id: string;
  content: string;
  /** Of the whole file, also when `content` is cut. */
  sha256: string;
  truncated: boolean;
  /** The notes/ pages `content` links to, and whether the same version has them. */
  links: Array<{ id: string; exists: boolean }>;
  /** Of one section: its heading, and the page's dates, which stand in the frontmatter that `content` leaves out. */
  section?: string;
  verified_at?: string;
  expires?: string;
}

/** The answer of an okfy_show with `outline`. */
export type ConfirmedOutline = Pick<ConfirmedNote, 'id' | 'sha256' | 'verified_at' | 'expires'> & { sections: string[] };

/** The notes reads of one request. */
export interface ConfirmedReads {
  readonly commit: string;
  readonly tree: string;
  /** An ordinary okfy_show or okfy_overview. Synchronous. */
  read(tool: string, input: Record<string, unknown>): ConfirmedRead;
  /** An ordinary okfy_query: OKFy searches this commit. Rejects with SearchFailedError when OKFy gives no answer. */
  search(input: Record<string, unknown>, okfy: OkfyQuery, timelineTool?: boolean, facts?: FactsKept): Promise<ConfirmedRead>;
  /** The facts of this commit (the `facts` option). */
  facts(kept: FactsKept): { status: 'answered'; answer: Facts } | NoConfirmedAnswer;
  /** The request is over: every later read is refused. */
  end(): void;
}

class Unavailable extends Error {}

/** `Pick`: an accepted baseline is passed as it is. */
export function bindConfirmedReads(
  bundle: BundleStore,
  version: Pick<InitialBaseline, 'commit' | 'tree'>,
  /** The `facts` option, for a list and a read. */
  facts: FactsAsked = false,
): { status: 'bound'; reads: ConfirmedReads } | NoConfirmedAnswer {
  const { commit, tree } = version;
  let ended = false;
  try {
    if (![commit, tree].every(id => typeof id === 'string' && GIT_ID_RE.test(id)) || commit.length !== tree.length) {
      refuse('the confirmed version is not a full commit and tree ID');
    }
    const notes = new CommittedNotes(bundle, commit, tree);
    return {
      status: 'bound',
      reads: {
        commit,
        tree,
        read(tool, input) {
          try {
            if (ended) refuse('the request these reads were bound for has ended');
            if (tool !== 'okfy_show') return { status: 'answered', answer: notesAnswer(notes, tool, input, facts) };
            const id = shownNoteId(input, ['max_chars', 'section', 'outline']);
            if (guideHidden(id, facts)) return { status: 'absent', id };
            const answer = notes.show(id, input.max_chars, shownPart(input));
            return answer ? { status: 'answered', answer } : { status: 'absent', id };
          } catch (err) {
            return noAnswer(err);
          }
        },
        async search(input, okfy, timelineTool, facts) {
          try {
            if (ended) refuse('the request these reads were bound for has ended');
            return { status: 'answered', answer: await searchNotes(notes, input, okfy, timelineTool, facts) };
          } catch (err) {
            return noAnswer(err);
          }
        },
        facts(kept) {
          try {
            if (ended) refuse('the request these reads were bound for has ended');
            return { status: 'answered', answer: kept.of(notes) };
          } catch (err) {
            return noAnswer(err);
          }
        },
        end() { ended = true; },
      },
    };
  } catch (err) {
    return noAnswer(err);
  }
}

function noAnswer(err: unknown): NoConfirmedAnswer {
  if (err instanceof NotesReadRefusedError) return { status: 'refused', reason: err.message };
  if (err instanceof Unavailable) {
    return { status: 'unavailable', reason: `Bundle memory: the confirmed version cannot be read now (${err.message}); this does not say that a note is absent` };
  }
  throw err;
}

/** The most entries, over all paths, of the folders below notes/ (see Limits). */
export const MAX_EXPANDED_PATHS = 100_000;
/** The most folders between notes/ and a page. */
export const MAX_FOLDER_DEPTH = 32;

/** A full object ID. */
const FOLDER = '40000';
const PLAIN = new Set(['100644', '100755']);
/** Every mode Git accepts in a tree: the above, a link, a submodule, and 100664 of early versions. */
const MODES = new Set([FOLDER, ...PLAIN, '120000', '160000', '100664']);

interface TreeEntry { mode: string; id: string }

/** The notes/ pages of one commit. The folders and sizes are read once, here; a page's bytes when it is asked for. */
class CommittedNotes implements NoteSource {
  /** Each folder below notes/ that a note ID can name, itself included. */
  private readonly folders = new Map<string, ReadonlyMap<string, TreeEntry>>();
  private readonly sizes: ReadonlyMap<string, number>;
  private readonly top: TreeEntry | undefined;

  constructor(private readonly bundle: BundleStore, readonly commit: string, tree: string) {
    const named = /^tree ([0-9a-f]+)\n/.exec(this.objects('commit', [commit]).get(commit)!.toString('latin1'))?.[1];
    if (named !== tree) refuse('the confirmed commit does not have the confirmed tree');
    this.top = parseTree(tree, this.objects('tree', [tree]).get(tree)!).get('notes');
    let level = this.top?.mode === FOLDER ? [{ path: 'notes', id: this.top.id }] : [];
    const pages: string[] = [];
    const parsed = new Map<string, ReadonlyMap<string, TreeEntry>>();
    let expanded = 0;
    for (let depth = 0; level.length; depth++) {
      if (depth > MAX_FOLDER_DEPTH) throw new Unavailable(`notes/ has folders more than ${MAX_FOLDER_DEPTH} deep`);
      for (const [id, bytes] of this.objects('tree', level.map(folder => folder.id).filter(id => !parsed.has(id)))) {
        parsed.set(id, parseTree(id, bytes));
      }
      const below: typeof level = [];
      for (const { path, id } of level) {
        const entries = parsed.get(id)!;
        // Before the entries are walked, so that no more paths than the limit are ever made.
        expanded += entries.size;
        if (expanded > MAX_EXPANDED_PATHS) throw new Unavailable(`notes/ has more than ${MAX_EXPANDED_PATHS} entries`);
        this.folders.set(path, entries);
        for (const [name, entry] of entries) {
          const at = `${path}/${name}`;
          if (entry.mode === FOLDER && noteId.test(at)) below.push({ path: at, id: entry.id });
          else if (PLAIN.has(entry.mode) && at.endsWith('.md') && noteId.test(at.slice(0, -3))) pages.push(entry.id);
        }
      }
      level = below;
    }
    this.sizes = this.pageSizes(pages);
  }

  folder(path: string): 'folder' | 'absent' | 'other' {
    if (this.folders.has(path)) return 'folder';
    const cut = path.lastIndexOf('/');
    const entry = cut < 0 ? this.top : this.folders.get(path.slice(0, cut))?.get(path.slice(cut + 1));
    return entry ? 'other' : 'absent';
  }

  *entries(path: string) {
    for (const [name, { mode, id }] of this.folders.get(path)!) {
      const kind = mode === FOLDER ? 'folder' as const : PLAIN.has(mode) ? 'file' as const : 'other' as const;
      yield { name, kind, size: () => this.sizes.get(id) ?? null };
    }
  }

  /** Null: this version has no such page. */
  show(id: string, maxChars: unknown, part: ReturnType<typeof shownPart> = {}): ConfirmedNote | ConfirmedOutline | null {
    if (maxChars !== undefined && (typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars < 1)) {
      refuse('max_chars must be a positive integer');
    }
    const blob = this.page(id);
    if (blob === null) return null;
    const bytes = this.objects('blob', [blob]).get(blob)!;
    if (!isUtf8(bytes)) refuse('the note is not valid UTF-8');
    const page = bytes.toString('utf8');
    const about = { id, sha256: digest(bytes), ...(part.outline || part.section !== undefined ? pageDates(page) : {}) };
    if (part.outline) return { ...about, sections: pageSections(page).map(({ heading }) => heading) };
    // Two sections of one name are both given.
    const named = part.section?.trim().toLowerCase();
    const asked = named === undefined ? undefined : pageSections(page).filter(({ heading }) => heading.toLowerCase() === named);
    if (asked?.length === 0) {
      const headings = pageSections(page).map(({ heading }) => JSON.stringify(heading));
      throw new NotesReadRefusedError(`Bundle memory: ${id} has no section ${JSON.stringify(part.section)}. ` +
        (headings.length ? `Its sections: ${headings.join(', ')}.` : 'It has no sections: read it without section.'));
    }
    // By code point: a cut never leaves half a character.
    const chars = [...(asked ? asked.map(({ text }) => text).join('') : page)];
    const content = chars.slice(0, maxChars).join('');
    return {
      ...about,
      ...(asked ? { section: asked[0]!.heading } : {}),
      content,
      truncated: maxChars !== undefined && chars.length > maxChars,
      links: linkedConceptIds(id, content).filter(link => noteId.test(link)).map(link => ({ id: link, exists: this.entry(link) !== undefined })),
    };
  }

  /** The blob of a plain bounded page, or null when the tree has nothing there. */
  private page(id: string): string | null {
    const parts = id.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const at = this.folder(parts.slice(0, depth).join('/'));
      if (at === 'absent') return null;
      if (at === 'other') refuse('not a real notes directory');
    }
    const entry = this.folders.get(parts.slice(0, -1).join('/'))!.get(`${parts.at(-1)}.md`);
    if (!entry) return null;
    if (!PLAIN.has(entry.mode) || this.sizes.get(entry.id)! > MAX_FILE_BYTES) refuse('not a plain bounded note file');
    return entry.id;
  }

  version(id: string): string | undefined { return this.entry(id)?.id; }

  has(id: string): boolean {
    return PLAIN.has(this.entry(id)?.mode ?? '');
  }

  texts(ids: readonly string[]): Array<{ id: string; text: string }> {
    const pages = ids.flatMap(id => {
      const entry = this.entry(id);
      return entry && PLAIN.has(entry.mode) && this.sizes.get(entry.id)! <= MAX_FILE_BYTES ? [{ id, blob: entry.id }] : [];
    });
    const blobs = this.objects('blob', pages.map(({ blob }) => blob));
    return pages.map(({ id, blob }) => ({ id, bytes: blobs.get(blob)! })).filter(({ bytes }) => isUtf8(bytes))
      .map(({ id, bytes }) => ({ id, text: bytes.toString('utf8') }));
  }

  private entry(id: string): TreeEntry | undefined {
    const cut = id.lastIndexOf('/');
    return this.folders.get(id.slice(0, cut))?.get(`${id.slice(cut + 1)}.md`);
  }

  /** The size of every page. A page whose object is not there makes the version unavailable, not the page absent. */
  private pageSizes(ids: readonly string[]): Map<string, number> {
    const wanted = [...new Set(ids)];
    const lines = this.git(['cat-file', '--batch-check'], wanted).toString('latin1').split('\n');
    return new Map(wanted.map((id, i) => [id, objectSize(lines[i], id, 'blob')]));
  }

  /** The objects of these IDs, each checked against its ID. */
  private objects(type: 'commit' | 'tree' | 'blob', ids: readonly string[]): Map<string, Buffer> {
    const wanted = [...new Set(ids)];
    const out = this.git(['cat-file', '--batch'], wanted);
    const found = new Map<string, Buffer>();
    let at = 0;
    for (const id of wanted) {
      const line = out.indexOf(0x0a, at);
      const size = objectSize(line < 0 ? undefined : out.toString('latin1', at, line), id, type);
      const bytes = out.subarray(line + 1, line + 1 + size);
      // Git does not check a loose object's content when it prints it.
      const hash = createHash(id.length === 40 ? 'sha1' : 'sha256').update(`${type} ${size}\0`).update(bytes).digest('hex');
      if (hash !== id) throw new Unavailable(`${type} ${id} is damaged`);
      found.set(id, bytes);
      at = line + 1 + size + 1;
    }
    return found;
  }

  private git(args: readonly string[], ids: readonly string[]): Buffer {
    if (ids.length === 0) return Buffer.alloc(0);
    let answer: ReturnType<BundleStore['gitAnswer']>;
    try {
      answer = this.bundle.gitAnswer(args, `${ids.join('\n')}\n`);
    } catch {
      throw new Unavailable('the bundle repository gave no answer');
    }
    if (answer.status !== 0) throw new Unavailable('the bundle repository gave no usable answer');
    return answer.stdout;
  }
}

/** The size in one `cat-file --batch` header; anything but this object is no answer (Git calls an unreadable one missing). */
function objectSize(header: string | undefined, id: string, type: string): number {
  const [name, kind, size] = header?.split(' ') ?? [];
  if (name !== id || kind !== type || !/^\d+$/.test(size ?? '')) throw new Unavailable(`${type} ${id} is missing or unreadable`);
  return Number(size);
}

/**
 * The entries of a raw tree object, in Git's order. A tree can fit its ID and still be malformed: it is unavailable
 * as a whole, since what it holds is not known. Each round ends in a throw or behind the entry it read.
 *
 * Read here and not by `git ls-tree`, as bundle-store.ts does: these are the bytes that were checked against the ID,
 * all folders of a level come from one Git process, and `ls-tree` passes repeated names and names with a slash.
 */
function parseTree(id: string, bytes: Buffer): Map<string, TreeEntry> {
  const idBytes = id.length / 2;
  const entries = new Map<string, TreeEntry>();
  // By raw bytes: different names that are not UTF-8 can decode to the same text.
  const names = new Set<string>();
  for (let at = 0; at < bytes.length;) {
    const space = bytes.indexOf(0x20, at);
    const end = space < 0 ? -1 : bytes.indexOf(0, space);
    const next = end + 1 + idBytes;
    const mode = bytes.toString('latin1', at, Math.max(at, space));
    const raw = bytes.toString('latin1', space + 1, Math.max(space + 1, end));
    if (end < 0 || next > bytes.length || !MODES.has(mode) || !raw || raw.includes('/') || names.has(raw)) {
      throw new Unavailable(`tree ${id} is malformed`);
    }
    names.add(raw);
    entries.set(bytes.toString('utf8', space + 1, end), { mode, id: bytes.toString('hex', end + 1, next) });
    at = next;
  }
  return entries;
}
