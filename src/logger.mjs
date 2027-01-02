import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BUFFER = 600;
const KEEP_DAYS = 7;

// Diagnostics are metadata only. Keep an explicit schema rather than serializing
// arbitrary request, error, DOM, config or message objects into the log.
const diagnosticIds = new Set(['messageId','turnId','requestId','taskId','attemptId','clientMessageId','connectionId','httpRequestId']);
const diagnosticNumbers = new Set(['attempt','count','elapsedMs','statusCode','anonymousStatus','credentialedStatus','redirectStatus','targetStatus','targetAnonymousStatus','targetCredentialedStatus','rows','bytes','pageSize','imageCount','textLength','queueDepth','historySeq','chunkIndex','chunkCount','pendingCount','replying','targetCount','timeoutMs','port','shortId','optionIndex','retryCount','clientCount',
  'insertedCount','passCount','echoCount',
  'at','workerStartedAt','tabId','stableMs','pendingImages','candidates','captured','unready','fetch','limit','unanchored','observedImages','observedPlaceholders','missingSource','decodePending','localSourceReady','generatedCards','cardPlaceholders','cardMissingSource','cardInViewport','cardZeroLayout','cardImageNodes','cardSourceBlob','cardSourceData','cardSourceSameOriginHttps','cardSourceOther','readableCount','freshUserCount','anchorUserMatches','freshCardCount','wakeCount','cooldownMs','lazyFetched','imageExpected','lateMediaWait','stored','sourceFailures','queueWaitMs','queuedTurns','inputChars','replyChars','attachmentCount','approvalCount','pendingApprovals','pendingRpc','draftFiles','draftPreviews','editorCount']);
const diagnosticCodes = new Set(['stage','reasonCode','mode','status','result','source','operation','kind','action','method','route','decision','errorCode','authState','reason']);
const diagnosticFlags = new Set(['hasMore','compact','connected','online','busy','reloading','available','accepted','success','delivered','hasImage','scopeChanged','retryable','enabled',
  'active','frozen','discarded','minimized','shim','hidden','focused','inputReady','historyReady','sendButton','inputCleared','generating','anchored','pass','stalePass','approval','stop','progress','historicalStop','historicalProgress','currentProgress','ready','tabBound','reloadPending','reloadCompleted','activeTurn','preserveActiveTurn','ok','nativePending','nativeConfirmed','lateMediaPending','lateMediaRegistered','extensionOutdated','redirected','wakeUserFound','wakeUserFresh','wakeUserUnique','wakeUserReused','wakeCardFresh','wakeTaskCurrent','nextUser','approvalPending','sourceWaitActive','pageVisible','wakeDispatched','wakeAck','wakeAckSupported','wakeHandled','wakeApplied','mainHidden','mainTurnActive','mainVisible','mainFocused','wakeObservedLegacy','wakeObservedVisibility','wakeObservedFocus','wakeUserKnown','assistantGroupKnown','wakeNativeStateValid','draftText','tabLoading','expectedReload','tabFrozen','tabDiscarded','focusReset','focusDetached','focusCleanupFailed']);
const idPattern = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|(?:turn|rpc)_[a-z0-9]{1,12}_[a-f0-9]{8})$/i;
const codePattern = /^[a-z][a-z0-9_-]{0,47}$/i;
export function diagnostic(code, fields = {}) {
  const safe = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (diagnosticIds.has(key) && typeof value === 'string' && idPattern.test(value)) safe[key] = value;
    else if (diagnosticNumbers.has(key) && Number.isSafeInteger(value) && value >= 0) safe[key] = value;
    else if (diagnosticFlags.has(key) && typeof value === 'boolean') safe[key] = value;
    else if (key === 'agent' && ['muse','gemini'].includes(value)) safe[key] = value;
    else if (key === 'checkStage' && ['preflight','first','confirm','accepted','recovery','release'].includes(value)) safe[key] = value;
    else if (key === 'wakeAckMode' && ['native','observed'].includes(value)) safe[key] = value;
    else if (key === 'mimeType' && ['image/png','image/jpeg','image/webp','image/gif'].includes(value)) safe[key] = value;
    else if (['version','extensionVersion','contentVersion','expectedExtensionVersion'].includes(key) && typeof value === 'string' && /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(value)) safe[key] = value;
    else if (diagnosticCodes.has(key) && typeof value === 'string' && codePattern.test(value)) safe[key] = value;
  }
  return `${/^[A-Z][A-Z0-9_]{0,47}$/.test(code) ? code : 'DIAGNOSTIC'} ${JSON.stringify(safe)}`;
}

