import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from './logger.mjs';

const PASS_REGEX =
  /^[\s"'`\[\]【】()（）.。!！,，~～-]*(PASS|SKIP|NO[_\s-]?REPLY|SILENCE|暂不回复|不回复|跳过|略过)[\s"'`\[\]【】()（）.。!！,，~～-]*$/i;

export function isPassReply(text) {
  if (!text || typeof text !== 'string') return true;
  const cleaned = text.trim();
  if (!cleaned) return true;
  return PASS_REGEX.test(cleaned);
}

/**
 * Strips any accidental speaker prefix an agent might echo back (e.g., "八千代：" or "[八千代] ").
 */
export function cleanAgentReply(text, displayName) {
  let out = String(text || '').trim();
  if (!out) return '';
  if (displayName) {
    const escaped = displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixRe = new RegExp(`^(?:\\[?${escaped}\\]?\\s*[:：]\\s*)`, 'i');
    out = out.replace(prefixRe, '').trim();
  }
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
  const paragraphs = clean.split(/\n{2,}/);

  for (const para of paragraphs) {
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
    // Hard-wrap an extra-long single paragraph cleanly by line or length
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

export class GroupOrchestrator extends EventEmitter {
  constructor({ config, onebot, bridges, transcriptPath = null, mediaStore = null }) {
    super();
    this.config = config;
    this.onebot = onebot;
    this.bridges = bridges; // { muse: OpenAIBridgeClient, gemini: OpenAIBridgeClient }
    this._transcriptPath = transcriptPath;
    this.mediaStore = mediaStore;
    this._saveTimer = null;

    this.agentKeys = Object.keys(this.config.agents);
    this.unread = {};
    this.lastSeenPolledText = {};
    for (const k of this.agentKeys) {
      this.unread[k] = [];
      this.lastSeenPolledText[k] = null;
    }

    this.transcript = this._loadTranscript(); // Persisted recent 150 events for dashboard
    this.botHops = 0;
    this.conversationEpoch = 0;
    this.alternateIdx = 0;

    // Deduplication across the 2 NapCat bots in the same QQ group
    this.seenMessageIds = new Map();
    this.seenFingerprints = new Map();
    this.selfSentFingerprints = [];

    // Human message debounce state
    this._debounceTimer = null;
    this._pendingHumanMentions = new Set();
    this._pendingHumanTexts = [];

    // Agents currently waiting on their bridge (drives the dashboard typing indicator)
    this._thinking = new Set();

    // Proactive polling timers
    this._pollTimers = [];
    this._stopped = false;

    this.onebot.on('group_message', (evt) => {
      this.handleIncomingGroupMessage(evt).catch((err) => {
        this._logSystem(`处理 QQ 消息异常: ${err.message}`, 'error');
      });
    });
  }

  startProactivePollers() {
    for (const t of this._pollTimers) clearInterval(t);
    this._pollTimers = [];
    for (const agentKey of this.agentKeys) {
      const poll = this.config.agents[agentKey]?.proactive_poll;
      if (!poll?.enabled || !poll.endpoint) continue;

      const bridge = this.bridges[agentKey];
      // Establish baseline once so existing history is not re-sent to QQ
      bridge.fetchLatestAssistantMessage().then((initial) => {
        this.lastSeenPolledText[agentKey] = initial;
      });

      const intervalMs = Math.max(5000, Number(poll.interval_ms || 20000));
      const timer = setInterval(() => {
        this._pollAgentProactive(agentKey).catch(() => {});
      }, intervalMs);
      this._pollTimers.push(timer);
    }
  }

  async _pollAgentProactive(agentKey) {
    if (this._stopped || this.config.routing.paused) return;
    const bridge = this.bridges[agentKey];
    if (!bridge || bridge.isBusy) return;

    const latest = await bridge.fetchLatestAssistantMessage();
    if (!latest) return;
    if (this.lastSeenPolledText[agentKey] === null) {
      this.lastSeenPolledText[agentKey] = latest;
      return;
    }
    if (latest === this.lastSeenPolledText[agentKey]) return;

    // Ignore if this text matches something we just sent as this agent
    if (this._matchesSelfSent(agentKey, latest)) {
      this.lastSeenPolledText[agentKey] = latest;
      return;
    }

    this.lastSeenPolledText[agentKey] = latest;
    const displayName = this.config.agents[agentKey].display_name;
    this._logSystem(`捕获到 ${displayName} 的主动消息，准备转发到群里`, 'info');
    await this._publishAgentReply(agentKey, latest, {
      source: 'proactive_poll',
      allowFollowUp: true,
      isBotToBotTurn: false,
      epoch: this.conversationEpoch,
    });
  }

  stop() {
    this._stopped = true;
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._flushTranscript();
    }
    for (const t of this._pollTimers) clearInterval(t);
    this._pollTimers = [];
  }

  _loadTranscript() {
    if (!this._transcriptPath) return [];
    try {
      const data = JSON.parse(fs.readFileSync(this._transcriptPath, 'utf8'));
      return Array.isArray(data) ? data.slice(-150) : [];
    } catch {
      return [];
    }
  }

  _scheduleSaveTranscript() {
    if (!this._transcriptPath) return;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flushTranscript();
    }, 600);
    this._saveTimer.unref?.();
  }

  _flushTranscript() {
    if (!this._transcriptPath) return;
    try {
      fs.mkdirSync(path.dirname(this._transcriptPath), { recursive: true });
      fs.writeFileSync(this._transcriptPath, JSON.stringify(this.transcript.slice(-150), null, 2), 'utf8');
    } catch {}
  }

  clearTranscript() {
    this.transcript = [];
    this._flushTranscript();
    this._emitEvent('state', this.getState());
  }

  getState() {
    const agents = {};
    for (const k of this.agentKeys) {
      agents[k] = {
        display_name: this.config.agents[k].display_name,
        qq: this.config.agents[k].qq,
        openai_base_url: this.config.agents[k].openai_base_url,
        busy: Boolean(this.bridges[k]?.isBusy || this._thinking.has(k)),
        unread_count: this.unread[k]?.length || 0,
        health: this.bridges[k]?.lastHealth || { ok: false, detail: '未知' },
      };
    }
    return {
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
      },
      transcript: this.transcript.slice(-80),
    };
  }

  updateRouting(patch) {
    const r = this.config.routing;
    if (typeof patch.paused === 'boolean') r.paused = patch.paused;
    if (typeof patch.proactive_bot_to_bot === 'boolean') r.proactive_bot_to_bot = patch.proactive_bot_to_bot;
    if (patch.max_bot_hops != null && Number.isFinite(Number(patch.max_bot_hops))) {
      r.max_bot_hops = Math.max(0, Math.min(20, Math.floor(Number(patch.max_bot_hops))));
    }
    if (['alternate', 'muse', 'gemini'].includes(patch.default_first_responder)) {
      r.default_first_responder = patch.default_first_responder;
    }
    if (patch.debounce_ms != null && Number.isFinite(Number(patch.debounce_ms))) {
      r.debounce_ms = Math.max(0, Math.min(15000, Math.floor(Number(patch.debounce_ms))));
    }
    this._emitEvent('state', this.getState());
  }

  resetConversation() {
    this.conversationEpoch += 1;
    this.botHops = 0;
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    this._pendingHumanMentions.clear();
    this._pendingHumanTexts = [];
    for (const k of this.agentKeys) this.unread[k] = [];
    this._logSystem('已重置互聊轮数与未读队列', 'info');
    this._emitEvent('state', this.getState());
  }

  /**
   * Entry point for simulated owner messages from the local Web Dashboard (works even without NapCat!).
   */
  async handleSimulatedOwnerMessage(text, images = []) {
    const clean = String(text || '').trim();
    const imgList = Array.isArray(images) ? images : [];
    if (!clean && imgList.length === 0) return;
    await this.handleIncomingGroupMessage({
      viaBot: 'simulator',
      groupId: Number(this.config.qq.group_id),
      userId: Number(this.config.qq.owner_qq),
      messageId: `sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      senderName: this.config.qq.owner_name || '主人',
      text: clean || '[图片]',
      atTargets: [],
      hasMedia: imgList.length > 0,
      images: imgList,
      timestamp: Date.now(),
      isSimulated: true,
    });
  }

  async manualTriggerAgent(agentKey, customHint = '') {
    if (!this.bridges[agentKey]) {
      throw new Error(`未知 Agent: ${agentKey}`);
    }
    if (customHint && customHint.trim()) {
      this._pushUnread(agentKey, {
        senderRole: 'owner',
        senderName: this.config.qq.owner_name || '主人',
        text: customHint.trim(),
        timestamp: Date.now(),
      });
    } else if (this.unread[agentKey].length === 0) {
      // Feed last 2 transcript items so the manually nudged agent has context
      const recent = this.transcript
        .filter((m) => m.role !== 'system')
        .slice(-2);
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
        senderName: this.config.qq.owner_name || '主人',
        text: '（点名让你在群里主动打个招呼或接一下话）',
        timestamp: Date.now(),
      });
    }
    this.botHops = 0;
    const epoch = this.conversationEpoch;
    await this._runAgentTurn(agentKey, {
      required: true,
      allowFollowUp: true,
      isBotToBotTurn: false,
      epoch,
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
          logger.warn('orchestrator', `下载 QQ 图片失败: ${err.message}`, item.slice(0, 120));
        }
      }
    }
    return out;
  }

  async handleIncomingGroupMessage(evt) {
    // 1. Strict group filter
    if (Number(evt.groupId) !== Number(this.config.qq.group_id)) return;
    const rawImages = Array.isArray(evt.images) ? evt.images : [];
    const text = String(evt.text || '').trim() || (rawImages.length > 0 ? '[图片]' : '');
    if (!text) return;

    // 2. Deduplicate events delivered by BOTH NapCat instances in the same group
    if (this._isDuplicateEvent({ ...evt, text })) return;

    const images = await this._normalizeIncomingImages(rawImages);
    const senderRole = this._identifySenderRole(evt.userId);
    const senderName = this._resolveSenderName(senderRole, evt.senderName);

    // 3. Suppress cross-echo of messages our own orchestrator just sent as Muse / Gemini
    if (senderRole !== 'owner' && senderRole !== 'other') {
      if (this._matchesSelfSent(senderRole, text)) {
        return;
      }
      // If an alt QQ account sent a message externally (not via orchestrator), record and route to the other agent
      this._recordTranscript({
        role: senderRole,
        senderName,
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
          }).catch((err) => this._logSystem(err.message, 'error'));
        }
      }
      return;
    }

    // 4. Owner slash commands (execute immediately, never forwarded to AIs)
    if (senderRole === 'owner' && text.startsWith('/') && images.length === 0) {
      const handled = await this._handleSlashCommand(text, evt.isSimulated);
      if (handled) return;
    }

    // 5. Record human / guest message in transcript & both agents' unread buffers
    this._recordTranscript({
      role: senderRole,
      senderName,
      text,
      images,
      timestamp: evt.timestamp,
      source: evt.isSimulated ? 'simulator' : 'qq',
    });

    for (const k of this.agentKeys) {
      this._pushUnread(k, {
        senderRole,
        senderName,
        text,
        images,
        timestamp: evt.timestamp,
      });
    }

    if (this.config.routing.paused) {
      this._logSystem('当前处于暂停状态，消息已记录到未读缓冲但未触发回复', 'info');
      return;
    }

    // 6. Reset anti-loop hop counter & advance epoch when human speaks
    this.botHops = 0;
    this.conversationEpoch += 1;

    const mentioned = this._detectMentions(evt.text, evt.atTargets);
    for (const k of mentioned) this._pendingHumanMentions.add(k);
    this._pendingHumanTexts.push(evt.text);

    // 7. Debounce rapid consecutive human messages into one clean dispatch
    const debounceMs = Math.max(0, Number(this.config.routing.debounce_ms || 0));
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    if (debounceMs === 0) {
      await this._flushHumanTurn();
    } else {
      this._debounceTimer = setTimeout(() => {
        this._flushHumanTurn().catch((err) => this._logSystem(err.message, 'error'));
      }, debounceMs);
    }
  }

  async _flushHumanTurn() {
    this._debounceTimer = null;
    const mentions = Array.from(this._pendingHumanMentions);
    this._pendingHumanMentions.clear();
    this._pendingHumanTexts = [];

    if (this.config.routing.paused || this._stopped) return;
    const epoch = this.conversationEpoch;

    if (mentions.length === 1) {
      // Directly addressed one agent -> that agent replies first, then optionally invites the other
      await this._runAgentTurn(mentions[0], {
        required: true,
        allowFollowUp: true,
        isBotToBotTurn: false,
        epoch,
      });
      return;
    }

    if (mentions.length >= 2) {
      // Addressed BOTH agents -> reply sequentially so the second sees the first's reply
      const ordered = this._pickOrderedAgents();
      await this._runAgentTurn(ordered[0], {
        required: true,
        allowFollowUp: false,
        isBotToBotTurn: false,
        epoch,
      });
      if (epoch === this.conversationEpoch && !this.config.routing.paused) {
        await this._runAgentTurn(ordered[1], {
          required: true,
          allowFollowUp: true,
          isBotToBotTurn: false,
          epoch,
        });
      }
      return;
    }

    // Addressed the whole group without naming either -> pick default first responder,
    // then let the second agent naturally see both owner's message & first reply and chime in!
    const ordered = this._pickOrderedAgents();
    await this._runAgentTurn(ordered[0], {
      required: true,
      allowFollowUp: true,
      isBotToBotTurn: false,
      epoch,
    });
  }

  async _runAgentTurn(agentKey, { required, allowFollowUp, isBotToBotTurn, epoch }) {
    if (this._stopped || this.config.routing.paused) return false;
    if (epoch !== this.conversationEpoch) return false;

    const maxHops = Number(this.config.routing.max_bot_hops ?? 3);
    if (isBotToBotTurn && this.botHops >= maxHops) {
      this._logSystem(
        `触发防死循环熔断（已连续互聊 ${this.botHops}/${maxHops} 轮），等待主人再次发言`,
        'warn',
      );
      return false;
    }

    const items = this.unread[agentKey].slice();
    if (items.length === 0) return false;
    this.unread[agentKey] = [];

    const agentCfg = this.config.agents[agentKey];
    const bridge = this.bridges[agentKey];
    const prompt = this.buildPrompt(agentKey, items, { required });
    const batchImages = items.flatMap((m) => m.images || []).slice(-4);

    this._thinking.add(agentKey);
    this._emitEvent('state', this.getState());
    let turnResult;
    try {
      turnResult = await (bridge.sendTurn ? bridge.sendTurn(prompt, batchImages) : bridge.sendPrompt(prompt).then((t) => ({ text: t, images: [] })));
    } catch (err) {
      this._thinking.delete(agentKey);
      // Put unread items back so context isn't lost on transient error
      this.unread[agentKey] = [...items, ...this.unread[agentKey]].slice(
        -Number(this.config.routing.max_unread_context || 12),
      );
      this._logSystem(`${agentCfg.display_name} 调用失败: ${err.message}`, 'error', { retryAgent: agentKey });
      this._emitEvent('state', this.getState());
      return false;
    }

    this._thinking.delete(agentKey);

    // Check if paused or superseded by a newer human message while waiting
    if (this._stopped || this.config.routing.paused || epoch !== this.conversationEpoch) {
      this._logSystem(`${agentCfg.display_name} 回复完成，但期间群聊状态已切换，跳过发送`, 'info');
      this._emitEvent('state', this.getState());
      return false;
    }

    const cleaned = cleanAgentReply(turnResult?.text, agentCfg.display_name);
    const replyImages = Array.isArray(turnResult?.images) ? turnResult.images : [];
    if (isPassReply(cleaned) && replyImages.length === 0) {
      this._logSystem(`${agentCfg.display_name} 看完消息后选择静默 ([PASS])`, 'info');
      this._emitEvent('state', this.getState());
      return false;
    }

    // Update poller baseline so proactive poller won't re-broadcast our own solicited reply
    if (cleaned) this.lastSeenPolledText[agentKey] = cleaned;

    return this._publishAgentReply(agentKey, cleaned, {
      source: 'orchestrator',
      allowFollowUp,
      isBotToBotTurn,
      epoch,
      images: replyImages,
    });
  }

  async _publishAgentReply(agentKey, replyText, { source, allowFollowUp, isBotToBotTurn, epoch, images = [] }) {
    const agentCfg = this.config.agents[agentKey];
    const chunks = splitMessage(replyText, Number(this.config.routing.max_chunk_chars || 800));
    if (chunks.length === 0 && images.length === 0) return false;

    // Record self-sent fingerprints BEFORE calling NapCat so cross-bot echoes are immediately recognized
    if (replyText) this._recordSelfSent(agentKey, replyText);
    for (const c of chunks) this._recordSelfSent(agentKey, c);
    if (images.length > 0) this._recordSelfSent(agentKey, '[图片]');

    // Random human-like pacing delay before sending to QQ
    const minD = Math.max(0, Number(this.config.routing.send_delay_min_ms ?? 1500));
    const maxD = Math.max(minD, Number(this.config.routing.send_delay_max_ms ?? 3500));
    const delayMs = maxD > 0 ? Math.floor(minD + Math.random() * (maxD - minD)) : 0;
    if (delayMs > 0) await sleep(delayMs);

    if (this._stopped || this.config.routing.paused || epoch !== this.conversationEpoch) {
      return false;
    }

    if (isBotToBotTurn) {
      this.botHops += 1;
    }

    // Resolve image files for NapCat base64 sending
    const sendableImages = images
      .map((img) => (img?.id && this.mediaStore ? this.mediaStore.resolveFile(img.id) : null))
      .filter(Boolean);

    // Send to QQ group if NapCat for this bot is connected
    let deliveredToQq = false;
    if (this.onebot.isConnected(agentKey)) {
      const sendList = chunks.length > 0 ? chunks : [''];
      for (let i = 0; i < sendList.length; i += 1) {
        const imgsForChunk = i === sendList.length - 1 ? sendableImages : [];
        try {
          await this.onebot.sendGroupMessage(agentKey, this.config.qq.group_id, sendList[i], null, imgsForChunk);
          deliveredToQq = true;
          if (i < sendList.length - 1) await sleep(1200);
        } catch (err) {
          this._logSystem(`通过 NapCat(${agentKey}) 发送失败: ${err.message}`, 'error');
        }
      }
    }

    const now = Date.now();
    const displayBody = replyText || (images.length > 0 ? '[图片]' : '');
    this._recordTranscript({
      role: agentKey,
      senderName: agentCfg.display_name,
      text: displayBody,
      images,
      timestamp: now,
      source: deliveredToQq ? `qq+${source}` : `web_only+${source}`,
    });

    this._pushUnreadToOthers(agentKey, {
      senderRole: agentKey,
      senderName: agentCfg.display_name,
      text: displayBody,
      images,
      timestamp: now,
    });

    this._emitEvent('state', this.getState());

    // Invite the other agent to optionally chime in
    if (allowFollowUp && this.config.routing.proactive_bot_to_bot && !this.config.routing.paused) {
      const otherKey = this._getOtherAgentKey(agentKey);
      if (otherKey && this.botHops < Number(this.config.routing.max_bot_hops ?? 3)) {
        await this._runAgentTurn(otherKey, {
          required: false,
          allowFollowUp: true,
          isBotToBotTurn: true,
          epoch,
        });
      } else if (otherKey) {
        this._logSystem(
          `已达本轮最大互聊次数 (${this.botHops}/${this.config.routing.max_bot_hops})，暂不再触发 ${this.config.agents[otherKey].display_name}`,
          'warn',
        );
      }
    }

    return true;
  }

  /**
   * Builds a natural-language Chinese message envelope that avoids triggering
   * Meta Muse's anti-prompt-injection filters while clearly labeling every speaker.
   */
  buildPrompt(agentKey, items, { required }) {
    const ownerName = this.config.qq.owner_name || '主人';
    const otherKey = this._getOtherAgentKey(agentKey);
    const otherName = otherKey ? this.config.agents[otherKey].display_name : '另一位AI';

    const lines = items.map((m) => `${m.senderName}：${m.text}`);
    const body = lines.join('\n');

    if (required) {
      return [
        `【QQ三人小群消息同步（群成员：${ownerName}、你、${otherName}）】`,
        body,
        '',
        `（上面是群里最新对话，请区分发言人不要把 ${otherName} 的观点当成 ${ownerName} 本人的记忆。直接用你平时的自然口吻回复群里即可，不需要加名字前缀。）`,
      ].join('\n');
    }

    return [
      `【QQ三人小群消息同步（群成员：${ownerName}、你、${otherName}）】`,
      body,
      '',
      `（上面是群里刚发的新消息，没有强制要求你接话。如果你看到后有想插话、补充或互动吐槽的，直接自然回复即可，不要带名字前缀；如果觉得这句不需要接话，请只回复 [PASS] 即可。）`,
    ].join('\n');
  }

  async _handleSlashCommand(cmdText, isSimulated) {
    const parts = cmdText.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts[1];
    let reply = null;

    if (cmd === '/status') {
      const s = this.getState();
      const mConn = s.qq.connections.muse?.connected ? '已连' : '未连';
      const gConn = s.qq.connections.gemini?.connected ? '已连' : '未连';
      reply = [
        `[中枢状态]`,
        `运行状态：${s.routing.paused ? '已暂停' : '运行中'}`,
        `NapCat：八千代(${mConn}) / Gemini(${gConn})`,
        `互聊熔断：${s.runtime.bot_hops} / ${s.routing.max_bot_hops} 轮`,
        `主动互聊：${s.routing.proactive_bot_to_bot ? '开启' : '关闭'}`,
      ].join('\n');
    } else if (cmd === '/pause') {
      this.updateRouting({ paused: true });
      this.conversationEpoch += 1;
      reply = '[中枢] 已暂停自动回复与互聊，发送 /resume 恢复。';
    } else if (cmd === '/resume') {
      this.updateRouting({ paused: false });
      reply = '[中枢] 已恢复群聊自动响应。';
    } else if (cmd === '/reset') {
      this.resetConversation();
      reply = '[中枢] 已重置互聊轮数与未读队列。';
    } else if (cmd === '/hops' && arg != null && !Number.isNaN(Number(arg))) {
      const n = Math.max(0, Math.min(20, Math.floor(Number(arg))));
      this.updateRouting({ max_bot_hops: n });
      reply = `[中枢] 最大连续互聊轮数已设为 ${n}（设为 0 即禁止 AI 互聊）。`;
    } else if (cmd === '/call' && arg) {
      const target = arg.toLowerCase().includes('gem') ? 'gemini' : arg.toLowerCase().includes('muse') || arg.includes('八千代') ? 'muse' : null;
      if (target) {
        this._logSystem(`主人指令点名触发 ${this.config.agents[target].display_name}`, 'info');
        this.manualTriggerAgent(target).catch((err) => this._logSystem(err.message, 'error'));
        return true;
      }
      reply = '[中枢] 用法：/call muse 或 /call gemini';
    } else {
      return false;
    }

    this._logSystem(reply, 'info');
    if (!isSimulated) {
      const senderKey = this.onebot.isConnected('muse') ? 'muse' : this.onebot.isConnected('gemini') ? 'gemini' : null;
      if (senderKey) {
        this._recordSelfSent(senderKey, reply);
        await this.onebot.sendGroupMessage(senderKey, this.config.qq.group_id, reply).catch(() => {});
      }
    }
    return true;
  }

  _pickOrderedAgents() {
    if (this.agentKeys.length < 2) return [...this.agentKeys];
    const mode = this.config.routing.default_first_responder;
    if (mode === 'muse' && this.agentKeys.includes('muse')) {
      return ['muse', ...this.agentKeys.filter((k) => k !== 'muse')];
    }
    if (mode === 'gemini' && this.agentKeys.includes('gemini')) {
      return ['gemini', ...this.agentKeys.filter((k) => k !== 'gemini')];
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
      if (atTargets.includes('all')) {
        hits.add(key);
        continue;
      }
      if (cfg.qq && atTargets.includes(String(cfg.qq))) {
        hits.add(key);
        continue;
      }
      const aliases = [cfg.display_name, ...(cfg.aliases || [])].filter(Boolean);
      for (const alias of aliases) {
        if (lower.includes(String(alias).toLowerCase())) {
          hits.add(key);
          break;
        }
      }
    }
    return Array.from(hits);
  }

  _identifySenderRole(userId) {
    const uid = Number(userId);
    if (uid === Number(this.config.qq.owner_qq)) return 'owner';
    for (const k of this.agentKeys) {
      if (uid === Number(this.config.agents[k].qq)) return k;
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
    const maxLen = Number(this.config.routing.max_unread_context || 12);
    this.unread[agentKey].push(item);
    if (this.unread[agentKey].length > maxLen) {
      this.unread[agentKey] = this.unread[agentKey].slice(-maxLen);
    }
  }

  _pushUnreadToOthers(senderKey, item) {
    for (const k of this.agentKeys) {
      if (k !== senderKey) this._pushUnread(k, item);
    }
  }

  _isDuplicateEvent(evt) {
    const now = Date.now();
    // Prune old entries
    for (const [id, ts] of this.seenMessageIds) {
      if (now - ts > 5 * 60 * 1000) this.seenMessageIds.delete(id);
    }
    for (const [fp, ts] of this.seenFingerprints) {
      if (now - ts > 5000) this.seenFingerprints.delete(fp);
    }

    if (evt.messageId && this.seenMessageIds.has(evt.messageId)) {
      return true;
    }
    const fp = `${evt.userId}:${evt.text.trim()}`;
    if (this.seenFingerprints.has(fp)) {
      return true;
    }

    if (evt.messageId) this.seenMessageIds.set(evt.messageId, now);
    this.seenFingerprints.set(fp, now);
    return false;
  }

  _recordSelfSent(agentKey, text) {
    const now = Date.now();
    this.selfSentFingerprints = this.selfSentFingerprints.filter((e) => now - e.ts < 20000);
    this.selfSentFingerprints.push({
      agentKey,
      text: String(text || '').trim(),
      ts: now,
    });
  }

  _matchesSelfSent(agentKey, text) {
    const now = Date.now();
    const norm = String(text || '').trim();
    this.selfSentFingerprints = this.selfSentFingerprints.filter((e) => now - e.ts < 20000);
    return this.selfSentFingerprints.some((e) => e.agentKey === agentKey && e.text === norm);
  }

  _recordTranscript(entry) {
    this.transcript.push(entry);
    if (this.transcript.length > 150) {
      this.transcript = this.transcript.slice(-150);
    }
    this._scheduleSaveTranscript();
    this._emitEvent('message', entry);
  }

  _logSystem(text, level = 'info', extra = {}) {
    logger.log(level === 'error' || level === 'warn' ? level : 'info', 'orchestrator', text);
    const entry = {
      role: 'system',
      senderName: level === 'error' ? '系统异常' : level === 'warn' ? '调度熔断' : '系统日志',
      level,
      text,
      timestamp: Date.now(),
      source: 'hub',
      ...extra,
    };
    this._recordTranscript(entry);
  }

  _emitEvent(type, payload) {
    this.emit('hub_event', { type, payload });
  }
}
