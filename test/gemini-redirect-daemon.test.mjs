import assert from 'node:assert/strict';
import test from 'node:test';
import { formatGeminiImageDiagnostic, formatGeminiTurnDiagnostic } from '../src/gemini-agent-bridge/daemon.mjs';

const redirectCodes = ['FETCH_REDIRECT_OK','FETCH_REDIRECT_UNOBSERVED','FETCH_REDIRECT_AMBIGUOUS','FETCH_REDIRECT_REJECTED','FETCH_REDIRECT_PERMISSION','FETCH_REDIRECT_STALE','FETCH_REDIRECT_CHAIN'];
const privateFixture = { url:'https://private.invalid/signed', headers:{authorization:'fixture'}, base64:'fixture', nonce:'fixture' };

test('image diagnostic projects only finite redirect statuses and classifications', () => {
  for (const code of redirectCodes) {
    const fields = { code, stage:'fetch', redirected:true, redirectStatus:302, targetStatus:200, targetAnonymousStatus:403, targetCredentialedStatus:200 };
    const result = formatGeminiImageDiagnostic({...fields, ...privateFixture, bytes:123, mimeType:'image/png'});
    assert.deepEqual(result, {...fields, ...(code==='FETCH_REDIRECT_OK' ? {bytes:123,mimeType:'image/png'} : {})});
  }
  assert.deepEqual(formatGeminiImageDiagnostic({...privateFixture,code:'unknown',redirectStatus:200,targetStatus:600,targetAnonymousStatus:-1,targetCredentialedStatus:'200',mimeType:'image/svg+xml',redirected:'true',bytes:123}), {code:'FETCH_TRANSPORT'});
  assert.deepEqual(formatGeminiImageDiagnostic({code:'OK',mimeType:'image/svg+xml'}), {code:'OK'});
  assert.deepEqual(formatGeminiImageDiagnostic({code:'FETCH_REDIRECT_OK',redirectStatus:399,targetStatus:0,redirected:false,bytes:11*1024*1024}), {code:'FETCH_REDIRECT_OK',redirectStatus:399,targetStatus:0,redirected:false});
});

test('turn diagnostic preserves finite redirect metadata only for image_fetch', () => {
  const report = { taskId:'turn_fixture_12345678', stage:'image_fetch', code:'FETCH_REDIRECT_CHAIN', redirectStatus:307, targetStatus:302, targetAnonymousStatus:403, targetCredentialedStatus:302, redirected:true };
  assert.deepEqual(JSON.parse(formatGeminiTurnDiagnostic({...report,...privateFixture}).slice('TURN_DIAG '.length)), report);
  assert.deepEqual(JSON.parse(formatGeminiTurnDiagnostic({...report,stage:'reply_finished',...privateFixture}).slice('TURN_DIAG '.length)), {taskId:report.taskId,stage:'reply_finished',code:report.code});
});

test('successful production redirect needs no target credential status', () => {
  const data = {code:'FETCH_REDIRECT_OK',stage:'fetch',credentialedStatus:302,redirectStatus:302,targetStatus:200,targetAnonymousStatus:200,redirected:true,bytes:40906,mimeType:'image/webp'};
  assert.deepEqual(formatGeminiImageDiagnostic({...data,...privateFixture}),data);
});