export function diagnosticError(err) {
  const allowed = ['EACCES','EPERM','ENOENT','ENOSPC','EIO','EISDIR','EADDRINUSE','ECONNREFUSED','ECONNRESET','ETIMEDOUT','EPIPE','SQLITE_BUSY','SQLITE_FULL','SQLITE_IOERR','ERR_SQLITE_ERROR'];
  if (allowed.includes(err?.code)) return err.code;
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return 'ABORTED_OR_TIMEOUT';
  return 'UNCLASSIFIED_ERROR';
}

function pad(n, len = 2) {
  return String(n).padStart(len, '0');
}

function dateStamp(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function timeStamp(d) {
  return `${dateStamp(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function stringifyDetail(detail) {
  if (detail == null || detail === '') return '';
  if (detail instanceof Error) return detail.stack || detail.message;
  if (typeof detail === 'object') {
    try {
      return JSON.stringify(detail);
    } catch {
      return String(detail);
    }
  }
  return String(detail);
}

export function formatLogEntry(entry) {
  const lvl = entry.level.toUpperCase().padEnd(5);
  const tail = entry.detail ? ` | ${entry.detail}` : '';
  return `[${timeStamp(new Date(entry.ts))}] [${lvl}] [${entry.scope}] ${entry.message}${tail}`;
}

export class HubLogger extends EventEmitter {
  constructor() {
    super();
    this.buffer = [];
    this._seq = 0;
    this._logDir = null;
    this._currentDate = '';
    this._writeQueue = Promise.resolve();
    this._writeErrReported = false;
    this._console = true;
  }

  enableFile(logDir) {
    this._logDir = logDir;
    fs.mkdirSync(logDir, { recursive: true });
    this._currentDate = dateStamp(new Date());
    this._pruneOldFiles();
  }

  getCurrentLogFile(now = new Date()) {
    if (!this._logDir) return null;
    return path.join(this._logDir, `hub-${dateStamp(now)}.log`);
  }

  _pruneOldFiles() {
    if (!this._logDir) return;
    fs.promises
      .readdir(this._logDir)
      .then((names) => {
        const files = names.filter((f) => /^hub-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort();
        const expired = files.slice(0, Math.max(0, files.length - KEEP_DAYS));
        return Promise.all(
          expired.map((old) => fs.promises.unlink(path.join(this._logDir, old)).catch(() => {})),
        );
      })
      .catch((err) => {
        console.error(`[logger] ${diagnostic('LOG_ROTATION', { result: 'failed', errorCode: diagnosticError(err) })}`);
      });
  }

  _enqueueWrite(filePath, line, stamp) {
    if (stamp !== this._currentDate) {
      this._currentDate = stamp;
      this._pruneOldFiles();
    }
    this._writeQueue = this._writeQueue
      .then(() => fs.promises.appendFile(filePath, `${line}\n`, 'utf8'))
      .catch((err) => {
        if (!this._writeErrReported) {
          this._writeErrReported = true;
          console.error(`[logger] ${diagnostic('LOG_WRITE', { result: 'failed', errorCode: diagnosticError(err) })}`);
        }
      });
  }

  log(level, scope, message, detail = '') {
    const now = new Date();
    const entry = {
      id: ++this._seq,
      ts: now.getTime(),
      level,
      scope,
      message: String(message ?? ''),
      detail: stringifyDetail(detail),
    };
    this.buffer.push(entry);
    if (this.buffer.length > MAX_BUFFER) this.buffer.shift();

    const line = formatLogEntry(entry);
    if (this._console) {
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else if (level !== 'debug') console.log(line);
    }
    if (this._logDir) {
      this._enqueueWrite(this.getCurrentLogFile(now), line, dateStamp(now));
    }
    this.emit('entry', entry);
    return entry;
  }

  debug(scope, msg, detail) { return this.log('debug', scope, msg, detail); }
  info(scope, msg, detail) { return this.log('info', scope, msg, detail); }
  warn(scope, msg, detail) { return this.log('warn', scope, msg, detail); }
  error(scope, msg, detail) { return this.log('error', scope, msg, detail); }

  recent({ level = '', scope = '', limit = 300 } = {}) {
    let list = this.buffer;
    if (level) list = list.filter((e) => e.level === level);
    if (scope) list = list.filter((e) => e.scope === scope);
    return list.slice(-Math.max(1, Math.min(MAX_BUFFER, Number(limit) || 300)));
  }

  formatRecent(limit = MAX_BUFFER) {
    return this.recent({ limit }).map(formatLogEntry).join('\n');
  }
}

export const logger = new HubLogger();
