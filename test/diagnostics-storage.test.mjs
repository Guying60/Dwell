import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { logger } from '../src/logger.mjs';
import { TranscriptStore } from '../src/transcript-store.mjs';
import { SimulationLedger } from '../src/simulation-ledger.mjs';
import { QqRecovery } from '../src/qq-recovery.mjs';
import { quickLoginViaWebui } from '../src/llbot-docker.mjs';

function capture(t) {
  const entries=[];
  const cb=entry=>entries.push(entry.message);
  logger.on('entry',cb);
  t.after(()=>logger.off('entry',cb));
  return entries;
}

test('SQLite lifecycle and simulation ledger emit metadata without private paths, text, accounts or fingerprint', t=>{
  const logs=capture(t), root=fs.mkdtempSync(path.join(os.tmpdir(),'qunxi-diag-secret-directory-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const f=path.join(root,'legacy.json');
  fs.writeFileSync(f,JSON.stringify([{role:'owner',text:'private-chat-fixture'}]));
  const store=new TranscriptStore(f,{getScope:()=>({ownerQq:981234,groupId:876543}),mirrorLegacy:false});
  store.close();
  const ledgerFile=path.join(root,'receipts.json');
  const ledger=new SimulationLedger(ledgerFile);
  const record=ledger.reserve({clientMessageId:randomUUID(),createdAt:Date.now(),ownerQq:981234,groupId:876543,fingerprint:'confidential-fingerprint'});
  ledger.accept(record,null,[]);
  new SimulationLedger(ledgerFile);
  fs.writeFileSync(ledgerFile,'broken private ledger fixture');
  assert.equal(new SimulationLedger(ledgerFile).available,false);
  assert.match(logs.join('\n'),/SQLITE_MIGRATION .*"count":1/);
  assert.match(logs.join('\n'),/SQLITE_STARTUP .*"result":"ready"/);
  assert.match(logs.join('\n'),/LEDGER_RESERVE/);
  assert.match(logs.join('\n'),/LEDGER_ACCEPT/);
  assert.match(logs.join('\n'),/LEDGER_LOAD .*INVALID_OR_UNAVAILABLE/);
  assert.doesNotMatch(logs.join('\n'),/private-chat-fixture|confidential-fingerprint|981234|876543|qunxi-diag-secret-directory|broken private ledger/);
});

test('QQ recovery emits transition-only network diagnostics and excludes credentials and account IDs',async t=>{
  const logs=capture(t);
  let network='offline';
  const state={muse:{connected:true,selfId:987654321,qqOnline:true}};
  const recovery=new QqRecovery({config:{qq:{llbot_auto_recover:true,owner_qq:123456789},agents:{muse:{qq:987654321}}},onebot:{getStatus:()=>state},docker:{state:'running'},probe:async()=>network});
  await recovery.tick(); state.muse.qqOnline=false;
  await recovery.tick(); await recovery.tick(); await recovery.tick();
  network='online'; await recovery.tick(); await recovery.tick();
  assert.equal(logs.filter(l=>l.startsWith('QQ_NETWORK')).length,2);
  assert.equal(logs.filter(l=>l.startsWith('QQ_RECOVERY') && l.includes('armed')).length,1);
  const result=await quickLoginViaWebui({webPort:3081,password:'private-token-value',qq:'987654321',canLogin:()=>true,fetcher:async()=>{throw new Error('https://private-host.invalid/token=private-token-value');}});
  assert.equal(result,'failed');
  assert.match(logs.join('\n'),/QQ_QUICK_LOGIN .*WEBUI_REQUEST_FAILED/);
  assert.doesNotMatch(logs.join('\n'),/987654321|123456789|private-token-value|private-host/);
  recovery.stop();
});
