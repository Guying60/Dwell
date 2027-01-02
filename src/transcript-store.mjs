import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { writeJsonAtomicSync } from './config-store.mjs';
import { diagnostic, logger } from './logger.mjs';
import { hasHistoryImage, searchHistoryRows } from './history-search.mjs';

const RECENT_LIMIT = 150;
const PAGE_LIMIT = 100;
const validNum = n => Number.isSafeInteger(n) && n >= 0;
const legacyNum = n => validNum(n) ? n : typeof n === 'string' && /^\d+$/.test(n) && validNum(Number(n)) ? Number(n) : null;
const pending = entry => Object.values(entry.deliveries || {}).some(d => d?.state === 'queued' || d?.state === 'sending') ? 1 : 0;

/** Durable, scope-isolated history. SQLite owns all history; reads are bounded. */
export class TranscriptStore {
  constructor(filePath = null, { getScope = () => ({ ownerQq: 0, groupId: 0 }), mirrorLegacy = true } = {}) {
    this._filePath = filePath;
    this._getScope = getScope;
    this._mirrorLegacy = mirrorLegacy;
    this._closed = false;
    const sqlitePath = filePath ? path.join(path.dirname(filePath), path.basename(filePath, path.extname(filePath)) + '.sqlite') : ':memory:';
    if (filePath) fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const startedAt = Date.now();
    try { this.db = new DatabaseSync(sqlitePath); }
    catch (err) { logger.error('transcript', diagnostic('SQLITE_STARTUP', { result: 'failed', reasonCode: 'OPEN_FAILED' })); throw err; }
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS history (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          owner INTEGER NOT NULL, group_id INTEGER NOT NULL,
          delivery_id TEXT, pending INTEGER NOT NULL DEFAULT 0,
          entry TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS history_scope ON history(owner, group_id, seq);
        CREATE INDEX IF NOT EXISTS history_delivery ON history(owner, group_id, delivery_id) WHERE delivery_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS history_pending ON history(pending, seq) WHERE pending = 1;
        CREATE INDEX IF NOT EXISTS history_scope_pending ON history(owner, group_id) WHERE pending = 1;
        CREATE TABLE IF NOT EXISTS history_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS history_versions (
          owner INTEGER NOT NULL, group_id INTEGER NOT NULL, version INTEGER NOT NULL,
          PRIMARY KEY(owner, group_id)
        );
      `);
      this._insert = this.db.prepare('INSERT INTO history(owner, group_id, delivery_id, pending, entry) VALUES (?, ?, ?, ?, ?)');
      this._update = this.db.prepare('UPDATE history SET entry = ?, pending = ? WHERE seq = ?');
      this._latest = this.db.prepare('SELECT seq, entry FROM history WHERE owner = ? AND group_id = ? ORDER BY seq DESC LIMIT ?');
      this._hasAny = this.db.prepare('SELECT 1 FROM history WHERE owner = ? AND group_id = ? LIMIT 1');
      this._hasMore = this.db.prepare('SELECT 1 FROM history WHERE owner = ? AND group_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?');
      this.db.function('history_has_image', { deterministic: true }, hasHistoryImage);
      this._after = this.db.prepare('SELECT seq, entry FROM history WHERE owner = ? AND group_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?');
      this._before = this.db.prepare('SELECT seq, entry FROM history WHERE owner = ? AND group_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?');
      this._find = this.db.prepare('SELECT seq, entry FROM history WHERE owner = ? AND group_id = ? AND delivery_id = ?');
      this._findBySeq = this.db.prepare('SELECT seq, entry FROM history WHERE owner = ? AND group_id = ? AND seq = ?');
      this._updateInScope = this.db.prepare('UPDATE history SET entry = ?, pending = ? WHERE seq = ? AND owner = ? AND group_id = ?');
      this._pending = this.db.prepare('SELECT seq, entry FROM history WHERE pending = 1 AND seq > ? ORDER BY seq ASC LIMIT 100');
      this._sendingInScope = this.db.prepare("SELECT 1 FROM history h WHERE owner = ? AND group_id = ? AND pending = 1 AND EXISTS (SELECT 1 FROM json_each(h.entry, '$.deliveries') d WHERE CASE WHEN d.type = 'object' THEN json_extract(d.value, '$.state') END = 'sending') LIMIT 1");
      this._version = this.db.prepare('SELECT version FROM history_versions WHERE owner = ? AND group_id = ?');
      this._migrate();
      logger.info('transcript', diagnostic('SQLITE_STARTUP', { result: 'ready', elapsedMs: Date.now() - startedAt }));
    } catch (err) { logger.error('transcript', diagnostic('SQLITE_STARTUP', { result: 'failed', reasonCode: 'INITIALIZE_FAILED' })); this.db.close(); this._closed = true; throw err; }
  }

  _scope() {
    const scope = this._getScope();
    if (!scope || !validNum(scope.ownerQq) || !validNum(scope.groupId)) throw new Error('Invalid transcript scope');
    return scope;
  }

  _tx(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const out = work(); this.db.exec('COMMIT'); return out; }
    catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  _legacyScope(entry, knownGroups, knownOwners) {
    const current = this._scope();
    if (validNum(entry.historyScope?.ownerQq) && validNum(entry.historyScope?.groupId)) return entry.historyScope;
    const singleGroup = [...knownGroups].every(g => g === current.groupId);
    const singleOwner = [...knownOwners].every(q => q === current.ownerQq);
    // Unscoped legacy rows belong to the current single group only when explicit historical
    // evidence doesn't conflict. Ambiguous legacy rows are retained in an isolated scope.
    const groupId = legacyNum(entry.groupId) ?? (singleGroup ? current.groupId : -1);
    const ownerQq = legacyNum(entry.ownerQq)
      ?? (entry.role === 'owner' ? legacyNum(entry.senderQq) : null)
      ?? (groupId === current.groupId && singleOwner ? current.ownerQq : -1);
    return { ownerQq, groupId };
  }

  _migrate() {
    let count = 0;
    let result = 'already_migrated';
    const startedAt = Date.now();
    try {
      this._tx(() => {
        if (this.db.prepare("SELECT value FROM history_meta WHERE name = 'legacy_migrated'").get()) return;
        result = 'completed';
        if (this._filePath && fs.existsSync(this._filePath)) {
          const rows = JSON.parse(fs.readFileSync(this._filePath, 'utf8').replace(/^\ufeff/, ''));
          if (!Array.isArray(rows) || rows.some(e => !e || typeof e !== 'object' || Array.isArray(e))) {
            throw new Error('Invalid legacy transcript; original file preserved');
          }
          const knownGroups = new Set(rows.map(e => legacyNum(e.historyScope?.groupId) ?? legacyNum(e.groupId)).filter(n => n !== null));
          const knownOwners = new Set(rows.map(e => legacyNum(e.historyScope?.ownerQq) ?? legacyNum(e.ownerQq) ?? (e.role === 'owner' ? legacyNum(e.senderQq) : null)).filter(n => n !== null));
          for (const entry of rows) { this._append(entry, this._legacyScope(entry, knownGroups, knownOwners)); count++; }
        }
        this.db.prepare("INSERT INTO history_meta(name, value) VALUES ('legacy_migrated', '1')").run();
      });
      logger.info('transcript', diagnostic('SQLITE_MIGRATION', { result, count, elapsedMs: Date.now() - startedAt }));
    } catch (err) {
      logger.error('transcript', diagnostic('SQLITE_MIGRATION', { result: 'failed', reasonCode: 'MIGRATION_ROLLBACK', elapsedMs: Date.now() - startedAt }));
      throw err;
    }
  }

  _append(entry, scope) {
    entry.historyScope = { ownerQq: scope.ownerQq, groupId: scope.groupId };
    delete entry.historySeq;
    const out = this._insert.run(scope.ownerQq, scope.groupId, entry.id || null, pending(entry), JSON.stringify(entry));
    entry.historySeq = Number(out.lastInsertRowid);
    return entry;
  }

  _decode(row) {
    return { ...JSON.parse(row.entry), historySeq: row.seq };
  }

  get entries() { return this.recent(RECENT_LIMIT); }

  get historyVersion() {
    const { ownerQq, groupId } = this._scope();
    return this._version.get(ownerQq, groupId)?.version ?? 0;
  }

  _read(limit, before = null) {
    try {
      const { ownerQq, groupId } = this._scope();
      const rows = before == null ? this._latest.all(ownerQq, groupId, limit + 1)
        : this._before.all(ownerQq, groupId, before, limit + 1);
      const entries = rows.slice(0, limit).reverse().map(row => this._decode(row));
      const page = { entries, hasMore: rows.length > limit, before: entries[0]?.historySeq ?? null, historyVersion: this.historyVersion };
      if (this._readFailed) logger.info('transcript', diagnostic('SQLITE_QUERY', { result: 'recovered' }));
      this._readFailed = false;
      return page;
    } catch (err) {
      if (!this._readFailed) logger.error('transcript', diagnostic('SQLITE_QUERY', { result: 'failed', reasonCode: 'PAGE_READ_FAILED', pageSize: limit }));
      this._readFailed = true;
      throw err;
    }
  }

  recent(limit = 80) { return this._read(Math.max(1, Math.min(RECENT_LIMIT, Number(limit) || 80))).entries; }

  page({ before = null, limit = 80 } = {}) {
    return this._read(Math.max(1, Math.min(PAGE_LIMIT, Number(limit) || 80)), before);
  }

  search(filters) {
    const scope = this._scope();
    return { ...searchHistoryRows(this.db, scope, filters), historyVersion: this.historyVersion };
  }

  locationPage({ around = null, after = null, before = null, limit = 80 }) {
    const { ownerQq, groupId } = this._scope();
    const bounded = Math.max(1, Math.min(80, limit));
    const older = seq => this._before.get(ownerQq, groupId, seq, 1);
    const newer = seq => this._after.get(ownerQq, groupId, seq, 1);
    let rows;
    if (around !== null) {
      const anchor = this._findBySeq.get(ownerQq, groupId, around);
      if (!anchor) return null;
      const left = this._before.all(ownerQq, groupId, around, Math.floor((bounded - 1) / 2));
      const right = this._after.all(ownerQq, groupId, around, bounded - 1 - left.length);
      if (left.length + right.length + 1 < bounded) {
        rows = [...this._before.all(ownerQq, groupId, around, bounded - 1 - right.length).reverse(), anchor, ...right];
      } else rows = [...left.reverse(), anchor, ...right];
    } else if (after !== null) rows = this._after.all(ownerQq, groupId, after, bounded);
    else rows = (before === null ? this._latest.all(ownerQq, groupId, bounded) : this._before.all(ownerQq, groupId, before, bounded)).reverse();
    const first = rows[0]?.seq ?? null, last = rows.at(-1)?.seq ?? null;
    return {
      entries: rows.map(row => this._decode(row)),
      hasMore: first !== null ? Boolean(older(first)) : after !== null && Boolean(older(after)),
      before: first,
      hasNewer: last !== null ? Boolean(newer(last)) : before !== null && Boolean(newer(before)),
      after: last,
      historyVersion: this.historyVersion,
    };
  }

  compactMeta(limit = 80) {
    const { ownerQq, groupId } = this._scope();
    const bounded = Math.max(1, Math.min(PAGE_LIMIT, Number(limit) || 80));
    const hasAny = Boolean(this._hasAny.get(ownerQq, groupId));
    return {
      isEmpty: !hasAny,
      hasMore: hasAny ? Boolean(this._hasMore.get(ownerQq, groupId, bounded)) : false,
      historyVersion: this.historyVersion,
    };
  }

  // A bounded, forward-only export snapshot. New appends beyond the first high
  // water mark are ignored; a scope switch or clear aborts rather than mixing
  // or silently truncating conversations.
  exportEntries(scope) {
    const { ownerQq, groupId } = scope;
    const version = this._version.get(ownerQq, groupId)?.version ?? 0;
    const assertCurrent = () => {
      const current = this._scope();
      if (current.ownerQq !== ownerQq || current.groupId !== groupId ||
          (this._version.get(ownerQq, groupId)?.version ?? 0) !== version) {
        throw new Error('History changed during export');
      }
    };
    assertCurrent();
    const high = this._latest.get(ownerQq, groupId, 1)?.seq ?? 0;
    const batch = this.db.prepare('SELECT seq, entry FROM history WHERE owner = ? AND group_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?');
    const decode = row => this._decode(row);
    return (async function* () {
      let after = 0;
      while (after < high) {
        assertCurrent();
        const rows = batch.all(ownerQq, groupId, after, high, PAGE_LIMIT);
        if (!rows.length) break;
        for (const row of rows) {
          assertCurrent();
          after = row.seq;
          yield decode(row);
        }
        await new Promise(resolve => setImmediate(resolve));
      }
      assertCurrent();
    })();
  }

  append(entry) {
    if (this._closed) throw new Error('Transcript is closed');
    return this._append(entry, this._scope());
  }

  findById(id) {
    const { ownerQq, groupId } = this._scope();
    const row = this._find.get(ownerQq, groupId, id);
    return row ? this._decode(row) : undefined;
  }

  findBySeq(seq) {
    if (!Number.isSafeInteger(seq) || seq < 1) return undefined;
    const { ownerQq, groupId } = this._scope();
    const row = this._findBySeq.get(ownerQq, groupId, seq);
    return row ? this._decode(row) : undefined;
  }

  hasSendingInScope() {
    const { ownerQq, groupId } = this._scope();
    return Boolean(this._sendingInScope.get(ownerQq, groupId));
  }

  *pendingEntries() {
    let after = 0;
    for (;;) {
      const rows = this._pending.all(after);
      if (!rows.length) return;
      for (const row of rows) { after = row.seq; yield this._decode(row); }
    }
  }

  update(entries, { strict = false, scope = null } = {}) {
    if (!entries.length) return;
    try {
      this._tx(() => {
        const current = scope && this._scope();
        if (scope && (current.ownerQq !== scope.ownerQq || current.groupId !== scope.groupId)) throw new Error('History scope changed');
        for (const entry of entries) {
          if (!validNum(entry.historySeq) || entry.historySeq < 1) throw new Error('Invalid history sequence');
          if (scope) {
            if (entry.historyScope?.ownerQq !== scope.ownerQq || entry.historyScope?.groupId !== scope.groupId) throw new Error('History entry scope mismatch');
            const out = this._updateInScope.run(JSON.stringify(entry), pending(entry), entry.historySeq, scope.ownerQq, scope.groupId);
            if (out.changes !== 1) throw new Error('History entry missing');
          } else this._update.run(JSON.stringify(entry), pending(entry), entry.historySeq);
        }
      });
      this.flushSync({ strict });
    } catch (err) {
      logger.warn('transcript', diagnostic('SQLITE_UPDATE', { result: 'failed', reasonCode: 'WRITE_FAILED' }));
      if (strict) throw err;
    }
  }

  clear() {
    const { ownerQq, groupId } = this._scope();
    this._tx(() => {
      this.db.prepare('DELETE FROM history WHERE owner = ? AND group_id = ?').run(ownerQq, groupId);
      this.db.prepare('INSERT INTO history_versions(owner, group_id, version) VALUES (?, ?, 1) ON CONFLICT(owner, group_id) DO UPDATE SET version = version + 1').run(ownerQq, groupId);
    });
    this.flushSync({ strict: true });
  }

  replace(list) {
    this.clear();
    if (Array.isArray(list)) this._tx(() => { for (const entry of list) this._append(entry, this._scope()); });
    this.flushSync({ strict: true });
  }

  // Legacy mirror supports existing standalone callers and tests. Production leaves the migrated
  // transcript.json intact; synchronous SQLite commits already make the transcript durable.
  flushSync({ strict = false } = {}) {
    if (this._closed || !this._filePath || !this._mirrorLegacy) return;
    try { writeJsonAtomicSync(this._filePath, this.entries); }
    catch (err) {
      logger.warn('transcript', diagnostic('SQLITE_LEGACY_MIRROR', { result: 'failed', reasonCode: 'WRITE_FAILED' }));
      if (strict) throw err;
    }
  }

  close() {
    if (this._closed) return;
    this.flushSync();
    this._closed = true;
    this.db.close();
  }
}
