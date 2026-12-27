/**
 * the native Review decision locator (prose, a fence and trailing
 * prose, unknown keys, competing objects), its fixed refusal codes, the
 * corrective round's fixed text, the opt-in round diagnostic's screening and
 * the pass-failed notice's stage detail. Pure functions, offline.
 */
import './bundle-memory-host.js';
import { describe, expect, test } from 'bun:test';
import {
  MAX_NATIVE_PLAN_UPDATES,
  nativeContentFormatLine,
  okfyRefusalDetail,
  parseReadBeforeWriteStep,
  READ_BEFORE_WRITE_FIELD_LIMITS_LINE,
  readBeforeWriteProtocolLines,
  decisionRefusal,
  refusalText,
  ReviewDecisionError,
  writeRefusal,
} from '../extensions/bundle-memory/review-runner.js';
import { parseDeclaredConceptTypes } from '../extensions/bundle-memory/bundle-store.js';
import {
  OkfyWriteRefusedError, okfyDeleteInput, okfyTakesDelete, queryMemory, reviewDeleteRequestSha256, scopeReviewQueryToNotes,
  type CallTool,
} from '../extensions/bundle-memory/okfy.js';
import {
  consumePrivateRound,
  nativeReviewRoundDiagnosticLine,
  nativeWriteRefusalDiagnosticLine,
  privateRoundFailureCause,
  privateRoundFailureStage,
  redactDiagnosticText,
  roundStageToken,
  NativeReviewRoundRefusal,
} from '../extensions/bundle-memory/native-review.js';
import { reviewPassNotice, reviewPassText, withReviewPassText } from '../extensions/bundle-memory/notices/review-pass-notice.js';
import { MembraneError, type YieldingStream } from '@animalabs/membrane';
import { nativeReviewPassSuffix } from '../extensions/bundle-memory/coordinator.js';
import { currentPrivateProviderAttempt, markPrivateSafe, privateCallCause } from '../src/private-provider-attempt.js';
import { GATE_VIOLATIONS } from '../src/private-messages-gate.js';

const SHA = 'a'.repeat(64);
const native = (raw: string) => parseReadBeforeWriteStep(raw, MAX_NATIVE_PLAN_UPDATES, { tolerant: true });
const legacy = (raw: string) => parseReadBeforeWriteStep(raw, 1);
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof ReviewDecisionError) return err.code;
    throw err;
  }
  throw new Error('expected a refusal');
};
const NO_CHANGE = '{"action":"no_change","summary":"nothing durable","candidates":[]}';
const PLAN = JSON.stringify({ action: 'plan', summary: 's', candidates: ['c'],
  updates: [{ path: 'notes/meetings', mode: 'update', baseSha256: SHA, content: 'Thursdays.' }] });

describe('protocol field limits match the decision parser (stated from its own constants)', () => {
  // The numbers are read back out of the stated line, then each is checked
  // against the parser at exactly the limit and one over: a limit the prompt
  // states that the parser does not enforce (or the reverse) fails here.
  const stated = (pattern: RegExp): number => {
    const m = READ_BEFORE_WRITE_FIELD_LIMITS_LINE.match(pattern);
    if (!m) throw new Error(`limit not stated: ${pattern}`);
    return Number(m[1]);
  };
  const SUMMARY = stated(/"summary" at most (\d+) characters/);
  const CANDIDATES = stated(/"candidates" at most (\d+) entries/);
  const CANDIDATE = stated(/each a non-empty string of at most (\d+) characters/);
  const QUERY = stated(/query "text" non-empty and at most (\d+) characters/);
  const RATIONALE = stated(/"rationale" at most (\d+) characters/);
  const CONTENT = stated(/"content" at most (\d+) bytes \(UTF-8\)/);
  const both = (decision: unknown) => [native, legacy].map((parse) => {
    try { parse(JSON.stringify(decision)); return 'ok'; } catch (err) {
      if (err instanceof ReviewDecisionError) return err.code;
      throw err;
    }
  });
  const noChange = (summary: string, candidates: string[]) => ({ action: 'no_change', summary, candidates });
  const lookupOf = (text: string) => ({ action: 'lookup', summary: 's', candidates: ['c'], queries: [{ text }] });
  const planOf = (update: Record<string, unknown>) => ({ action: 'plan', summary: 's', candidates: ['c'],
    updates: [{ path: 'notes/meetings', mode: 'update', baseSha256: SHA, content: 'Thursdays.', ...update }] });

  test('the stated figures at this pin: summary 1000, candidates 32 x 300, query 500, rationale 500, content 262144 bytes', () => {
    expect([SUMMARY, CANDIDATES, CANDIDATE, QUERY, RATIONALE, CONTENT]).toEqual([1000, 32, 300, 500, 500, 262144]);
  });

  test('every limit: exactly at it is accepted, one over is refused (native tolerant and legacy strict alike)', () => {
    expect(both(noChange('s'.repeat(SUMMARY), []))).toEqual(['ok', 'ok']);
    expect(both(noChange('s'.repeat(SUMMARY + 1), []))).toEqual(['field-invalid', 'field-invalid']);
    // Measured after trimming, as stated ("characters" of the string itself).
    expect(both(noChange(`  ${'s'.repeat(SUMMARY)}  `, []))).toEqual(['ok', 'ok']);
    expect(both(noChange('s', Array.from({ length: CANDIDATES }, (_, i) => `c${i}`)))).toEqual(['ok', 'ok']);
    expect(both(noChange('s', Array.from({ length: CANDIDATES + 1 }, (_, i) => `c${i}`)))).toEqual(['field-invalid', 'field-invalid']);
    expect(both(noChange('s', ['c'.repeat(CANDIDATE)]))).toEqual(['ok', 'ok']);
    expect(both(noChange('s', ['c'.repeat(CANDIDATE + 1)]))).toEqual(['field-invalid', 'field-invalid']);
    expect(both(noChange('s', ['  ']))).toEqual(['field-invalid', 'field-invalid']);
    expect(both(lookupOf('q'.repeat(QUERY)))).toEqual(['ok', 'ok']);
    expect(both(lookupOf('q'.repeat(QUERY + 1)))).toEqual(['field-invalid', 'field-invalid']);
    expect(both(lookupOf(' '))).toEqual(['field-invalid', 'field-invalid']);
    expect(both(planOf({ rationale: 'r'.repeat(RATIONALE) }))).toEqual(['ok', 'ok']);
    expect(both(planOf({ rationale: 'r'.repeat(RATIONALE + 1) }))).toEqual(['field-invalid', 'field-invalid']);
    // Content is counted in UTF-8 bytes: a 2-byte character at the edge.
    expect(both(planOf({ content: 'x'.repeat(CONTENT - 2) + '\u00e9' }))).toEqual(['ok', 'ok']);
    expect(both(planOf({ content: 'x'.repeat(CONTENT - 1) + '\u00e9' }))).toEqual(['content-invalid', 'content-invalid']);
  });

  test('the Read-Before-Write protocol states the line once, after the rules and before the reading line', () => {
    const lines = readBeforeWriteProtocolLines('gen.0',
      { enabled: true, maxQueryHits: 5, maxQueryTokens: 2000, maxShowChars: 8000 }, undefined);
    expect(lines.filter((l) => l === READ_BEFORE_WRITE_FIELD_LIMITS_LINE)).toHaveLength(1);
    const at = lines.indexOf(READ_BEFORE_WRITE_FIELD_LIMITS_LINE);
    expect(lines[at - 1]).toStartWith('At most one update.');
    expect(lines[at + 1]).toBe('Read as much as you need. A search returns at most 5 hits, and "shows" returns a page up to 8000 characters. The Host answers what there is room for and names the rest under "notRead".');
  });
});

