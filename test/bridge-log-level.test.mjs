import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeChildLogLevel, sanitizeBridgeChildLine } from '../src/bridge-manager.mjs';

const record = (event, fields, agent='muse') => sanitizeBridgeChildLine(event+' '+JSON.stringify(fields),agent);
const level = (event, fields, agent) => bridgeChildLogLevel(record(event,fields,agent));
test('structured child success / progress is not warning just because it came from stderr',()=>{
  assert.equal(level('TURN_DIAG',{stage:'worker_received'}),'debug');
  assert.equal(level('TURN_DIAG',{stage:'daemon_done'}),'info');
  assert.equal(level('TURN_DIAG',{stage:'delivery_confirmed'}),'info');
  assert.equal(level('TURN_DIAG',{stage:'image_fetch',code:'OK'}),'debug');
  assert.equal(level('TURN_DIAG',{stage:'image_source_wake_blocked',code:'WAKE_FOREGROUND'}),'debug');
  assert.equal(level('TURN_DIAG',{stage:'reply_deadline',anchored:true},'gemini'),'info');
  assert.equal(level('DELIVERY_RECEIPT',{state:'anchored'}),'info');
  assert.equal(level('IMAGE_CAPTURE',{candidates:2,captured:2,stored:2}),'info');
  assert.equal(level('RPC_DIAG',{stage:'ack',action:'RELOAD_EXTENSION',ok:true,accepted:true}),'info');
  assert.equal(level('RPC_DIAG',{stage:'ack',action:'RELOAD_EXTENSION',ok:true,accepted:false,reasonCode:'RELOAD_DRAFT'}),'info');
  assert.equal(level('WS_UPGRADE',{result:'accepted',statusCode:101}),'debug');
  assert.equal(level('WS_CONNECTION',{stage:'closing',statusCode:1001,reasonCode:'CLOSED'}),'debug');
});

test('failed turns, transport/auth, storage and ambiguous delivery remain warnings/errors',()=>{
  for(const stage of ['daemon_error','daemon_timeout','worker_error','tick_stalled','submit_unconfirmed','reply_timeout','reply_deadline','content_error','socket_lost'])
    assert.equal(level('TURN_DIAG',{stage}),'warn',stage);
  assert.equal(level('TURN_DIAG',{stage:'tab_selected',frozen:true}),'warn');
  assert.equal(level('TURN_DIAG',{stage:'image_fetch',code:'FETCH_HTTP_403'}),'warn');
  assert.equal(level('TURN_DIAG',{stage:'late_media_registration',lateMediaRegistered:false}),'warn');
  assert.equal(level('DELIVERY_RECEIPT',{state:'unknown'}),'warn');
  assert.equal(level('DELIVERY_RECEIPT',{state:'not_sent'}),'warn');
  assert.equal(level('RPC_DIAG',{stage:'ack',action:'RELOAD_EXTENSION',ok:false}),'warn');
  assert.equal(level('RPC_DIAG',{stage:'timeout',action:'RELOAD_EXTENSION'}),'warn');
  assert.equal(level('IMAGE_CAPTURE',{stage:'store_rejected',code:'ATTACHMENT_STORE_ERROR'}),'warn');
  assert.equal(level('IMAGE_CAPTURE',{candidates:2,captured:2,stored:1}),'warn');
  assert.equal(level('WS_AUTH',{result:'rejected',reasonCode:'INVALID_TOKEN'}),'warn');
  assert.equal(level('WS_CONNECTION',{stage:'closing',statusCode:1002,reasonCode:'PROTOCOL_ERROR'}),'warn');
  assert.equal(level('BRIDGE_STATE',{stage:'status_changed',authState:'BLOCKED'}),'warn');
  assert.equal(bridgeChildLogLevel(sanitizeBridgeChildLine('[muse-agent-bridge] fatal: EADDRINUSE','muse')),'error');
  assert.equal(sanitizeBridgeChildLine('unstructured secret output','muse'),null);
});

test('socket closure is normal only when known idle shutdown/replacement or expected reload',()=>{
  const idle={stage:'socket_closed',reason:'socket_closed',activeTurn:false,pendingRpc:0,queuedTurns:0};
  assert.equal(level('BRIDGE_STATE',idle),'warn');
  assert.equal(level('BRIDGE_STATE',{...idle,expectedReload:true}),'info');
  assert.equal(level('BRIDGE_STATE',{...idle,expectedReload:true,activeTurn:true}),'warn');
  assert.equal(level('BRIDGE_STATE',{...idle,expectedReload:true,reason:'heartbeat_timeout'}),'warn');
  assert.equal(level('BRIDGE_STATE',{...idle,reason:'daemon_shutdown'}),'info');
  assert.equal(level('BRIDGE_STATE',{...idle,reason:'replaced_by_new_connection'}),'info');
});

test('native focus lifecycle and bounded reload check metadata are projected, private strings discarded',()=>{
  assert.equal(level('TURN_DIAG',{stage:'native_focus_attached',code:'FOCUS_SESSION_REUSED'}),'info');
  assert.equal(level('TURN_DIAG',{stage:'native_focus_skipped',code:'FOCUS_FOREGROUND'}),'info');
  assert.equal(level('TURN_DIAG',{stage:'native_focus_released',code:'FOCUS_FINISHED'}),'info');
  assert.equal(level('TURN_DIAG',{stage:'native_focus_error',code:'FOCUS_DETACH_FAILED'}),'warn');
  const line=record('RPC_DIAG',{stage:'ack',action:'RELOAD_EXTENSION',checkStage:'confirm',draftText:true,draftFiles:2,draftPreviews:1,editorCount:4,ready:true,tabLoading:false,url:'private',draft:'private',draftFilesName:'private'});
  const fields=JSON.parse(line.slice(line.indexOf(' ')+1));
  for(const key of ['checkStage','draftText','draftFiles','draftPreviews','editorCount','tabLoading'])assert.ok(key in fields,key);
  assert.equal(fields.checkStage,'confirm');assert.equal(fields.draftFiles,2);assert.ok(!line.includes('private'));
  const invalid=record('RPC_DIAG',{stage:'ack',action:'RELOAD_EXTENSION',checkStage:'private',draftFiles:1001});
  assert.ok(!invalid.includes('private'));assert.ok(!invalid.includes('draftFiles'));
});


test('reload recovery events distinguish expected missing receiver, ready, and real blockers without leaking URL',()=>{
  for(const reasonCode of ['RELOAD_RECEIVER_MISSING','RELOAD_RECOVERY_INJECTED','RELOAD_RECOVERY_READY']){
    const line=record('BRIDGE_STATE',{stage:'reload_recovery',reasonCode,url:'https://private.invalid'},'gemini');
    assert.ok(line.includes(reasonCode));assert.ok(!line.includes('private'));assert.equal(bridgeChildLogLevel(line),'info');
  }
  assert.equal(level('BRIDGE_STATE',{stage:'reload_recovery',reasonCode:'RELOAD_RECOVERY_FAILED'},'gemini'),'warn');
});
