import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BUFFER = 600;
const KEEP_DAYS = 7;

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
        console.error(`[logger] 清理旧日志失败: ${err.message}`);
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
          console.error(`[logger] 写入日志文件失败 (${filePath}): ${err.message}`);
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
