import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';

test('the attached terminal loads OpenTUI without the resident framework or store', () => {
  // Probe in a new process so another test cannot have loaded these already.
  const child = spawnSync(process.execPath, ['--no-install', '-e', `
    await import('./src/attach.ts');
    const loaded = Object.keys(require.cache);
    const has = (name) => loaded.includes(require.resolve(name));
    console.log(JSON.stringify({
      renderer: has('@opentui/core'),
      framework: has('@animalabs/agent-framework'),
      store: has('@animalabs/chronicle'),
    }));
  `], { cwd: import.meta.dir + '/..', encoding: 'utf8', timeout: 20000 });
  if (child.status !== 0) throw new Error(child.stderr || String(child.error ?? child.signal));
  expect(JSON.parse(child.stdout)).toEqual({ renderer: true, framework: false, store: false });
}, 25000);

for (const order of ['user', 'injection']) {
  test(`local history formatters load on demand with ${order} first`, () => {
    const child = spawnSync(process.execPath, ['--no-install', '--config=/dev/null', '--no-env-file', '-e', String.raw`
      import assert from 'node:assert/strict';
      import { existsSync } from 'node:fs';
      const order=process.env.ORDER;
      assert.ok(['user','injection'].includes(order));
      assert.equal(require('./package.json').type,'module');
      assert.ok(existsSync('./src/tui-local.ts'));
      assert.equal(existsSync('./src/tui-local.js'), false);
      const tui=await import('./src/tui.ts');
      function state() {
        const has=name=>Object.hasOwn(require.cache,require.resolve(name));
        return {renderer:has('@opentui/core'),local:has('./src/tui-local.ts'),framework:has('@animalabs/agent-framework')};
      }
      const before=state();
      assert.deepEqual(before,{renderer:true,local:false,framework:false});
      function user(){
       const input={participant:'user',metadata:{inboundSource:{kind:'surface',surface:'tui',acceptedAt:1}}};
       assert.deepEqual(tui.historyUserLine(input,'hello'),{text:'You: hello',speaker:'you'});
       assert.deepEqual(tui.historyUserLine({participant:'user'},'hello'),{text:'user: hello',speaker:'other'});
       assert.deepEqual(tui.historyUserLine({participant:'user',metadata:{hostNote:'host-test'}},'hello'),{text:'host · test: hello',speaker:'host'});
      }
      function injection(){
       const msg={metadata:{contextInjection:{agent:'demo',namespace:'retrieval',contentHash:'h1',part:0,parts:1}},content:[{type:'text',text:' Hello\n '},{type:'text',text:' there'}]};
       assert.equal(tui.historyInjectionLine(msg),'[retrieval, injected for demo] Hello there');
       assert.equal(tui.historyInjectionLine({...msg,content:[]}),'[retrieval, injected for demo]');
       assert.equal(tui.historyInjectionLine({...msg,shardIndex:1}),null);
       assert.equal(tui.historyInjectionLine({...msg,metadata:{}}),undefined);
      }
      const first=order==='user'?user:injection;
      const second=first===user?injection:user;
      first();
      const after=state();
      assert.deepEqual(after,{renderer:true,local:true,framework:true});
      const localId=require.resolve('./src/tui-local.js');
      assert.equal(localId, require.resolve('./src/tui-local.ts'));
      const ref=require.cache[localId];
      assert.ok(ref);
      second(); first();
      assert.equal(require.cache[localId],ref);
      assert.deepEqual(state(),after);
      console.log(JSON.stringify({bun:Bun.version,order,before,after,tsResolution:true,sameModule:true,formatting:'pass'}));
    `], { cwd: import.meta.dir + '/..', env: { ...process.env, ORDER: order }, encoding: 'utf8', timeout: 20000 });
    if (child.status !== 0) throw new Error(child.stderr || String(child.error ?? child.signal));
    expect(JSON.parse(child.stdout)).toMatchObject({ order, sameModule: true, formatting: 'pass' });
  }, 25000);
}
