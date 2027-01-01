import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomicSync } from './config-store.mjs';
import { logger } from './logger.mjs';

const MAX_STORED = 150;
const SAVE_DEBOUNCE_MS = 600;

/**
 * Owns bounded in-memory chat transcript and debounced atomic persistence.
 */
export class TranscriptStore {
  constructor(filePath = null) {
    this._filePath = filePath;
    this._saveTimer = null;
    this._entries = this._load();
  }

  get entries() {
    return this._entries;
  }

  replace(list) {
    this._entries = Array.isArray(list) ? list.slice(-MAX_STORED) : [];
  }

  recent(limit = 80) {
    return this._entries.slice(-limit);
  }

  append(entry) {
    this._entries.push(entry);
    if (this._entries.length > MAX_STORED) {
      this._entries = this._entries.slice(-MAX_STORED);
    }
    this._scheduleSave();
    return entry;
  }

  clear() {
    this._entries = [];
    this.flushSync();
  }

  _load() {
    if (!this._filePath || !fs.existsSync(this._filePath)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(this._filePath, 'utf8'));
      return Array.isArray(data) ? data.slice(-MAX_STORED) : [];
    } catch (err) {
      logger.warn('transcript', `读取历史聊天记录失败，将以空记录启动: ${err.message}`);
      return [];
    }
  }

  _scheduleSave() {
    if (!this._filePath || this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flushSync();
    }, SAVE_DEBOUNCE_MS);
    this._saveTimer.unref();
  }

  // A delivery transition must reach disk before a potentially irreversible send.
  // Use one atomic writer so an earlier deferred snapshot cannot overwrite a receipt.
  flushSync({ strict = false } = {}) {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this._filePath) return;
    try {
      fs.mkdirSync(path.dirname(this._filePath), { recursive: true });
      writeJsonAtomicSync(this._filePath, this._entries.slice(-MAX_STORED));
    } catch (err) {
      logger.warn('transcript', `同步保存聊天记录失败: ${err.message}`);
      if (strict) throw err;
    }
  }
}
