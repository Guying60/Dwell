import fs from 'node:fs';
import { writeJsonAtomicSync } from './config-store.mjs';
import { diagnostic, logger } from './logger.mjs';

export const SIMULATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 10000;
const ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function validSimulationId(id) { return typeof id === 'string' && ID_RE.test(id); }

export class SimulationLedger {
  constructor(filePath = null, { now = Date.now } = {}) {
    this.filePath = filePath;
    this.now = now;
    this.records = new Map();
    this.available = true;
    if (!filePath) return;
    try {
      const list = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!Array.isArray(list) || list.length > MAX_RECORDS) throw new Error('Invalid simulation ledger');
      for (const r of list) {
        if (!validSimulationId(r?.clientMessageId) || !Number.isSafeInteger(r.createdAt) ||
            !Number.isSafeInteger(r.ownerQq) || !Number.isSafeInteger(r.groupId) ||
            !['reserved', 'accepted'].includes(r.state) || typeof r.fingerprint !== 'string' ||
            this.records.has(r.clientMessageId)) throw new Error('Invalid simulation record');
        this.records.set(r.clientMessageId, r);
      }
      logger.info('simulation', diagnostic('LEDGER_LOAD', { result: 'ready', count: this.records.size }));
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this.available = false;
        logger.error('simulation', diagnostic('LEDGER_LOAD', { result: 'failed', reasonCode: 'INVALID_OR_UNAVAILABLE' }));
      }
    }
  }

  _assertAvailable() {
    if (!this.available) throw Object.assign(new Error('消息接收记录不可用，请勿重复发送'), { statusCode: 503 });
  }

  _prune() {
    for (const [id, r] of this.records) {
      if (r.createdAt + SIMULATION_TTL_MS < this.now()) this.records.delete(id);
    }
  }

  _persist() {
    if (!this.filePath) return;
    try { writeJsonAtomicSync(this.filePath, [...this.records.values()]); }
    catch { this.available = false; logger.error('simulation', diagnostic('LEDGER_PERSIST', { result: 'failed', reasonCode: 'WRITE_FAILED' })); throw Object.assign(new Error('无法持久保存消息接收记录，请勿重复发送'), { statusCode: 503 }); }
  }

  get(id) {
    this._assertAvailable();
    this._prune();
    return this.records.get(id);
  }

  reserve({ clientMessageId, createdAt, ownerQq, groupId, fingerprint }) {
    this._assertAvailable();
    this._prune();
    if (this.records.has(clientMessageId)) throw Object.assign(new Error('此消息编号已存在'), { statusCode: 409 });
    if (this.records.size >= MAX_RECORDS) throw Object.assign(new Error('消息接收记录容量已满，请勿重复发送'), { statusCode: 503 });
    const record = { clientMessageId, createdAt, ownerQq, groupId, fingerprint, state: 'reserved' };
    this.records.set(clientMessageId, record);
    this._persist();
    logger.debug('simulation', diagnostic('LEDGER_RESERVE', { result: 'reserved', clientMessageId }));
    return record;
  }

  accept(record, id, images) {
    this._assertAvailable();
    record.state = 'accepted';
    record.id = id ?? null;
    record.images = images;
    this._persist();
    logger.debug('simulation', diagnostic('LEDGER_ACCEPT', { result: 'accepted', clientMessageId: record.clientMessageId }));
  }
}
