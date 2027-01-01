import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTurnDiagnostic } from '../src/muse-agent-bridge/daemon.mjs';
import { sanitizeBridgeChildLine } from '../src/bridge-manager.mjs';

const taskId='turn_fixture_12345678';
const counters={candidates:2,pendingImages:1,captured:1,fetch:0,limit:0,sourceFailures:0,observedImages:4,observedPlaceholders:1,missingSource:1,decodePending:2,localSourceReady:3,generatedCards:2,cardPlaceholders:1,cardMissingSource:1,cardInViewport:0,cardZeroLayout:1,cardImageNodes:2,imageExpected:1,lateMediaWait:0,attachmentCount:1};
const privateFixture={text:'private prompt',url:'https://private.invalid/image',base64:'private bytes',cookie:'private cookie',rawError:'private error'};

test('Muse media diagnostics safely reach Hub logger without image or chat data', ()=>{
  for (const stage of ['image_wait','image_settle_wait','image_fetch','image_source_state','image_source_wake','media_captured']) {
    const code='OK';
    const report=formatTurnDiagnostic({taskId,stage,code,...counters,...privateFixture});
    assert.deepEqual(JSON.parse(report.slice('TURN_DIAG '.length)),{taskId,stage,code,...counters});
    assert.deepEqual(JSON.parse(sanitizeBridgeChildLine(report,'muse').slice('TURN_DIAG '.length)),{agent:'muse',taskId,stage,reasonCode:code,...counters});
  }
});

test('Muse media counters are bounded and unknown values are not logged', ()=>{
  assert.deepEqual(JSON.parse(formatTurnDiagnostic({taskId,stage:'media_captured',candidates:10001,captured:-1,missingSource:10001,decodePending:-1,localSourceReady:'private',fetch:'private',imageExpected:2,lateMediaWait:false,code:'private',...privateFixture}).slice('TURN_DIAG '.length)),{taskId,stage:'media_captured'});
  assert.deepEqual(JSON.parse(formatTurnDiagnostic({taskId,stage:'content_done',candidates:1,imageExpected:1}).slice('TURN_DIAG '.length)),{taskId,stage:'content_done'});
});

test('Muse image-fetch failures preserve only bounded HTTP status, byte count and classification', ()=>{
  const codes=['FETCH_HTTP_401','FETCH_HTTP_403','FETCH_HTTP_404','FETCH_HTTP_429','FETCH_HTTP_5XX','FETCH_HTTP_OTHER','FETCH_NETWORK','FETCH_TIMEOUT','FETCH_REDIRECT','FETCH_FORMAT','FETCH_EMPTY','LIMIT','SOURCE','OK'];
  for(const code of codes){
    const report=formatTurnDiagnostic({taskId,stage:'image_fetch',code,statusCode:403,bytes:128,...privateFixture});
    assert.deepEqual(JSON.parse(report.slice('TURN_DIAG '.length)),{taskId,stage:'image_fetch',code,statusCode:403,bytes:128});
    assert.deepEqual(JSON.parse(sanitizeBridgeChildLine(report,'muse').slice('TURN_DIAG '.length)),{agent:'muse',taskId,stage:'image_fetch',reasonCode:code,statusCode:403,bytes:128});
  }
  assert.deepEqual(JSON.parse(formatTurnDiagnostic({taskId,stage:'image_fetch',statusCode:700,bytes:11*1024*1024,...privateFixture}).slice('TURN_DIAG '.length)),{taskId,stage:'image_fetch'});
});

