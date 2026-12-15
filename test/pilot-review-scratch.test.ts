import { expect, test } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  statfsSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let canTestTmpfs = false;
try { canTestTmpfs = process.platform === 'linux' && statfsSync('/dev/shm').type === 0x01021994; } catch { }

const launch = (path: string, script: string, html = join(process.cwd(), 'screened.html')) =>
  Bun.spawnSync([process.execPath, '-e', `
    import { attachPilotReviewScratch } from './src/pilot-review-scratch.ts';
    const path = ${JSON.stringify(path)};
    const stage = attachPilotReviewScratch(path, ${JSON.stringify(html)});
    ${script}
  `], { env: {}, stderr: 'pipe', stdout: 'pipe' });

function scratch(run: (dir: string, path: string) => void) {
  const dir = mkdtempSync('/dev/shm/review-scratch-test-');
  try { run(dir, join(dir, 'review.json')); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test.skipIf(!canTestTmpfs)('clean-exit tmpfs projection preserves only original own visible strings in order', () => scratch((_, path) => {
  const result = launch(path, `
    import { existsSync } from 'node:fs';
    if (!stage) process.exit(2);
    process.umask(0o777);
    const protectedText = 'synthetic protected canary';
    const block = {type: 'text', text: 'Novel fictional café 🌒\\nLedger closed.',
      rawItem: {type: 'text', text: protectedText}, signature: protectedText};
    stage([
      {type: 'thinking', text: protectedText, thinking: protectedText, signature: protectedText},
      {type: 'redacted_thinking', data: protectedText},
      {type: 'tool_use', text: protectedText, input: {text: protectedText}},
      {type: 'tool_result', content: [{type: 'text', text: protectedText}]},
      {type: 'document', text: protectedText, source: {data: protectedText}},
      {type: 'unknown', nested: {type: 'text', text: protectedText}},
      {type: 'text', get text() { throw new Error(protectedText); }},
      Object.create({type: 'text', text: protectedText}),
      block, {type: 'text', text: 'Second block — verbatim.'},
    ]);
    block.text = protectedText;
    if (existsSync(path)) process.exit(3);
  `);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.length + result.stderr.length).toBe(0);
  expect(statSync(path).mode & 0o7777).toBe(0o600);
  expect(statSync(path).nlink).toBe(1);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([
    'Novel fictional café 🌒\nLedger closed.', 'Second block — verbatim.',
  ]);
}));

test.skipIf(!canTestTmpfs)('no observation, no visible text, nonzero exit, or oversized first round leaves no file', () => scratch((_, path) => {
  for (const [script, code] of [
    ['', 0],
    [`stage([{type:'thinking', text:'private'}, {type:'text', text:''}]);`, 0],
    [`stage([{type:'text', text:'fiction'}]); process.exit(17);`, 17],
    [`stage([{type:'text', text:'do not keep a partial round'}, {type:'text', text:'🌒'.repeat(5000)}]);`, 0],
    [`stage(Array(65).fill({type:'text', text:'too many blocks'}));`, 0],
  ] as const) {
    const result = launch(path, 'if (!stage) process.exit(2); ' + script);
    expect(result.exitCode).toBe(code);
    expect(existsSync(path)).toBe(false);
  }
}));

test.skipIf(!canTestTmpfs)('aggregate byte cap includes JSON overhead and never saves a partial round', () => scratch((_, path) => {
  const result = launch(path, `
    stage([{type:'text', text:'x'.repeat(16379)}]);
    stage([{type:'text', text:'too late'}]);
  `);
  expect(result.exitCode).toBe(0);
  expect(statSync(path).size).toBe(16 * 1024);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(['x'.repeat(16379)]);
}));

test.skipIf(!canTestTmpfs)('reject noncanonical paths, insecure directories, linked paths and HTML aliases', () => scratch((dir, path) => {
  const parentLink = join(dir, 'alias');
  symlinkSync(dir, parentLink);
  const protectedFile = join(dir, 'existing');
  writeFileSync(protectedFile, 'original');
  const hard = join(dir, 'hard');
  linkSync(protectedFile, hard);
  symlinkSync('missing', path);
  const publicDir = join(dir, 'public');
  mkdirSync(publicDir, { mode: 0o755 });
  for (const [invalid, html] of [
    ['relative.json'], [dir + '//double.json'], [dir + '/./dot.json'],
    [join(parentLink, 'nested.json')], [join(publicDir, 'nested.json')], [path], [hard],
    [join(dir, 'same.json'), join(parentLink, 'same.json')],
  ]) {
    expect(launch(invalid!, 'if (stage) process.exit(3);', html).exitCode).toBe(0);
  }
  expect(readFileSync(protectedFile, 'utf8')).toBe('original');
  expect(existsSync(join(dir, 'missing'))).toBe(false);
}));

test.skipIf(!canTestTmpfs)('revalidates the scratch directory and never overwrites an exit-time destination', () => scratch((dir, path) => {
  for (const change of [
    `writeFileSync(path, 'original');`,
    `renameSync(dirname(path), dirname(path) + '-moved'); mkdirSync(dirname(path), { mode: 0o700 });`,
    `chmodSync(dirname(path), 0o755);`,
  ]) {
    // Each run gets a new 0700 directory; only the final component is varied.
    const sub = mkdtempSync(join(dir, 'exit-'));
    const dest = join(sub, 'new.json');
    const result = launch(dest, `
      import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
      import { dirname } from 'node:path';
      if (!stage) process.exit(2);
      stage([{type:'text', text:'fiction'}]);
      ${change}
    `);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toContain('could not be saved');
    if (change.includes('writeFileSync')) expect(readFileSync(dest, 'utf8')).toBe('original');
    else expect(existsSync(dest)).toBe(false);
    expect(existsSync(join(sub + '-moved', 'new.json'))).toBe(false);
  }
  expect(existsSync(path)).toBe(false);
}));

test.skipIf(process.platform !== 'linux' || statfsSync(process.cwd()).type === 0x01021994)('reject a non-tmpfs filesystem even in an owned private directory', () => {
  const dir = mkdtempSync(join(process.cwd(), 'tmp-scratch-filesystem-test-'));
  try {
    const path = join(dir, 'new.json');
    expect(launch(path, 'if (stage) process.exit(3);').exitCode).toBe(0);
    expect(existsSync(path)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(!canTestTmpfs)('offline adapter to scratch: only a matched native Review writes novel visible text', () => scratch((_, path) => {
  // The adapter runs against a synthetic in-process fetch, never a listener or remote service.
  const parts = ['A tin fox stamped ', 'the blue catalogue.\nDone.'];
  for (const lane of ['ordinary', 'other-private', 'incomplete', 'mismatch', 'matched']) {
    const result = launch(path, `
      import { AnthropicAdapter } from '@animalabs/membrane';
      import { LoggingAnthropicAdapter } from './src/logging-adapter.ts';
      import { runPrivateProviderAttempt } from './src/private-provider-attempt.ts';
      const lane = ${JSON.stringify(lane)};
      if (!stage) process.exit(2);
      const model = 'claude-haiku-4-5';
      const events = [
        {type:'message_start', message:{id:'fixture-id-canary', type:'message', role:'assistant', model,
          content:[], stop_reason:null, stop_sequence:null, usage:{input_tokens:10, output_tokens:1}}},
        {type:'content_block_start', index:0, content_block:{type:'thinking', thinking:''}},
        {type:'content_block_delta', index:0, delta:{type:'thinking_delta', thinking:'plaintext reasoning canary'}},
        {type:'content_block_delta', index:0, delta:{type:'signature_delta', signature:'signature canary'}},
        {type:'content_block_stop', index:0},
        {type:'content_block_start', index:1, content_block:{type:'text', text:''}},
        ...${JSON.stringify(parts)}.map(text => ({type:'content_block_delta', index:1, delta:{type:'text_delta', text}})),
        {type:'content_block_stop', index:1},
        {type:'message_delta', delta:{stop_reason:'end_turn', stop_sequence:null}, usage:{output_tokens:10}},
        ...(lane === 'incomplete' ? [] : [{type:'message_stop'}]),
      ];
      let sends = 0;
      globalThis.fetch = async () => {
        sends++;
        return new Response(events.map(e => 'event: ' + e.type + '\\ndata: ' + JSON.stringify(e) + '\\n\\n').join(''),
          {headers:{'content-type':'text/event-stream', 'x-synthetic-canary':'header canary'}});
      };
      // Still read the real stream, but force the adapter return to disagree
      // with the matched wire completion in this one synthetic case.
      if (lane === 'mismatch') {
        const stream = AnthropicAdapter.prototype.stream;
        AnthropicAdapter.prototype.stream = async function (...args) {
          return {...await stream.apply(this, args), providerStopReason:'max_tokens'};
        };
      }
      const adapter = new LoggingAnthropicAdapter({apiKey:'fixture-key-canary',
        baseURL:'https://offline.invalid', cacheKeepalive:{enabled:false}},
        '/dev/null', undefined, undefined, undefined, undefined, stage);
      const send = () => adapter.stream({model, maxTokens:64, messages:[{role:'user', content:'request canary'}]},
        {onChunk(){}}, {requestContext:{formatterName:'native', toolMode:'native', toolsDeclared:false}});
      let response;
      try {
        response = lane === 'ordinary' ? await send() :
          await runPrivateProviderAttempt(lane === 'other-private' ? 'not a Review' : 'native-review round 1', send);
      } catch (err) {
        const reason = lane === 'incomplete' ? 'missing-message-stop' : 'does not match';
        if (!['incomplete', 'mismatch'].includes(lane) || !err.message.includes(reason)) throw err;
      }
      if (sends !== 1 || (!!response === ['incomplete', 'mismatch'].includes(lane))) process.exit(3);
    `);
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    if (lane !== 'matched') expect(existsSync(path)).toBe(false);
  }
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([parts.join('')]);
}));
