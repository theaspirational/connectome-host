import Anthropic from '@anthropic-ai/sdk';
import { AgentFramework } from '@animalabs/agent-framework';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { LoggingAnthropicAdapter } from '../../../src/logging-adapter.ts';
import { createHash } from 'node:crypto';
import { PilotReviewItinerary } from '../../../src/pilot-review-itinerary.ts';
import { PilotMessagesPreview } from '../../../src/pilot-messages-preview.ts';
import { renderPilotPreview } from './render-preview.ts';
import { currentPrivateProviderAttempt } from '../../../src/private-provider-attempt.ts';
import { parseReadBeforeWriteStep } from '../../../extensions/bundle-memory/review-runner.ts';
const variant = process.env.VARIANT!;
const itinerary = variant.startsWith('itinerary-');
const passive = variant.startsWith('passive-');
const nativePlan = variant.startsWith('passive-plan-');
const viewer = variant.startsWith('itinerary-viewer');
const startup = variant.startsWith('itinerary-startup-');
const variable = variant === 'itinerary-viewer-variable' || variant === 'itinerary-startup-variable';
const specimen = viewer || startup;
const privateTool = variant === 'itinerary-tool-use';
const rejectWire = variant === 'itinerary-invalid-wire' || variant === 'itinerary-viewer-invalid-wire';
const staleSequence = variant === 'itinerary-stale-review-sequence';
const rejectReviewWire = variant === 'itinerary-invalid-review-wire';
const redirect = variant === 'itinerary-redirect';
const redirectedSuccess = variant === 'itinerary-redirected-success' || variant === 'itinerary-viewer-redirected-success';
const privateMarked = variant === 'itinerary-viewer-private-marked';
const wrongFinalUrl = variant === 'itinerary-wrong-final-url';
const signalIdle = variant === 'itinerary-signal-idle';
const signalInFlight = variant === 'itinerary-signal-in-flight' || variant === 'itinerary-viewer-signal-in-flight';
const throttled = variant === 'itinerary-throttle';
const earlyFailure = rejectWire || redirect || redirectedSuccess || wrongFinalUrl || throttled || variant === 'itinerary-truncated-ordinary';
let sdkCalls = 0;
let serialized: string | undefined;
if (itinerary) {
  // Observe the SDK after encoding, immediately before it calls its fetch.
  // This control mutates one final body *after* earlier request checks.
  const sdk = Anthropic.prototype as unknown as {
    fetchWithTimeout: (url: unknown, init: RequestInit, ...args: unknown[]) => Promise<Response>;
  };
  const original = sdk.fetchWithTimeout;
  if (typeof original !== 'function') throw new Error('fixture requires SDK serialization seam');
  sdk.fetchWithTimeout = async function (url, init, ...args) {
    sdkCalls++;
    if (rejectWire || (rejectReviewWire && sdkCalls === 3)) init = { ...init, body: JSON.stringify({ ...JSON.parse(init.body as string), tools: [] }) };
    if (startup) {
      const body = JSON.parse(init.body as string);
      body.messages[0]['synthetic-unknown-key-canary'] = 'synthetic-unknown-value-canary';
      init = { ...init, body: JSON.stringify(body) };
    }
    serialized = typeof init.body === 'string' ? init.body : undefined;
    let restoreView: (() => void) | undefined;
    if (staleSequence && sdkCalls === 3) {
      // Same row IDs, different committed sequence as seen at the final
      // boundary. Do not change the actual store or the Review opener.
      const cm = fixtureFramework!.getAgent('PilotAgent')!.getContextManager();
      const read = cm.getAllMessages;
      cm.getAllMessages = function () {
        return read.call(this).map((row, i) => i === 0 ? { ...row, sequence: row.sequence + 1000 } : row);
      };
      restoreView = () => { cm.getAllMessages = read; };
    }
    try { return await original.call(this, url, init, ...args); }
    finally { serialized = undefined; restoreView?.(); }
  };
}
const sign = Buffer.from('synthetic-signed-occurrence-not-provider-data').toString('base64');
const privateText = 'private-only-fixture-canary-229end';
const prompt = ['Synthetic meeting is on Thursday.', 'Synthetic draft is in the archive.'];
const replies = ['Thursday noted.', 'Archive noted.'];
const suffix = '[Host Memory Review: private pass]';
const approvedFixtureSummary = 'No durable fixture update.';
const variableFixtureSummary = 'Variable fixture summary.';
const approvedDecision = JSON.stringify({ action: 'no_change', summary: approvedFixtureSummary, candidates: [] });
const privateExcerpt = '[Host Memory Review: private pass] This message comes from the Host, not from a conversation participant.';
const preview = viewer ? new PilotMessagesPreview({
  'A/request/messages/0/content/1/text': { excerpt: prompt[0]! },
  'A/request/system/0/text': { excerpt: 'A fictional archive team.' },
  'A/response/content/0/text': replies[0]!,
  'B/request/messages/0/content/1/text': { excerpt: prompt[0]! },
  'B/request/messages/1/content/0/text': replies[0]!,
  'B/request/messages/2/content/1/text': { excerpt: prompt[1]! },
  'B/request/system/0/text': { excerpt: 'A fictional archive team.' },
  'B/response/content/0/text': replies[1]!,
  'Review/request/messages/0/content/1/text': { excerpt: prompt[0]! },
  'Review/request/messages/1/content/0/text': replies[0]!,
  'Review/request/messages/2/content/1/text': { excerpt: prompt[1]! },
  'Review/request/messages/3/content/0/text': replies[1]!,
  'Review/request/messages/4/content/1/text': { excerpt: privateExcerpt },
  'Review/request/system/0/text': { excerpt: 'A fictional archive team.' },
  'Review/response/content/1/text': approvedDecision,
}) : undefined;
if (preview) {
  const bind = PilotReviewItinerary.prototype.bind;
  PilotReviewItinerary.prototype.bind = function (fw, name) {
    bind.call(this, fw, name, preview);
  };
}