describe('native decision locator (tolerant) vs the legacy strict parser', () => {
  test('prose before and after one JSON object: the object is the decision; legacy refuses it as before', () => {
    const raw = `I reviewed the span and nothing is durable.\n${NO_CHANGE}\nThanks.`;
    expect(native(raw)).toEqual({ action: 'no_change', summary: 'nothing durable', candidates: [] });
    expect(codeOf(() => legacy(raw))).toBe('no-json-object');
    expect(() => legacy(raw)).toThrow('it is not valid JSON');
  });

  test('a Markdown fence with trailing prose (and a fence alone, as before)', () => {
    const fenced = '```json\n' + PLAN + '\n```';
    expect(native(`Here is the plan:\n${fenced}\nIt updates the existing note.`)).toMatchObject({
      action: 'plan', updates: [{ path: 'notes/meetings', mode: 'update', baseSha256: SHA, content: 'Thursdays.' }],
    });
    expect(native(fenced)).toEqual(native(PLAN));
    expect(legacy(fenced)).toEqual(legacy(PLAN));
    expect(codeOf(() => legacy(`${fenced}\ntrailing`))).toBe('no-json-object');
  });

  test('keys the protocol does not define are ignored (top level, query and update entries); legacy still refuses them', () => {
    const lookup = JSON.stringify({ action: 'lookup', reasoning: 'x', queries: [{ text: 'meetings', limit: 3 }], shows: ['notes/a'] });
    expect(native(lookup)).toEqual({ action: 'lookup', summary: '', candidates: [], queries: [{ text: 'meetings' }], shows: ['notes/a'] });
    expect(codeOf(() => legacy(lookup))).toBe('unsupported-keys');
    const plan = JSON.stringify({ action: 'plan', confidence: 0.9, updates: [
      { path: 'notes/a', mode: 'create', baseSha256: 'absent', content: 'New.', title: 'A', delete: true }] });
    // The unknown entry keys carry no authority: the update is exactly the validated fields.
    expect(native(plan)).toEqual({ action: 'plan', summary: '', candidates: [],
      updates: [{ path: 'notes/a', mode: 'create', baseSha256: 'absent', content: 'New.' }] });
    expect(codeOf(() => legacy(plan))).toBe('unsupported-keys');
  });

  test('required fields, types, scope and write authority are unchanged', () => {
    const plan = (u: Record<string, unknown>) => JSON.stringify({ action: 'plan', extra: 1, updates: [u] });
    const base = { path: 'notes/a', mode: 'update', baseSha256: SHA, content: 'x' };
    expect(codeOf(() => native(plan({ ...base, path: 'dna/10-fixture' })))).toBe('path-refused');
    expect(codeOf(() => native(plan({ ...base, path: 'meta/purpose' })))).toBe('path-refused');
    expect(codeOf(() => native(plan({ ...base, mode: 'delete' })))).toBe('mode-unsupported');
    expect(codeOf(() => native(plan({ ...base, content: '' })))).toBe('content-invalid');
    // A base that is no hash is as none given: the Host has its own from its read.
    expect(native(plan({ ...base, baseSha256: 'not-a-hash' }))).toEqual({ action: 'plan', summary: '', candidates: [], updates: [{ path: 'notes/a', mode: 'update', content: 'x' }] });
    expect(codeOf(() => native(plan({ ...base, path: 7 })))).toBe('field-invalid');
    expect(codeOf(() => native(JSON.stringify({ action: 'plan', updates: Array.from({ length: 5 }, (_, i) => ({ ...base, path: `notes/n${i}` })) }))))
      .toBe('too-many-updates');
    expect(codeOf(() => native(JSON.stringify({ action: 'plan' })))).toBe('field-invalid');
    expect(codeOf(() => native(JSON.stringify({ action: 'lookup', shows: ['dna'] })))).toBe('path-refused');
    expect(codeOf(() => native(JSON.stringify({ action: 'lookup', note: 'x' })))).toBe('lookup-empty');
    expect(codeOf(() => native(JSON.stringify({ action: 'delete', updates: [] })))).toBe('action-unsupported');
    expect(codeOf(() => native(JSON.stringify({ summary: 'no action' })))).toBe('action-missing');
    expect(codeOf(() => native(JSON.stringify({ action: 'no_change', summary: 5 })))).toBe('field-invalid');
    // A field of another action is not an unknown key: it would change what the decision does.
    expect(codeOf(() => native(JSON.stringify({ action: 'no_change', queries: [{ text: 'x' }] })))).toBe('conflicting-fields');
    expect(codeOf(() => native(JSON.stringify({ action: 'no_change', updates: [base] })))).toBe('conflicting-fields');
    expect(codeOf(() => native(JSON.stringify({ action: 'lookup', queries: [{ text: 'x' }], updates: [base] })))).toBe('conflicting-fields');
    expect(codeOf(() => native(JSON.stringify({ action: 'plan', shows: ['notes/a'], updates: [base] })))).toBe('conflicting-fields');
    // Empty fields of another action carry nothing and are ignored.
    expect(native(JSON.stringify({ action: 'no_change', queries: [], shows: [] }))).toMatchObject({ action: 'no_change' });
  });

  test('competing objects are refused, never chosen between; identical repeats and non-decision objects are not competition', () => {
    expect(codeOf(() => native(`Either ${NO_CHANGE} or ${PLAN}.`))).toBe('multiple-decisions');
    expect(codeOf(() => native(`${PLAN}\n${PLAN.replace('Thursdays', 'Fridays')}`))).toBe('multiple-decisions');
    expect(native(`${NO_CHANGE}\nAgain: ${NO_CHANGE}`)).toMatchObject({ action: 'no_change' });
    expect(native(`Context {"note":"not a decision"} then ${NO_CHANGE}`)).toMatchObject({ action: 'no_change' });
    // A draft decision that does not parse beside a valid one is still competition.
    expect(codeOf(() => native(`Draft: {"action":"plan","updates":[ ... ]}\nFinal: ${NO_CHANGE}`))).toBe('multiple-decisions');
    // A repeated key is two values: refused, whole-text or embedded.
    expect(codeOf(() => native('{"action":"plan","action":"no_change","updates":[]}'))).toBe('multiple-decisions');
    expect(codeOf(() => native('Here: {"action":"plan","action":"no_change","updates":[]}'))).toBe('no-json-object');
  });

  test('a malformed outer object never surrenders a nested object as the decision', () => {
    const nested = `{"wrapper": ${NO_CHANGE}, "broken": }`;
    expect(codeOf(() => native(nested))).toBe('no-json-object');
    expect(codeOf(() => native('{"action":"plan","updates":[{"path":"core/standing"'))).toBe('no-json-object');
  });

  test('no object, an empty reply, a non-object', () => {
    expect(codeOf(() => native('I think nothing here needs remembering.'))).toBe('no-json-object');
    expect(codeOf(() => native(''))).toBe('no-json-object');
    expect(codeOf(() => native('["no_change"]'))).toBe('not-object');
    expect(codeOf(() => native('{"a":1} {"b":2}'))).toBe('action-missing');
  });
});

