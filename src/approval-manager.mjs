import { EventEmitter } from 'node:events';
import { logger, diagnostic, diagnosticError } from './logger.mjs';

const FAST_POLL_MS = 1500;
const IDLE_POLL_MS = 6000;

const KIND_LABELS = {
  tool_approval: '请求授权确认',
  auth_required: '需要重新登录',
  captcha_blocked: '触发人机验证',
};

/**
 * Unified approval & authorization coordinator across all configured AI agent bridges.
 * Polls bridges adaptively (fast while any agent is busy, steady when idle), assigns
 * short numeric IDs for QQ & Web Console actions, stores screenshots in MediaStore,
 * and dispatches owner-approved decisions back to the browser bridges.
 */
export class ApprovalManager extends EventEmitter {
  constructor({ config, bridges, mediaStore = null, fastPollMs = FAST_POLL_MS, idlePollMs = IDLE_POLL_MS } = {}) {
    super();
    this.config = config;
    this.bridges = bridges || {};
    this.mediaStore = mediaStore;
    this.fastPollMs = fastPollMs;
    this.idlePollMs = idlePollMs;

    this._seq = 0;
    this._pendingByKey = new Map(); // `${agentKey}:${rawId}` -> entry
    this._pendingByShortId = new Map(); // shortId -> entry
    this._responding = new Set(); // shortIds currently in flight
    this._pollState = new Map();
    this._timer = null;
    this._polling = false;
    this._started = false;
    this._stopped = false;
  }

  start() {
    this._started = true;
    this._stopped = false;
    this._scheduleNext(this.idlePollMs);
  }

