import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { controlBlocker, controlPrompt, runConfirmedControl } from '../src/web/control-actions.js';

const state = () => ({ qq: { owner_qq: 456, group_id: 123 }, agents: { muse:{ unread_count: 2 }, gemini:{ unread_count: 3 } }, approvals: [], runtime: { control_blockers: { clear: null, reset: null, shutdown: null } } });

test('cancel each dangerous action before requesting a challenge; no API call or deletion', async () => {
  for (const action of ['clear','reset','shutdown']) {
    let confirms=0, requests=0;
    const result=await runConfirmedControl(action, state(), { confirm(text){confirms++; assert.ok(text.includes('确定')); return false;}, async post(){requests++;throw Error('no call expected');} });
    assert.deepEqual(result,{cancelled:true}); assert.equal(confirms,1); assert.equal(requests,0);
  }
});

test('second confirmation requests a single action-scoped challenge then uses matching API only', async () => {
  const expected={clear:['/api/setup/action',{action:'clear_chat'}], reset:['/api/action',{action:'reset'}], shutdown:['/api/shutdown',{}]};
  for(const action of Object.keys(expected)) {
    const calls=[];
    const result=await runConfirmedControl(action,state(),{ confirm:()=>true, async post(url,body,headers){calls.push({url,body,headers}); if(calls.length===1)return {ok:true,challenge:'fixture-one-time'}; return {ok:true};} });
    assert.equal(result.ok,true);
    assert.deepEqual(calls,[{url:'/api/control/confirm',body:{action,scope:{ownerQq:456,groupId:123}},headers:{'X-Qunxi-Action':'control-confirm'}},{url:expected[action][0],body:{...expected[action][1],challenge:'fixture-one-time'},headers:{'X-Qunxi-Action':`control-${action}`}}]);
  }
});

test('busy or approval blockers prevent API calls and missing challenge cannot run an action', async () => {
  const s=state(); s.runtime.control_blockers={clear:'正在生成',reset:'正在处理',shutdown:'等待授权'};
  for(const action of Object.keys(s.runtime.control_blockers)) {
    assert.equal(controlBlocker(action,s),s.runtime.control_blockers[action]);
    await assert.rejects(runConfirmedControl(action,s,{confirm(){throw Error('unexpected confirm');},post(){throw Error('unexpected API');}}),new RegExp(s.runtime.control_blockers[action]));
  }
  let calls=0;
  await assert.rejects(runConfirmedControl('reset',state(),{confirm:()=>true,async post(){calls++;return {ok:true};}}),/未取得有效确认/);
  assert.equal(calls,1);
});

test('prompts distinguish actual effects, including queued context versus history and backup', () => {
  assert.match(controlPrompt('clear',state()),/旧备份、图片文件和未读队列不会一并删除/);
  assert.match(controlPrompt('reset',state()),/合计 5 项未读上下文/);
  assert.match(controlPrompt('reset',state()),/现有聊天历史及图片不删除/);
  assert.match(controlPrompt('shutdown',state()),/不会关闭浏览器、退出 QQ 小号或删除历史/);
  assert.match(controlPrompt('shutdown',state()),/正在处理消息或授权时将拒绝/);
  const unresolved=state(); unresolved.transcript=[{deliveries:{muse:{state:'unknown',reply:'failed'}}}];
  assert.match(controlPrompt('clear',unresolved),/结果未确认的提交/);
  unresolved.transcript[0].deliveries.muse.reply='completed';
  assert.doesNotMatch(controlPrompt('clear',unresolved),/结果未确认的提交/);
});

test('dashboard uses full history export API and shared confirm path for all dangerous buttons', async () => {
  const src=await fs.readFile(new URL('../src/web/app.js',import.meta.url),'utf8');
  assert.match(src,/fetch\(`\/api\/history\/export\?\$\{query\}`/);
  assert.match(src,/'X-Qunxi-Action':'history-export'/);
  assert.match(src,/const blob = await response\.blob\(\)/);
  assert.match(src,/图片为本地链接/);
  assert.doesNotMatch(src,/const rows = S\.transcript\.filter\(\(m\) => m\.role !== 'system'\)/);
  for (const [id,action] of [['clearChatBtn','clear'],['resetBtn','reset'],['shutdownBtn','shutdown']]) assert.match(src,new RegExp(`\\$\\('#${id}'\\)\\.onclick = \\(\\) => confirmedControl\\('${action}'\\)`));
  const tray=await fs.readFile(new URL('../src/tray.ps1',import.meta.url),'utf8');
  assert.doesNotMatch(tray,/MessageBoxButtons\]::YesNo|确认关闭中枢/);
  assert.match(tray,/\/api\/control\/confirm/);
  assert.match(tray,/'X-Qunxi-Action' = 'control-shutdown'/);
  assert.match(tray,/if \(-not \$grant.ok -or -not \$grant.challenge\) \{ throw/);
  assert.match(tray,/if \(-not \$result.ok\) \{ throw/);
  assert.match(tray,/MessageBox\]::Show\(\$message, '未关闭中枢'[\s\S]*?return\s*\}/);
});