describe('the corrective round text', () => {
  test('one frame around the exact fault; the code is for the log, not the model', () => {
    const t = refusalText({ code: 'plan-base-mismatch', vars: { page: 'notes/a', sha: SHA } });
    expect(t).toBe(`Your last reply could not be used: the "baseSha256" of notes/a is not that of the version this pass read, which is ${SHA}: ` +
      'check the change against that version. Nothing was written. Reply with only the JSON object of your next step, as the protocol says: ' +
      'no prose, no Markdown fence, no tool call. A pass corrects at most two different refusals: the same one again ends it.');
    expect(refusalText({ code: 'tool-call-refused' })).toContain('tools are not available to Memory Review, and nothing was dispatched');
  });

  test('a reply the parser refuses is answered with the parser\'s own words: the field, the page and the numbers', () => {
    const said = (decision: unknown): string => {
      try {
        native(typeof decision === 'string' ? decision : JSON.stringify(decision));
      } catch (err) {
        if (err instanceof ReviewDecisionError) return refusalText(decisionRefusal(err));
        throw err;
      }
      throw new Error('expected a refusal');
    };
    const plan = (...updates: unknown[]) => ({ action: 'plan', summary: 's', candidates: ['c'], updates });
    const page = { path: 'notes/a', mode: 'update', baseSha256: SHA, content: 'x' };
    const cases: Array<[unknown, string]> = [
      ['no JSON here', 'it holds no complete JSON object'],
      [`${NO_CHANGE} ${PLAN}`, 'it holds more than one decision object and they differ'],
      ['["no_change"]', 'it is JSON but not an object'],
      [{ summary: 's' }, 'its JSON object has no "action" that is a string'],
      [{ action: 'write' }, 'its "action" is "write"; it must be "no_change", "lookup" or "plan"'],
      [{ action: 'plan', shows: ['notes/a'], updates: [page] }, 'a "plan" does not take "shows"'],
      [{ action: 'no_change', summary: 's'.repeat(1001) }, '"summary" holds 1001 characters, at most 1000 fit'],
      [{ action: 'no_change', candidates: ['a', 7] }, 'candidates[1] must be a non-empty string'],
      [{ action: 'lookup', queries: [{ text: 'a' }, { text: 'q'.repeat(501) }] }, 'queries[1].text holds 501 characters, at most 500 fit'],
      [{ action: 'lookup', summary: 's' }, 'the lookup asks for no query and no show'],
      [{ action: 'plan' }, 'a "plan" needs an "updates" array'],
      [plan(...Array.from({ length: 5 }, (_, i) => ({ ...page, path: `notes/n${i}` }))), '"updates" holds 5 entries, at most 4 fit'],
      [plan({ ...page, mode: 'replace' }), 'the update of notes/a has "mode" "replace"; this pass takes "create", "update"'],
      [plan({ ...page, content: '' }), 'the update of notes/a needs a non-empty "content" or a "patch"'],
      [plan({ ...page, mode: 'create', baseSha256: undefined, content: undefined }), 'the create of notes/a needs a non-empty "content"'],
      [plan({ ...page, rationale: 'r'.repeat(501) }), 'the "rationale" of notes/a holds 501 characters, at most 500 fit'],
    ];
    for (const [decision, why] of cases) expect(said(decision)).toStartWith(`Your last reply could not be used: ${why}`);
    // A page ID the parser refused: the ID as it was given, what is wrong with it, and the rule.
    const id = said(plan({ ...page, path: 'notes/a.md' }));
    expect(id).toContain('updates[0].path');
    expect(id).toContain('"notes/a.md"');
    expect(id).toContain('Give a page ID exactly as a search result or "shows" of this pass returned it');
    // No label, index code or detail word of the log reaches the model.
    for (const [decision] of cases) expect(said(decision)).not.toMatch(/invalid-decision|field-invalid|:type|\d+>\d+/);
  });

  test('"patch": only on an update, in place of "content", each entry a pair of different texts', () => {
    const plan = (u: Record<string, unknown>) => JSON.stringify({ action: 'plan', updates: [{ path: 'notes/a', mode: 'update', ...u }] });
    const patch = [{ old: 'Tuesday', new: 'Friday' }];
    expect(native(plan({ patch }))).toEqual({ action: 'plan', summary: '', candidates: [], updates: [{ path: 'notes/a', mode: 'update', content: '', patch }] });
    expect(native(plan({ patch, content: '' }))).toMatchObject({ updates: [{ patch }] });
    expect(native(plan({ patch: [{ old: 'Tuesday', new: '' }] }))).toMatchObject({ updates: [{ patch: [{ old: 'Tuesday', new: '' }] }] });
    expect(() => native(plan({ patch, content: 'x' }))).toThrow('the update of notes/a has both "content" and "patch"; send one of them');
    expect(() => native(plan({ patch, mode: 'create' }))).toThrow('the create of notes/a names "patch", which only an update does');
    for (const bad of [[], 'x', {}]) expect(() => native(plan({ patch: bad }))).toThrow('the "patch" of notes/a must be a non-empty array');
    for (const bad of [{ old: '', new: 'x' }, { old: 'x' }, { new: 'x' }, { old: 'x', new: 'x' }, 'x', null]) {
      expect(() => native(plan({ patch: [...patch, bad] }))).toThrow('patch[1] of notes/a must be {"old":"<text of the page>","new":"<other text>"}');
    }
  });
});

describe('private round stage tokens', () => {
  test('the reader\'s refusal detail, a private-safe provider class and status, never a message', () => {
    expect(privateRoundFailureStage(new NativeReviewRoundRefusal('completion-unproven', 'm', 'stop-max-tokens'))).toBe('stop-max-tokens');
    expect(privateRoundFailureStage(new NativeReviewRoundRefusal('input-accounting-refused', 'm'))).toBe('input-accounting-refused');
    const membrane = new MembraneError({ type: 'rate_limit', retryable: true, message: 'SECRET-PROVIDER-TEXT', httpStatus: 429, rawError: undefined });
    expect(privateRoundFailureStage(membrane)).toBe('provider-rate-limit-http-429');
    expect(privateRoundFailureStage(new Error('SECRET-PROVIDER-TEXT'))).toBe('provider-error');
    expect(roundStageToken('end_turn')).toBe('end-turn');
    expect(roundStageToken('Some Very Long Provider Value With Spaces')).toHaveLength(24);
    expect(roundStageToken('9x')).toBe('other');
    expect(roundStageToken(undefined)).toBe('none');
  });
});