test('Muse card-source wake metadata is bounded and private content is dropped', ()=>{
  const report=formatTurnDiagnostic({taskId,stage:'image_source_wake',attempt:2,generatedCards:1,cardImageNodes:0,...privateFixture});
  assert.deepEqual(JSON.parse(sanitizeBridgeChildLine(report,'muse').slice('TURN_DIAG '.length)),{agent:'muse',taskId,stage:'image_source_wake',attempt:2,generatedCards:1,cardImageNodes:0});
  assert.deepEqual(JSON.parse(formatTurnDiagnostic({taskId,stage:'image_source_wake',attempt:3,generatedCards:10001,cardPlaceholders:-1,cardMissingSource:'private',cardInViewport:NaN,cardZeroLayout:Infinity,cardImageNodes:1.5,...privateFixture}).slice('TURN_DIAG '.length)),{taskId,stage:'image_source_wake'});
});

 test('Muse wake gate and page outcome preserve booleans and bounded counts, never tickets or DOM', ()=>{
   const flags={wakeUserFound:true,wakeUserFresh:true,wakeUserUnique:false,wakeUserReused:false,wakeCardFresh:true,wakeTaskCurrent:true,nextUser:false,approvalPending:false,sourceWaitActive:true,pageVisible:false,wakeDispatched:true,wakeAck:true,wakeHandled:true,wakeApplied:false,mainHidden:true,mainTurnActive:false,mainVisible:false,mainFocused:false,wakeUserKnown:true,assistantGroupKnown:true,pass:false};
   const counts={freshUserCount:1,anchorUserMatches:1,freshCardCount:2,wakeCount:1,attempt:2,cooldownMs:1000};
   for(const [stage,code] of [['image_source_wake_blocked','WAKE_COOLDOWN'],['image_source_wake_result','OK'],['pending_wake_result','OK']]) {
     const report=formatTurnDiagnostic({taskId,stage,code,...flags,...counts,...privateFixture,ticket:'fixture',domId:'fixture',prompt:'private'});
     assert.deepEqual(JSON.parse(sanitizeBridgeChildLine(report,'muse').slice('TURN_DIAG '.length)),{agent:'muse',taskId,stage,reasonCode:code,...flags,...counts});
   }
   const bad=formatTurnDiagnostic({taskId,stage:'image_source_wake_result',wakeAck:'private',freshUserCount:10001,anchorUserMatches:-1,freshCardCount:1.5,wakeCount:3,attempt:3,cooldownMs:60001,ticket:'fixture'});
   assert.deepEqual(JSON.parse(bad.slice('TURN_DIAG '.length)),{taskId,stage:'image_source_wake_result'});
 });


test('keepalive probe distinguishes MAIN ACK support without exposing page state',()=>{
  for(const wakeAckSupported of [true,false]){
    const line=formatTurnDiagnostic({taskId,stage:'keepalive_ready',wakeAckSupported,url:'https://private.invalid',ticket:2});
    assert.deepEqual(JSON.parse(line.slice('TURN_DIAG '.length)),{taskId,stage:'keepalive_ready',wakeAckSupported});
    assert.deepEqual(JSON.parse(sanitizeBridgeChildLine(line,'muse').slice('TURN_DIAG '.length)),{agent:'muse',taskId,stage:'keepalive_ready',wakeAckSupported});
  }
  const rejected=formatTurnDiagnostic({taskId,stage:'image_fetch',wakeAckSupported:true});
  assert.equal(JSON.parse(rejected.slice('TURN_DIAG '.length)).wakeAckSupported,undefined);
  for (const wakeAckMode of ['native','observed']) {
    const report=formatTurnDiagnostic({taskId,stage:'keepalive_ready',wakeAckSupported:true,wakeAckMode,...privateFixture});
    assert.deepEqual(JSON.parse(sanitizeBridgeChildLine(report,'muse').slice('TURN_DIAG '.length)),{agent:'muse',taskId,stage:'keepalive_ready',wakeAckSupported:true,wakeAckMode});
  }
  const observed={wakeObservedLegacy:true,wakeObservedVisibility:true,wakeObservedFocus:false,wakeAck:true,wakeApplied:false};
  const report=formatTurnDiagnostic({taskId,stage:'image_source_wake_result',...observed,...privateFixture});
  assert.deepEqual(JSON.parse(sanitizeBridgeChildLine(report,'muse').slice('TURN_DIAG '.length)),{agent:'muse',taskId,stage:'image_source_wake_result',...observed});
  const unknown=formatTurnDiagnostic({taskId,stage:'keepalive_ready',wakeAckMode:'private'});
  assert.equal(JSON.parse(unknown.slice('TURN_DIAG '.length)).wakeAckMode,undefined);
});


test('source category counts and final wait outcome remain finite and metadata-only', ()=>{
  const counts={generatedCards:1,cardPlaceholders:1,cardMissingSource:1,cardSourceBlob:0,cardSourceData:0,cardSourceSameOriginHttps:0,cardSourceOther:0,readableCount:0,wakeCount:2};
  const state={pageVisible:false,sourceWaitActive:false,nativeConfirmed:false,nextUser:false};
  const line=formatTurnDiagnostic({taskId,stage:'image_source_wait_finished',code:'WAKE_WAIT_EXPIRED',...counts,...state,...privateFixture});
  assert.deepEqual(JSON.parse(sanitizeBridgeChildLine(line,'muse').slice('TURN_DIAG '.length)),{agent:'muse',taskId,stage:'image_source_wait_finished',reasonCode:'WAKE_WAIT_EXPIRED',...counts,...state});
  const bad=formatTurnDiagnostic({taskId,stage:'image_source_wait_finished',readableCount:10001,cardSourceBlob:-1,cardSourceData:'private',cardSourceOther:1.5});
  assert.deepEqual(JSON.parse(bad.slice('TURN_DIAG '.length)),{taskId,stage:'image_source_wait_finished'});
});
