import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { attach } from '../src/attach.js';
import { terminalHistory } from '../src/terminal-history.js';

test('a renderer follows the running Host and detach sends no shutdown or replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-attach-'));
  const commands: string[] = [];
  const server = createServer(socket => {
    const emit = (value: object) => socket.write(JSON.stringify(value) + '\n');
    emit({type:'lifecycle',phase:'ready',pid:42,dataDir:dir});
    emit({type:'inference:tokens',content:'past',replay:true});
    createInterface({input:socket}).on('line',line => {
      const command = JSON.parse(line);
      commands.push(command.type);
      if (command.type === 'tui-attach') emit({type:'tui-ready',version:1,pid:42,agent:'Resident',history:[]});
      if (command.type === 'text' && command.terminal) emit({type:'inference:tokens',content:'response'});
    });
  });
  await new Promise<void>(resolve => server.listen(join(dir,'ipc.sock'),resolve));
  try {
    const seen: unknown[] = [];
    await attach(dir,42,async context => {
      if (!('ready' in context)) throw Error('unexpected local agent');
      expect(context.ready.pid).toBe(42);
      await new Promise<void>(done => {
        context.listen(event => {
          seen.push(event.content);
          context.detach();
          done();
        },done);
        context.send({type:'text',terminal:true,content:'hello'});
      });
    });
    expect(seen).toEqual(['response']);
    await expect(attach(dir,43)).rejects.toThrow('selected Host');
    expect(commands).toEqual(['tui-attach','text']);
  } finally { server.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('native history restores resident text and skips internal data', () => {
  const text = {type:'text',text:'hello'};
  expect(terminalHistory('Resident', [
    {participant:'user',metadata:{system:true,kind:'clock'},content:[text]},
    {participant:'Resident',content:[text,{type:'thinking',text:'private'},{type:'tool_use',text:'internal'}]},
    {participant:'tool',content:[text]},
  ])).toEqual([{role:'assistant',text:'hello'}]);
});