describe('opt-in round diagnostic screening', () => {
  test('credential env values, key and token shapes, assignments and long runs are redacted', () => {
    const env = { SYNTHETIC_API_KEY: 'synthetic-env-value-0123', SHORT_TOKEN: 'abc', HOME: '/home/someone-long-path' };
    const out = redactDiagnosticText([
      'env synthetic-env-value-0123 here', 'anthropic sk-ant-api03-synthetic000000', 'github ghp_synthetic0000000000',
      'auth Bearer synthetic.token.value', 'password=hunter2xyz', '"api_key": "abc123def"', 'aws AKIASYNTHETIC0000000',
      'blob ' + 'Z'.repeat(40), 'home /home/someone-long-path stays', 'abc stays',
      '-----BEGIN PRIVATE KEY-----\nMIIsynthetic\n-----END PRIVATE KEY-----',
    ].join('\n'), env);
    for (const secret of ['synthetic-env-value-0123', 'sk-ant-api03', 'ghp_synthetic', 'synthetic.token.value', 'hunter2xyz', 'abc123def',
      'AKIASYNTHETIC', 'Z'.repeat(40), 'MIIsynthetic']) expect(out).not.toContain(secret);
    expect(out).toContain('password=[redacted]');
    expect(out).toContain('"api_key": "[redacted]"');
    expect(out).toContain('home /home/someone-long-path stays');
    expect(out).toContain('abc stays');
  });

  test('one line: stop, block types, counts and at most 800 screened, escaped chars of plain text', () => {
    const text = 'line one\nline two   ' + 'x '.repeat(1000);
    const line = nativeReviewRoundDiagnosticLine(2, 'invalid-decision-no-json-object',
      { stopReason: 'end-turn', blockTypes: ['thinking', 'text'], text });
    expect(line).toStartWith('[bundle-memory] native-review-round round=2 outcome=invalid-decision-no-json-object stop=end-turn blocks=thinking,text textChars=2020 text="');
    expect(line).not.toContain('\n');
    expect(line).not.toContain(' ');
    const sample = JSON.parse(line.slice(line.indexOf(' text=') + 6).replace(/\\u2028/g, '\\u2028')) as string;
    expect(sample).toHaveLength(800);
    expect(nativeReviewRoundDiagnosticLine(1, 'Not A Token', undefined)).toBe('[bundle-memory] native-review-round round=1 outcome=other observed=none');
    expect(nativeReviewRoundDiagnosticLine(1, 'tool-call-refused', { blockTypes: ['tool_use'], text: '', toolCalls: 2 }))
      .toBe('[bundle-memory] native-review-round round=1 outcome=tool-call-refused blocks=tool-use toolCalls=2 textChars=0');
  });
});

describe('pass-failed notice detail', () => {
  test('a fixed lowercase detail is shown and kept; anything else is dropped', () => {
    const notice = reviewPassNotice('bundle-native-review-pass-failed', { code: 'invalid-decision', detail: 'no-json-object' });
    expect(notice).toEqual({ outcome: 'failed', category: 'reply-unusable', code: 'invalid-decision', detail: 'no-json-object' });
    expect(reviewPassText(notice!)).toStartWith('Native Memory Review pass failed (invalid-decision: no-json-object): the private model round failed');
    expect(reviewPassNotice('bundle-native-review-pass-failed', { code: 'reply-empty', detail: 'Some reply text' }))
      .toEqual({ outcome: 'failed', category: 'reply-unusable', code: 'reply-empty' });
    const event = withReviewPassText({ type: 'ops:alert', kind: 'bundle-native-review-pass-failed', message: 'producer',
      data: { code: 'reply-empty', detail: 'thinking-only', extra: 'x' } });
    expect(event.data).toEqual({ code: 'reply-empty', category: 'reply-unusable', detail: 'thinking-only' });
    expect(event.message).toContain('pass failed (reply-empty: thinking-only)');
  });
});

