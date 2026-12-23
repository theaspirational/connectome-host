/**
 * The connection between the Review writer and OKFy's Git publication
 * (`publication.py`, b6ed8e2f): the same OKFy child, the same stdio, and the
 * attempts in Chronicle (publication-journal.ts). Used only under the
 * extension's `gitPublication` option.
 *
 * What OKFy's MCP adapter must do, and only when it is started with
 * `OKFY_PUBLICATION_SCRATCH` (a private directory):
 *
 *  1. `okfy_write` and `okfy_reorganize` list a string property `attempt`.
 *     Given one, the write runs with an `okfy.publication.Host` of that attempt
 *     and that scratch directory.
 *     No proposal is filed in place of a refused write of an attempt.
 *  2. `Host.record(intent)` sends one request on the same stdio while the call
 *     is open: method `host/command`, params `{ command, intent }` with
 *     PUBLICATION_RECORD_COMMAND and the intent unchanged. It returns only on
 *     the result `{ stored: true }`; an error, any other result, the end of the
 *     input or a deadline raises. Input is read while the tool runs.
 *  3. `okfy_publication_recover` `{ intent }` answers
 *     `publication.recover(bundle, intent)` as it is.
 *
 * `host/command` is agent-framework's existing server-to-host request; its
 * authority (`allowHostCommands`) is given to this private connection alone,
 * which AF does not know, and only this one command is answered on it.
 *
 * No request is kept or sent again: recovery needs the stored intent only.
 */
import { randomUUID } from 'node:crypto';
import type { McplServerConnection } from '@animalabs/agent-framework';
import type { CallTool } from './okfy.js';
import type { PublicationContradiction, PublicationIntent, PublicationJournal } from './publication-journal.js';

export const PUBLICATION_RECORD_COMMAND = 'okfy/publication-record';
export const PUBLICATION_RECOVER_TOOL = 'okfy_publication_recover';
export const PUBLICATION_SCRATCH_ENV = 'OKFY_PUBLICATION_SCRATCH';

/** The open store's journal, or null while no store is open. */
export type PublicationJournalSource = () => PublicationJournal | null;

