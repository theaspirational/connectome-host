#!/usr/bin/env node
// Operator client for the headless host's `provider-wait-request`
// (docs/fleet-protocol.md, "Provider-wait release"). Runs under bun or node.
//
//   bun scripts/provider-wait-ipc.mjs <DATA_DIR>/ipc.sock list
//   bun scripts/provider-wait-ipc.mjs <DATA_DIR>/ipc.sock release <agent> <model> <until>
//
// <until> is the wait's `until` exactly as `list` printed it, or the word
// `null` for a wait listed with "until": null.
//
// Prints the host's answer as one JSON line. Exit 0: `listed` or `released`.
// Exit 1: any other answer (nothing was released, or `uncertain`). Exit 2: no
// answer came. Exit 64: usage.
//
// Connecting takes the socket from whichever client held it (a fleet parent
// connects again at once and takes it back), so this makes one connection,
// asks once and leaves.
import { connect } from 'node:net';

const ANSWER_MS = 15_000;
const [socketPath, action, ...rest] = process.argv.slice(2);
const usage = () => {
  process.stderr.write('usage: provider-wait-ipc.mjs <ipc.sock> list\n' +
    '       provider-wait-ipc.mjs <ipc.sock> release <agent> <model> <until|null>\n');
  process.exit(64);
};
if (!socketPath || (action !== 'list' && action !== 'release')) usage();
if (action === 'list' ? rest.length !== 0 : rest.length !== 3) usage();

const corrId = `provider-wait-${process.pid}-${Date.now()}`;
const request = action === 'list'
  ? { type: 'provider-wait-request', action, corrId }
  : { type: 'provider-wait-request', action, agent: rest[0], model: rest[1], until: rest[2] === 'null' ? null : rest[2], corrId };

let asked = false;
let done = false;
const finish = (code, words) => {
  if (done) return;
  done = true;
  clearTimeout(timer);
  if (words) process.stderr.write(`provider-wait-ipc: ${words}\n`);
  socket.destroy();
  process.exitCode = code;
};
const unanswered = (how) => (asked && action === 'release'
  ? `${how} after the release was sent and before its answer. Whether it was applied is not known: run list again and read the host's log.`
  : `${how} before the host answered. Nothing was sent that changes anything.`);

const socket = connect({ path: socketPath });
socket.setEncoding('utf8');
const timer = setTimeout(() => finish(2, unanswered(`no answer within ${ANSWER_MS / 1000} s`)), ANSWER_MS);
let buffer = '';
socket.on('data', (chunk) => {
  buffer += chunk;
  let at;
  while (!done && (at = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!asked && event.type === 'lifecycle' && event.phase === 'ready') {
      asked = true;
      socket.write(`${JSON.stringify({ type: 'subscribe', events: [] })}\n${JSON.stringify(request)}\n`);
    } else if (event.type === 'provider-wait-response' && event.corrId === corrId) {
      process.stdout.write(`${JSON.stringify(event)}\n`);
      finish(event.outcome === 'listed' || event.outcome === 'released' ? 0 : 1);
    }
  }
});
socket.on('error', (error) => finish(2, unanswered(`the connection failed (${error.message})`)));
socket.on('close', () => finish(2, unanswered('the host closed the connection (another client may have taken the socket)')));