describe('explicit OKFy write refusal: code, declared types and the fixed correction', () => {
  test('the bundle\'s declared types are read in the shapes OKFy accepts, and only exactly', () => {
    // As pinned OKFy's serializer writes the Pilot plan (PyYAML block style).
    expect(parseDeclaredConceptTypes('---\ntype: Meta\narchetype: decision-support\ntypes:\n- Memory\n---\nOperator seed only.\n')).toEqual(['Memory']);
    expect(parseDeclaredConceptTypes('---\ntypes:\n  - Memory\n  - Decision\ntitle: x\n---\n')).toEqual(['Memory', 'Decision']);
    expect(parseDeclaredConceptTypes('---\ntype: ExtractionPlan\ntypes: [Memory]\n---\nb\n')).toEqual(['Memory']);
    expect(parseDeclaredConceptTypes('---\ntypes: ["Memory", Decision]\n---\n')).toEqual(['Memory', 'Decision']);
    // `/okfy:new` writes a mapping of type name to extraction rule: its keys.
    expect(parseDeclaredConceptTypes('---\ntypes:\n  Decision: one per page\n  Person:\n    rule: one person\n---\n')).toEqual(['Decision', 'Person']);
    // Nothing declared, or not read exactly: null, never a guess.
    for (const text of [
      'no frontmatter', '---\ntitle: x\n---\n', '---\ntypes: []\n---\n', '---\ntypes: Memory\n---\n',
      '---\ntypes:\n- Memory\ntypes:\n- Note\n---\n', '---\ntypes:\n- two words\n---\n', '---\ntypes:\n- Memory\n- Memory\n---\n',
      '---\ntypes:\n  Decision: x\n- Memory\n---\n', '---\ntypes:\n  - Memory\n- Other\n---\n', '---\ntypes:\n- Memory\n',
      `---\ntypes: [${Array.from({ length: 33 }, (_, i) => `T${i}`).join(', ')}]\n---\n`,
    ]) expect(parseDeclaredConceptTypes(text)).toBeNull();
  });

  test('OKFy\'s code is kept only in the code form; its stage token is fixed and lowercase', () => {
    const coded = new OkfyWriteRefusedError('op', 'E_UNKNOWN_TYPE: text', { code: 'E_UNKNOWN_TYPE', message: 'E_UNKNOWN_TYPE: text' });
    expect(coded.okfyCode).toBe('E_UNKNOWN_TYPE');
    expect(coded.okfyMessage).toBe('E_UNKNOWN_TYPE: text');
    for (const code of ['e_unknown', 'E_UNKNOWN TYPE', 'note', 'E_', `E_${'A'.repeat(70)}`, 42, undefined]) {
      expect(new OkfyWriteRefusedError('op', 'x', { code }).okfyCode).toBeUndefined();
    }
    expect(new OkfyWriteRefusedError('op', 'refused').okfyCode).toBeUndefined();
    expect(okfyRefusalDetail('E_UNKNOWN_TYPE')).toBe('okfy-e-unknown-type');
    expect(okfyRefusalDetail('E_WRITE_BASE_MOVED')).toBe('okfy-e-write-base-moved');
    expect(okfyRefusalDetail(undefined)).toBeUndefined();
    // a code-form OKFy code the Host does not know is store input; it maps to the fixed `okfy-other` and is
    // never echoed into a detail (the private refusal record keeps the original).
    expect(new OkfyWriteRefusedError('op', 'x', { code: 'E_PRIVATE_HARBOR_DIARY' }).okfyCode).toBe('E_PRIVATE_HARBOR_DIARY');
    expect(okfyRefusalDetail('E_PRIVATE_HARBOR_DIARY')).toBe('okfy-other');
    expect(okfyRefusalDetail('E_UNKNOWN_TYPE_X')).toBe('okfy-other');
    expect(okfyRefusalDetail('toString')).toBe('okfy-other');
  });

  test('the content format line and the write correction carry fixed sentences and the declared types only', () => {
    expect(nativeContentFormatLine(['Memory'])).toContain('YAML frontmatter block');
    expect(nativeContentFormatLine(['Memory'])).toContain('then type, title and description lines');
    expect(nativeContentFormatLine(['Memory'])).toContain('For facts that go stale, also set verified_at and, when known, expires.');
    expect(nativeContentFormatLine(['Memory', 'Decision'])).toContain('"type" must be one of: Memory, Decision.');
    expect(nativeContentFormatLine(null)).toContain('"type" must be one of the concept types this bundle declares.');
    expect(nativeContentFormatLine(null)).not.toContain('Memory');
    const said = (code: string, types: readonly string[] | null) => refusalText(writeRefusal('notes/a', code, types));
    const text = said('E_UNKNOWN_TYPE', ['Memory']);
    expect(text).toStartWith("Your last reply could not be used: the memory store refused notes/a: its frontmatter \"type\" is not one of this bundle's declared concept types (Memory); use one of them. No other update of the plan was sent. Nothing was written.");
    expect(text).toContain(nativeContentFormatLine(['Memory']));
    for (const code of ['E_FRONTMATTER', 'E_PROPOSAL_TRUNCATED', 'E_DIRECT_RETYPE', 'E_DIRECT_OWNER_FIELD', 'E_DIRECT_INVALID']) {
      expect(writeRefusal('notes/a', code, null).code).toBe(`write-refused-${okfyRefusalDetail(code)}`);
      const corrected = said(code, null);
      expect(corrected).toStartWith('Your last reply could not be used: the memory store refused notes/a: ');
      expect(corrected).not.toContain(okfyRefusalDetail(code));
    }
  });

  test('the Host\'s own timeline type is never suggested to a Review, in the format line or after E_UNKNOWN_TYPE', () => {
    expect(nativeContentFormatLine(['Memory', 'timeline', 'Decision'])).toBe(nativeContentFormatLine(['Memory', 'Decision']));
    const said = (types: readonly string[] | null) => refusalText(writeRefusal('notes/a', 'E_UNKNOWN_TYPE', types));
    expect(said(['timeline', 'Memory'])).toBe(said(['Memory']));
    // Nothing else declared: the wording for types the Host cannot name.
    expect(nativeContentFormatLine(['timeline'])).toBe(nativeContentFormatLine(null));
    expect(said(['timeline'])).toBe(said(null));
    // Another type of a like name stays.
    expect(nativeContentFormatLine(['Memory', 'Timeline'])).toContain('must be one of: Memory, Timeline.');
  });

  test('the opt-in refusal line is screened, bounded and one line', () => {
    const line = nativeWriteRefusalDiagnosticLine(2, 'E_UNKNOWN_TYPE',
      `E_UNKNOWN_TYPE: type 'note'\nkey sk-ant-synthetic0123456789 ${'z'.repeat(1000)}`, true);
    expect(line).toStartWith('[bundle-memory] native-review-write-refused round=2 okfy=E_UNKNOWN_TYPE correction=yes message="E_UNKNOWN_TYPE: type \'note\'\\nkey [redacted] [redacted]');
    expect(line).not.toContain('sk-ant-synthetic');
    expect(line).not.toContain('\n');
    expect(JSON.parse(line.slice(line.indexOf('message=') + 8)).length).toBeLessThanOrEqual(400);
    expect(nativeWriteRefusalDiagnosticLine(3, 'not a code', undefined, false))
      .toBe('[bundle-memory] native-review-write-refused round=3 okfy=uncoded correction=no');
  });
});

