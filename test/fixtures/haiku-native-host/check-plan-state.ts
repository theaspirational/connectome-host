import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { JsStore } from '@animalabs/chronicle';
import { SessionManager } from '../../../src/session-manager.ts';

assert.equal(readFileSync('unexpected-memory-effect', 'utf8'), 'okfy_query\nokfy_show\nokfy_write\n');
const body = readFileSync('bundle/notes/archive.md');
assert.equal(body.toString(), 'Synthetic archive note with reading room.\n');
const git = Bun.spawnSync(['git', '-C', 'bundle', 'rev-parse', 'HEAD']);
assert.equal(git.exitCode, 0);

const sessions = new SessionManager(process.env.DATA_DIR!);
const store = JsStore.open({ path: sessions.getStorePath(sessions.load().activeSessionId) });
try {
  const id = store.listStates().find(s => s.id.endsWith('/bundle-memory:okfy-state'))!.id;
  const state = store.getStateJson(id);
  assert.equal(state.anchor, 0);
  assert.equal(state.activeGeneration.gen, 0);
  if (process.env.VARIANT === 'passive-plan-confirmed') {
    assert.ok(state.reviewedThroughSequence > 0);
    const pending = state.pendingGeneration;
    assert.equal(pending.reviewedThroughSequence, state.reviewedThroughSequence);
    assert.equal(pending.gitCommit, git.stdout.toString().trim());
    assert.deepEqual(pending.sharedNote, {
      id: 'notes/archive',
      sha256: createHash('sha256').update(body).digest('hex'),
    });
  } else {
    assert.equal(state.reviewedThroughSequence, 0);
    assert.equal(state.pendingGeneration, null);
  }
} finally {
  store.close();
}