  stop() {
    this._started = false;
    this._stopped = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _anyAgentBusy() {
    return Object.values(this.bridges).some((b) => Boolean(b?.isBusy));
  }

  _scheduleNext(delayMs) {
    if (this._stopped) return;
    if (this._timer) clearTimeout(this._timer);
    const ms = delayMs ?? (this._anyAgentBusy() || this._pendingByKey.size > 0 ? this.fastPollMs : this.idlePollMs);
    this._timer = setTimeout(() => {
      this._timer = null;
      this.pollAll()
        .catch((err) => logger.debug('approval', diagnostic('APPROVAL_POLL', { result: 'failed', errorCode: diagnosticError(err) })))
        .finally(() => this._scheduleNext());
    }, ms);
    this._timer.unref?.();
  }

  /**
   * Call when an agent turn begins or hints `needsApproval` so we poll immediately at fast cadence.
   */
  poke(agentKey = null) {
    if (!this._started || this._stopped) return;
    if (agentKey && this.bridges[agentKey]) {
      this.pollAgent(agentKey).catch(() => {});
    } else {
      this.pollAll().catch(() => {});
    }
    this._scheduleNext(this.fastPollMs);
  }

  list() {
    return Array.from(this._pendingByShortId.values())
      .sort((a, b) => a.shortId - b.shortId)
      .map((item) => ({
        shortId: item.shortId,
        id: item.id,
        agent: item.agent,
        agentName: this.config.agents?.[item.agent]?.display_name || item.agent,
        kind: item.kind,
        title: item.title,
        description: item.description,
        options: item.options,
        url: item.url,
        screenshot: item.screenshot,
        detectedAt: item.detectedAt,
        responding: this._responding.has(item.shortId),
      }));
  }

  async pollAll() {
    if (this._stopped || this._polling) return this.list();
    this._polling = true;
    try {
      await Promise.allSettled(Object.keys(this.bridges).map((k) => this.pollAgent(k)));
      return this.list();
    } finally {
      this._polling = false;
    }
  }

  async pollAgent(agentKey) {
    const bridge = this.bridges[agentKey];
    if (!bridge || typeof bridge.fetchApprovals !== 'function') return;

    let res;
    const pollState = status => {
      if (this._pollState.get(agentKey) === status) return;
      this._pollState.set(agentKey, status);
      logger.debug('approval', diagnostic('APPROVAL_POLL', { agent: agentKey, status }));
    };
    try {
      res = await bridge.fetchApprovals();
    } catch {
      pollState('unavailable');
      return;
    }
    if (!res || !Array.isArray(res.approvals)) { pollState('unavailable'); return; }
    pollState('available');

    const liveKeys = new Set();
    let changed = false;

    for (const raw of res.approvals) {
      if (!raw || typeof raw !== 'object') continue;
      const rawId = String(raw.id || `${agentKey}_${raw.title || 'req'}`);
      const compositeKey = `${agentKey}:${rawId}`;
      liveKeys.add(compositeKey);

      const existing = this._pendingByKey.get(compositeKey);
      let screenshot = existing?.screenshot || null;
      if (!screenshot && raw.screenshotDataUrl && this.mediaStore) {
        try {
          screenshot = this.mediaStore.saveDataUrl(raw.screenshotDataUrl, `approval_${agentKey}.png`);
        } catch (err) {
          logger.debug('approval', diagnostic('APPROVAL_MEDIA', { agent: agentKey, result: 'failed', errorCode: diagnosticError(err) }));
        }
      }

      const normalizedOptions = Array.isArray(raw.options)
        ? raw.options.map((o, idx) => ({
            index: Number.isInteger(o.index) ? o.index : idx,
            label: String(o.label || `选项 ${idx + 1}`).slice(0, 80),
            role: o.role || 'other',
          }))
        : [];

      if (existing) {
        const nextSig = JSON.stringify([raw.title, raw.description, normalizedOptions, screenshot?.id || null]);
        if (existing._sig !== nextSig) {
          existing.title = String(raw.title || existing.title).slice(0, 140);
          existing.description = String(raw.description || '').slice(0, 800);
          existing.options = normalizedOptions;
          existing.screenshot = screenshot;
          existing._sig = nextSig;
          changed = true;
        }
        continue;
      }

      const shortId = ++this._seq;
      const entry = {
        shortId,
        key: compositeKey,
        id: rawId,
        agent: agentKey,
        kind: raw.kind || 'tool_approval',
        title: String(raw.title || '请求授权确认').slice(0, 140),
        description: String(raw.description || '').slice(0, 800),
        options: normalizedOptions,
        url: raw.url || null,
        screenshot,
        detectedAt: Number(raw.detectedAt) || Date.now(),
        _sig: JSON.stringify([raw.title, raw.description, normalizedOptions, screenshot?.id || null]),
      };

      this._pendingByKey.set(compositeKey, entry);
      this._pendingByShortId.set(shortId, entry);
      changed = true;
      logger.info('approval', diagnostic('APPROVAL_STATE', { agent: agentKey, shortId, stage: 'detected', kind: Object.hasOwn(KIND_LABELS, entry.kind) ? entry.kind : 'other', count: normalizedOptions.length, hasImage: Boolean(screenshot) }));
      this.emit('added', this._toPublic(entry));
    }

    // Reconcile approvals cleared externally (e.g. user clicked directly in browser)
    for (const [compositeKey, entry] of Array.from(this._pendingByKey.entries())) {
      if (entry.agent !== agentKey) continue;
      if (liveKeys.has(compositeKey)) continue;
      if (this._responding.has(entry.shortId)) continue;
      this._pendingByKey.delete(compositeKey);
      this._pendingByShortId.delete(entry.shortId);
      changed = true;
      logger.info('approval', diagnostic('APPROVAL_STATE', { agent: agentKey, shortId: entry.shortId, stage: 'cleared_in_browser', elapsedMs: Math.max(0, Date.now() - entry.detectedAt) }));
      this.emit('cleared', this._toPublic(entry));
    }

    if (changed) this.emit('change', this.list());
  }

  _toPublic(entry) {
    return {
      shortId: entry.shortId,
      id: entry.id,
      agent: entry.agent,
      agentName: this.config.agents?.[entry.agent]?.display_name || entry.agent,
      kind: entry.kind,
      title: entry.title,
      description: entry.description,
      options: entry.options,
      url: entry.url,
      screenshot: entry.screenshot,
      detectedAt: entry.detectedAt,
      responding: this._responding.has(entry.shortId),
    };
  }

  resolveTarget(target) {
    const all = Array.from(this._pendingByShortId.values()).sort((a, b) => a.shortId - b.shortId);
    if (all.length === 0) {
      throw new Error('当前没有待处理的授权请求');
    }

    if (target == null || String(target).trim() === '') {
      if (all.length === 1) return all[0];
      const ids = all.map((a) => `#${a.shortId}(${this.config.agents?.[a.agent]?.display_name || a.agent})`).join('、');
      throw new Error(`当前有多条待授权项（${ids}），请带上编号，例如 /ok ${all[0].shortId}`);
    }

    const raw = String(target).trim().replace(/^#/, '');
    if (/^\d+$/.test(raw)) {
      const hit = this._pendingByShortId.get(Number(raw));
      if (hit) return hit;
    }

    const byId = all.find((a) => a.id === raw);
    if (byId) return byId;

    const q = raw.toLowerCase();
    const byAgent = all.filter((a) => {
      const cfg = this.config.agents?.[a.agent];
      const names = [a.agent, cfg?.display_name, ...(cfg?.aliases || [])].filter(Boolean).map((s) => s.toLowerCase());
      return names.some((n) => n === q || n.includes(q));
    });
    if (byAgent.length === 1) return byAgent[0];
    if (byAgent.length > 1) {
      throw new Error(`该成员有多条待授权项，请指定编号：${byAgent.map((a) => `#${a.shortId}`).join('、')}`);
    }

    throw new Error(`未找到编号为 ${target} 的待授权请求（可用 /auth 查看列表）`);
  }

  async respond({ target = null, decision = null, optionIndex = null, actor = 'owner' }) {
    const entry = this.resolveTarget(target);
    if (this._responding.has(entry.shortId)) {
      throw new Error(`授权 #${entry.shortId} 正在处理中，请稍候`);
    }

    if (entry.options.length === 0) {
      throw new Error(`授权 #${entry.shortId}（${entry.title}）需要你在浏览器窗口中手动完成登录或验证`);
    }

    const bridge = this.bridges[entry.agent];
    if (!bridge || typeof bridge.respondApproval !== 'function') {
      throw new Error(`Agent ${entry.agent} 的桥接不支持远程审批响应`);
    }

    this._responding.add(entry.shortId);
    this.emit('change', this.list());
    const startedAt = Date.now();
    const trace = (stage, errorCode) => logger[errorCode ? 'warn' : 'info']('approval', diagnostic('APPROVAL_STATE', {
      agent: entry.agent, shortId: entry.shortId, stage, elapsedMs: Date.now() - startedAt, errorCode,
      source: actor === 'web' ? 'web' : 'owner', decision: ['approve','deny','approve_always','always','reject','ok','no'].includes(decision) ? decision : 'option', optionIndex,
    }));
    trace('response_requested');

    try {
      const res = await bridge.respondApproval({
        id: entry.id,
        decision,
        optionIndex,
      });

      this._pendingByKey.delete(entry.key);
      this._pendingByShortId.delete(entry.shortId);
      this._responding.delete(entry.shortId);

      const payload = {
        approval: this._toPublic(entry),
        clickedLabel: res?.clickedLabel || decision || `选项 ${Number(optionIndex) + 1}`,
        followUpReply: String(res?.followUpReply || '').trim(),
        images: Array.isArray(res?.images) ? res.images : [],
        actor,
      };
      trace('resolved');
      this.emit('resolved', payload);
      this.emit('change', this.list());
      // Trigger quick re-poll in case the agent immediately presents a chained approval step
      this._scheduleNext(this.fastPollMs);
      return payload;
    } catch (err) {
      trace('response_failed', diagnosticError(err));
      this._responding.delete(entry.shortId);
      this.emit('change', this.list());
      throw err;
    }
  }

  formatQqNotice(approval) {
    const kindText = KIND_LABELS[approval.kind] || '请求授权确认';
    const lines = [`【需要主人授权 #${approval.shortId}】${approval.agentName} ${kindText}`];
    if (approval.title) lines.push(`操作：${approval.title}`);
    if (approval.description && approval.description !== approval.title) {
      lines.push(approval.description.slice(0, 320));
    }

    if (approval.options.length > 0) {
      lines.push('可选操作：');
      approval.options.forEach((opt, idx) => {
        lines.push(`  ${idx + 1}. ${opt.label}`);
      });
      const idHint = this._pendingByShortId.size > 1 ? ` ${approval.shortId}` : '';
      const hasAlways = approval.options.some((o) => o.role === 'approve_always');
      const tips = [`/ok${idHint} 同意`, `/no${idHint} 拒绝`];
      if (hasAlways) tips.push(`/always${idHint} 始终允许`);
      tips.push(`/pick ${approval.shortId} <序号> 选指定项`);
      lines.push(`回复：${tips.join(' · ')}`);
    } else {
      lines.push('此操作需在浏览器手动完成（如登录/人机验证），完成后会自动清除提醒。');
    }

    return lines.join('\n');
  }

  formatSummaryList() {
    const items = this.list();
    if (items.length === 0) return '[授权中心] 当前没有待处理的授权请求。';
    const blocks = items.map((item) => {
      const opts = item.options.length
        ? item.options.map((o, i) => `${i + 1}.${o.label}`).join(' / ')
        : '需在浏览器手动处理';
      return `#${item.shortId} [${item.agentName}] ${item.title}\n   选项：${opts}`;
    });
    return ['[待处理授权列表]', ...blocks, '操作：/ok [编号] · /no [编号] · /always [编号] · /pick <编号> <序号>'].join('\n');
  }
}