describe('private call and round causes: fixed tokens, no provider attribution the Host cannot prove', () => {
  const unknown = () => new MembraneError({ type: 'unknown', retryable: false, message: 'SECRET-PROVIDER-TEXT', rawError: undefined });

  test('privateCallCause: the reader first, then the local checks, the call\'s own signal, then membrane\'s type; an untyped error is unattributed', () => {
    for (const v of GATE_VIOLATIONS) expect(privateCallCause({ readerViolation: v, signalAborted: true, error: unknown() })).toBe(`reader-${v}`);
    expect(privateCallCause({ localCheck: 'completion-mismatch', signalAborted: true, error: unknown() })).toBe('completion-mismatch');
    expect(privateCallCause({ signalAborted: true, error: unknown() })).toBe('caller-abort');
    expect(privateCallCause({ error: new MembraneError({ type: 'network', retryable: true, message: 'x', rawError: undefined }) })).toBe('classified-network');
    expect(privateCallCause({ error: new MembraneError({ type: 'rate_limit', retryable: true, message: 'x', rawError: undefined }) })).toBe('classified-rate-limit');
    // membrane's own "unknown", a plain error, or a provider string: never a provider claim.
    expect(privateCallCause({ error: unknown() })).toBe('unattributed');
    expect(privateCallCause({ error: new Error('SECRET-PROVIDER-TEXT') })).toBe('unattributed');
    expect(privateCallCause({ error: Object.assign(new Error('x'), { name: 'MembraneError', type: 'SECRET PROVIDER TYPE' }) })).toBe('unattributed');
    expect(privateCallCause({ readerViolation: 'Not A Token!', error: unknown() })).toBe('unattributed');
  });

  /** One private round over a fake stream: `setup` runs as a supporting wrapper would, inside the attempt. */
  async function roundError(setup: () => void, event: 'error' | 'aborted' | 'none', error: unknown = unknown()): Promise<unknown> {
    const stream = {
      cancel() {},
      async *[Symbol.asyncIterator]() {
        setup();
        if (event === 'error') yield { type: 'error', error };
        if (event === 'aborted') yield { type: 'aborted', reason: 'user' };
      },
    } as unknown as YieldingStream;
    return consumePrivateRound(stream, 'native-review round 2').then(() => 'resolved', (e: unknown) => e);
  }
  const wrapperSaw = (cause?: Parameters<typeof privateCallCause>[0]) => () => {
    const attempt = currentPrivateProviderAttempt()!;
    attempt.honored++;
    if (cause) attempt.callCause = privateCallCause(cause);
  };

  test('a reader violation the wrapper recorded: the round\'s cause and stage both name it; nothing says provider', async () => {
    const err = await roundError(wrapperSaw({ readerViolation: 'client-tool-call', error: unknown() }), 'error',
      markPrivateSafe(new MembraneError({ type: 'unknown', retryable: false, message: 'fixed', rawError: undefined })));
    expect(privateRoundFailureCause(err)).toBe('reader-client-tool-call');
    expect(privateRoundFailureStage(err)).toBe('reader-client-tool-call');
    expect(String((err as Error).message)).not.toContain('SECRET');
  });

  test('membrane\'s unknown with no reader violation: the stage stays membrane\'s class (provider-unknown) and the cause says unattributed', async () => {
    const err = await roundError(wrapperSaw({ error: unknown() }), 'error');
    expect(privateRoundFailureStage(err)).toBe('provider-unknown');
    expect(privateRoundFailureCause(err)).toBe('unattributed');
    expect(String((err as Error).message)).not.toContain('SECRET-PROVIDER-TEXT');
  });

  test('a classified network failure keeps its class; a caller abort is a Host cancel, staged aborted', async () => {
    const network = await roundError(wrapperSaw({ error: new MembraneError({ type: 'network', retryable: true, message: 'x', rawError: undefined }) }), 'error',
      new MembraneError({ type: 'network', retryable: true, message: 'x', rawError: undefined }));
    expect(privateRoundFailureStage(network)).toBe('provider-network');
    expect(privateRoundFailureCause(network)).toBe('classified-network');
    const aborted = await roundError(wrapperSaw({ signalAborted: true, error: unknown() }), 'error');
    expect(privateRoundFailureStage(aborted)).toBe('aborted');
    expect(privateRoundFailureCause(aborted)).toBe('caller-abort');
  });

  test('a stream cancelled under the consumer, a stream with no terminal event, and an error no wrapper saw', async () => {
    const cancelled = await roundError(wrapperSaw(), 'aborted');
    expect([privateRoundFailureStage(cancelled), privateRoundFailureCause(cancelled)]).toEqual(['aborted', 'stream-cancelled']);
    const silent = await roundError(wrapperSaw(), 'none');
    expect([privateRoundFailureStage(silent), privateRoundFailureCause(silent)]).toEqual(['no-terminal-event', 'no-terminal-event']);
    const unseen = await roundError(() => {}, 'error');
    expect(privateRoundFailureCause(unseen)).toBe('no-wrapper-call');
    // A content refusal of a completed round carries no stream cause.
    expect(privateRoundFailureCause(new NativeReviewRoundRefusal('completion-unproven', 'm', 'stop-max-tokens'))).toBeUndefined();
    expect(privateRoundFailureCause(new Error('x'))).toBeUndefined();
  });

  test('the outcome line: fixed tokens and bounded counts only; anything else is left out', () => {
    expect(nativeReviewPassSuffix({ detail: 'reader-client-tool-call', round: 2, pass: 7, cause: 'reader-client-tool-call' }))
      .toBe(' detail=reader-client-tool-call round=2 pass=7 cause=reader-client-tool-call');
    expect(nativeReviewPassSuffix({ round: 3, pass: 1, correction: 'reply-empty,invalid-decision-field-invalid/updates[0].rationale:501>500' }))
      .toBe(' round=3 pass=1 correction=reply-empty,invalid-decision-field-invalid/updates[0].rationale:501>500');
    for (const correction of ['SECRET text', 'reply-empty,', ',reply-empty', 'reply-empty/some words', '']) expect(nativeReviewPassSuffix({ correction })).toBe('');
    expect(nativeReviewPassSuffix({ detail: 'SECRET TEXT', cause: 'Provider said: no', round: -1, pass: 1.5 })).toBe('');
    expect(nativeReviewPassSuffix({})).toBe('');
  });
});

