import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ApprovalManager } from './approval-manager.mjs';
import { normalizeConfig } from './config-store.mjs';
import { logger, diagnostic, diagnosticError } from './logger.mjs';
const routeDiag = (code, fields) => logger.debug('orchestrator', diagnostic(code, fields));
import { TranscriptStore } from './transcript-store.mjs';

const PASS_REGEX =
  /^[\s"'`\[\]【】()（）.。!！,，~～-]*(PASS|SKIP|NO[_\s-]?REPLY|SILENCE|暂不回复|不回复|跳过|略过)[\s"'`\[\]【】()（）.。!！,，~～-]*$/i;

// Matches explicit PASS control tokens when accidentally mixed alongside real reply text
const STRAY_PASS_LINE_RE =
  /^[\s"'`\-]*(?:[\[\]【】()（）]\s*(?:PASS|SKIP|NO[_\s-]?REPLY|SILENCE|暂不回复|不回复|跳过|略过)\s*[\[\]【】()（）]|(?:PASS|NO[_\s-]?REPLY|SILENCE))[\s"'`.。!！,，~～-]*$/i;
const LEADING_BRACKET_PASS_RE =
  /^(?:[\[\]【】]\s*(?:PASS|SKIP|NO[_\s-]?REPLY|SILENCE)\s*[\[\]【】]\s*)+/i;

const DEDUP_MSG_ID_TTL_MS = 5 * 60 * 1000;
const DEDUP_FP_TTL_MS = 5000;
const SELF_SENT_TTL_MS = 30000;
const MAX_PROACTIVE_SEEN_IDS = 200;
const DEFAULT_PROACTIVE_SETTLE_MS = 1200;
const LATE_MEDIA_TTL_MS = 180_000;
const LATE_MEDIA_POLL_MS = 2000;
const MAX_LATE_MEDIA_JOBS = 6;

export function isPassReply(text) {
  if (!text || typeof text !== 'string') return true;
  const cleaned = text.trim();
  return !cleaned || PASS_REGEX.test(cleaned);
}

/**
 * Strips any accidental speaker prefix (e.g. "八千代：" / "[八千代] ") and removes stray
 * `[PASS]` control lines/bubbles when mixed with real reply content (e.g. async follow-up
 * bubbles after an initial `[PASS]`). Pure `[PASS]` replies remain recognized by `isPassReply`.
 */
export function cleanAgentReply(text, displayName) {
  let out = String(text || '').trim();
  if (!out) return '';
  if (PASS_REGEX.test(out)) return out;

  const stripSpeakerPrefix = (s) => {
    if (!displayName) return s;
    const escaped = displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return s.replace(new RegExp(`^(?:\\[?${escaped}\\]?\\s*[:：]\\s*)`, 'i'), '').trim();
  };

  out = stripSpeakerPrefix(out);
  const keptLines = out.split(/\r?\n/).filter((line) => !STRAY_PASS_LINE_RE.test(line));
  out = keptLines
    .join('\n')
    .replace(LEADING_BRACKET_PASS_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  out = stripSpeakerPrefix(out);
  return out;
}

/**
 * Splits long text by paragraph / newline / sentence so QQ never rejects oversized bubbles.
 */
export function splitMessage(text, maxChars = 800) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (maxChars <= 0 || clean.length <= maxChars) return [clean];

  const chunks = [];
  let current = '';

  for (const para of clean.split(/\n{2,}/)) {
    if (!para.trim()) continue;
    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = '';
    }
    if (para.length <= maxChars) {
      current = para;
      continue;
    }
    let rest = para;
    while (rest.length > maxChars) {
      let cut = rest.lastIndexOf('\n', maxChars);
      if (cut < maxChars * 0.4) cut = rest.lastIndexOf('。', maxChars);
      if (cut < maxChars * 0.4) cut = rest.lastIndexOf(' ', maxChars);
      if (cut < maxChars * 0.4) cut = maxChars;
      else cut += 1;
      chunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    current = rest;
  }
  if (current) chunks.push(current);
  return chunks.filter(Boolean);
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function sameProactiveMessage(a, b) {
  return a.role === b.role && a.text === b.text && (!a.id || !b.id || a.id === b.id);
}

/**
 * Find additions within the overlapping history and at its end.
 * Safely re-baselines on cold start, thread URL switches, or completely disjoint histories.
 */
export function diffProactiveMessages(prevState, snapshot) {
  const curr = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
  if (!prevState?.initialized) return { action: 'baseline', newMessages: [] };
  if (prevState.threadUrl && snapshot?.threadUrl && prevState.threadUrl !== snapshot.threadUrl) {
    return { action: 'rebaseline_url', newMessages: [] };
  }
  const prev = Array.isArray(prevState.tail) ? prevState.tail : [];
  if (curr.length === 0) return { action: 'diff', newMessages: [] };
  if (prev.length === 0) return { action: 'diff', newMessages: curr };

  // Prefer native message IDs (e.g. Meta Muse data-message-id) when present on every item.
  const seenIds = prevState.seenIds;
  if (seenIds?.size > 0 && curr.every((m) => Boolean(m.id))) {
    // Muse can hydrate a reminder between two already observed rows. Only the
    // prefix before the first overlapping row is older, upward-loaded history.
    const previousIds = new Set(prev.map(m => m.id));
    const first = curr.findIndex(m => previousIds.has(m.id));
    if (first < 0) return { action: 'rebaseline_disjoint', newMessages: [] };
    const last = curr.findLastIndex(m => previousIds.has(m.id));
    const newMessages = [];
    let insertedCount = 0;
    // The first overlap can itself be an unacknowledged reminder.
    for (let i = first; i < curr.length; i++) {
      if (seenIds.has(curr[i].id)) continue;
      if (i < last && !previousIds.has(curr[i].id)) insertedCount++;
      newMessages.push(curr[i]);
    }
    return { action: 'diff', newMessages, insertedCount };
  }

  // Sequence-overlap matching for ID-less DOMs (e.g. Gemini /agent).
  // 1. Full previous tail embedded inside curr (handles unchanged, normal appends, and upward hydration).
  for (let start = curr.length - prev.length; start >= 0; start -= 1) {
    if (prev.every((m, j) => sameProactiveMessage(m, curr[start + j]))) {
      return { action: 'diff', newMessages: curr.slice(start + prev.length) };
    }
  }

  // 2. Longest suffix of prev matching a prefix of curr (handles sliding max-N windows).
  for (let k = Math.min(prev.length, curr.length); k >= 1; k -= 1) {
    const offset = prev.length - k;
    if (curr.slice(0, k).every((m, j) => sameProactiveMessage(prev[offset + j], m))) {
      return { action: 'diff', newMessages: curr.slice(k) };
    }
  }

  return prev.length === 1 && curr.length === 1
    ? { action: 'diff', newMessages: curr }
    : { action: 'rebaseline_disjoint', newMessages: [] };
}

export class GroupOrchestrator extends EventEmitter {
  constructor({
    config,
    onebot,
    bridges,
    transcriptPath = null,
    mirrorLegacyTranscript = true,
    mediaStore = null,
    approvalManager = null,
    proactiveSettleMs = DEFAULT_PROACTIVE_SETTLE_MS,
  }) {
    super();
    this.config = normalizeConfig(config);
    this.onebot = onebot;
    this.bridges = bridges;
    this.mediaStore = mediaStore;
    this.proactiveSettleMs = Math.max(0, Number(proactiveSettleMs) || 0);
    this.transcriptStore = new TranscriptStore(transcriptPath, {
      getScope: () => ({ ownerQq: this.config.qq.owner_qq, groupId: this.config.qq.group_id }),
      mirrorLegacy: mirrorLegacyTranscript,
    });
    this.approvals =
      approvalManager ||
      new ApprovalManager({
        config: this.config,
        bridges: this.bridges,
        mediaStore: this.mediaStore,
      });

    this.agentKeys = Object.keys(this.config.agents);
    this.unread = {};
    this._proactiveState = {};
    this._turnQueues = {};
    this._thinkingCounts = {};
    this._deliveringCounts = {};
    this._inTurnQueueCounts = {};
    this._activeTurnWork = 0;
    this._activeIncoming = 0;
    this._controlShutdownPending = false;
    this._resetConfirmation = null;
    this._lateMediaJobs = new Map();
    for (const k of this.agentKeys) {
      this.unread[k] = [];
      this._proactiveState[k] = this._createProactiveState();
      this._turnQueues[k] = Promise.resolve();
      this._thinkingCounts[k] = 0;
      this._deliveringCounts[k] = 0;
      this._inTurnQueueCounts[k] = 0;
    }

    this._unreadSeq = 0;
    // No automatic replay after restart. A persisted in-flight send may already be on the native site.
    for (const entry of this.transcriptStore.pendingEntries()) {
      let recovered = false;
      for (const delivery of Object.values(entry.deliveries || {})) {
        if (delivery.state === 'queued' || delivery.state === 'sending') {
          delivery.code = 'HUB_RESTARTED';
          delivery.state = delivery.state === 'sending' ? 'unknown' : 'not_sent';
          delivery.updatedAt = Date.now();
          recovered = true;
        }
      }
      if (recovered) this.transcriptStore.update([entry], { strict: true });
    }
    this.botHops = 0;
    this.conversationEpoch = 0;
    this.alternateIdx = 0;

    // Cross-bot deduplication & self-echo suppression
    this.seenMessageIds = new Map();
    this.seenFingerprints = new Map(); // fp -> Array<{ viaBots: Set<string>, ts: number }>
    this.selfSentFingerprints = [];
    this.selfSentMessageIds = new Map();

    // Human message debounce state
    this._debounceTimer = null;
    this._pendingHumanMentions = new Set();

    // Proactive polling state
    this._pollTimers = [];
    this._pollBootstrapTimers = [];
    this._pollGeneration = 0;
    this._stopped = false;

    this.onebot.on('group_message', (evt) => {
      if (this._stopped) return;
      this.handleIncomingGroupMessage(evt).catch((err) => {
        this.recordSystemNotice(`处理 QQ 消息异常: ${err.message}`, 'error');
      });
    });

    this.approvals.on('added', (approval) => {
      this._withTurnWork(() => this._handleApprovalAdded(approval)).catch((err) => {
        logger.warn('approval', diagnostic('APPROVAL_NOTICE', { result:'error', reasonCode:'NOTICE_FAILED' }));
      });
    });
    this.approvals.on('resolved', (payload) => {
      this._withTurnWork(() => this._handleApprovalResolved(payload)).catch((err) => {
        logger.warn('approval', diagnostic('APPROVAL_NOTICE', { result:'error', reasonCode:'RESULT_NOTICE_FAILED' }));
      });
    });
    this.approvals.on('cleared', (approval) => {
      if (this._stopped) return;
      this.recordSystemNotice(`授权 #${approval.shortId}（${approval.agentName}）已在浏览器端完成或关闭`, 'info');
      this._emitEvent('state', this.getState());
    });
    this.approvals.on('change', () => {
      if (this._stopped) return;
      this._emitEvent('state', this.getState());
    });
  }

  startApprovalMonitor() {
    this.approvals.start();
  }

  _canTryQq(key) {
    const link = this.onebot.getStatus()[key];
    // Unknown status on older adapters must not disable normal delivery.
    return link?.connected && link.qqOnline !== false;
  }

  async _sendHubQqNotice(preferredAgentKey, text, images = []) {
    const senderKey =
      (preferredAgentKey && this._canTryQq(preferredAgentKey) ? preferredAgentKey : null) ||
      this.agentKeys.find((k) => this._canTryQq(k));
    if (!senderKey) return false;

    const sendableImages = (images || [])
      .map((img) => (img?.id && this.mediaStore ? this.mediaStore.resolveFile(img.id) : null))
      .filter(Boolean);

    if (text) this._recordSelfSent(senderKey, text);
    if (sendableImages.length > 0) {
      this._recordSelfSent(senderKey, `${text}${'[图片]'.repeat(sendableImages.length)}`);
    }

    try {
      const res = await this.onebot.sendGroupMessage(
        senderKey,
        this.config.qq.group_id,
        text,
        this.config.qq.owner_qq || null,
        sendableImages,
      );
      if (res?.message_id != null) {
        this._recordSelfSentMessageId(String(res.message_id));
      }
      return true;
    } catch (err) {
      logger.warn('approval', diagnostic('QQ_FORWARD', { agent: senderKey, result:'error', reasonCode:'APPROVAL_NOTICE_FAILED' }));
      return false;
    }
  }

  async _handleApprovalAdded(approval) {
    const notice = this.approvals.formatQqNotice(approval);
    this.recordSystemNotice(`待授权 #${approval.shortId} · ${approval.agentName}：${approval.title}`, 'warn');
    await this._sendHubQqNotice(approval.agent, notice, approval.screenshot ? [approval.screenshot] : []);
    this._emitEvent('state', this.getState());
  }

  async _handleApprovalResolved({ approval, clickedLabel, followUpReply, images, actor }) {
    this._inTurnQueueCounts[approval.agent] = (this._inTurnQueueCounts[approval.agent] || 0) + 1;
    try {
      const actorText = actor === 'qq' ? 'QQ 群指令' : '控制台';
      const doneMsg = `[授权中心] 已通过${actorText}为 ${approval.agentName} 处理 #${approval.shortId}：${clickedLabel}`;
      this.recordSystemNotice(doneMsg, 'info');
      if (actor !== 'qq') {
        await this._sendHubQqNotice(approval.agent, doneMsg);
      }

      const cleanedFollowUp = cleanAgentReply(followUpReply, approval.agentName);
      this._recordHandledAssistantTurn(approval.agent, followUpReply, cleanedFollowUp);
      const hasImgs = Array.isArray(images) && images.length > 0;
      if ((cleanedFollowUp && !isPassReply(cleanedFollowUp)) || hasImgs) {
        await this._deliverAgentReply(approval.agent, cleanedFollowUp, {
          source: 'approval_followup',
          allowFollowUp: false,
          isBotToBotTurn: false,
          epoch: this.conversationEpoch,
          images: hasImgs ? images : [],
        });
      }
      await this._syncProactiveBaselineAfterTurn(approval.agent);
    } finally {
      this._inTurnQueueCounts[approval.agent] = Math.max(0, (this._inTurnQueueCounts[approval.agent] || 0) - 1);
    }
  }

  get transcript() {
    return this.transcriptStore.entries;
  }

  set transcript(list) {
    this.transcriptStore.replace(list);
  }

  _createProactiveState() {
    return {
      initialized: false,
      threadUrl: null,
      seenIds: new Set(),
      tail: [],
      pendingEchoes: new Set(),
      polling: false,
    };
  }

  _resetProactiveState(agentKey) {
    this._proactiveState[agentKey] = this._createProactiveState();
  }

  _commitProactiveState(agentKey, snapshot, deferredIds = new Set()) {
    const state = this._proactiveState[agentKey];
    state.initialized = true;
    if (snapshot.threadUrl) state.threadUrl = snapshot.threadUrl;
    state.tail = snapshot.messages.slice(-50);
    state.pendingEchoes.clear();
    for (const m of snapshot.messages) {
      if (m.id && !deferredIds.has(m.id)) state.seenIds.add(m.id);
    }
    while (state.seenIds.size > MAX_PROACTIVE_SEEN_IDS) {
      state.seenIds.delete(state.seenIds.values().next().value);
    }
  }

  _recordHandledAssistantTurn(agentKey, rawText, cleanedText) {
    if (!this._hasProactiveSource(agentKey)) return;
    const echoes = this._proactiveState[agentKey].pendingEchoes;
    for (const src of [rawText, cleanedText]) {
      const trimmed = String(src || '').trim();
      if (trimmed) echoes.add(`\n\n${trimmed}\n\n`);
    }
  }

  _matchesHandledTurn(agentKey, rawText, cleanedText) {
    if (this._matchesSelfSent(agentKey, rawText) || (cleanedText && this._matchesSelfSent(agentKey, cleanedText))) {
      return true;
    }
    // Bridges join bubbles with blank lines. A single bubble may itself contain paragraphs.
    for (const reply of this._proactiveState[agentKey].pendingEchoes) {
      if (reply.includes(`\n\n${rawText}\n\n`) || reply.includes(`\n\n${cleanedText}\n\n`)) return true;
    }
    return false;
  }

  _hasProactiveSource(agentKey) {
    const poll = this.config.agents[agentKey]?.proactive_poll;
    const bridge = this.bridges[agentKey];
    return Boolean(poll?.enabled && bridge?.fetchProactiveSnapshot && (bridge.resolveProactiveEndpoint?.() || poll.endpoint));
  }

  async _syncProactiveBaselineAfterTurn(agentKey) {
    if (this._stopped || this._controlShutdownPending || !this._hasProactiveSource(agentKey)) return;
    const state = this._proactiveState[agentKey];
    const snap = await this.bridges[agentKey].fetchProactiveSnapshot('after_turn');
    if (snap && !snap.generating && state === this._proactiveState[agentKey]) {
      this._inspectProactiveSnapshot(agentKey, snap, 'after_turn');
    }
  }

  _canRunProactivePoll(agentKey, state) {
    const bridge = this.bridges[agentKey];
    if (this._stopped || this._controlShutdownPending || state !== this._proactiveState[agentKey]) return false;
    let reasonCode;
    if (this.config.routing.paused) reasonCode = 'PAUSED';
    else if (bridge.isBusy || bridge.isReloadingExtension) reasonCode = 'BRIDGE_BUSY';
    else if (this._thinkingCounts[agentKey] || this._deliveringCounts[agentKey] || this._inTurnQueueCounts[agentKey]) reasonCode = 'TURN_ACTIVE';
    else if (this._activeIncoming || this._debounceTimer) reasonCode = 'INCOMING';
    else if (this.approvals.list().some(a => a.agent === agentKey)) reasonCode = 'APPROVAL';
    if (!reasonCode) return true;
    routeDiag('PROACTIVE_POLL', { agent: agentKey, stage: 'skipped', reasonCode });
    return false;
  }

  _clearPollTimers() {
    for (const t of this._pollTimers) clearInterval(t);
    this._pollTimers = [];
    for (const t of this._pollBootstrapTimers) clearTimeout(t);
    this._pollBootstrapTimers = [];
  }

  startProactivePollers() {
    this._clearPollTimers();
    const gen = ++this._pollGeneration;

    for (const agentKey of this.agentKeys) {
      if (!this._hasProactiveSource(agentKey)) {
        this._resetProactiveState(agentKey);
        continue;
      }

      const poll = this.config.agents[agentKey].proactive_poll;
      const bridge = this.bridges[agentKey];
      const state = this._proactiveState[agentKey];

      const logFailure = err => logger.error('orchestrator', diagnostic('PROACTIVE_POLL', {
        agent: agentKey, stage: 'failed', errorCode: diagnosticError(err),
      }));

      if (!state.initialized) {
        const bootstrap = () => {
          if (this._stopped || gen !== this._pollGeneration || state.initialized) return;
          bridge.fetchProactiveSnapshot('bootstrap').then((snap) => {
            if (!this._stopped && gen === this._pollGeneration && !state.initialized && snap && !snap.generating) {
              this._inspectProactiveSnapshot(agentKey, snap, 'bootstrap');
            }
          }).catch(logFailure);
        };
        bootstrap();
        const retry = setTimeout(bootstrap, 3000);
        retry.unref?.();
        this._pollBootstrapTimers.push(retry);
      }

      const intervalMs = Math.max(5000, poll.interval_ms || 15000);
      const timer = setInterval(() => {
        this._pollAgentProactive(agentKey).catch(logFailure);
      }, intervalMs);
      timer.unref?.();
      this._pollTimers.push(timer);
    }
  }

  _inspectProactiveSnapshot(agentKey, snap, stage) {
    const state = this._proactiveState[agentKey];
    const diff = diffProactiveMessages(state, snap);
    if (diff.action !== 'diff') {
      state.seenIds.clear();
      this._commitProactiveState(agentKey, snap);
      routeDiag('PROACTIVE_POLL', { agent: agentKey, stage, result: diff.action, count: snap.messages.length });
      return [];
    }
    const displayName = this.config.agents[agentKey].display_name;
    const deliverable = [];
    let passCount = 0, echoCount = 0;
    for (const m of diff.newMessages) {
      if (m.role !== 'assistant') continue;
      const cleaned = cleanAgentReply(m.text, displayName);
      if (isPassReply(cleaned)) { passCount++; continue; }
      if (this._matchesHandledTurn(agentKey, m.text, cleaned)) { echoCount++; continue; }
      deliverable.push({ id: m.id, raw: m.text, cleaned });
    }
    routeDiag('PROACTIVE_POLL', {
      agent: agentKey, stage, count: diff.newMessages.length, insertedCount: diff.insertedCount,
      passCount, echoCount, pendingCount: deliverable.length,
    });

    // A turn may end with both its own reply and an unrelated reminder on screen.
    // With native IDs advance the window but leave the reminder unread. Without
    // IDs retain the original sequence and echo filter for the next stable poll.
    if (stage === 'after_turn' && deliverable.length && snap.messages.every(m => m.id)) {
      this._commitProactiveState(agentKey, snap, new Set(deliverable.map(m => m.id)));
    } else if (!deliverable.length && diff.newMessages.length) {
      this._commitProactiveState(agentKey, snap);
    }
    return deliverable;
  }

  async _pollAgentProactive(agentKey) {
    const state = this._proactiveState[agentKey];
    if (state.polling || !this._canRunProactivePoll(agentKey, state)) return;
    state.polling = true;
    let confirmedSnap;
    try {
      let previous;
      for (let attempt = 0; attempt <= 3; attempt++) {
        if (attempt) {
          await sleep(this.proactiveSettleMs);
          if (!this._canRunProactivePoll(agentKey, state)) return;
        }
        const stage = attempt ? 'settle' : 'poll';
        const snap = await this.bridges[agentKey].fetchProactiveSnapshot(stage);
        if (!snap || snap.generating || !this._canRunProactivePoll(agentKey, state)) return;
        const current = this._inspectProactiveSnapshot(agentKey, snap, stage);
        if (!current.length) return;
        if (!this.proactiveSettleMs || (previous?.length === current.length &&
            current.every((m, i) => m.id === previous[i].id && m.raw === previous[i].raw))) {
          confirmedSnap = snap;
          break;
        }
        previous = current;
      }
    } finally {
      state.polling = false;
    }
    if (!confirmedSnap) {
      routeDiag('PROACTIVE_POLL', { agent: agentKey, stage: 'skipped', reasonCode: 'UNSTABLE' });
      return;
    }

    const publishTask = this._turnQueues[agentKey].then(() => this._publishProactiveBatch(agentKey, confirmedSnap, state));
    this._turnQueues[agentKey] = publishTask.catch(() => {});
    const outcome = await publishTask;
    if (outcome?.followUpKey && !this._stopped && !this._controlShutdownPending && !this.config.routing.paused && outcome.epoch === this.conversationEpoch) {
      await this._runAgentTurn(outcome.followUpKey, {
        required: false,
        allowFollowUp: true,
        isBotToBotTurn: true,
        epoch: outcome.epoch,
      });
    }
  }

  async _publishProactiveBatch(agentKey, stableSnap, state) {
    if (!this._canRunProactivePoll(agentKey, state)) return null;
    const finalDeliverable = this._inspectProactiveSnapshot(agentKey, stableSnap, 'publish');
    if (!finalDeliverable.length) return null;

    return this._withTurnWork(async () => {
      this._commitProactiveState(agentKey, stableSnap);
      this.botHops = 0;
      const epoch = this.conversationEpoch;
      const displayName = this.config.agents[agentKey].display_name;
      logger.info('orchestrator', diagnostic('PROACTIVE_POLL', { agent: agentKey, stage: 'captured', count: finalDeliverable.length }));
      this.recordSystemNotice(
        `捕获到 ${displayName} 的${finalDeliverable.length > 1 ? ` ${finalDeliverable.length} 条` : ''}主动消息，准备转发到群里`,
        'info',
      );
      let followUpKey = null;
      for (let i = 0; i < finalDeliverable.length; i += 1) {
        const result = await this._deliverAgentReply(agentKey, finalDeliverable[i].cleaned, {
          source: 'proactive_poll',
          allowFollowUp: i === finalDeliverable.length - 1,
          isBotToBotTurn: false,
          epoch,
        });
        if (result.followUpKey) followUpKey = result.followUpKey;
      }
      return { followUpKey, epoch };
    });
  }

  // A model may have finished while its reply is still being sent to QQ. Track the
  // whole queued turn (and approval follow-up), not only the model thinking flag.
  async _withTurnWork(work) {
    if (this._stopped || this._controlShutdownPending) return;
    if (this._activeTurnWork++ === 0) this._emitEvent('state', this.getState());
    try { return await work(); }
    finally {
      if (--this._activeTurnWork === 0) {
        if (this._stopped) this.transcriptStore.close();
        else this._emitEvent('state', this.getState());
      }
    }
  }

  extensionReloadBlocker() {
    return this.controlActionBlocker('reload');
  }

  controlActionBlocker(action, { incomingAllowance = 0 } = {}) {
    if (this._stopped || this._controlShutdownPending) return '中枢正在关闭';
    if (this._activeIncoming > incomingAllowance || this._activeTurnWork ||
        Object.values(this._thinkingCounts).some(n => n > 0) ||
        Object.values(this.bridges).some(b => b?.isBusy || b?.isReloadingExtension)) {
      return '群聊正在处理消息、发送回复或重载插件，请等待本轮完成';
    }
    if (this.approvals.list().length) return '还有待处理的 Agent 授权，请先完成审批';
    // Durable sending without a terminal receipt is still in flight even if a volatile flag was lost.
    // Historical terminal unknown rows are never replayed, and must not permanently disable controls.
    if (this.transcriptStore.hasSendingInScope()) return '还有未完成的消息发送，请等待送达状态确认';
    return action === 'reset' ? null : this._queuedDispatchBlocker() || (action === 'clear' ? this._unreadClearBlocker() : null);
  }

  _queuedDispatchBlocker() {
    return this._debounceTimer || this._pendingHumanMentions.size ? '群聊还有等待调度的消息，请等待本轮完成，或先暂停再操作' : null;
  }

  _unreadClearBlocker() {
    // Clearing history would orphan references in unread queues. Let the owner
    // explicitly choose the separate reset operation before deleting those records.
    return Object.values(this.unread).some(items => items.length) ? '当前仍有未读上下文，请先重置互聊轮数与未读队列，再清空历史' : null;
  }

  beginControlledShutdown() {
    this._controlShutdownPending = true;
    this._cancelLateMedia('HUB_SHUTDOWN');
  }

  stop() {
    this._stopped = true;
    this._cancelLateMedia('HUB_SHUTDOWN');
    this._pollGeneration += 1;
    this.approvals.stop();
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    this._clearPollTimers();
    this.transcriptStore.flushSync();
    if (!this._activeTurnWork) this.transcriptStore.close();
  }

  clearTranscript() {
    this._cancelLateMedia('HISTORY_CLEARED');
    this.transcriptStore.clear();
    this._emitEvent('state', this.getState());
  }

  historyScopeChanged(previousScope) {
    this._cancelLateMedia('ROUTING_CHANGED');
    this._resetConfirmation = null;
    // The HTTP scope change is rejected while turns are active. Persist abandoned old
    // queued rows as not-sent without modifying any unrelated historical scope.
    for (const entry of this.transcriptStore.pendingEntries()) {
      if (entry.historyScope?.ownerQq !== previousScope.ownerQq || entry.historyScope?.groupId !== previousScope.groupId) continue;
      for (const d of Object.values(entry.deliveries || {})) {
        if (d.state === 'queued' || d.state === 'sending') {
          d.state = d.state === 'queued' ? 'not_sent' : 'unknown';
          d.code = 'ROUTING_CHANGED';
          d.updatedAt = Date.now();
        }
      }
      this.transcriptStore.update([entry], { strict: true });
    }
    this._cancelPendingDispatch();
    this.conversationEpoch += 1;
    this.botHops = 0;
    for (const k of this.agentKeys) {
      this.unread[k] = [];
      this._resetProactiveState(k);
    }
    this.seenMessageIds.clear();
    this.seenFingerprints.clear();
    this.selfSentMessageIds.clear();
    this.selfSentFingerprints = [];
  }

  getState({ includeTranscript = true } = {}) {
    const history = includeTranscript
      ? this.transcriptStore.page()
      : (() => {
          const meta = this.transcriptStore.compactMeta();
          return {
            entries: meta.isEmpty ? [] : undefined,
            hasMore: meta.hasMore,
            historyVersion: meta.historyVersion,
          };
        })();
    const resetBlocker = this.controlActionBlocker('reset');
    const normalBlocker = resetBlocker || this._queuedDispatchBlocker();
    const agents = {};
    for (const k of this.agentKeys) {
      agents[k] = {
        display_name: this.config.agents[k].display_name,
        qq: this.config.agents[k].qq,
        openai_base_url: this.config.agents[k].openai_base_url,
        proactive_poll_enabled: Boolean(this.config.agents[k].proactive_poll?.enabled),
        busy: Boolean(this.bridges[k]?.isBusy || this._thinkingCounts[k] > 0 || this._deliveringCounts[k] > 0),
        replying: this._thinkingCounts[k] > 0 || this._deliveringCounts[k] > 0,
        reloading_extension: Boolean(this.bridges[k]?.isReloadingExtension),
        unread_count: this.unread[k]?.length || 0,
        health: this.bridges[k]?.lastHealth || { ok: false, detail: '未知' },
      };
    }
    const state = {
      qq: {
        group_id: this.config.qq.group_id,
        owner_qq: this.config.qq.owner_qq,
        owner_name: this.config.qq.owner_name,
        napcat_mode: this.config.qq.napcat_mode,
        connections: this.onebot.getStatus(),
      },
      agents,
      routing: { ...this.config.routing },
      runtime: {
        bot_hops: this.botHops,
        conversation_epoch: this.conversationEpoch,
        extension_reload_blocker: normalBlocker,
        control_blockers: { clear: normalBlocker || this._unreadClearBlocker(), reset: resetBlocker, shutdown: normalBlocker },
      },
      approvals: this.approvals.list(),
      historyHasMore: history.hasMore,
      historyVersion: history.historyVersion,
    };
    if (history.entries !== undefined) state.transcript = history.entries;
    return state;
  }

  updateRouting(patch) {
    const r = this.config.routing;
    const wasPaused = r.paused;
    const validResponders = new Set(['alternate', ...this.agentKeys]);

    if (typeof patch.paused === 'boolean') r.paused = patch.paused;
    if (typeof patch.proactive_bot_to_bot === 'boolean') r.proactive_bot_to_bot = patch.proactive_bot_to_bot;
    if (patch.max_bot_hops != null && Number.isFinite(Number(patch.max_bot_hops))) {
      r.max_bot_hops = Math.max(0, Math.min(20, Math.floor(Number(patch.max_bot_hops))));
    }
    if (validResponders.has(patch.default_first_responder)) {
      r.default_first_responder = patch.default_first_responder;
    }
    if (patch.debounce_ms != null && Number.isFinite(Number(patch.debounce_ms))) {
      r.debounce_ms = Math.max(0, Math.min(15000, Math.floor(Number(patch.debounce_ms))));
    }

    if (!wasPaused && r.paused) {
      this._cancelLateMedia('PAUSED');
      this._cancelPendingDispatch();
      this.conversationEpoch += 1;
    }
    this._emitEvent('state', this.getState());
  }

  _cancelPendingDispatch() {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    this._pendingHumanMentions.clear();
  }

  resetConversation() {
    this._cancelLateMedia('QUEUE_RESET');
    this.conversationEpoch += 1;
    this.botHops = 0;
    this._cancelPendingDispatch();
    for (const k of this.agentKeys) {
      const queued = this._deliveryEntries(k, this.unread[k]).filter(e => e.deliveries[k].state === 'queued');
      this._updateDeliveries(queued, k, { state: 'not_sent', code: 'QUEUE_RESET' });
      this.unread[k] = [];
    }
    this.recordSystemNotice('已重置互聊轮数与未读队列', 'info');
    this._emitEvent('state', this.getState());
  }

  /**
   * Entry point for simulated owner messages from the local Web Dashboard.
   */
  async handleSimulatedOwnerMessage(text, images = [], onAccepted = null) {
    const clean = String(text || '').trim();
    const imgList = Array.isArray(images) ? images : [];
    if (!clean && imgList.length === 0) return;
    await this.handleIncomingGroupMessage({
      viaBot: 'simulator',
      groupId: this.config.qq.group_id,
      userId: this.config.qq.owner_qq,
      messageId: `sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      senderName: this.config.qq.owner_name,
      text: clean || '[图片]',
      atTargets: [],
      hasMedia: imgList.length > 0,
      images: imgList,
      timestamp: Date.now(),
      isSimulated: true,
      onAccepted,
    });
  }

  async manualTriggerAgent(agentKey, customHint = '') {
    if (!this.bridges[agentKey]) {
      throw new Error(`未知 Agent: ${agentKey}`);
    }
    if (customHint && customHint.trim()) {
      this._pushUnread(agentKey, {
        senderRole: 'owner',
        senderName: this.config.qq.owner_name,
        text: customHint.trim(),
        timestamp: Date.now(),
      });
    } else if (this.unread[agentKey].length === 0) {
      // Tracked owner messages must only be intentionally retried, never pulled from history as a new send.
      const recent = this.transcriptStore.entries.filter((m) => m.role !== 'system' && !m.deliveries).slice(-2);
      for (const item of recent) {
        this._pushUnread(agentKey, {
          senderRole: item.role,
          senderName: item.senderName,
          text: item.text,
          timestamp: item.timestamp,
        });
      }
    }
    if (this.unread[agentKey].length === 0) {
      this._pushUnread(agentKey, {
        senderRole: 'owner',
        senderName: this.config.qq.owner_name,
        text: '（点名让你在群里主动打个招呼或接一下话）',
        timestamp: Date.now(),
      });
    }

    this._cancelPendingDispatch();
    this.botHops = 0;
    this.conversationEpoch += 1;
    await this._runAgentTurn(agentKey, {
      required: true,
      allowFollowUp: true,
      isBotToBotTurn: false,
      epoch: this.conversationEpoch,
    });
  }

  async _normalizeIncomingImages(rawImages) {
    if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
    const out = [];
    for (const item of rawImages.slice(0, 4)) {
      if (item && typeof item === 'object' && item.id && item.url) {
        out.push(item);
      } else if (typeof item === 'string' && /^https?:\/\//i.test(item) && this.mediaStore) {
        try {
          out.push(await this.mediaStore.saveFromUrl(item));
        } catch (err) {
          logger.warn('orchestrator', diagnostic('MEDIA_INBOUND', { result:'error', reasonCode:'FETCH_FAILED' }));
        }
      }
    }
    return out;
  }

  async handleIncomingGroupMessage(evt) {
    if (this._stopped || this._controlShutdownPending) return;
    this._activeIncoming += 1;
    try { return await this._handleIncomingGroupMessage(evt); }
    finally {
      this._activeIncoming -= 1;
      if (!this._stopped && !this._controlShutdownPending) this._emitEvent('state', this.getState());
    }
  }

  async _handleIncomingGroupMessage(evt) {
    if (this._stopped || this._controlShutdownPending) return;
    const originalOwner = this.config.qq.owner_qq, originalGroup = this.config.qq.group_id;
    const source = evt.isSimulated ? 'simulator' : 'qq';
    if (Number(evt.groupId) !== originalGroup) { routeDiag('MESSAGE_INGRESS',{source,result:'ignored',reasonCode:'GROUP_MISMATCH'}); return; }
    const rawImages = Array.isArray(evt.images) ? evt.images : [];
    const text = String(evt.text || '').trim() || (rawImages.length > 0 ? '[图片]' : '');
    if (!text) { routeDiag('MESSAGE_INGRESS',{source,result:'ignored',reasonCode:'EMPTY'}); return; }
    routeDiag('MESSAGE_INGRESS',{source,stage:'received',imageCount:rawImages.length,textLength:text.length});
    if (this._isDuplicateEvent({ ...evt, text })) { routeDiag('MESSAGE_INGRESS',{source,result:'ignored',reasonCode:'DUPLICATE'}); return; }

    const senderRole = this._identifySenderRole(evt.userId);
    // Suppress cross-echo of messages our own orchestrator just sent via NapCat
    if (senderRole !== 'owner' && senderRole !== 'other') {
      if (this._matchesSelfSent(senderRole, text, evt.messageId)) { routeDiag('MESSAGE_INGRESS',{source,agent:senderRole,result:'ignored',reasonCode:'SELF_ECHO'}); return; }
    }

    const images = await this._normalizeIncomingImages(rawImages);
    if (rawImages.length) routeDiag('MEDIA_INBOUND',{source,stage:'normalized',count:rawImages.length,imageCount:images.length});
    if (this._stopped || this._controlShutdownPending || originalGroup !== this.config.qq.group_id || originalOwner !== this.config.qq.owner_qq) return;
    const senderName = this._resolveSenderName(senderRole, evt.senderName);

    // Alt QQ account sent a message externally (not via orchestrator)
    if (senderRole !== 'owner' && senderRole !== 'other') {
      this._recordTranscript({
        role: senderRole,
        senderName,
        senderQq: evt.userId || null,
        text,
        images,
        timestamp: evt.timestamp,
        source: evt.isSimulated ? 'simulator' : 'qq_external',
      });
      this._pushUnreadToOthers(senderRole, {
        senderRole,
        senderName,
        text,
        images,
        timestamp: evt.timestamp,
      });
      if (!this.config.routing.paused && this.config.routing.proactive_bot_to_bot) {
        const otherKey = this._getOtherAgentKey(senderRole);
        if (otherKey && this.botHops < this.config.routing.max_bot_hops) {
          this._runAgentTurn(otherKey, {
            required: false,
            allowFollowUp: true,
            isBotToBotTurn: true,
            epoch: this.conversationEpoch,
          }).catch((err) => this.recordSystemNotice(err.message, 'error'));
        }
      }
      return;
    }

    // Owner slash commands execute immediately and are never forwarded to agents
    if (senderRole === 'owner' && text.startsWith('/') && images.length === 0) {
      if (await this._handleSlashCommand(text, evt.isSimulated)) { routeDiag('MESSAGE_INGRESS',{source,result:'handled',reasonCode:'OWNER_COMMAND'}); evt.onAccepted?.(null); return; }
    }

    const deliveryId = senderRole === 'owner' ? randomUUID() : null;
    const entry = {
      role: senderRole,
      senderName,
      senderQq: evt.userId || null,
      text,
      images,
      timestamp: evt.timestamp,
      source: evt.isSimulated ? 'simulator' : 'qq',
      ...(deliveryId ? { id: deliveryId, groupId: this.config.qq.group_id, deliveries: Object.fromEntries(this.agentKeys.map(k => [k, { state: 'queued', attempt: 0, updatedAt: Date.now() }])) } : {}),
    };
    if (deliveryId) {
      this.transcriptStore.append(entry);
      // The web acknowledgement and any later native submission are contingent on a durable record.
      this.transcriptStore.flushSync({ strict: true });
      routeDiag('MESSAGE_STORED',{messageId:deliveryId,historySeq:entry.historySeq,source,imageCount:images.length,textLength:text.length});
      this._emitEvent('message', entry);
    } else this._recordTranscript(entry);
    evt.onAccepted?.(deliveryId);

    for (const k of this.agentKeys) {
      this._pushUnread(k, {
        senderRole,
        senderName,
        text,
        images,
        timestamp: evt.timestamp,
        ...(deliveryId ? { deliveryId } : {}),
      });
    }

    if (this.config.routing.paused) {
      routeDiag('ROUTE_DECISION',{messageId:deliveryId,source,result:'queued',reasonCode:'PAUSED'});
      this.recordSystemNotice('当前处于暂停状态，消息已记录到未读缓冲但未触发回复', 'info');
      return;
    }

    this.botHops = 0;
    this.conversationEpoch += 1;

    for (const k of this._detectMentions(text, evt.atTargets)) {
      this._pendingHumanMentions.add(k);
    }

    const debounceMs = this.config.routing.debounce_ms;
    routeDiag('ROUTE_DECISION',{messageId:deliveryId,source,stage:'scheduled',targetCount:this._pendingHumanMentions.size,elapsedMs:debounceMs});
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    if (debounceMs === 0) {
      await this._flushHumanTurn();
    } else {
      this._debounceTimer = setTimeout(() => {
        this._flushHumanTurn().catch((err) => this.recordSystemNotice(err.message, 'error'));
      }, debounceMs);
    }
  }

  async _flushHumanTurn() {
    this._debounceTimer = null;
    const mentions = Array.from(this._pendingHumanMentions);
    this._pendingHumanMentions.clear();

    if (this.config.routing.paused || this._stopped) return;
    const epoch = this.conversationEpoch;

    if (mentions.length === 1) {
      routeDiag('ROUTE_DECISION',{agent:mentions[0],stage:'selected',reasonCode:'MENTION'});
      await this._runAgentTurn(mentions[0], {
        required: true,
        allowFollowUp: true,
        isBotToBotTurn: false,
        followUpOwnerDirected: true,
        epoch,
      });
      return;
    }

    const ordered = this._pickOrderedAgents();
    if (ordered[0]) routeDiag('ROUTE_DECISION',{agent:ordered[0],stage:'selected',reasonCode:mentions.length>=2?'BOTH_MENTIONED':'DEFAULT',targetCount:mentions.length>=2?2:1});
    if (mentions.length >= 2) {
      await this._runAgentTurn(ordered[0], {
        required: true,
        allowFollowUp: false,
        isBotToBotTurn: false,
        epoch,
      });
      if (ordered[1] && epoch === this.conversationEpoch && !this.config.routing.paused) {
        await this._runAgentTurn(ordered[1], {
          required: true,
          allowFollowUp: true,
          isBotToBotTurn: false,
          epoch,
        });
      }
      return;
    }

    if (ordered[0]) {
      await this._runAgentTurn(ordered[0], {
        required: true,
        allowFollowUp: true,
        isBotToBotTurn: false,
        epoch,
      });
    }
  }

  async _runAgentTurn(agentKey, opts) {
    return this._withTurnWork(async () => {
    routeDiag('TURN_QUEUE',{agent:agentKey,stage:'queued',mode:opts.retryEntry?'retry':opts.isBotToBotTurn?'bot_to_bot':'human',queueDepth:this.unread[agentKey]?.length||0});
    const turnTask = this._turnQueues[agentKey].then(async () => {
      this._inTurnQueueCounts[agentKey] += 1;
      try {
        return await this._executeSingleTurn(agentKey, opts);
      } finally {
        this._inTurnQueueCounts[agentKey] = Math.max(0, this._inTurnQueueCounts[agentKey] - 1);
      }
    });
    this._turnQueues[agentKey] = turnTask.catch(() => {});
    const result = await turnTask;

    if (result.followUpKey) {
      await this._runAgentTurn(result.followUpKey, {
        required: false,
        allowFollowUp: true,
        isBotToBotTurn: true,
        ownerDirectedToOther: Boolean(opts.followUpOwnerDirected),
        epoch: opts.epoch,
      });
    }
    return result.published;
    });
  }

  _deliveryEntries(agentKey, items) {
    const ids = new Set(items.map(m => m.deliveryId).filter(Boolean));
    return [...ids].map(id => this.transcriptStore.findById(id)).filter(e => e?.deliveries?.[agentKey]);
  }

  _updateDeliveries(entries, agentKey, patch, { strict = false, requestId = null } = {}) {
    const changed = [];
    for (const entry of entries) {
      // Each agent holds its own copy across awaits. Merge into the latest receipts
      // synchronously so finishing one turn cannot roll back its sibling's state.
      entry.deliveries = this.transcriptStore.findBySeq(entry.historySeq).deliveries;
      const d = entry.deliveries[agentKey];
      if (requestId && d.requestId !== requestId) continue;
      if (d.state === 'delivered' && patch.state && patch.state !== 'delivered') continue;
      if (Object.entries(patch).every(([k, v]) => d[k] === v)) continue;
      Object.assign(d, patch, { updatedAt: Date.now() });
      changed.push(entry);
    }
    if (!changed.length) return;
    this.transcriptStore.update(changed, { strict });
    for (const entry of changed) {
      const d=entry.deliveries[agentKey];
      routeDiag('DELIVERY_STATE',{messageId:entry.id,historySeq:entry.historySeq,agent:agentKey,attempt:d.attempt,requestId:d.requestId,taskId:d.taskId,status:d.state,result:d.reply,reasonCode:d.code});
      this._emitEvent('delivery', { id: entry.id, historySeq: entry.historySeq, historyScope: entry.historyScope, deliveries: entry.deliveries });
    }
  }

  retryOwnerMessage(id, agentKey, attempt) {
    if (!this.agentKeys.includes(agentKey)) throw new Error('未知 Agent');
    const candidate = this.transcriptStore.findById(id);
    const entry = candidate?.role === 'owner' && Number(candidate.senderQq) === this.config.qq.owner_qq && candidate.groupId === this.config.qq.group_id ? candidate : null;
    const d = entry?.deliveries?.[agentKey];
    if (!d || d.state !== 'not_sent' || d.attempt !== attempt) throw new Error('这条消息没有可安全重试的失败记录，或状态已经改变');
    if (this.config.routing.paused || this.extensionReloadBlocker()) throw new Error('请先恢复调度并等当前任务完成');
    if (entry.images?.some(img => !img?.id || !this.mediaStore?.resolveFile(img.id))) throw new Error('原消息图片文件已不可用，不能发送不完整的重试');
    const old = { ...d };
    try { this._updateDeliveries([entry], agentKey, { state: 'queued', code: null, reply: null, requestId: null, taskId: null }, { strict: true }); }
    catch (err) { Object.assign(d, old); throw err; }
    // Retry just this original owner message and its attachments. No new transcript entry,
    // no automatic inter-agent follow-up, no global epoch/round reset.
    routeDiag('MESSAGE_RETRY',{messageId:entry.id,agent:agentKey,attempt,stage:'accepted',imageCount:entry.images?.length||0});
    const pending = this._runAgentTurn(agentKey, { required: true, allowFollowUp: false, isBotToBotTurn: false, epoch: this.conversationEpoch, retryEntry: entry });
    pending.catch(err => this.recordSystemNotice(`重试失败: ${err.message}`, 'error'));
    return { ok: true };
  }

  async _executeSingleTurn(agentKey, { required, allowFollowUp, isBotToBotTurn, epoch, retryEntry = null, ownerDirectedToOther = false }) {
    if (this._stopped || this.config.routing.paused || epoch !== this.conversationEpoch) {
      routeDiag('TURN_QUEUE',{agent:agentKey,result:'skipped',reasonCode:'ROUTING_CHANGED'});
      if (retryEntry) this._updateDeliveries([retryEntry], agentKey, { state: 'not_sent', code: 'ROUTING_CHANGED' });
      return { published: false, followUpKey: null };
    }

    const maxHops = this.config.routing.max_bot_hops;
    if (isBotToBotTurn && this.botHops >= maxHops) {
      routeDiag('TURN_QUEUE',{agent:agentKey,result:'skipped',reasonCode:'HOP_LIMIT',count:this.botHops});
      if (maxHops > 0) {
        this.recordSystemNotice(
          `触发防死循环熔断（已连续互聊 ${this.botHops}/${maxHops} 轮），等待主人再次发言`,
          'warn',
        );
      }
      return { published: false, followUpKey: null };
    }

    const items = retryEntry ? [{ senderRole: 'owner', senderName: retryEntry.senderName, text: retryEntry.text, images: retryEntry.images, deliveryId: retryEntry.id }] : this.unread[agentKey].filter(m => !m.deliveryId || this._deliveryEntries(agentKey, [m])[0]?.deliveries[agentKey].state === 'queued');
    if (items.length === 0) { routeDiag('TURN_QUEUE',{agent:agentKey,result:'skipped',reasonCode:'EMPTY_QUEUE'}); return { published: false, followUpKey: null }; }
    const lastSeq = retryEntry ? null : items[items.length - 1]._seq;

    const agentCfg = this.config.agents[agentKey];
    const bridge = this.bridges[agentKey];
    const prompt = this.buildPrompt(agentKey, items, { required, ownerDirectedToOther });
    const batchImages = items.flatMap((m) => m.images || []).slice(-4);
    const tracked = this._deliveryEntries(agentKey, items);
    const requestId = tracked.length ? randomUUID() : null;
    const applyReceipt = receipt => {
      if (!requestId || receipt?.request_id !== requestId) return;
      const state = { anchored: 'delivered', not_sent: 'not_sent', unknown: 'unknown' }[receipt.state];
      if (!state) return;
      for (const entry of tracked) {
        // An omitted image means the whole original message cannot be claimed delivered.
        const omitted = (entry.images || []).some(im => !batchImages.some(i => i.id === im.id));
        this._updateDeliveries([entry], agentKey, { state: state === 'delivered' && omitted ? 'unknown' : state, code: state === 'delivered' && omitted ? 'ATTACHMENTS_OMITTED' : receipt.code || null, taskId: receipt.task_id || null }, { requestId });
      }
    };

    const turnId = requestId || randomUUID();
    const startedAt = Date.now();
    this._thinkingCounts[agentKey] += 1;
    let turnResult, bridgeCalled = false, failure = null, holdingDeliver = false;
    try {
      routeDiag('REPLY_STATE',{agent:agentKey,turnId,requestId,stage:'started',replying:this._thinkingCounts[agentKey],count:items.length,imageCount:batchImages.length});
      this._emitEvent('state', this.getState());
      this.approvals.poke(agentKey);
      for (const entry of tracked) {
        this._updateDeliveries([entry], agentKey, { state: 'sending', attempt: entry.deliveries[agentKey].attempt + 1, requestId, taskId: null, code: null, reply: 'pending' }, { strict: true });
      }
      bridgeCalled = true;
      turnResult = await bridge.sendTurn(prompt, batchImages, { requestId, turnId, onDeliveryStatus: applyReceipt });
      applyReceipt(turnResult?.deliveryStatus);
      // Keep the typing indicator smoothly alive across send_delay/QQ forwarding for real
      // replies so it never vanishes seconds before the bubble arrives; PASS/errors clear immediately.
      const cleanedCheck = cleanAgentReply(turnResult?.text, agentCfg.display_name);
      const hasReplyImgs = Array.isArray(turnResult?.images) && turnResult.images.length > 0 || Boolean(turnResult?.lateMediaTaskId);
      if (!this._stopped && !this.config.routing.paused && epoch === this.conversationEpoch && (!isPassReply(cleanedCheck) || hasReplyImgs)) {
        this._deliveringCounts[agentKey] += 1;
        holdingDeliver = true;
      }
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err || '桥接调用异常'));
    } finally {
      // Always clear the model-reply indicator after the bridge settles, even if a
      // receipt/store operation or an approval poll fails. QQ forwarding is separate.
      this._thinkingCounts[agentKey] = Math.max(0, this._thinkingCounts[agentKey] - 1);
      const pass = !failure && isPassReply(cleanAgentReply(turnResult?.text, agentCfg.display_name)) && !turnResult?.images?.length && !turnResult?.lateMediaTaskId;
      routeDiag('REPLY_STATE',{agent:agentKey,turnId,requestId,stage:'terminal',result:failure?(bridgeCalled?'error':'not_started'):turnResult?.needsApproval?'approval':pass?'pass':'reply',elapsedMs:Date.now()-startedAt,replying:this._thinkingCounts[agentKey],imageCount:turnResult?.images?.length||0});
      if (!this._stopped) this._emitEvent('state', this.getState());
    }

    const releaseDelivering = () => {
      if (!holdingDeliver) return;
      holdingDeliver = false;
      this._deliveringCounts[agentKey] = Math.max(0, this._deliveringCounts[agentKey] - 1);
    };

    try {
      if (failure) {
        const err = failure;
        applyReceipt(err?.deliveryStatus);
        for (const entry of tracked) {
          if (!bridgeCalled) this._updateDeliveries([entry], agentKey, { state: 'not_sent', code: 'PERSIST_FAILED', requestId });
          else if (entry.deliveries[agentKey].state === 'sending') this._updateDeliveries([entry], agentKey, { state: 'unknown', code: 'SEND_UNCONFIRMED' }, { requestId });
        }
        this._updateDeliveries(tracked, agentKey, { reply: 'failed' }, { requestId });
        // Old or failed native submissions must never be implicitly replayed on a later turn.
        const ids = new Set(tracked.map(e => e.id));
        this.unread[agentKey] = this.unread[agentKey].filter(m => !ids.has(m.deliveryId));
        this.recordSystemNotice(`${agentCfg.display_name} 调用失败: ${err.message}`, 'error');
        this._emitEvent('state', this.getState());
        this.approvals.poke(agentKey);
        return { published: false, followUpKey: null };
      }

      for (const entry of tracked) if (entry.deliveries[agentKey].state === 'sending') this._updateDeliveries([entry], agentKey, { state: 'unknown', code: 'NO_NATIVE_RECEIPT' }, { requestId });
      const ids = new Set(tracked.map(e => e.id));
      this.unread[agentKey] = this.unread[agentKey].filter(m => !ids.has(m.deliveryId));

      if (turnResult?.needsApproval) {
        this.approvals.poke(agentKey);
      }

      if (this._stopped || this.config.routing.paused || epoch !== this.conversationEpoch) {
        releaseDelivering();
        const skippedCleaned = cleanAgentReply(turnResult?.text, agentCfg.display_name);
        this._recordHandledAssistantTurn(agentKey, turnResult?.text, skippedCleaned);
        await this._syncProactiveBaselineAfterTurn(agentKey);
        this._updateDeliveries(tracked, agentKey, { reply: 'skipped' }, { requestId });
        this.recordSystemNotice(`${agentCfg.display_name} 回复完成，但期间群聊状态已切换，跳过发送`, 'info');
        this._emitEvent('state', this.getState());
        return { published: false, followUpKey: null };
      }

      const cleaned = cleanAgentReply(turnResult?.text, agentCfg.display_name);
      this._recordHandledAssistantTurn(agentKey, turnResult?.text, cleaned);
      const replyImages = Array.isArray(turnResult?.images) ? turnResult.images : [];
      const lateMediaTaskId = agentKey==='muse' && (!cleaned || !isPassReply(cleaned)) && typeof bridge.pollLateMedia==='function' && /^turn_[a-z0-9]{1,12}_[a-f0-9]{8}$/.test(turnResult?.lateMediaTaskId||'') ? turnResult.lateMediaTaskId : null;
      if (isPassReply(cleaned) && replyImages.length === 0 && !lateMediaTaskId) {
        releaseDelivering();
        await this._syncProactiveBaselineAfterTurn(agentKey);
        if (lastSeq != null) this._consumeUnread(agentKey, lastSeq);
        this._updateDeliveries(tracked, agentKey, { reply: turnResult?.needsApproval ? 'approval' : 'silent' }, { requestId });
        this.recordSystemNotice(`${agentCfg.display_name} 看完消息后选择静默 ([PASS])`, 'info');
        this._emitEvent('state', this.getState());
        return { published: false, followUpKey: null };
      }

      this._updateDeliveries(tracked, agentKey, { reply: turnResult?.needsApproval ? 'approval' : 'completed' }, { requestId });

      const deliveryOutcome = await this._deliverAgentReply(agentKey, cleaned, {
        source: 'orchestrator',
        allowFollowUp,
        isBotToBotTurn,
        epoch,
        images: replyImages,
        consumeUpToSeq: lastSeq,
        turnId,
        lateMediaTaskId,
        onBeforeStateEmit: releaseDelivering,
      });
      await this._syncProactiveBaselineAfterTurn(agentKey);
      return deliveryOutcome;
    } finally {
      if (holdingDeliver) {
        releaseDelivering();
        if (!this._stopped) this._emitEvent('state', this.getState());
      }
    }
  }

  async _deliverAgentReply(
    agentKey,
    replyText,
    { source, allowFollowUp, isBotToBotTurn, epoch, images = [], consumeUpToSeq = null, turnId = randomUUID(), lateMediaTaskId = null, onBeforeStateEmit = null },
  ) {
    const deliveryStartedAt = Date.now();
    const agentCfg = this.config.agents[agentKey];
    const chunks = splitMessage(replyText, this.config.routing.max_chunk_chars);
    if (chunks.length === 0 && images.length === 0 && !lateMediaTaskId) {
      if (consumeUpToSeq != null) this._consumeUnread(agentKey, consumeUpToSeq);
      return { published: false, followUpKey: null };
    }

    const minD = this.config.routing.send_delay_min_ms;
    const maxD = Math.max(minD, this.config.routing.send_delay_max_ms);
    const delayMs = maxD > 0 ? Math.floor(minD + Math.random() * (maxD - minD)) : 0;
    if (delayMs > 0) {
      routeDiag('REPLY_DELIVERY', { agent: agentKey, turnId, stage: 'send_delay', elapsedMs: delayMs });
      await sleep(delayMs);
    }

    if (this._stopped || this.config.routing.paused || epoch !== this.conversationEpoch) {
      return { published: false, followUpKey: null };
    }

    if (consumeUpToSeq != null) this._consumeUnread(agentKey, consumeUpToSeq);
    if (replyText) this._recordSelfSent(agentKey, replyText);
    if (isBotToBotTurn) this.botHops += 1;

    const sendableImages = images
      .map((img) => (img?.id && this.mediaStore ? this.mediaStore.resolveFile(img.id) : null))
      .filter(Boolean);

    // Publish to the local Web console immediately instead of blocking behind QQ OneBot round-trips.
    const willTryQq = this._canTryQq(agentKey);
    const now = Date.now();
    const displayBody = replyText || '[图片]';
    const entry = this._recordTranscript({
      role: agentKey,
      senderName: agentCfg.display_name,
      text: displayBody,
      images,
      timestamp: now,
      source: willTryQq && (chunks.length || sendableImages.length) ? `qq+${source}` : `web_only+${source}`,
      ...(lateMediaTaskId ? {lateMediaTaskId} : {}),
    });

    this._pushUnreadToOthers(agentKey, {
      senderRole: agentKey,
      senderName: agentCfg.display_name,
      text: displayBody,
      images,
      timestamp: now,
      ...(lateMediaTaskId ? {replyHistorySeq:entry.historySeq} : {}),
    });

    onBeforeStateEmit?.();
    this._emitEvent('state', this.getState());
    routeDiag('REPLY_DELIVERY', {
      agent: agentKey,
      turnId,
      stage: 'web_published',
      historySeq: entry.historySeq,
      elapsedMs: Date.now() - deliveryStartedAt,
      imageCount: images.length,
    });

    let deliveredToQq = false;
    routeDiag('QQ_FORWARD',{agent:agentKey,turnId,stage:'prepared',imageCount:sendableImages.length,count:images.length,chunkCount:chunks.length});
    if (willTryQq && (chunks.length || sendableImages.length)) {
      const sendList = chunks.length > 0 ? chunks : [''];
      for (let i = 0; i < sendList.length; i += 1) {
        const chunkText = sendList[i];
        const imgsForChunk = i === sendList.length - 1 ? sendableImages : [];

        // Record exact echo forms right before sending so multi-chunk & text+image echoes match
        if (chunkText) this._recordSelfSent(agentKey, chunkText);
        if (imgsForChunk.length > 0) {
          this._recordSelfSent(agentKey, `${chunkText}${'[图片]'.repeat(imgsForChunk.length)}`);
        }

        const chunkAt=Date.now();
        routeDiag('QQ_FORWARD',{agent:agentKey,turnId,stage:'chunk_started',chunkIndex:i+1,chunkCount:sendList.length,imageCount:imgsForChunk.length,textLength:chunkText.length});
        try {
          const res = await this.onebot.sendGroupMessage(
            agentKey,
            this.config.qq.group_id,
            chunkText,
            null,
            imgsForChunk,
            {turnId,chunkIndex:i+1},
          );
          if (res?.message_id != null) {
            this._recordSelfSentMessageId(String(res.message_id));
          }
          deliveredToQq = true;
          routeDiag('QQ_FORWARD',{agent:agentKey,turnId,result:'sent',chunkIndex:i+1,elapsedMs:Date.now()-chunkAt});
          if (i < sendList.length - 1) await sleep(1200);
        } catch (err) {
          routeDiag('QQ_FORWARD',{agent:agentKey,turnId,result:'error',chunkIndex:i+1,elapsedMs:Date.now()-chunkAt,reasonCode:'SEND_FAILED'});
          this.recordSystemNotice(`通过 OneBot(${agentKey}) 发送失败: ${err.message}`, 'error');
          if (!this._canTryQq(agentKey)) break;
        }
      }
      if (!deliveredToQq) {
        entry.source = `web_only+${source}`;
        this.transcriptStore.update([entry]);
        if (!this._stopped) this._emitEvent('state', this.getState());
      }
    }

    routeDiag('QQ_FORWARD',{agent:agentKey,turnId,stage:'complete',result:deliveredToQq?'qq_sent':'web_only',imageCount:images.length});
    routeDiag('REPLY_DELIVERY', {
      agent: agentKey,
      turnId,
      stage: 'complete',
      result: deliveredToQq ? 'qq_sent' : 'web_only',
      elapsedMs: Date.now() - deliveryStartedAt,
      count: chunks.length,
      imageCount: images.length,
    });

    if (lateMediaTaskId) this._startLateMedia(agentKey, lateMediaTaskId, entry, turnId, willTryQq && (deliveredToQq || !chunks.length && !sendableImages.length));

    let followUpKey = null;
    if (allowFollowUp && (chunks.length || images.length) && this.config.routing.proactive_bot_to_bot && !this.config.routing.paused) {
      const otherKey = this._getOtherAgentKey(agentKey);
      const maxHops = this.config.routing.max_bot_hops;
      if (otherKey && this.botHops < maxHops) {
        followUpKey = otherKey;
      } else if (otherKey && maxHops > 0) {
        this.recordSystemNotice(
          `已达本轮最大互聊次数 (${this.botHops}/${maxHops})，暂不再触发 ${this.config.agents[otherKey].display_name}`,
          'warn',
        );
      }
    }

    return { published: true, followUpKey };
  }

  _lateMediaCurrent(job) {
    return this._lateMediaJobs.get(job.taskId)===job && !job.controller.signal.aborted && !this._stopped && !this._controlShutdownPending && !this.config.routing.paused &&
      this.config.qq.owner_qq===job.scope.ownerQq && this.config.qq.group_id===job.scope.groupId && this.transcriptStore.historyVersion===job.historyVersion &&
      this.bridges[job.agentKey]===job.bridge && this.config.agents[job.agentKey].openai_base_url===job.bridgeUrl;
  }

  _finishLateMedia(job, result, reasonCode) {
    if(this._lateMediaJobs.get(job.taskId)!==job)return;
    this._lateMediaJobs.delete(job.taskId);
    clearTimeout(job.timer);
    job.controller.abort();
    if (result === 'cancelled' || result === 'expired') void Promise.resolve().then(() => job.bridge.cancelLateMedia?.(job.taskId)).catch(() => {});
    routeDiag('LATE_MEDIA',{agent:job.agentKey,taskId:job.taskId,turnId:job.turnId,historySeq:job.historySeq,stage:'terminal',result,reasonCode});
  }

  _cancelLateMedia(reasonCode) {
    for(const job of this._lateMediaJobs.values())this._finishLateMedia(job,'cancelled',reasonCode);
  }

  _startLateMedia(agentKey, taskId, entry, turnId, forwardToQq) {
    const bridge=this.bridges[agentKey];
    if(this._lateMediaJobs.has(taskId)||this._stopped||this._controlShutdownPending||this.config.routing.paused||typeof bridge?.pollLateMedia!=='function')return;
    if(this._lateMediaJobs.size>=MAX_LATE_MEDIA_JOBS){routeDiag('LATE_MEDIA',{agent:agentKey,taskId,turnId,historySeq:entry.historySeq,stage:'terminal',result:'cancelled',reasonCode:'CAPACITY'});return;}
    const job={agentKey,taskId,turnId,historySeq:entry.historySeq,scope:{...entry.historyScope},historyVersion:this.transcriptStore.historyVersion,bridge,bridgeUrl:this.config.agents[agentKey].openai_base_url,forwardToQq,deadline:Date.now()+LATE_MEDIA_TTL_MS,controller:new AbortController(),timer:null,polling:false};
    this._lateMediaJobs.set(taskId,job);
    routeDiag('LATE_MEDIA',{agent:agentKey,taskId,turnId,historySeq:job.historySeq,stage:'registered',timeoutMs:LATE_MEDIA_TTL_MS});
    this._scheduleLateMedia(job);
  }

  _scheduleLateMedia(job) {
    if(!this._lateMediaCurrent(job)){this._finishLateMedia(job,'cancelled','SCOPE_OR_STATE_CHANGED');return;}
    if(Date.now()>=job.deadline){this._finishLateMedia(job,'expired','TIMEOUT');return;}
    job.timer=setTimeout(()=>{void this._pollLateMedia(job);},Math.min(LATE_MEDIA_POLL_MS,job.deadline-Date.now()));
    job.timer.unref?.();
  }

  async _pollLateMedia(job) {
    if(job.polling)return;
    if(!this._lateMediaCurrent(job)){this._finishLateMedia(job,'cancelled','SCOPE_OR_STATE_CHANGED');return;}
    if(Date.now()>=job.deadline){this._finishLateMedia(job,'expired','TIMEOUT');return;}
    clearTimeout(job.timer);job.polling=true;
    try {
      const result=await job.bridge.pollLateMedia(job.taskId,{signal:job.controller.signal,turnId:job.turnId});
      if(!this._lateMediaCurrent(job)){this._finishLateMedia(job,'cancelled','SCOPE_OR_STATE_CHANGED');return;}
      if(Date.now()>=job.deadline){this._finishLateMedia(job,'expired','TIMEOUT');return;}
      if(result?.state==='pending'){this._scheduleLateMedia(job);return;}
      if(result?.state!=='ready'){this._finishLateMedia(job,result?.state==='expired'?'expired':'cancelled','NATIVE_MEDIA_UNAVAILABLE');return;}
      await this._withTurnWork(async()=>{
        if(!this._lateMediaCurrent(job))return;
        const entry=this.transcriptStore.findBySeq(job.historySeq);
        if(!entry||entry.role!==job.agentKey||entry.lateMediaTaskId!==job.taskId||entry.lateMediaCompleted){this._finishLateMedia(job,'cancelled','ORIGINAL_REPLY_UNAVAILABLE');return;}
        const all=[...(entry.images||[])], seen=new Set(all.map(i=>i.id));
        let bytes=all.reduce((n,i)=>n+(i.size||0),0);const added=[];
        for(const img of Array.isArray(result.images)?result.images:[]){
          if(all.length>=4||!img?.id||seen.has(img.id)||!Number.isSafeInteger(img.size)||img.size<1||bytes+img.size>10*1024*1024)continue;
          seen.add(img.id);bytes+=img.size;all.push(img);added.push(img);
        }
        if(!added.length){this._finishLateMedia(job,'cancelled','NO_NEW_MEDIA');return;}
        const files=added.map(img=>this.mediaStore?.resolveFile(img.id)).filter(Boolean);
        const willSend=job.forwardToQq&&files.length>0&&this._canTryQq(job.agentKey);
        // Commit the media and one-shot QQ intent before attempting any send. A
        // lost or ambiguous QQ response is never retried; startup never replays it.
        entry.images=all;entry.lateMediaCompleted=true;entry.lateMediaQqAttempted=willSend;
        this.transcriptStore.update([entry],{strict:true,scope:job.scope});
        for(const other of this.agentKeys)if(other!==job.agentKey){
          for(const item of this.unread[other])if(item.replyHistorySeq===job.historySeq)item.images=all;
        }
        this._emitEvent('message_media',{historySeq:entry.historySeq,historyScope:entry.historyScope,historyVersion:job.historyVersion,images:all});
        routeDiag('LATE_MEDIA',{agent:job.agentKey,taskId:job.taskId,turnId:job.turnId,historySeq:entry.historySeq,stage:'web_published',imageCount:added.length});
        if(willSend&&this._lateMediaCurrent(job)){
          this._recordSelfSent(job.agentKey,'[图片]'.repeat(files.length));
          try{
            const res=await this.onebot.sendGroupMessage(job.agentKey,job.scope.groupId,'',null,files,{turnId:job.turnId,chunkIndex:0});
            if(res?.message_id!=null)this._recordSelfSentMessageId(String(res.message_id));
            this._finishLateMedia(job,'qq_sent');
          }catch{this._finishLateMedia(job,'web_only','QQ_SEND_UNCONFIRMED');}
        }else this._finishLateMedia(job,'web_only',willSend?'SCOPE_OR_STATE_CHANGED':'QQ_UNAVAILABLE');
      });
      if(this._lateMediaJobs.get(job.taskId)===job)this._finishLateMedia(job,'cancelled','SCOPE_OR_STATE_CHANGED');
    } catch {this._finishLateMedia(job,'cancelled','LATE_MEDIA_ERROR');}
    finally{job.polling=false;}
  }

  /**
   * Builds a natural-language Chinese message envelope that labels every speaker clearly.
   */
  buildPrompt(agentKey, items, { required, ownerDirectedToOther = false } = {}) {
    const ownerName = this.config.qq.owner_name;
    const otherKey = this._getOtherAgentKey(agentKey);
    const otherName = otherKey ? this.config.agents[otherKey].display_name : '另一位AI';
    const body = items.map((m) => `${m.senderName}：${m.text}`).join('\n');
    const hasOwnerMessage = items.some((m) => m.senderRole === 'owner');
    const hasOtherAgent = Boolean(otherKey && items.some((m) => m.senderRole === otherKey));

    let footer;
    if (required || (hasOwnerMessage && !ownerDirectedToOther && !hasOtherAgent)) {
      footer = `（上面是群里最新对话，请区分发言人不要把 ${otherName} 的观点当成 ${ownerName} 本人的记忆。直接用你平时的自然口吻回复群里即可，不需要加名字前缀。）`;
    } else if (hasOwnerMessage && !ownerDirectedToOther) {
      footer = `（上面是 ${ownerName} 刚在群里发的新消息，${otherName} 先回了一句，这一轮你还没说过话。请区分发言人，不要把 ${otherName} 的观点当成 ${ownerName} 本人的记忆；像真人群友一样顺口回一句——哪怕只是简短表态、附和、补一句细节或接个梗都很自然，不要带名字前缀。）`;
    } else if (hasOwnerMessage && ownerDirectedToOther) {
      footer = `（上面是 ${ownerName} 在群里点名和 ${otherName} 的对话${hasOtherAgent ? `，${otherName} 已先回复` : ''}。如果你有补充、能帮忙或适合顺口搭腔，请区分发言人直接自然接一句，不要带名字前缀；如果这轮只涉及他们俩、不需要你插话，就只回复 [PASS]。）`;
    } else {
      footer = `（上面是 ${otherName} 在群里刚发的新消息。默认鼓励你像真人群友一样自然接茬——简短回应、接梗、吐槽、补充细节或汇报进度都可以，不要带名字前缀；只有在双方已经来回客套收尾、再接话明显没新内容时，才只回复 [PASS]。）`;
    }

    return [`【QQ三人小群消息同步（群成员：${ownerName}、你、${otherName}）】`, body, '', footer].join('\n');
  }

  _resolveAgentByQuery(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return null;
    for (const key of this.agentKeys) {
      const cfg = this.config.agents[key];
      const candidates = [key, cfg.display_name, ...cfg.aliases].map((s) => s.toLowerCase());
      if (candidates.some((c) => c === q || c.includes(q) || q.includes(c))) {
        return key;
      }
    }
    return null;
  }

  async _handleSlashCommand(cmdText, isSimulated) {
    const parts = cmdText.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts[1];
    let reply = null;

    if (cmd === '/status') {
      const s = this.getState();
      const connSummary = this.agentKeys
        .map(k => {
          const link = s.qq.connections[k];
          const label = !link?.connected ? '通道未连' : link.qqOnline === true ? 'QQ 在线' : link.qqOnline === false ? 'QQ 已掉线' : 'QQ 状态待确认';
          return `${this.config.agents[k].display_name}(${label})`;
        })
        .join(' / ');
      reply = [
        '[中枢状态]',
        `运行状态：${s.routing.paused ? '已暂停' : '运行中'}`,
        `OneBot：${connSummary}`,
        `互聊熔断：${s.runtime.bot_hops} / ${s.routing.max_bot_hops} 轮`,
        `主动互聊：${s.routing.proactive_bot_to_bot ? '开启' : '关闭'}`,
      ].join('\n');
    } else if (cmd === '/pause') {
      this.updateRouting({ paused: true });
      reply = '[中枢] 已暂停自动回复与互聊，发送 /resume 恢复。';
    } else if (cmd === '/resume') {
      this.updateRouting({ paused: false });
      reply = '[中枢] 已恢复群聊自动响应。';
    } else if (cmd === '/reset') {
      const binding = { ownerQq: this.config.qq.owner_qq, groupId: this.config.qq.group_id, source: isSimulated ? 'web' : 'qq' };
      if (parts.length === 1) {
        this._resetConfirmation = { ...binding, expires: Date.now() + 60000 };
        reply = '[中枢] 重置将清空未读队列及互聊轮数（不删除历史）。请在同一来源 60 秒内发送 /reset confirm 确认。';
      } else if (parts.length === 2 && arg.toLowerCase() === 'confirm') {
        const prior = this._resetConfirmation;
        if (!prior || prior.expires <= Date.now() || prior.ownerQq !== binding.ownerQq || prior.groupId !== binding.groupId || prior.source !== binding.source) {
          reply = '[中枢] 重置确认不存在、已过期或来源不一致，请先发送 /reset。';
        } else {
          this._resetConfirmation = null;
          const blocker = this.controlActionBlocker('reset', { incomingAllowance: 1 });
          if (blocker) reply = '[中枢] 未重置：' + blocker + '。需要取消后续排队时，也可先暂停；空闲后重新确认。';
          else {
            this.resetConversation();
            reply = '[中枢] 已重置互聊轮数与未读队列。';
          }
        }
      } else {
        reply = '[中枢] 用法：先发送 /reset，再发送 /reset confirm。';
      }
    } else if (cmd === '/hops' && arg != null && !Number.isNaN(Number(arg))) {
      const n = Math.max(0, Math.min(20, Math.floor(Number(arg))));
      this.updateRouting({ max_bot_hops: n });
      reply = `[中枢] 最大连续互聊轮数已设为 ${n}（设为 0 即禁止 AI 互聊）。`;
    } else if (cmd === '/call' && arg) {
      const target = this._resolveAgentByQuery(arg);
      if (target) {
        this.recordSystemNotice(`主人指令点名触发 ${this.config.agents[target].display_name}`, 'info', { commandReply: true });
        this.manualTriggerAgent(target).catch((err) => this.recordSystemNotice(err.message, 'error'));
        return true;
      }
      reply = `[中枢] 用法：${this.agentKeys.map((k) => `/call ${k}`).join(' 或 ')}`;
    } else if (cmd === '/auth' || cmd === '/approvals') {
      await this.approvals.pollAll();
      reply = this.approvals.formatSummaryList();
    } else if (cmd === '/ok' || cmd === '/approve' || cmd === '/always' || cmd === '/no' || cmd === '/deny') {
      const decision = cmd === '/always' ? 'approve_always' : cmd === '/no' || cmd === '/deny' ? 'deny' : 'approve';
      try {
        const res = await this.approvals.respond({
          target: arg || null,
          decision,
          actor: isSimulated ? 'web' : 'qq',
        });
        reply = `[授权中心] 已为 ${res.approval.agentName} 执行 #${res.approval.shortId}：${res.clickedLabel}`;
      } catch (err) {
        reply = `[授权中心] ${err.message}`;
      }
    } else if (cmd === '/pick') {
      const p1 = parts[1];
      const p2 = parts[2];
      let target = null;
      let optNum = null;
      if (p1 && p2) {
        target = p1;
        optNum = Number(p2);
      } else if (p1) {
        optNum = Number(p1);
      }
      if (!Number.isInteger(optNum) || optNum < 1) {
        reply = '[授权中心] 用法：/pick <序号> 或 /pick <授权编号> <选项序号>（序号从 1 开始）';
      } else {
        try {
          const res = await this.approvals.respond({
            target,
            optionIndex: optNum - 1,
            actor: isSimulated ? 'web' : 'qq',
          });
          reply = `[授权中心] 已为 ${res.approval.agentName} 执行 #${res.approval.shortId}：${res.clickedLabel}`;
        } catch (err) {
          reply = `[授权中心] ${err.message}`;
        }
      }
    } else {
      return false;
    }

    this.recordSystemNotice(reply, 'info', { commandReply: true });
    if (!isSimulated) {
      const senderKey = this.agentKeys.find((k) => this._canTryQq(k));
      if (senderKey) {
        this._recordSelfSent(senderKey, reply);
        await this.onebot
          .sendGroupMessage(senderKey, this.config.qq.group_id, reply)
          .then((res) => {
            if (res?.message_id != null) this._recordSelfSentMessageId(String(res.message_id));
          })
          .catch(() => {});
      }
    }
    return true;
  }

  _pickOrderedAgents() {
    if (this.agentKeys.length < 2) return [...this.agentKeys];
    const mode = this.config.routing.default_first_responder;
    if (mode !== 'alternate' && this.agentKeys.includes(mode)) {
      return [mode, ...this.agentKeys.filter((k) => k !== mode)];
    }
    const first = this.agentKeys[this.alternateIdx % this.agentKeys.length];
    this.alternateIdx += 1;
    return [first, ...this.agentKeys.filter((k) => k !== first)];
  }

  _detectMentions(text, atTargets = []) {
    const hits = new Set();
    const lower = String(text || '').toLowerCase();
    for (const key of this.agentKeys) {
      const cfg = this.config.agents[key];
      if (atTargets.includes('all') || (cfg.qq && atTargets.includes(String(cfg.qq)))) {
        hits.add(key);
        continue;
      }
      const aliases = [cfg.display_name, ...cfg.aliases];
      if (aliases.some((alias) => lower.includes(alias.toLowerCase()))) {
        hits.add(key);
      }
    }
    return Array.from(hits);
  }

  _identifySenderRole(userId) {
    const uid = Number(userId);
    if (uid === this.config.qq.owner_qq) return 'owner';
    for (const k of this.agentKeys) {
      if (uid === this.config.agents[k].qq) return k;
    }
    return 'other';
  }

  _resolveSenderName(role, fallback) {
    if (role === 'owner') return this.config.qq.owner_name || fallback || '主人';
    if (this.config.agents[role]) return this.config.agents[role].display_name;
    return fallback || '群友';
  }

  _getOtherAgentKey(agentKey) {
    return this.agentKeys.find((k) => k !== agentKey) || null;
  }

  _pushUnread(agentKey, item) {
    const maxLen = this.config.routing.max_unread_context;
    this.unread[agentKey].push({ ...item, _seq: ++this._unreadSeq });
    routeDiag('UNREAD_QUEUE',{agent:agentKey,messageId:item.deliveryId,stage:'queued',queueDepth:this.unread[agentKey].length});
    if (this.unread[agentKey].length > maxLen) {
      const dropped = this._deliveryEntries(agentKey, this.unread[agentKey].slice(0, -maxLen)).filter(e => e.deliveries[agentKey].state === 'queued');
      this._updateDeliveries(dropped, agentKey, { state: 'not_sent', code: 'QUEUE_LIMIT' });
      this.unread[agentKey] = this.unread[agentKey].slice(-maxLen);
      routeDiag('UNREAD_QUEUE',{agent:agentKey,result:'trimmed',reasonCode:'QUEUE_LIMIT',queueDepth:this.unread[agentKey].length,count:dropped.length});
    }
  }

  _consumeUnread(agentKey, upToSeq) {
    this.unread[agentKey] = this.unread[agentKey].filter((item) => item._seq > upToSeq);
  }

  _pushUnreadToOthers(senderKey, item) {
    for (const k of this.agentKeys) {
      if (k !== senderKey) this._pushUnread(k, item);
    }
  }

  _isDuplicateEvent(evt) {
    const now = Date.now();
    for (const [id, ts] of this.seenMessageIds) {
      if (now - ts > DEDUP_MSG_ID_TTL_MS) this.seenMessageIds.delete(id);
    }
    for (const [fp, buckets] of this.seenFingerprints) {
      const active = buckets.filter((b) => now - b.ts <= DEDUP_FP_TTL_MS);
      if (active.length === 0) this.seenFingerprints.delete(fp);
      else this.seenFingerprints.set(fp, active);
    }

    if (evt.messageId && this.seenMessageIds.has(evt.messageId)) {
      return true;
    }

    // Cross-bot dedup only applies to non-simulated QQ events arriving via different NapCat bots
    if (!evt.isSimulated && evt.viaBot) {
      const fp = `${evt.userId}:${evt.text.trim()}`;
      const buckets = this.seenFingerprints.get(fp) || [];
      const crossMatch = buckets.find((b) => !b.viaBots.has(evt.viaBot));
      if (crossMatch) {
        crossMatch.viaBots.add(evt.viaBot);
        if (evt.messageId) this.seenMessageIds.set(evt.messageId, now);
        return true;
      }
      buckets.push({ viaBots: new Set([evt.viaBot]), ts: now });
      this.seenFingerprints.set(fp, buckets);
    }

    if (evt.messageId) this.seenMessageIds.set(evt.messageId, now);
    return false;
  }

  _recordSelfSent(agentKey, text) {
    const now = Date.now();
    const norm = String(text || '').trim();
    if (!norm) return;
    this.selfSentFingerprints = this.selfSentFingerprints.filter((e) => now - e.ts < SELF_SENT_TTL_MS);
    this.selfSentFingerprints.push({ agentKey, text: norm, ts: now });
  }

  _recordSelfSentMessageId(messageId) {
    const now = Date.now();
    for (const [id, ts] of this.selfSentMessageIds) {
      if (now - ts > SELF_SENT_TTL_MS) this.selfSentMessageIds.delete(id);
    }
    this.selfSentMessageIds.set(messageId, now);
  }

  _matchesSelfSent(agentKey, text, messageId = null) {
    const now = Date.now();
    if (messageId && this.selfSentMessageIds.has(messageId)) {
      const ts = this.selfSentMessageIds.get(messageId);
      if (now - ts < SELF_SENT_TTL_MS) return true;
      this.selfSentMessageIds.delete(messageId);
    }
    const norm = String(text || '').trim();
    this.selfSentFingerprints = this.selfSentFingerprints.filter((e) => now - e.ts < SELF_SENT_TTL_MS);
    return this.selfSentFingerprints.some((e) => e.agentKey === agentKey && e.text === norm);
  }

  _recordTranscript(entry) {
    this.transcriptStore.append(entry);
    routeDiag('MESSAGE_STORED',{historySeq:entry.historySeq,agent:['muse','gemini'].includes(entry.role)?entry.role:undefined,source:entry.source,imageCount:entry.images?.length||0,textLength:entry.text?.length||0});
    this._emitEvent('message', entry);
    return entry;
  }

  recordSystemNotice(text, level = 'info', extra = {}) {
    logger.log(level === 'error' || level === 'warn' ? level : 'info', 'orchestrator', diagnostic('SYSTEM_NOTICE',{status:level,stage:'created'}));
    if (this._stopped) return;
    this._recordTranscript({
      role: 'system',
      senderName: level === 'error' ? '系统异常' : level === 'warn' ? '调度熔断' : '系统日志',
      level,
      text,
      timestamp: Date.now(),
      source: 'hub',
      ...extra,
    });
  }

  _emitEvent(type, payload) {
    this.emit('hub_event', { type, payload });
  }
}
