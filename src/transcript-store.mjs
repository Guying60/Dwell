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
    this._saveChain = Promise.resolve();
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
      this._saveAsync();
    }, SAVE_DEBOUNCE_MS);
    this._saveTimer.unref();
  }

  _saveAsync() {
    if (!this._filePath) return;
    const snapshot = JSON.stringify(this._entries.slice(-MAX_STORED), null, 2);
    const dir = path.dirname(this._filePath);
    const tmpPath = path.join(dir, `.${path.basename(this._filePath)}.${process.pid}.${Date.now()}.tmp`);
    this._saveChain = this._saveChain
      .then(async () => {
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(tmpPath, snapshot, 'utf8');
        await fs.promises.rename(tmpPath, this._filePath);
      })
      .catch(async (err) => {
        await fs.promises.unlink(tmpPath).catch(() => {});
        logger.warn('transcript', `保存聊天记录失败: ${err.message}`);
      });
  }

  flushSync() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this._filePath) return;
    try {
      writeJsonAtomicSync(this._filePath, this._entries.slice(-MAX_STORED));
    } catch (err) {
      logger.warn('transcript', `同步保存聊天记录失败: ${err.message}`);
    }
  }
}