/** What a Review client that publishes by Git refs offers the reconciliation. */
export interface PublicationClient {
  /** Whether the connected OKFy adapter does the three things above. */
  supported(): Promise<boolean>;
  /** `publication.recover` for a stored intent: OKFy's answer. It never applies the operation. */
  recover(intent: PublicationIntent): Promise<unknown>;
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : null;

/** True when a `tools/list` inventory shows the publication contract. */
export function okfyTakesPublication(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  const named = (name: string) => fields(tools.find(t => fields(t)?.name === name));
  const takesAttempt = (name: string) => {
    const properties = fields(fields(named(name)?.inputSchema)?.properties);
    return properties !== null && Object.hasOwn(properties, 'attempt');
  };
  return takesAttempt('okfy_write') && takesAttempt('okfy_reorganize') && named(PUBLICATION_RECOVER_TOOL) !== null;
}

/**
 * Bind one Review client. `write` takes the place of `callTool` for the
 * mutating tools and keeps its meaning: OKFy's answer as text, or a throw when
 * the effect is not known. Where the journal proves that nothing was
 * published, the answer is a refusal, also when the child or its answer was lost.
 */
export function linkPublications(
  connection: Pick<McplServerConnection, 'on' | 'ready'>,
  callTool: (tool: string, input: Fields) => Promise<string>,
  supported: () => Promise<boolean>,
  journalOf: PublicationJournalSource,
): { write: CallTool; client: PublicationClient } {
  /** The attempts this client was given; an intent for any other is not stored. */
  const mine = new Set<string>();
  connection.on('host-command', (params: unknown, responder?: {
    respond(result: unknown): void; respondError(code: number, message: string): void;
  }) => {
    if (!responder) return;
    try {
      const { command, intent, ...rest } = fields(params) ?? {};
      const attempt = fields(intent)?.attempt;
      const journal = journalOf();
      if (command !== PUBLICATION_RECORD_COMMAND || Object.keys(rest).length > 0 ||
          typeof attempt !== 'string' || !mine.has(attempt) || !journal) throw new Error('not a publication of this client');
      journal.record(attempt, intent);
    } catch {
      return responder.respondError(-32000, 'the intent was not stored');
    }
    responder.respond({ stored: true });
  });
  connection.ready();

  /** A definite refusal with no OKFy code (okfy.ts reads one without `effect` as uncoded). */
  const nothingPublished = (message: string) => JSON.stringify({ error: 'not-published', message });

  const write: CallTool = async (tool, input) => {
    const operationId = String(input.operation_id);
    const journal = journalOf();
    if (!journal) return nothingPublished('the memory store is not open; nothing was sent');
    if (!await supported()) return nothingPublished('the connected OKFy does not publish by Git refs; nothing was sent');
    const attempt = randomUUID();
    try {
      journal.open(attempt, operationId);
    } catch (err) {
      // Nothing was sent. What stands in the way is in the journal, and stops the next Review (strategy.ts).
      return nothingPublished(`${err instanceof Error ? err.message : err}; nothing was sent`);
    }
    mine.add(attempt);
    let answer: string | undefined;
    let failure: unknown;
    try {
      answer = await callTool(tool, { ...input, attempt });
    } catch (err) {
      failure = err;
    }
    const intent = journal.get(attempt)?.intent ?? null;
    if (intent === null) {
      // From here on no intent of this attempt is stored, so OKFy, still running or not, moves no ref for it.
      journal.withdraw(attempt);
      if (answer === undefined) return nothingPublished('OKFy ended or gave no answer before it announced a publication');
      const said = fields(JSON.parse(answer));
      // An error is OKFy's to explain; an uncertain one is about the bundle and still stops the plan.
      if (said?.error) return answer;
      if (said?.effect === 'no-op') return nothingPublished('the page is already as requested');
      throw new Error('OKFy reported a write that it did not announce');
    }
    if (intent.outcome === 'not-published') return nothingPublished('the publication was fenced');
    if (intent.outcome !== 'published') throw failure ?? new Error('the publication is not settled');
    if (intent.phase !== 'settled') throw new Error(`published, but its files are ${intent.phase}`);
    if (answer === undefined) throw failure;
    if (fields(JSON.parse(answer))?.commit !== intent.new) throw new Error('the answer names another commit than the publication');
    return answer;
  };

  return {
    write,
    client: { supported, recover: async intent => JSON.parse(await callTool(PUBLICATION_RECOVER_TOOL, { intent })) as unknown },
  };
}

/**
 * The reasons `publication.recover` gives for evidence that was read and
 * contradicts itself. It gives each only while it holds the review lock, which
 * an earlier OKFy, and any git child of it, holds until it has exited: so the
 * old writer is excluded. Exact texts of b6ed8e2f, which has no code for them.
 * Every other reason (a held lock, unreadable or missing objects, a text not
 * known here) proves neither, and the attempt stays outstanding. So does an
 * epoch that says "published" for a commit main lacks: OKFy itself then refuses
 * every write.
 */
const CONTRADICTIONS: ReadonlyArray<readonly [RegExp, PublicationContradiction]> = [
  [/^contradictory evidence: the reflog or a ledger names this commit or operation$/, 'commit-named-but-absent'],
  [/^contradictory evidence: the epoch names this attempt with another commit$/, 'epoch-names-other-commit'],
  [/^mixed refs: the branch has the commit, the epoch does not$/, 'commit-without-epoch'],
  [/^mixed refs: the branch has a commit whose attempt was fenced$/, 'commit-of-fenced-attempt'],
  [/^ambiguous receipt history$/, 'ambiguous-receipts'],
  [/^the branch's history no longer has the commit the attempt was based on$/, 'base-left-history'],
  [/^the epoch history does not reach this attempt$/, 'epoch-history-broken'],
  [/^the intent was recorded as published, but the refs now say (?:not-published|unresolved)$/, 'outcome-changed'],
];

/**
 * Close what the stored attempts' own evidence closes, without any request: an
 * attempt with no intent is withdrawn, one with an intent goes to `recover`,
 * which settles or fences it. Returns the attempts whose evidence contradicts
 * itself; they are still outstanding, and only the caller may close them. Not
 * while a write of this Host runs.
 */
export async function settlePublications(
  journal: PublicationJournal, client: PublicationClient,
): Promise<Map<string, PublicationContradiction>> {
  const contradicted = new Map<string, PublicationContradiction>();
  for (const { attempt, intent } of journal.outstanding()) {
    if (journal.fault !== null) break;
    if (intent === null) {
      journal.withdraw(attempt);
      continue;
    }
    let answer: Fields | null;
    try {
      answer = fields(await client.recover(intent));
    } catch {
      continue;
    }
    if (answer?.outcome === 'published' || answer?.outcome === 'not-published') {
      try {
        journal.record(attempt, answer.intent);
      } catch {
        // Not this attempt's intent, or not stored: it stays outstanding.
      }
      continue;
    }
    const { error, operation_id: operationId, message } = answer ?? {};
    if (error !== 'E_MEMORY_UNCERTAIN' || operationId !== intent.operation_id || typeof message !== 'string') continue;
    const known = CONTRADICTIONS.find(([text]) => text.test(message));
    if (known) contradicted.set(attempt, known[1]);
  }
  return contradicted;
}