// a search that reached its hit cap is a valid bounded result (visible "capped"),
// distinct from malformed or non-canonical evidence (still "incomplete": a create is refused).
describe('Review search: a capped result is not incomplete evidence', () => {
  /** A synthetic OKFy query reply; records the raw request it answered. */
  function fake(reply: Record<string, unknown>): { callTool: CallTool; asked: Array<Record<string, unknown>> } {
    const asked: Array<Record<string, unknown>> = [];
    return {
      asked,
      callTool: async (tool, input) => {
        expect(tool).toBe('okfy_query');
        asked.push(input);
        return JSON.stringify(reply);
      },
    };
  }
  const note = (i: number) => ({ id: `notes/synthetic-${i}`, type: 'Memory', title: `T${i}`, description: 'Synthetic', score: 10 - i });
  const notes = (count: number) => Array.from({ length: count }, (_, i) => note(i + 1));

  test('below the cap: not capped, not incomplete', async () => {
    const { callTool, asked } = fake({ results: notes(3), omitted: [] });
    const r = await queryMemory(callTool, 'synthetic', { n: 1 });
    expect(asked[0]!.n).toBe(6); // n + 5
    expect(r.results.map((h) => h.id)).toEqual(['notes/synthetic-1']);
    expect(r.omitted).toEqual(['notes/synthetic-2', 'notes/synthetic-3']);
    expect(r.capped).toBeUndefined();
    expect(r.incomplete).toBeUndefined();
  });

  test('at the raw hit cap: capped with a caveat that does not claim no duplicate exists; not incomplete', async () => {
    const { callTool } = fake({ results: notes(6) });
    const r = await queryMemory(callTool, 'synthetic', { n: 1 });
    expect(r.capped).toBe(true);
    expect(r.cappedNote).toBe('search reached its hit cap (6); more matching notes may exist beyond the hits listed, so this result does not show that no duplicate exists');
    expect(r.incomplete).toBeUndefined();
    expect(r.incompleteReason).toBeUndefined();
    expect(r.results).toHaveLength(1);
    expect(r.omitted).toHaveLength(5);
  });

  test('results and OKFy-listed omitted IDs together reaching the cap: capped', async () => {
    const { callTool } = fake({ results: notes(2), omitted: ['notes/o-1', 'notes/o-2', 'notes/o-3', 'notes/o-4'] });
    const r = await queryMemory(callTool, 'synthetic', { n: 1 });
    expect(r).toMatchObject({ capped: true });
    expect(r.incomplete).toBeUndefined();
  });

  test('more lower-ranked IDs than are listed: capped, list bounded, not incomplete', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `notes/extra-${i}`);
    const { callTool } = fake({ results: notes(1), omitted: many });
    const r = await queryMemory(callTool, 'synthetic', { n: 15 }); // raw cap 20; 31 listed
    expect(r.capped).toBe(true);
    expect(r.omitted).toHaveLength(20);
    expect(r.incomplete).toBeUndefined();
  });

  test.each([
    ['a malformed result entry', { results: [...notes(5), { title: 'no id' }] }, 'malformed query hit entry'],
    ['a non-canonical notes/ result', { results: [note(1), { id: 'notes/Bad ID' }] }, 'non-canonical writable hit "notes/Bad ID"'],
    ['a malformed omitted entry', { results: [note(1)], omitted: [42] }, 'malformed omitted hit entry'],
    ['a non-canonical notes/ omitted ID', { results: [note(1)], omitted: ['notes/../x'] }, 'non-canonical omitted hit "notes/../x"'],
  ] as const)('%s stays incomplete (a create is refused), whether or not the search was also capped', async (_name, reply, reason) => {
    const { callTool } = fake(reply as Record<string, unknown>);
    const r = await queryMemory(callTool, 'synthetic', { n: 1 });
    expect(r.incomplete).toBe(true);
    expect(r.incompleteReason).toBe(reason);
  });

  test('a capped and malformed result carries both: the cap does not mask the fault', async () => {
    const { callTool } = fake({ results: [...notes(5), { id: 7 }] });
    const r = await queryMemory(callTool, 'synthetic', { n: 1 });
    expect(r).toMatchObject({ capped: true, incomplete: true, incompleteReason: 'malformed query hit entry' });
  });

  test('a non-array results or omitted list is refused outright', async () => {
    await expect(queryMemory(fake({ results: {} }).callTool, 'synthetic', { n: 1 })).rejects.toThrow('malformed results');
    await expect(queryMemory(fake({ results: [], omitted: 'x' }).callTool, 'synthetic', { n: 1 })).rejects.toThrow('malformed omitted list');
  });

  test('timeline records are left out of a search unless it asks for type "timeline", and then searched alone', async () => {
    const tl = (day: number) => ({ id: `notes/timeline/2026-12/202612${String(day).padStart(2, '0')}t090000z--202612${String(day).padStart(2, '0')}t100000z-idle`,
      type: 'timeline', title: `Idle Review ${day}`, description: 'Synthetic', score: 20 - day });
    const typed = { id: 'notes/dated-elsewhere', type: 'timeline', title: 'Typed timeline', description: 'Synthetic', score: 5 };
    const mixed = { results: [tl(1), note(1), tl(2), typed, note(2)], omitted: [tl(3).id, 'notes/synthetic-9'] };
    // Default: OKFy is asked to leave the folder out (an OKFy without exclude_prefix ignores it), and the Host drops
    // what comes back anyway, by path, from the hits and the omitted IDs. A misfiled page of the type is a note to find.
    const plain = fake(mixed);
    const r = await queryMemory(plain.callTool, 'synthetic', { n: 5 });
    expect(plain.asked[0]).toMatchObject({ exclude_prefix: 'notes/timeline/' });
    expect(plain.asked[0]!.type).toBeUndefined();
    expect(r.type).toBeUndefined();
    expect(r.results.map((h) => h.id)).toEqual(['notes/synthetic-1', typed.id, 'notes/synthetic-2']);
    expect(r.omitted).toEqual(['notes/synthetic-9']);
    // Asked for: OKFy's type filter, and only timeline records kept.
    const dated = fake(mixed);
    const t = await queryMemory(dated.callTool, 'synthetic', { n: 5, type: 'timeline' });
    expect(dated.asked[0]).toMatchObject({ type: 'timeline' });
    expect(dated.asked[0]!.exclude_prefix).toBeUndefined();
    expect(t.type).toBe('timeline');
    expect(t.results.map((h) => h.id)).toEqual([tl(1).id, tl(2).id]);
    expect(t.omitted).toEqual([tl(3).id, 'notes/synthetic-9']);
    await expect(queryMemory(fake(mixed).callTool, 'synthetic', { type: 'note' as never })).rejects.toThrow('type must be "timeline"');
    // The same scope where the Review consumes a result, whatever client produced it.
    const raw = { query: 'q', results: [tl(1), note(1)].map((h) => ({ ...h, score: h.score })), omitted: [tl(2).id, 'notes/x', 'core/y'] };
    expect(scopeReviewQueryToNotes(raw as never).results.map((h) => h.id)).toEqual(['notes/synthetic-1']);
    expect(scopeReviewQueryToNotes(raw as never).omitted).toEqual(['notes/x']);
    expect(scopeReviewQueryToNotes(raw as never, 'timeline').results.map((h) => h.id)).toEqual([tl(1).id]);
    expect(scopeReviewQueryToNotes(raw as never, 'timeline')).toMatchObject({ type: 'timeline', omitted: [tl(2).id, 'notes/x'] });
  });

  test('a lookup query may ask for type "timeline"; any other type is refused', () => {
    const step = native(JSON.stringify({ action: 'lookup', queries: [{ text: 'meeting day', type: 'timeline' }, { text: 'venue' }] }));
    expect(step).toMatchObject({ action: 'lookup', queries: [{ text: 'meeting day', type: 'timeline' }, { text: 'venue' }] });
    expect(legacy(JSON.stringify({ action: 'lookup', queries: [{ text: 'x', type: 'timeline' }] }))).toMatchObject({ queries: [{ text: 'x', type: 'timeline' }] });
    expect(codeOf(() => native(JSON.stringify({ action: 'lookup', queries: [{ text: 'x', type: 'note' }] })))).toBe('field-invalid');
  });
});

// okfy_query page facts: a newer OKFy reports each hit's size and verified_at /
// expires; the Review hit carries them, and an older OKFy's hit is unchanged.
describe('Review search: page size and verification on a hit', () => {
  const reply = (hit: Record<string, unknown>): CallTool => async () => JSON.stringify({ results: [hit], omitted: [] });
  const base = { id: 'notes/garden', type: 'note', title: 'Garden', description: 'Beds', score: 3 };

  test('reported facts reach the hit', async () => {
    const r = await queryMemory(reply({
      ...base, bytes: 3120, verified_at: '2026-12-16T00:00:00Z', expires: 'when the beds are dug',
    }), 'garden', { n: 1 });
    expect(r.results[0]).toEqual({ ...base, bytes: 3120, verifiedAt: '2026-12-16T00:00:00Z', expires: 'when the beds are dug' });
  });

  test('an older OKFy (no facts) gives the same hit as before', async () => {
    const r = await queryMemory(reply(base), 'garden', { n: 1 });
    expect(r.results[0]).toEqual(base);
  });

  test('malformed facts are left out', async () => {
    const r = await queryMemory(reply({
      ...base, bytes: -1, verified_at: '  ', expires: 42,
    }), 'garden', { n: 1 });
    expect(r.results[0]).toEqual(base);
    const long = await queryMemory(reply({ ...base, bytes: 1.5, expires: 'x'.repeat(500) }), 'garden', { n: 1 });
    expect(long.results[0]!.bytes).toBeUndefined();
    expect(long.results[0]!.expires).toBe(`${"x".repeat(64)}…`);
  });
});