let requests = 0;
let ordinaryHeaderDigest: string | undefined;
if (!/^Seccomp:\s+2$/m.test(readFileSync('/proc/self/status', 'utf8'))) throw new Error('fixture requires seccomp');
const ticks = [0, 0, 0, 0];
let fixtureTimer: ReturnType<typeof setInterval> | undefined;
let fixtureFramework: AgentFramework | undefined;
let beforePrivate: unknown;
let openings = 0;
let starts = 0;
let inTick = false;
let leaked = false;
if (itinerary) {
  const prototype = AgentFramework.prototype as AgentFramework & { openPrivateMainRound(name: string): Promise<unknown> };
  const open = prototype.openPrivateMainRound;
  prototype.openPrivateMainRound = function (name) {
    check(requests === 2 && ++openings === 1, 'private-opening-order');
    return open.call(this, name);
  };
  const start = AgentFramework.prototype.start;
  AgentFramework.prototype.start = function (...args) {
    const result = start.apply(this, args);
    fixtureFramework = this;
    this.onTrace(trace => {
      if (trace.type === 'inference:started') starts++;
      const value = JSON.stringify(trace);
      if ([privateText, suffix, approvedFixtureSummary, variableFixtureSummary].some(marker => value.includes(marker))) leaked = true;
    });
    fixtureTimer = setInterval(async () => {
      if (inTick) return;
      inTick = true;
      const n = requests;
      try {
        const result = await this.maintenanceTick();
        if (result.ran && n === requests) ticks[n]++;
      } catch {
        fault ||= 'maintenance';
      } finally {
        inTick = false;
        writeFileSync(process.env.FIXTURE + '/counts', JSON.stringify({ requests: requests, ticks }));
      }
    }, 25);
    return result;
  };
}
let ordinaryCount = 0;
let reviewStarted = false;
let passiveReplies = 0, passivePrivateRounds = 0, matchedPassiveRounds = 0;
let active = false, complete = 0, terminal = false, accounted = false, toolRefused = false, fault = '';
const tap = LoggingAnthropicAdapter.prototype;
const saved = tap.stream;
const savedComplete = tap.complete;
tap.complete = async function (...args) {
  complete++;
  return savedComplete.apply(this, args);
};
tap.stream = async function (...args) {
  const attempt = currentPrivateProviderAttempt();
  try { return await saved.apply(this, args); }
  catch (err) {
    if (attempt && privateTool) {
      toolRefused = err instanceof Error && err.message.includes('(client-tool-call)');
    }
    throw err;
  }
  finally {
    if (attempt) {
      terminal = attempt.completion?.protocol === 'anthropic-messages' && attempt.completion.token === 'end_turn';
      accounted = attempt.unaccountedInput === 0;
      if (passive) {
        if (terminal && accounted) matchedPassiveRounds++;
        writeFileSync(process.env.FIXTURE + '/private-terminal', terminal && accounted ? 'matched' : 'unproved');
      }
    }
  }
};
function check(ok: unknown, code: string): asserts ok {
  if (ok) return;
  fault ||= code;
  throw new Error('fixture check: ' + code);
}
function events(blocks: any[], terminal: boolean, index: number) {
  const ev: any[] = [{type:'message_start',message:{id:'sse-synthetic-' + index,type:'message',role:'assistant',model:'claude-haiku-5-5',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:120,output_tokens:1}}}];
  blocks.forEach((block,i) => {
    const [content_block, delta] = block.type === 'tool_use'
      ? [
        { type: 'tool_use', id: 'synthetic-call', name: block.name, input: {} },
        { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      ]
      : block.type === 'text'
        ? [{ type: 'text', text: '' }, { type: 'text_delta', text: block.text }]
        : [{ type: 'thinking', thinking: '' }, { type: 'signature_delta', signature: block.signature }];
    ev.push({type:'content_block_start',index:i,content_block});
    ev.push({type:'content_block_delta',index:i,delta});
    ev.push({type:'content_block_stop',index:i});
  });
  const stop_reason = blocks.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
  ev.push({type:'message_delta',delta:{stop_reason,stop_sequence:null},usage:{output_tokens:19}});
  if (terminal) ev.push({type:'message_stop'});
  return new Response(ev.map(e => 'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''), {headers:{'content-type':'text/event-stream'}});
}
const builtinFetch = globalThis.fetch;
globalThis.fetch = (async (input, init) => {
  const n = requests;
  if (typeof input === 'string' && input.startsWith('data:')) return builtinFetch(input, init);
  const expectedUrl = itinerary ? 'http://127.0.0.1:8484/anthropic/v1/messages' : 'https://host-fixture.invalid/v1/messages';
  check(String(input instanceof Request ? input.url : input) === expectedUrl && init?.method === 'POST', 'endpoint');
  const {body} = init;
  check(typeof body === 'string', 'serialized-body');
  const req = JSON.parse(body);
  requests++;
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  if (passive) {
    const privateRound = !!currentPrivateProviderAttempt();
    check(Array.isArray(req.tools) && req.tools.some((t: any) => t.name === 'zulip--send_message'), 'normal-tool-schema');
    check(body.includes(suffix) === privateRound && req.model === 'claude-haiku-5-5' && req.stream === true, 'normal-native-path');
    if (variant === 'passive-invalid-decision') {
      check(req.thinking?.type === 'adaptive' &&
        req.thinking.block_binding?.prefix_mismatch_behavior === 'drop_block', 'disabled-setting-keeps-binding');
    }
    if (privateRound) {
      reviewStarted = true;
      check(ordinaryCount > 1, 'review-before-ordinary-rounds:' + ordinaryCount);
      check(body.includes('synthetic-ordinary-dynamic-canary'), 'actual-zulip-prefix');
      if (nativePlan) {
        const round = ++passivePrivateRounds;
        if (round === 1) {
          return events([{type:'text', text:JSON.stringify({
            action:'lookup', summary:privateText, candidates:['archive reading room'],
            queries:[{text:'archive'}], shows:['notes/archive'],
          })}], true, n);
        }
        const baseSha256 = createHash('sha256').update('Synthetic archive note.\n').digest('hex');
        check(round === 2 && body.includes('Private OKFy read-only lookup results') &&
          body.includes('Synthetic archive note.') && body.includes(baseSha256), 'same-pass-show-exposure');
        return events([{type:'text', text:JSON.stringify({
          action:'plan', summary:privateText, candidates:['archive reading room'],
          updates:[{path:'notes/archive', mode:'update', baseSha256, content:'Synthetic archive note with reading room.\n'}],
        })}], true, n);
      }
      if (variant === 'passive-invalid-decision') {
        return events([{type:'thinking', signature:sign}, {type:'text', text:JSON.stringify({action:privateText})}], true, n);
      }
      return events([{type:'text', text:JSON.stringify({action:'no_change',summary:privateText,candidates:[]})}], true, n);
    }
    ordinaryCount++;
    if (ordinaryCount === 1) {
      return events([{ type: 'tool_use', name: 'zulip--send_message', input: {
        type: 'stream', to: 'general', topic: 'Pilot offline', content: 'synthetic-tool-argument-canary',
      } }], true, n);
    }
    if (ordinaryCount === 2) check(req.messages.some((m: any) =>
      Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_result')), 'normal-tool-result');
    passiveReplies++;
    return events([{type:'text',text:'synthetic-prose-canary-' + passiveReplies}], true, n);
  }
  if (n === 1) ordinaryHeaderDigest = hash([req.system ?? null, req.tools ?? null]);
  if (itinerary) {
    if (preview) {
      const round = preview.snapshot()[n]!;
      const top = round.request?.filter(row => row.path.split('/').length === 3)
        .map(row => row.path.split('/')[2]);
      check(isDeepStrictEqual(top, Object.keys(req)) && round.response === undefined, 'preview-observed-final-order');
    }
    check(body === serialized, 'serialized-body-unchanged');
    check(init.redirect === 'error' && init.keepalive === false &&
      new Headers(init.headers).get('connection') === 'close' &&
      new Headers(init.headers).get('x-stainless-retry-count') === '0', 'guard-transport-options');
    check(new Headers(init.headers).get('x-api-key') === 'NOT-A-REAL-KEY-FIXTURE-SENTINEL' &&
      !new Headers(init.headers).has('authorization'), 'sdk-gate-auth');
    active = !!currentPrivateProviderAttempt();
    check(req.tools === undefined && req.tool_choice === undefined, 'no-tool-schema');
    const cm = fixtureFramework!.getAgent('PilotAgent')!.getContextManager();
    check(replies.slice(0, n).every(reply => cm.getAllMessages().some(row => row.participant === 'PilotAgent' &&
      row.content.some(b => b.type === 'text' && b.text === reply))), 'prior-replies-stored-before-fetch');
    if (active) {
      check((cm.getStrategy() as any).getReviewedThroughSequence() === 0, 'fresh-frontier');
      beforePrivate = structuredClone(cm.getAllMessages());
    }
  }
  check(active === !!currentPrivateProviderAttempt(), 'private-attempt');
  check(n <= 2 && active === (n === 2) && JSON.stringify(req.messages).includes(suffix) === active, 'post-order');
  check(req.model === 'claude-haiku-5-5' && req.stream === true && req.max_tokens === 1024, 'haiku-stream');
  const betas = new Headers(init.headers).get('anthropic-beta') ?? '';
  check(betas.includes('thinking-binding-controls-2026-08-01') &&
    !betas.includes('thinking-display-updates'), 'anthropic-betas');
  check(req.thinking?.type === 'adaptive' && req.thinking.display === 'omitted', 'thinking-display');
  check(req.thinking?.block_binding?.prefix_mismatch_behavior === 'drop_block' && !req.output_config, 'haiku-binding');
  if (!active) {
    check(body.includes(prompt[n]!), 'ordinary-ingress');
    if (signalInFlight) {
      const signal = init.signal;
      check(n === 0 && signal && !signal.aborted, 'transport-ready-for-withdrawal');
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => {
          writeFileSync(process.env.FIXTURE + '/transport-aborted', '');
          reject(signal.reason);
        }, { once: true });
        writeFileSync(process.env.FIXTURE + '/transport-pending', '');
      });
    }
    if (redirect) return Response.redirect('https://redirect-fixture.invalid');
    if (throttled) return new Response('synthetic-withheld-provider-error', {
      status: 429, headers: { 'x-should-retry': 'true', 'retry-after': '0' },
    });
    const response = events([
      ...(variant === 'signed' && n === 1 ? [{type:'thinking',signature:sign}] : []),
      {type:'text',text:replies[n]},
    ], variant !== 'itinerary-truncated-ordinary' || n !== 0, n);
    if (itinerary) Object.defineProperties(response, {
      url: { value: n === 0 && wrongFinalUrl ? 'https://redirect-fixture.invalid/v1/messages' : expectedUrl },
      redirected: { value: n === 0 && redirectedSuccess },
    });
    return response;
  }
  check(hash([req.system ?? null, req.tools ?? null]) === ordinaryHeaderDigest, 'shared-header');
  check(body.includes(prompt[0]!) && body.includes(prompt[1]!) && body.includes(replies[0]!) && body.includes(replies[1]!), 'stored-history-on-wire');
  if (variant === 'signed') check(body.includes(sign), 'signed-carrier-on-wire');
  if (privateTool) return events([{ type: 'tool_use', name: 'memory--okfy_query', input: { text: privateText } }], true, n);
  const decision = variant === 'incomplete' || variant === 'itinerary-lookup'
    ? {action:'lookup',summary:privateText,candidates:[prompt[0]],queries:[{text:privateText}],shows:[]}
    : variant === 'itinerary-plan'
      ? {action:'plan',summary:privateText,candidates:[prompt[0]],updates:[
        {path:'notes/meeting',mode:'create',baseSha256:'absent',content:'# Meeting\nThe team meets Thursday.'},
      ]}
      : {action:'no_change',summary:variable ? variableFixtureSummary : specimen ? approvedFixtureSummary : privateText,candidates:[]};
  const text = JSON.stringify(decision);
  // Ensure the lookup and plan are proposals the runner can actually parse.
  check(parseReadBeforeWriteStep(text).action === decision.action, 'decision-shape');
  const response = events([...(specimen ? [{type:'thinking',signature:sign}] : []), {type:'text',text}], variant !== 'incomplete', n);
  if (itinerary) Object.defineProperties(response, {
    url: { value: privateMarked ? 'https://redirect-fixture.invalid/v1/messages' : expectedUrl },
  });
  return response;
}) as typeof fetch;

function checkPreviewShape(sent: number, verified: number): void {
  if (!preview) return;
  preview.snapshot().forEach((round, i) => {
    check(!!round.request === (i < sent) && !!round.response === (i < verified), 'preview-admission-and-completion');
  });
}

const stop = AgentFramework.prototype.stop;
AgentFramework.prototype.stop = async function (...args) {
  try {
    if (itinerary) {
      clearInterval(fixtureTimer);
      const cm = this.getAgent('PilotAgent')!.getContextManager();
      const rows = cm.getAllMessages();
      const after = (cm.getStrategy() as any).getReviewedThroughSequence();
      const callLog = readdirSync(process.env.DATA_DIR!).filter(n => n.startsWith('llm-calls.'));
      check(callLog.every(n => readFileSync(process.env.DATA_DIR + '/' + n, 'utf8').trim().split('\n').every(line => {
        const row = JSON.parse(line);
        return row.private === true &&
          isDeepStrictEqual(Object.keys(row).sort(), ['durationMs', 'kind', 'private', 'timestamp', 'type']);
      })), 'no-raw-pilot-call-log');
      if (variant === 'itinerary-startup-zulip-ambient' || variant === 'itinerary-startup-zulip-other-topic') {
        check(!fault && !leaked && sdkCalls === 0 && requests === 0 && openings === 0 && after === 0 &&
          starts === (variant.endsWith('-ambient') ? 0 : 1) &&
          !rows.some(r => r.participant === 'PilotAgent'), 'zulip-unadmitted-no-send');
        writeFileSync(process.env.FIXTURE + '/passed', '');
        return;
      }
      if (signalIdle || signalInFlight) {
        const expected = signalInFlight ? 1 : 0;
        check(sdkCalls === expected && requests === expected, `withdrawal-counts:${sdkCalls}/${requests}`);
        check(!fault && !leaked && openings === 0 && after === 0 &&
          !rows.some(r => r.participant === 'PilotAgent'), 'withdrawal-no-reply-or-review');
        if (signalInFlight) check(existsSync(process.env.FIXTURE + '/transport-aborted'), 'transport-aborted-before-stop');
        checkPreviewShape(expected, 0);
        writeFileSync(process.env.FIXTURE + '/passed', '');
        return;
      }
      if (earlyFailure) {
        const expected = rejectWire ? 0 : 1;
        check(!fault && !leaked && sdkCalls === 1 && requests === expected && openings === 0 &&
          ticks[expected] >= 3 && after === 0 && beforePrivate === undefined &&
          !rows.some(r => r.participant === 'PilotAgent' && r.content.some(b => b.type === 'text' && b.text === replies[0])),
        'failed-A-closed-without-retry');
        checkPreviewShape(expected, 0);
        writeFileSync(process.env.FIXTURE + '/passed', '');
        return;
      }
      if (rejectReviewWire || staleSequence) {
        check(!fault && !leaked && sdkCalls === 3 && requests === 2 && openings === 1 &&
          !terminal && after === 0 && beforePrivate === undefined, 'review-wire-refused-before-I/O');
        writeFileSync(process.env.FIXTURE + '/passed', '');
        return;
      }
      if (privateMarked) {
        check(!fault && !leaked && sdkCalls === 3 && requests === 3 && openings === 1 && complete === 0 &&
          !terminal && after === 0 && beforePrivate !== undefined && isDeepStrictEqual(beforePrivate, rows),
        'marked-private-response-no-proof-or-frontier');
        checkPreviewShape(3, 2);
        writeFileSync(process.env.FIXTURE + '/passed', '');
        return;
      }
      check(!fault && !leaked && sdkCalls === 3 && requests === 3 && openings === 1 && complete === 0, 'itinerary-round');
      check(privateTool ? toolRefused && !terminal : terminal && accounted, 'itinerary-terminal-and-accounting');
      check(ticks[0] > 0 && ticks[1] > 0 && ticks[3] >= 2, 'itinerary-ticks');
      check(replies.every(reply => rows.some(r => r.participant === 'PilotAgent' &&
        r.content.some(b => b.type === 'text' && b.text === reply))), 'stored-ordinary');
      check(isDeepStrictEqual(beforePrivate, rows), 'itinerary-history');
      check(variant === 'itinerary-plain' || specimen ? after === rows.at(-1)!.sequence && after > 0 : after === 0, 'itinerary-frontier');
      if (preview) {
        checkPreviewShape(3, 3);
        const snapshot = preview.snapshot();
        const view = renderPilotPreview(snapshot);
        const shown = new Map(snapshot.flatMap(round => [...(round.request ?? []), ...(round.response ?? [])])
          .map(row => [row.path, row.value]));
        for (const [path, value] of [
          ['A/request/messages/0/content/1/text', prompt[0]], ['A/response/content/0/text', replies[0]],
          ['B/request/messages/2/content/1/text', prompt[1]], ['B/response/content/0/text', replies[1]],
          ['Review/request/system/0/text', 'A fictional archive team.'],
          ['Review/request/messages/4/content/1/text', privateExcerpt],
          ['Review/response/content/0', 'Omitted (opaque reasoning/signature)'],
          ['Review/response/content/1/text', variable ? 'Omitted (not allowlisted)' : approvedDecision],
        ]) check(shown.get(path!) === value, 'preview-qualified-content');
        check(view.includes('NOT APPROVED FOR PROMOTION') && view.match(/Tool schema absent/g)?.length === 3 &&
          !['NOT-A-REAL-KEY-FIXTURE-SENTINEL', 'sse-synthetic-', sign, privateText, variableFixtureSummary]
            .some(marker => view.includes(marker)), 'preview-screening');
        const reviewTextPath = 'Review/response/content/1/text';
        check(view.includes(`<div id="${reviewTextPath}"><a href="#${reviewTextPath}"><code>${reviewTextPath}</code></a><pre>` +
          (variable ? 'Omitted (not allowlisted)' : approvedDecision.replaceAll('"', '&quot;')) + '</pre></div>') &&
          view.includes('<div id="Review/request/messages/4/content/1/text">') &&
          view.includes('<pre>' + privateExcerpt + '</pre>') &&
          view.includes('<pre>Omitted (opaque reasoning/signature)</pre>'), 'preview-html-path-controls');
        if (!variable) {
          // Test artifact only, after independent fixture checks. The preview
          // itself does not approve, promote, write or open anything.
          writeFileSync(process.env.FIXTURE + '/synthetic-preview.html', view, { flag: 'wx', mode: 0o600 });
        }
      }
      writeFileSync(process.env.FIXTURE + '/passed', '');
      return;
    }
    if (passive) {
      const cm = this.getAgent('PilotAgent')!.getContextManager();
      const strategy = cm.getStrategy() as any;
      const assessment = strategy.getLastNativeAssessment();
      // Only fixed reason and numeric estimates leave a declined fixture.
      const reason = assessment?.reason ?? 'not-assessed';
      if (!terminal) {
        const figures = [assessment?.prefixTokens, assessment?.ceilingTokens].filter(Number.isSafeInteger).join('/');
        fault ||= 'native-no-terminal:' + reason + (figures ? ':' + figures : '');
      }
      check(!fault && reviewStarted && terminal && accounted && complete === 0, 'normal-review-terminal');
      if (nativePlan) check(passivePrivateRounds === 2 && matchedPassiveRounds === 2, 'two-matched-private-rounds');
      const state = strategy.getState();
      const confirmed = variant === 'passive-plan-confirmed';
      const withheld = variant === 'passive-invalid-decision' || variant === 'passive-plan-ambiguous';
      check(withheld ? state.reviewedThroughSequence === 0 : state.reviewedThroughSequence > 0, 'normal-frontier');
      if (nativePlan) {
        check(state.anchor === 0 && state.activeGeneration.gen === 0 &&
          (confirmed ? state.pendingGeneration?.reviewedThroughSequence === state.reviewedThroughSequence
            && state.reviewedThroughSequence === cm.getAllMessages().at(-1)?.sequence
            : state.pendingGeneration === null), 'frontier-without-rollover');
      }
      check(cm.getAllMessages().every(row => !JSON.stringify(row.content).includes(privateText)), 'no-private-store-row');
      writeFileSync(process.env.FIXTURE + '/passed', '');
      return;
    }
    check(!fault && requests === 2, 'ordinary-rounds');
    const cm = this.getAgent('PilotAgent')!.getContextManager();
    const strategy = cm.getStrategy() as any;
    const rows = structuredClone(cm.getAllMessages());
    check(replies.every(reply => rows.some(r => r.participant === 'PilotAgent' && r.content.some(b => b.type === 'text' && b.text === reply))), 'stored-ordinary');
    check(strategy.getReviewedThroughSequence() === 0, 'fresh-frontier');
    const signedRow = rows.find(r => r.content.some(b => b.type === 'thinking' && b.signature === sign));
    check(!!signedRow === (variant === 'signed'), 'stored-signature');
    let traceLeak = false;
    const untrace = this.onTrace(trace => {
      const value = JSON.stringify(trace);
      if (value.includes(privateText) || value.includes(suffix) || trace.type === 'inference:started') traceLeak = true;
    });
    function callRows(): Record<string, unknown>[] {
      const log = readdirSync(process.env.DATA_DIR!).filter(n => n.startsWith('llm-calls.'));
      check(log.length === 1, 'call-log');
      return readFileSync(process.env.DATA_DIR + '/' + log[0], 'utf8').trim().split('\n').map(line => JSON.parse(line));
    }
    const ordinary = callRows();
    check(ordinary.length === 2 && ordinary.every(row => row.type === 'call' && row.kind === 'stream'
      && row.private === undefined && row.requestSummary !== undefined), 'ordinary-diagnostics');
    active = true;
    try {
      const snapshot = await this.maintenanceTick();
      check(snapshot.ran, 'maintenance-lifecycle');
    } finally {
      untrace();
    }
    check(!traceLeak, 'private-trace-isolation');
    const allCalls = callRows();
    const privateCall = allCalls[2];
    check(allCalls.length === 3 && isDeepStrictEqual(ordinary, allCalls.slice(0, 2)) &&
      privateCall?.private === true && privateCall.kind === 'stream' &&
      privateCall.type === (variant === 'incomplete' ? 'error' : 'call') &&
      isDeepStrictEqual(Object.keys(privateCall).sort(), ['durationMs', 'kind', 'private', 'timestamp', 'type']),
    'private-call-log-isolation');
    if (requests !== 3) fault ||= 'native-no-post:' + (strategy.getLastNativeAssessment()?.reason ?? 'not-assessed');
    check(!fault && requests === 3 && complete === 0, 'native-round');
    check(isDeepStrictEqual(rows, cm.getAllMessages()), 'private-history-isolation');
    check(terminal === (variant !== 'incomplete') && accounted, 'protocol-terminal-and-accounting');
    const after = strategy.getReviewedThroughSequence();
    // An independently provable unsigned prefix may advance, but not the signed row.
    check(variant === 'plain' ? after === rows.at(-1)!.sequence && after > 0
      : variant === 'signed' ? after < signedRow!.sequence : after === 0, 'frontier');
    writeFileSync(process.env.FIXTURE + '/passed', '');
  } catch (err) {
    writeFileSync(process.env.FIXTURE + '/failed', fault || (err instanceof Error ? err.name : 'error'));
    process.exitCode = 1;
  } finally {
    await stop.apply(this, args);
  }
};
