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

function formatLine(e) {
  const lvl = e.level.toUpperCase().padEnd(5);
  const tail = e.detail ? ` | ${typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail)}` : '';
  return `[${timeStamp(new Date(e.ts))}] [${lvl}] [${e.scope}] ${e.message}${tail}\n`;
}

class HubLogger extends EventEmitter {
  constructor() {
    super();
    this.buffer = [];
    this._seq = 0;
    this._logDir = null;
    this._console = true;
  }

  enableFile(logDir) {
    this._logDir = logDir;
    fs.mkdirSync(logDir, { recursive: true });
    this._pruneOldFiles();
  }

  getCurrentLogFile() {
    if (!this._logDir) return null;
    return path.join(this._logDir, `hub-${dateStamp(new Date())}.log`);
  }

  _pruneOldFiles() {
    try {
      const files = fs
        .readdirSync(this._logDir)
        .filter((f) => /^hub-\d{4}-\d{2}-\d{2}\.log$/.test(f))
        .sort();
      for (const old of files.slice(0, Math.max(0, files.length - KEEP_DAYS))) {
        fs.unlinkSync(path.join(this._logDir, old));
      }
    } catch {}
  }

  log(level, scope, message, detail = '') {
    const entry = {
      id: ++this._seq,
      ts: Date.now(),
      level,
      scope,
      message: String(message || ''),
      detail: detail ? (detail instanceof Error ? detail.stack || detail.message : String(detail)) : '',
    };
    this.buffer.push(entry);
    if (this.buffer.length > MAX_BUFFER) this.buffer.shift();

    const line = formatLine(entry);
    if (this._console) {
      if (level === 'error') console.error(line.trimEnd());
      else if (level === 'warn') console.warn(line.trimEnd());
      else if (level !== 'debug') console.log(line.trimEnd());
    }
    if (this._logDir) {
      try {
        fs.appendFileSync(this.getCurrentLogFile(), line, 'utf8');
      } catch {}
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

  clear() {
    this.buffer = [];
  }
}

export const logger = new HubLogger();
