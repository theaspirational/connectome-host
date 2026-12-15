import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Only synthetic accounts in a new private home. No Codex installation or network. */
export function codexLoginFixture() {
  const codexHome = mkdtempSync(join(tmpdir(), 'codex-login-'));
  const codexBinary = join(codexHome, 'codex.ts');
  const log = join(codexHome, 'methods');
  writeFileSync(log, '');
  writeFileSync(codexBinary, `#!${process.execPath}
import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const home = process.env.CODEX_HOME;
const file = join(home, 'auth.json');
const send = (msg) => console.log(JSON.stringify(msg));
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line);
  appendFileSync(join(home, 'methods'), method + (params?.refreshToken ? '/refresh' : '') + '\\n');
  if (method === 'account/read') {
    send({ id, result: { account: existsSync(file) ? { type: 'chatgpt' } : null } });
  } else if (method === 'account/login/start') {
    send({ id, result: { verificationUrl: 'https://test.invalid', userCode: 'TEST', loginId: 'fixture' } });
  } else if (method === 'account/login/cancel') {
    send({ id, result: {} });
  } else if (method === 'account/logout') {
    if (existsSync(file)) unlinkSync(file);
    send({ id, result: {} });
  } else if (method === 'account/rateLimits/read') {
    // Let the test drive a notification after the listener has been set up.
    if (existsSync(join(home, 'complete'))) {
      unlinkSync(join(home, 'complete'));
      send({ method: 'account/login/completed', params: { loginId: 'fixture', success: true } });
    } else send({ method: 'account/updated', params: { authMode: null } });
    send({ id, result: {} });
  } else if (id !== undefined) send({ id, result: {} });
}
`, { mode: 0o700 });
  return {
    config: { codexBinary, codexHome },
    completeLogin() { writeFileSync(join(codexHome, 'complete'), ''); },
    signedIn(id = 'one') {
      writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({
        tokens: { access_token: 'fixture-' + id, account_id: 'account-' + id },
      }), { mode: 0o600 });
    },
    methods: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    remove: () => rmSync(codexHome, { recursive: true, force: true }),
  };
}
