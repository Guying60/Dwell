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