describe('idle-delete-1: an idle plan may delete a notes/ page (okfy_reorganize action "delete")', () => {
  const idle = (raw: string, tolerant = true) =>
    parseReadBeforeWriteStep(raw, 6, { tolerant, deletes: true });
  const plan = (...updates: Array<Record<string, unknown>>) => JSON.stringify({ action: 'plan', summary: 's', candidates: ['c'], updates });
  const keep = { path: 'notes/kept', mode: 'update', baseSha256: SHA, content: 'Both pages, merged.' };
  const gone = { path: 'notes/old', mode: 'delete', baseSha256: 'b'.repeat(64), replacedBy: 'notes/kept' };

  test('a delete goes to the plan\'s own list, apart from its writes; without the option it is refused as before', () => {
    expect(idle(plan(keep, gone))).toEqual({
      action: 'plan', summary: 's', candidates: ['c'],
      updates: [{ path: 'notes/kept', mode: 'update', baseSha256: SHA, content: 'Both pages, merged.' }],
      deletes: [{ path: 'notes/old', baseSha256: 'b'.repeat(64), replacedBy: 'notes/kept' }],
    });
    // The strict parser takes the one extra key a delete has, and a delete alone is a plan.
    expect(idle(plan(gone), false)).toMatchObject({ updates: [], deletes: [{ path: 'notes/old' }] });
    expect(idle(plan({ ...gone, replacedBy: undefined }))).toMatchObject({ deletes: [{ path: 'notes/old', baseSha256: 'b'.repeat(64) }] });
    expect(codeOf(() => native(plan(keep, gone)))).toBe('mode-unsupported');
    expect(codeOf(() => legacy(plan(gone)))).toBe('field-invalid');
    // A late pass never deletes, whatever it is offered.
    expect(codeOf(() => parseReadBeforeWriteStep(plan(gone), 6, { tolerant: true, late: true, deletes: true }))).toBe('mode-unsupported');
  });

  test('what a delete may name: a notes/ page outside the timeline, at a read base, with no content, replaced by another such page', () => {
    for (const path of ['core/rule', 'notes/timeline/2026-12/20261216t141502z--20261216t183000z-idle']) {
      expect(codeOf(() => idle(plan({ ...gone, path })))).toBe('path-refused');
    }
    expect(codeOf(() => idle(plan({ ...gone, path: 'dna/10-fixture' })))).toBe('path-refused');
    expect(codeOf(() => idle(plan({ ...gone, content: 'Still here.' })))).toBe('content-invalid');
    expect(codeOf(() => idle(plan({ ...gone, content: '' })))).toBe('content-invalid');
    for (const baseSha256 of [undefined, 'absent', 'B'.repeat(64)]) {
      expect(codeOf(() => idle(plan({ ...gone, baseSha256 })))).toBe('base-invalid');
    }
    for (const replacedBy of ['notes/old', 'core/rule', 'notes/timeline/2026-12/x', 'notes/Kept.md']) {
      expect(codeOf(() => idle(plan({ ...gone, replacedBy })))).toBe('path-refused');
    }
    expect(codeOf(() => idle(plan({ ...gone, replacedBy: 7 })))).toBe('field-invalid');
  });

  test('one step for each page: a page is not written and deleted, deleted twice or replaced by a page the plan deletes', () => {
    expect(codeOf(() => idle(plan({ ...keep, path: 'notes/old' }, gone)))).toBe('conflicting-fields');
    expect(codeOf(() => idle(plan(gone, gone)))).toBe('conflicting-fields');
    expect(codeOf(() => idle(plan(gone, { ...gone, path: 'notes/kept', replacedBy: 'notes/other' })))).toBe('conflicting-fields');
    // Only a delete names what replaces it.
    expect(codeOf(() => idle(plan({ ...keep, replacedBy: 'notes/other' })))).toBe('conflicting-fields');
    // Deletes count toward the plan's size like its writes.
    expect(codeOf(() => parseReadBeforeWriteStep(plan(keep, gone), 1, { tolerant: true, deletes: true }))).toBe('too-many-updates');
  });

  test('the corrections name it', () => {
    expect(refusalText({ code: 'plan-delete-linked', vars: { page: 'notes/old', links: 'notes/b' } }))
      .toContain('the plan deletes notes/old, and another page links to it (notes/b): name the page that holds what it said in "replacedBy"');
    expect(() => idle(plan({ ...gone, mode: 'drop' }))).toThrow('the update of notes/old has "mode" "drop"; this pass takes "create", "update", "delete"');
  });
});

describe('idle-delete-2: the OKFy side of an idle delete', () => {
  test('okfyTakesDelete: an okfy_reorganize whose actions list delete, beside okfy_links', () => {
    const reorganize = (actions: string) => ({ name: 'okfy_reorganize', description: `Move or delete a page. action=${actions}. Only split takes extract.` });
    const links = { name: 'okfy_links', description: 'Links.' };
    expect(okfyTakesDelete([reorganize('move|split|merge|delete'), links])).toBe(true);
    expect(okfyTakesDelete([reorganize('move|split|merge'), links])).toBe(false);
    expect(okfyTakesDelete([reorganize('move|split|merge|delete')])).toBe(false);
    expect(okfyTakesDelete([links])).toBe(false);
    expect(okfyTakesDelete(undefined)).toBe(false);
    expect(okfyTakesDelete([{ name: 'okfy_reorganize', description: 7 }, links])).toBe(false);
  });

  test('the journal digest of a delete is its canonical request: order of bases does not matter, every part does', () => {
    const a = reviewDeleteRequestSha256('notes/old', { 'notes/old': SHA, 'notes/b': 'b'.repeat(64) }, 'notes/kept');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(reviewDeleteRequestSha256('notes/old', { 'notes/b': 'b'.repeat(64), 'notes/old': SHA }, 'notes/kept')).toBe(a);
    expect(reviewDeleteRequestSha256('notes/old', { 'notes/old': SHA, 'notes/b': 'b'.repeat(64) })).not.toBe(a);
    expect(reviewDeleteRequestSha256('notes/old', { 'notes/old': SHA }, 'notes/kept')).not.toBe(a);
    expect(okfyDeleteInput('op', 'notes/old', { 'notes/old': SHA })).toEqual({
      action: 'delete', source: 'notes/old', bases: { 'notes/old': SHA }, operation_id: 'op', actor: 'memory-review/1' });
    expect(okfyDeleteInput('op', 'notes/old', { 'notes/old': SHA }, 'notes/kept')).toMatchObject({ destination: 'notes/kept' });
  });
});
