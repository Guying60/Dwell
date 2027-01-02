/* Dwell · QQ 群聊中枢 — Web UI（零依赖，原生 ES Module） */
import { md } from './markdown.js';
import { ComposerDraft, claimDraftTab, composerScope, openDraftImages, DRAFT_TTL } from './composer-draft.js';
import { HISTORY_WINDOW_LIMIT, HISTORY_PAGE_SIZE, mergeHistory, prependHistory, appendHistory, mergeReconnect } from './history-window.js';
import { animateLiveBatch, contentRevealClass, replyingAgents } from './message-motion.js';
import { runConfirmedControl } from './control-actions.js';
import { HistoryMediaUpdates } from './history-media.js';
import { createHistorySearch } from './history-search.js';
import { mentionAt, replaceMention } from './composer-mention.js';

const historyMedia = new HistoryMediaUpdates();

const $ = (sel, root = document) => root.querySelector(sel);

/* ─────────────────────────── Icons (Lucide paths, MIT) ─────────────────────────── */
const ICONS = {
  windows: '<path stroke="none" fill="currentColor" d="M2 5l8-1.1V11H2zm9.5-1.3L22 2v9H11.5zM2 12.5h8v7.6L2 19zm9.5 0H22V22l-10.5-1.7z"/>',
  containers: '<path stroke-width="1.6" d="m3 10 4.5-2.5L12 10v5l-4.5 2.5L3 15zm9 0 4.5-2.5L21 10v5l-4.5 2.5L12 15zm-4.5-2.5v-3L12 2l4.5 2.5v3M8 4.8 12 7l4-2.2M12 7v3m-9 0 4.5 2.5L12 10l4.5 2.5L21 10M7.5 12.5v5L12 20l4.5-2.5v-5"/>',
  browser: '<rect x="2" y="4" width="20" height="16" rx="3"/><path d="M2 9h20M6 6.5h.1m3 0h.1"/>',
  scan: '<path d="M3 8V4a1 1 0 0 1 1-1h4m8 0h4a1 1 0 0 1 1 1v4M3 16v4a1 1 0 0 0 1 1h4m13-5v4a1 1 0 0 1-1 1h-4M3 12h18"/>',
  search: '<circle cx="10.5" cy="10.5" r="7.25"/><path d="m16 16 5 5"/>',
  up: '<path d="M12 19V5m-7 7 7-7 7 7"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2 20v-1a6 5 0 0 1 6-5h2a6 5 0 0 1 6 5v1m0-15a3.5 3.5 0 0 1 0 6.5M18 15q4 1 4 5"/>',
  slash: '<rect x="3" y="3" width="18" height="18" rx="5"/><path d="m14 7-4 10"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  rotate: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  sliders: '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  panel: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>',
  down: '<path d="M12 5v14M19 12l-7 7-7-7"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  minus: '<path d="M5 12h14"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  message: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
  radio: '<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/>',
  megaphone: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  wand: '<path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72"/><path d="m14 7 3 3M5 6v4M19 14v4M10 2v2M7 8H3M21 16h-4M11 3H9"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
  ext: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  compass: '<circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
  camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
};
const icon = (name) =>
  `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;

/* ─────────────────────────── Helpers ─────────────────────────── */
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const pad = (n) => String(n).padStart(2, '0');
const hm = (ts, sec = false) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${sec ? ':' + pad(d.getSeconds()) : ''}`;
};
const fullTime = (ts) => new Date(ts).toLocaleString('zh-CN', { hour12: false });
const dayKey = (ts) => new Date(ts).toDateString();
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return '今天';
  if (d.toDateString() === yest.toDateString()) return '昨天';
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
const firstChar = (s) => Array.from(String(s || '?').trim())[0] || '?';
const hostOf = (url) => {
  try { return new URL(url).host; } catch { return url || '—'; }
};
function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}
function setHTML(node, html) {
  if (node._html !== html) {
    node._html = html;
    node.innerHTML = html;
  }
}
function fillIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((n) => {
    n.outerHTML = icon(n.dataset.icon);
  });
}

/* ─────────────────────────── Identity / colors ─────────────────────────── */
const TONES = {
  owner: ['#c6c9d0', '#474b55'],
  muse: ['#a9c8fa', '#355e97'],
  gemini: ['#d5bdfa', '#72509a'],
  other: ['#bccad9', '#506073'],
};
const EXTRA_TONES = [['#89d5c1', '#296a63'], ['#c5bdf7', '#544888'], ['#a2ceeb', '#375d83'], ['#f4b6b6', '#904753']];
function tone(role) {
  if (TONES[role]) return TONES[role];
  let x = 0;
  for (const c of String(role)) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return EXTRA_TONES[x % EXTRA_TONES.length];
}
const toneStyle = (role) => {
  const [a, b] = tone(role);
  return `--c1:${a};--c:${b};--g:linear-gradient(135deg,${a},${b})`;
};
function avatarUrlFor(role, qq) {
  const info = S.state?.avatars?.[role];
  if (info) return info.url || null;
  if (role === 'other') {
    const n = Number(qq);
    if (Number.isInteger(n) && n >= 10000 && n <= 9999999999999) {
      return `/api/avatar/qq/${n}`;
    }
  }
  return null;
}

function avatar(role, name, { dot, qq, imgUrl } = {}) {
  const bot = role === 'muse' || role === 'gemini';
  const resolvedUrl = imgUrl !== undefined ? imgUrl : avatarUrlFor(role, qq);
  const showImg = Boolean(resolvedUrl && !S.failedAvatars.has(resolvedUrl));
  const inner = bot
    ? `<img class="av-fb" src="/${role}.webp" alt="" />`
    : `<span class="av-fb">${esc(firstChar(name))}</span>`;
  const img = showImg
    ? `<img class="av-img" src="${esc(resolvedUrl)}" alt="" decoding="async" />`
    : '';
  return `<span class="av${bot ? ' bot' : ''}${showImg ? ' has-img' : ''}" data-av-role="${esc(role)}" data-av-name="${esc(name)}" aria-hidden="true" style="${toneStyle(role)}">${inner}${img}${dot ? `<i class="dot ${dot}"></i>` : ''}</span>`;
}
function sourceTag(src) {
  if (!src) return null;
  const proactive = src.includes('proactive');
  if (src === 'qq') return ['QQ', 'qq'];
  if (src === 'qq_external') return ['QQ · 外部', 'qq'];
  if (src.startsWith('qq+')) return proactive ? ['主动', 'qq'] : null;
  if (src.startsWith('web_only')) return [proactive ? '主动 · 仅网页' : '仅网页', 'web'];
  return null;
}

/* ─────────────────────────── State ─────────────────────────── */
function preference(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* Storage can be disabled for local pages. */ }
}

const CHAT_LIMIT = HISTORY_WINDOW_LIMIT;
const LOG_LIMIT = 600;
const isVisibleEntry = (m) => Boolean(m) && (m.role !== 'system' || m.commandReply === true);
const S = {
  state: null,
  ready: false,
  sse: 'connecting',
  last: null,
  lastDay: null,
  chatCount: 0,
  unseen: 0,
  hiddenUnread: 0,
  typingKey: null,
  pal: null,
  palIdx: 0,
  healthChecked: false,
  justSentAt: 0,
  logs: [],
  logLevel: '',
  logQuery: '',
  logFileText: '内存实时日志（落盘至 logs/hub-YYYY-MM-DD.log）',
  hasUnreadLogError: false,
  pendingImgs: [],
  readingImgs: 0,
  draft: null,
  draftReady: false,
  draftBusy: false,
  draftError: false,
  pendingState: null,
  pendingChecks: 0,
  historyScope: null,
  historyVersion: null,
  historyHasMore: false,
  historyHasNewer: false,
  historyFocusSeq: null,
  historyAbort: null,
  historyLoading: false,
  historyGeneration: 0,
  historyDetached: false,
  historyEnabled: false,
  historyFetchingLatest: false,
  historyLiveBuffer: [],
  historyBufferOverflow: false,
  historyHighWater: 0,
  transcript: [],
  incoming: [],
  failedAvatars: new Set(),
  avatarBusy: false,
  shortcuts: null,
  shortcutBusy: false,
  settingsTab: 'general',
  settingsBase: null,
  settingsDraft: null,
  settingsConfigLoading: false,
  settingsConfigError: null,
  settingsSaving: false,
};
const BASE_TITLE = document.title;

const el = {
  app: $('.app'),
  feed: $('#feed'),
  list: $('#list'),
  typing: $('#typing'),
  empty: $('#empty'),
  input: $('#input'),
  send: $('#sendBtn'),
  sendLabel: null,
  imgBtn: $('#imgBtn'),
  commandsBtn: $('#commandsBtn'),
  draftStatus: $('#draftStatus'),
  draftStatusText: $('#draftStatusText'),
  draftCheck: $('#draftCheck'),
  draftEdit: $('#draftEdit'),
  historyMore: $('#historyMore'),
  historyNewer: $('#historyNewer'),
  palette: $('#palette'),
  jump: $('#jumpBtn'),
  toasts: $('#toasts'),
  search: $('#historySearchPanel'),
};

let historySearch = null;
const agentsOf = () => Object.entries(S.state?.agents || {});
const agentName = (k) => S.state?.agents?.[k]?.display_name || k;
const ownerName = () => S.state?.qq?.owner_name || '主人';

/* ─────────────────────────── Network ─────────────────────────── */
async function post(url, data, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data),
  });
  let body = {};
  try { body = await res.json(); } catch {}
  if (!res.ok || body.ok === false) {
    const err = new Error(body.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

const pendingExtensionReloads = new Set();
async function reloadBrowserExtension(key) {
  if (!['muse', 'gemini'].includes(key) || pendingExtensionReloads.has(key)) return;
  pendingExtensionReloads.add(key);
  renderLinks();
  try {
    const result = await post('/api/bridge/reload-extension', { agent: key }, { 'X-Dwell-Action': 'reload-extension' });
    const ready = result.reconnected && !result.refreshRequired;
    toast(ready ? '扩展已重载，原网页已就绪。'
      : result.refreshRequired ? '扩展已连接，原网页尚未就绪。请确认任务已结束，保存草稿并刷新原网页。'
      : '尚未确认扩展重新连接，请检查浏览器扩展页。', ready ? 'ok' : 'warn', 6500);
  } catch (err) {
    toast(`重载失败：${err.message}`, 'err', 6500);
  } finally {
    pendingExtensionReloads.delete(key);
    renderLinks();
  }
}

function toast(text, type = 'info', ms = 2600) {
  const ic = { ok: 'check', warn: 'alert', err: 'alert', info: 'info' }[type] || 'info';
  const t = h(`<div class="toast ${type}">${icon(ic)}<span>${esc(text)}</span></div>`);
  el.toasts.append(t);
  while (el.toasts.children.length > 4) el.toasts.firstElementChild.remove();
  setTimeout(() => {
    t.classList.add('out');
    t.addEventListener('animationend', () => t.remove(), { once: true });
  }, ms);
}

// Local console only. Fixed transition codes, no payloads, URLs or IDs; bound
// both duplicate transitions and total diagnostic output for long-lived tabs.
const webDiagnosticStates = new Map();
let webDiagnosticCount = 0;
function webDiagnostic(channel, result) {
  if (webDiagnosticCount >= 100 || webDiagnosticStates.get(channel) === result) return;
  webDiagnosticStates.set(channel, result);
  webDiagnosticCount++;
  console.debug('[dwell]', channel, result);
}

function connect() {
  const es = new EventSource('/api/events?compact=1');
  es.onopen = () => {
    webDiagnostic('SSE', 'connected');
    S.sse = 'open';
    if (S.state) scheduleState(S.state);
  };
  es.onerror = () => {
    webDiagnostic('SSE', 'reconnecting');
    S.sse = 'reconnecting';
    S.ready = false; // re-render full transcript when the stream comes back
    S.historyAbort?.abort(); S.historyAbort = null; ++S.historyGeneration;
    S.historyLoading = false; S.historyFetchingLatest = false; S.historyLiveBuffer = []; S.historyBufferOverflow = false;
    historySearch?.refreshScope();
    if (S.state) scheduleState(S.state);
  };
  es.onmessage = (e) => {
    let evt;
    try { evt = JSON.parse(e.data); } catch { webDiagnostic('SSE_FRAME', 'invalid_json'); return; }
    if (evt.type === 'state') {
      S.sse = 'open';
      const reconnected = !S.ready;
      if (reconnected) webDiagnostic('SSE', 'state_restored');
      const historyScope = scopeKey(evt.payload.qq);
      const changedScope = S.historyScope !== historyScope;
      const changedVersion = S.historyVersion != null && evt.payload.historyVersion != null && S.historyVersion !== evt.payload.historyVersion;
      if (changedScope || changedVersion) { historyMedia.clear(); historySearch?.invalidate(); }
      else if (Array.isArray(evt.payload.transcript)) historyMedia.apply(evt.payload.transcript, composerScope(evt.payload.qq), evt.payload.historyVersion);
      S.historyEnabled = typeof evt.payload.historyHasMore === 'boolean';
      let needLatest = false;
      if (!S.ready) {
        S.ready = true;
        S.state = evt.payload;
        if (!changedScope && !changedVersion && S.transcript.length && evt.payload.transcript?.length && S.historyEnabled) {
          const viewingOlder = S.historyDetached || !nearBottom();
          const merged = mergeReconnect(S.transcript, evt.payload.transcript, { reading: viewingOlder, detached: S.historyDetached });
          S.historyHighWater = Math.max(S.historyHighWater, evt.payload.transcript.at(-1)?.historySeq || 0);
          S.historyHasNewer = S.historyHighWater > (merged.entries.at(-1)?.historySeq || 0);
          S.historyDetached = merged.detached || S.historyHasNewer;
          if (!viewingOlder) S.historyFocusSeq = null;
          if (!viewingOlder) S.historyHasMore = evt.payload.historyHasMore || merged.entries.length > evt.payload.transcript.length;
          // The durable reconnect snapshot covers buffered pre-disconnect
          // events. Any gap is reached through the newer cursor, not replayed.
          if (viewingOlder) { S.incoming = []; redrawAtAnchor(merged.entries); }
          else renderTranscript(merged.entries);
        } else resetHistory(evt.payload.transcript || [], evt.payload.historyHasMore);
        if (!S.healthChecked) {
          S.healthChecked = true;
          checkHealth(true);
        }
      } else if (changedScope || changedVersion || evt.payload.transcript?.length === 0 && (S.transcript.length || S.incoming.length)) {
        resetHistory(evt.payload.transcript || [], evt.payload.historyHasMore);
        needLatest = (changedScope || changedVersion) && !Array.isArray(evt.payload.transcript) && S.historyEnabled;
      }
      S.historyScope = historyScope;
      S.historyVersion = evt.payload.historyVersion ?? null;
      scheduleState(evt.payload);
      historySearch?.refreshScope();
      if (reconnected && !changedScope && !changedVersion) historySearch?.refreshIfOpen();
      if (needLatest) void loadLatestHistory(evt.payload.qq);
      void ensureComposerScope(evt.payload.qq, reconnected);
    } else if (evt.type === 'message' && S.ready) {
      onLiveMessage(evt.payload);
    } else if (evt.type === 'delivery' && S.ready) {
      onDeliveryUpdate(evt.payload);
    } else if (evt.type === 'message_media' && S.ready) {
      onMessageMedia(evt.payload);
    } else if (evt.type === 'log') {
      onLiveLog(evt.payload);
    }
  };
}

/* ─────────────────────────── Transcript ─────────────────────────── */
const nearBottom = () => el.feed.scrollHeight - el.feed.scrollTop - el.feed.clientHeight < 140;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let scrollFrame = 0;
let autoScrolling = false;
function stopSmoothScroll() {
  if (scrollFrame) {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }
  autoScrolling = false;
}
function scrollBottom(smooth, immediate = false) {
  stopSmoothScroll();
  const useSmooth = Boolean(smooth && !reducedMotion.matches);
  const run = () => {
    scrollFrame = 0;
    const target = Math.max(0, el.feed.scrollHeight - el.feed.clientHeight);
    const start = el.feed.scrollTop;
    const delta = target - start;
    if (!useSmooth || delta <= 2) {
      if (delta > 0) el.feed.scrollTop = target;
      autoScrolling = false;
      return;
    }
    const duration = Math.min(340, Math.max(180, 180 + Math.sqrt(delta) * 9));
    const t0 = performance.now();
    autoScrolling = true;
    const step = (now) => {
      if (!autoScrolling) return;
      const t = Math.min(1, (now - t0) / duration);
      // Critically-damped ease-out synchronized with bubble arrival.
      const eased = 1 - Math.pow(1 - t, 3.2);
      const currentTarget = Math.max(0, el.feed.scrollHeight - el.feed.clientHeight);
      el.feed.scrollTop = t >= 1 ? currentTarget : start + (currentTarget - start) * eased;
      if (t < 1) {
        scrollFrame = requestAnimationFrame(step);
      } else {
        scrollFrame = 0;
        autoScrolling = false;
      }
    };
    // Advance immediately on Frame 0 so arriving bubbles never animate off-screen.
    el.feed.scrollTop = start + Math.min(delta, Math.max(2, delta * 0.08));
    scrollFrame = requestAnimationFrame(step);
  };
  if (immediate) run();
  else scrollFrame = requestAnimationFrame(run);
}

function renderTranscript(list, { keepIncoming = false, keepPosition = false } = {}) {
  const fragment = document.createDocumentFragment();
  if (!keepIncoming) S.incoming.length = 0;
  S.transcript = Array.isArray(list) ? list.slice(-CHAT_LIMIT) : [];
  S.last = null;
  S.lastDay = null;
  S.chatCount = 0;
  if (!keepPosition) S.unseen = 0;
  for (const m of S.transcript) appendEntry(m, false, fragment);
  el.list.replaceChildren(fragment);
  updateEmpty();
  updateJump(keepPosition);
  updateHistoryButton();
  if (!keepPosition) scrollBottom(false);
}

function scopeKey(qq) { const s = composerScope(qq); return s ? `${s.ownerQq}:${s.groupId}` : null; }

function resetHistory(entries, hasMore) {
  historyMedia.clear();
  ++S.historyGeneration;
  S.historyAbort?.abort(); S.historyAbort = null;
  S.historyLoading = false;
  S.historyFetchingLatest = false;
  S.historyLiveBuffer = []; S.historyBufferOverflow = false;
  S.historyHighWater = entries.at(-1)?.historySeq || 0;
  S.historyDetached = false;
  S.historyHasNewer = false;
  S.historyFocusSeq = null;
  S.historyHasMore = Boolean(hasMore);
  renderTranscript(entries);
}

function updateHistoryButton() {
  const button = $('#historyMore');
  button.hidden = !S.historyEnabled || !S.historyHasMore;
  button.disabled = S.historyLoading || S.sse !== 'open';
  button.textContent = S.historyLoading ? '正在加载…' : '加载更早记录';
  el.historyNewer.hidden = !S.historyEnabled || !S.historyDetached || !hasNewerHistory();
  el.historyNewer.disabled = S.historyLoading || S.sse !== 'open';
  el.historyNewer.textContent = S.historyLoading ? '正在加载…' : '加载较新记录';
}

function hasNewerHistory() {
  return S.historyHasNewer || S.historyHighWater > (S.transcript.at(-1)?.historySeq || 0);
}

function visibleHistoryAnchor() {
  const feedTop = el.feed.getBoundingClientRect().top;
  for (const node of el.list.querySelectorAll('[data-history-seq]')) {
    const r = node.getBoundingClientRect();
    if (r.height && r.bottom > feedTop) return { seq: node.dataset.historySeq, offset: r.top - feedTop };
  }
  return null;
}

function redrawAtAnchor(entries) {
  stopSmoothScroll();
  const anchor = visibleHistoryAnchor();
  const previousTop = el.feed.scrollTop;
  renderTranscript(entries, { keepIncoming: true, keepPosition: true });
  const node = anchor && el.list.querySelector(`[data-history-seq="${CSS.escape(anchor.seq)}"]`);
  if (node) el.feed.scrollTop += node.getBoundingClientRect().top - el.feed.getBoundingClientRect().top - anchor.offset;
  else el.feed.scrollTop = previousTop;
}

async function requestHistory(qq, { before = null, after = null, around = null, version = null, signal } = {}) {
  const scope = composerScope(qq);
  if (!scope) throw new Error('当前群聊未就绪');
  const query = new URLSearchParams({ ownerQq: String(scope.ownerQq), groupId: String(scope.groupId), limit: String(HISTORY_PAGE_SIZE) });
  if (before != null) query.set('before', String(before));
  if (after != null) query.set('after', String(after));
  if (around != null) query.set('around', String(around));
  if (Number.isSafeInteger(version)) query.set('historyVersion', String(version));
  const res = await fetch('/api/history?' + query, { headers: { 'X-Dwell-Action': 'history' }, cache: 'no-store', signal });
  const data = await res.json();
  if (!res.ok || data.ok !== true || !Array.isArray(data.entries)) throw new Error(res.status === 404 ? '原消息已不存在' : res.status === 409 ? '聊天记录已变更，请重新搜索' : '读取聊天记录失败');
  return data;
}

function beginHistoryRequest(qq, { supersede = false, bufferLive = false } = {}) {
  if (supersede) ++S.historyGeneration;
  S.historyAbort?.abort();
  const controller = new AbortController();
  S.historyAbort = controller;
  S.historyLoading = true;
  S.historyFetchingLatest = bufferLive;
  S.historyLiveBuffer = [];
  S.historyBufferOverflow = false;
  const request = { generation: S.historyGeneration, scope: scopeKey(qq), version: S.historyVersion, controller };
  updateHistoryButton();
  return request;
}

function currentHistoryRequest(request, page) {
  return request.generation === S.historyGeneration && request.controller === S.historyAbort && !request.controller.signal.aborted &&
    request.scope === S.historyScope && request.version === S.historyVersion &&
    (!page || page.historyVersion === request.version || request.version == null);
}

function endHistoryRequest(request) {
  if (request.controller !== S.historyAbort) return;
  S.historyAbort = null;
  S.historyLoading = false;
  S.historyFetchingLatest = false;
  S.historyLiveBuffer = [];
  S.historyBufferOverflow = false;
  updateHistoryButton();
}

async function loadOlderHistory() {
  const before = S.transcript[0]?.historySeq;
  if (!S.historyEnabled || !S.historyHasMore || S.historyLoading || S.sse !== 'open' || !Number.isSafeInteger(before)) return;
  const request = beginHistoryRequest(S.state.qq);
  try {
    const page = await requestHistory(S.state.qq, { before, version: request.version, signal: request.controller.signal });
    if (!currentHistoryRequest(request, page)) return;
    historyMedia.apply(page.entries, composerScope(S.state.qq), S.historyVersion);
    const merged = prependHistory(S.transcript, page.entries.filter(e => e.historySeq < before));
    S.historyHasMore = Boolean(page.hasMore);
    S.historyDetached ||= merged.detached;
    S.historyHasNewer ||= merged.detached;
    redrawAtAnchor(merged.entries);
  } catch (err) { if (currentHistoryRequest(request)) toast('加载历史失败：' + err.message, 'err'); }
  finally { endHistoryRequest(request); }
}

async function loadNewerHistory() {
  const after = S.transcript.at(-1)?.historySeq;
  if (!S.historyEnabled || !S.historyDetached || !hasNewerHistory() || S.historyLoading || S.sse !== 'open' || !Number.isSafeInteger(after)) return;
  const request = beginHistoryRequest(S.state.qq);
  try {
    const page = await requestHistory(S.state.qq, { after, version: request.version, signal: request.controller.signal });
    if (!currentHistoryRequest(request, page)) return;
    historyMedia.apply(page.entries, composerScope(S.state.qq), S.historyVersion);
    const merged = appendHistory(S.transcript, page.entries.filter(e => e.historySeq > after));
    const newest = merged.entries.at(-1)?.historySeq || 0;
    S.historyHighWater = Math.max(S.historyHighWater, newest);
    S.historyHasMore ||= merged.trimmed;
    S.historyHasNewer = Boolean(page.hasNewer) || S.historyHighWater > newest;
    S.historyDetached = S.historyHasNewer;
    redrawAtAnchor(merged.entries);
  } catch (err) { if (currentHistoryRequest(request)) toast('加载较新记录失败：' + err.message, 'err'); }
  finally { endHistoryRequest(request); }
}

async function loadLatestHistory(qq = S.state?.qq) {
  const request = beginHistoryRequest(qq, { supersede: true, bufferLive: true });
  try {
    const page = await requestHistory(qq, { version: request.version, signal: request.controller.signal });
    if (!currentHistoryRequest(request, page)) return;
    historyMedia.apply(page.entries, composerScope(qq), S.historyVersion);
    // Only include newer buffered rows when no earlier events were dropped.
    const newest = page.entries.at(-1)?.historySeq ?? 0;
    const later = S.historyBufferOverflow ? [] : S.historyLiveBuffer.filter(e => e.historySeq > newest);
    const joined = mergeHistory(page.entries, later);
    const last = joined.at(-1)?.historySeq || 0;
    S.historyHighWater = Math.max(S.historyHighWater, last);
    S.historyHasMore = Boolean(page.hasMore) || joined.length > CHAT_LIMIT;
    S.historyHasNewer = S.historyHighWater > last;
    S.historyDetached = S.historyHasNewer;
    S.historyFocusSeq = null;
    renderTranscript(joined.slice(-CHAT_LIMIT));
  } catch (err) { if (currentHistoryRequest(request)) toast('读取最新消息失败：' + err.message, 'err'); }
  finally { endHistoryRequest(request); }
}

function focusHistoryMessage(seq, focus = false) {
  const node = el.list.querySelector('.bubble[data-history-seq="' + seq + '"]');
  if (!node) return false;
  stopSmoothScroll();
  node.classList.add('found');
  node.scrollIntoView({ block: 'center' });
  if (focus) { node.tabIndex = -1; node.focus({ preventScroll: true }); }
  return true;
}

async function locateHistory(seq, version, stillCurrent = () => true) {
  if (!S.historyEnabled || !S.ready || S.sse !== 'open' || !Number.isSafeInteger(seq) || seq < 1 ||
      !Number.isSafeInteger(version) || version !== S.historyVersion || !stillCurrent()) return false;
  const request = beginHistoryRequest(S.state.qq, { supersede: true });
  try {
    const page = await requestHistory(S.state.qq, { around: seq, version, signal: request.controller.signal });
    if (!currentHistoryRequest(request, page) || !stillCurrent()) return false;
    if (!page.entries.some(m => m.historySeq === seq && m.role !== 'system')) throw new Error('原消息已不存在');
    historyMedia.apply(page.entries, composerScope(S.state.qq), S.historyVersion);
    const last = page.entries.at(-1)?.historySeq || 0;
    S.historyHighWater = Math.max(S.historyHighWater, last);
    S.historyHasMore = Boolean(page.hasMore);
    S.historyHasNewer = Boolean(page.hasNewer) || S.historyHighWater > last;
    // Keep the located context stable even if it includes the newest row.
    S.historyDetached = true;
    S.historyFocusSeq = seq;
    renderTranscript(page.entries, { keepPosition: true });
    focusHistoryMessage(seq);
    requestAnimationFrame(() => {
      if (request.generation === S.historyGeneration && request.scope === S.historyScope && S.historyFocusSeq === seq) focusHistoryMessage(seq, true);
    });
    return true;
  } catch (err) { if (currentHistoryRequest(request) && stillCurrent()) toast(err.message, 'err'); return false; }
  finally { endHistoryRequest(request); }
}

function deliveryMarkup(m) {
  if (!m.deliveries || !m.id) return '';
  const reasons = {
    TAB_FROZEN: '浏览器冻结了目标页面，尚未发送', TAB_DISCARDED: '目标标签页已被浏览器回收',
    HUB_RESTARTED: '中枢已重启', SEND_UNCONFIRMED: '无法确认原网页是否已经发送，勿重复提交',
    NO_NATIVE_RECEIPT: '未收到原网页的新用户消息凭证', ATTACHMENTS_OMITTED: '本次提交未包含全部原始附件',
    ATTACHMENT_MISSING: '原附件不可读取，未发送', QUEUE_RESET: '未发送的队列已重置', QUEUE_LIMIT: '超过未读队列上限，未发送',
    EXTENSION_DISCONNECTED: '浏览器扩展未连接', RELOAD_BUSY: '扩展正在重载，尚未发送', CONTENT_NOT_READY: '请刷新目标网页加载新扩展',
  };
  return Object.entries(m.deliveries).map(([key, d]) => {
    if (d.state === 'not_sent') {
      const title = `${agentName(key)} 未送达：${reasons[d.code] || '消息尚未提交'}。点击重试`;
      return `<button type="button" class="delivery-retry" aria-label="${esc(title)}" title="${esc(title)}" data-retry-message="${esc(m.id)}" data-retry-target="${esc(key)}" data-retry-attempt="${Number(d.attempt)}">!</button>`;
    }
    if (d.state === 'unknown' && !['completed', 'silent', 'approval', 'skipped'].includes(d.reply)) {
      const title = `${agentName(key)} 送达未确认：${reasons[d.code] || '可能已发送，不能安全重试'}`;
      return `<span class="delivery-unknown" role="img" tabindex="0" aria-label="${esc(title)}" title="${esc(title)}">?</span>`;
    }
    return '';
  }).join('');
}

function onDeliveryUpdate(update) {
  const m = S.transcript.find(e => e.id === update.id) || S.incoming.find(e => e.id === update.id) || S.historyLiveBuffer.find(e => e.id === update.id);
  if (!m) return;
  m.deliveries = update.deliveries;
  const bubble = el.list.querySelector(`[data-message-id="${CSS.escape(update.id)}"]`);
  if (bubble) {
    const status = bubble.querySelector('.delivery-status');
    if (status) status.innerHTML = deliveryMarkup(m);
  }
}

function onMessageMedia(update) {
  const scope = composerScope(S.state?.qq);
  if (!historyMedia.accept(update, scope, S.historyVersion, [S.transcript, S.incoming, S.historyLiveBuffer])) return;
  historySearch?.markMedia(update);
  const m = S.transcript.find(entry => entry.historySeq === update.historySeq &&
    entry.historyScope?.ownerQq === scope.ownerQq && entry.historyScope?.groupId === scope.groupId);
  const bubble = m && el.list.querySelector(`.bubble[data-history-seq="${update.historySeq}"]`);
  if (!bubble) return;
  const follow = nearBottom() && !S.historyDetached && !S.historyLoading;
  const anchor = follow ? null : visibleHistoryAnchor();
  let media = bubble.querySelector('.msg-imgs');
  if (!media) {
    media = document.createElement('div');
    media.className = 'msg-imgs';
    bubble.insertBefore(media, bubble.querySelector('.delivery-status, .act'));
  }
  const present = new Set([...media.querySelectorAll('img[data-zoom]')].map(img => img.dataset.zoom));
  for (const image of m.images || []) {
    if (present.has(image.url)) continue;
    const img = document.createElement('img');
    img.src = image.url;
    img.alt = image.filename || '图片';
    img.dataset.zoom = image.url;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.style.animation = 'none'; // no second bubble/image arrival animation
    media.append(img);
    present.add(image.url);
  }
  if (m.text?.trim() === '[图片]' && media.childElementCount) bubble.querySelector('.txt')?.remove();
  const anchored = anchor && el.list.querySelector(`[data-history-seq="${CSS.escape(anchor.seq)}"]`);
  if (anchored) el.feed.scrollTop += anchored.getBoundingClientRect().top - el.feed.getBoundingClientRect().top - anchor.offset;
  else if (follow) scrollBottom(false);
}

function appendEntry(m, live, target = el.list) {
  if (!isVisibleEntry(m)) return;
  const day = dayKey(m.timestamp);
  if (day !== S.lastDay) {
    S.lastDay = day;
    S.last = null;
    target.append(h(`<div class="day"><span>${dayLabel(m.timestamp)}</span></div>`));
  }

  S.chatCount += 1;
  if (m.role === 'system') {
    const lvl = m.level === 'error' || m.level === 'warn' ? m.level : 'info';
    const ic = lvl === 'error' ? 'alert' : lvl === 'warn' ? 'shield' : 'info';
    target.append(
      h(`<div class="sys ${lvl}${live ? ' anim' : ''}"${m.historySeq != null ? ` data-history-seq="${Number(m.historySeq)}"` : ''}><div>${icon(ic)}<span>${esc(m.text)}</span><time>${hm(m.timestamp, true)}</time></div></div>`),
    );
    S.last = null;
    return;
  }

  const role = m.role || 'other';
  const grouped =
    S.last && S.last.role === role && S.last.name === m.senderName && S.last.source === m.source && m.timestamp - S.last.ts < 3 * 60 * 1000;
  const handoff = Boolean(live && S.handoffRoles?.has(role));

  let body;
  let group;
  if (grouped) {
    body = S.last.body;
    group = body.closest('.mg');
    if (live && group) group.classList.add('mg-animating');
  } else {
    const out = role === 'owner';
    const src = sourceTag(m.source);
    group = h(`
      <div class="mg ${out ? 'out' : 'in'}${live ? (handoff ? ' mg-animating' : ' message-group-enter mg-animating') : ''}" style="${toneStyle(role)}">
        ${avatar(role, m.senderName, { qq: m.senderQq })}
        <div class="mg-body">
          <div class="mg-meta">
            <span class="name">${esc(m.senderName || '')}</span>
            ${src ? `<span class="src ${src[1]}">${src[0]}</span>` : ''}
            <time>${hm(m.timestamp)}</time>
          </div>
        </div>
      </div>`);
    target.append(group);
    body = group.querySelector('.mg-body');
  }

  const imgs = Array.isArray(m.images) && m.images.length
    ? `<div class="msg-imgs">${m.images.map((im) => `<img src="${esc(im.url)}" alt="${esc(im.filename || '图片')}" data-zoom="${esc(im.url)}" loading="lazy" decoding="async" />`).join('')}</div>`
    : '';
  const showTxt = m.text && !(imgs && m.text.trim() === '[图片]');
  const contentClass = live ? contentRevealClass(showTxt ? m.text : '') : '';
  const bubble = h(
    `<div class="bubble${live ? ` message-enter message-content-enter ${contentClass}${handoff ? ' message-handoff' : ''}` : ''}"${m.id ? ` data-message-id="${esc(m.id)}"` : ''}${m.historySeq != null ? ` data-history-seq="${Number(m.historySeq)}"` : ''} title="${esc(fullTime(m.timestamp))}">${
      showTxt ? `<div class="txt">${md(m.text)}</div>` : ''
    }${imgs}${m.deliveries ? `<div class="delivery-status">${deliveryMarkup(m)}</div>` : ''}<button class="act" data-copy title="复制">${icon('copy')}</button></div>`,
  );
  bubble._raw = m.text;
  if (m.historySeq === S.historyFocusSeq) bubble.classList.add('found');
  body.append(bubble);
  if (live) {
    // Shell and ink use independent classes; shell completion must not cancel
    // a still-running text reveal. All temporary animation classes expire.
    const onShellEnd = event => {
      if (event.target !== bubble || event.animationName !== 'messageArrival') return;
      bubble.classList.remove('message-enter', 'message-handoff');
      bubble.closest('.message-group-enter')?.classList.remove('message-group-enter');
      bubble.removeEventListener('animationend', onShellEnd);
    };
    bubble.addEventListener('animationend', onShellEnd);
    setTimeout(() => {
      bubble.classList.remove('message-enter', 'message-content-enter', contentClass);
      bubble.classList.remove('message-handoff');
      const mg = bubble.closest('.mg');
      mg?.classList.remove('message-group-enter');
      if (mg && !mg.querySelector('.message-enter, .message-content-enter')) mg.classList.remove('mg-animating');
      bubble.removeEventListener('animationend', onShellEnd);
    }, 560);
  }
  S.last = { role, name: m.senderName, source: m.source, ts: m.timestamp, body };
}

// One speaker group may span several events. Retire one bubble at a time.
function retireEntry() {
  const m = S.transcript.shift();
  if (!isVisibleEntry(m)) return;
  S.chatCount = Math.max(0, S.chatCount - 1);
  const day = el.list.firstElementChild;
  if (!day) return;
  const row = day.nextElementSibling;
  if (!row) {
    day.remove();
    return;
  }
  if (m.role === 'system') {
    row.remove();
  } else {
    const bubble = row.querySelector('.bubble');
    if (bubble?.nextElementSibling) {
      bubble.remove();
      const nextVisible = S.transcript.find(isVisibleEntry);
      if (nextVisible) row.querySelector('time').textContent = hm(nextVisible.timestamp);
    } else {
      row.remove();
    }
  }
  if (!day.nextElementSibling || day.nextElementSibling.classList.contains('day')) day.remove();
}

let messageFrame = 0;
function onLiveMessage(m) {
  historyMedia.apply([m], composerScope(S.state?.qq), S.historyVersion);
  if (S.historyEnabled && Number.isSafeInteger(m.historySeq)) {
    if (m.historySeq <= S.historyHighWater) return;
    S.historyHighWater = m.historySeq;
  }
  if (m.role !== 'system') historySearch?.markNewMessage();
  if (document.hidden && m.role !== 'system' && m.role !== 'owner') {
    S.hiddenUnread += 1;
    document.title = `(${S.hiddenUnread}) ${m.senderName}：${String(m.text).slice(0, 24)}`;
  }
  if (S.historyFetchingLatest) {
    S.historyLiveBuffer.push(m);
    if (S.historyLiveBuffer.length > CHAT_LIMIT) { S.historyBufferOverflow = true; S.historyLiveBuffer.shift(); }
  }
  if (S.historyDetached) {
    // Keep the historical window stable; the newer cursor reads durable history.
    if (!S.historyHasNewer) { S.historyHasNewer = true; updateHistoryButton(); }
    S.unseen += isVisibleEntry(m) ? 1 : 0;
    updateJump(true);
    return;
  }
  S.incoming.push(m);
  if (S.incoming.length > CHAT_LIMIT) {
    if (S.historyEnabled) {
      // A throttled/background renderer must never silently splice a gap into history.
      S.historyDetached = true;
      S.historyHasNewer = true;
      S.unseen += S.incoming.filter(isVisibleEntry).length;
      S.incoming = [];
      updateJump(true);
      return;
    }
    S.incoming.shift();
  }
  if (!messageFrame) messageFrame = requestAnimationFrame(flushMessages);
}

function flushMessages() {
  messageFrame = 0;
  if (!S.incoming.length) return;
  const batch = S.incoming;
  S.incoming = [];
  if (S.historyDetached) {
    S.unseen += batch.filter(isVisibleEntry).length;
    updateJump(true);
    return;
  }
  const follow = !S.historyLoading && !S.historyDetached && (autoScrolling || nearBottom());
  const animate = animateLiveBatch({ following: follow, visible: !document.hidden, count: batch.length, reducedMotion: reducedMotion.matches });
  // Atomically retire any typing indicator whose real reply arrived in this batch,
  // so there is zero double-height flash or premature collapse gap.
  const handoffRoles = new Set();
  for (const m of batch) {
    if (m.role && m.role !== 'system' && m.role !== 'owner') {
      const typingRow = el.typing.querySelector(`[data-typing-agent="${CSS.escape(m.role)}"]`);
      if (typingRow) {
        typingRow.remove();
        handoffRoles.add(m.role);
      }
    }
  }
  if (handoffRoles.size) {
    S.typingKey = Array.from(el.typing.querySelectorAll('[data-typing-agent]:not(.typing-out)')).map(n => n.dataset.typingKey || '').join(',');
  }
  S.handoffRoles = handoffRoles;
  let visible = 0;
  for (const m of batch) {
    if (S.historyEnabled && S.transcript.length >= CHAT_LIMIT && !follow) {
      S.historyDetached = true;
      S.historyHasNewer = true;
      if (isVisibleEntry(m)) visible++;
      continue;
    }
    if (S.transcript.length >= CHAT_LIMIT) { retireEntry(); S.historyHasMore = S.historyEnabled; }
    S.transcript.push(m);
    appendEntry(m, animate);
    if (isVisibleEntry(m)) visible++;
  }
  S.handoffRoles = null;
  updateEmpty();
  updateHistoryButton();
  if (follow) {
    S.unseen = 0;
    if (visible > 0) scrollBottom(animate, true);
  } else {
    S.unseen += visible;
  }
  updateJump(!follow);
}

function updateEmpty() {
  const empty = S.chatCount === 0;
  el.empty.hidden = !empty;
  el.app.classList.toggle('no-chat', empty);
}
function updateJump(away = false) {
  el.jump.hidden = !away && !S.unseen && !S.historyDetached;
  setHTML(el.jump, `${icon('down')}${S.unseen ? S.unseen + ' 条新消息' : S.historyDetached ? '回到最新' : '回到底部'}`);
}

function searchScope() {
  const scope = composerScope(S.state?.qq);
  if (!S.ready || S.sse !== 'open' || !scope || scopeKey(S.state?.qq) !== S.historyScope || !S.historyEnabled || !Number.isSafeInteger(S.historyVersion)) return null;
  return {
    ...scope, historyVersion: S.historyVersion,
    senders: [{ key: 'owner', label: ownerName() }, ...agentsOf().map(([key, a]) => ({ key, label: a.display_name })), { key: 'other', label: '其他成员' }],
  };
}

function renderTyping() {
  const busy = replyingAgents(S.state?.agents, { connected: S.sse === 'open', ready: S.ready });
  const key = busy.map(([k, a]) => k + a.display_name).join(',');
  if (key === S.typingKey) return;
  S.typingKey = key;
  const near = autoScrolling || nearBottom();
  const nextKeys = new Set(busy.map(([k]) => k));
  const existing = new Map();
  for (const node of el.typing.querySelectorAll('[data-typing-agent]')) {
    const k = node.dataset.typingAgent;
    if (!nextKeys.has(k)) {
      if (reducedMotion.matches || document.hidden) {
        node.remove();
      } else if (!node.classList.contains('typing-out')) {
        node.classList.add('typing-out');
        node.addEventListener('animationend', () => node.remove(), { once: true });
        setTimeout(() => node.remove(), 220);
      }
    } else {
      node.classList.remove('typing-out');
      existing.set(k, node);
    }
  }
  let added = false;
  for (const [k, a] of busy) {
    const entryKey = k + a.display_name;
    const prev = existing.get(k);
    if (prev && prev.dataset.typingKey === entryKey) continue;
    if (prev) prev.remove();
    el.typing.append(
      h(`
      <div class="mg in typing" data-typing-agent="${esc(k)}" data-typing-key="${esc(entryKey)}" style="${toneStyle(k)}">
        ${avatar(k, a.display_name)}
        <div class="mg-body">
          <div class="mg-meta"><span class="name">${esc(a.display_name)}</span><span class="muted">正在输入…</span></div>
          <div class="bubble"><span class="dots"><i></i><i></i><i></i></span></div>
        </div>
      </div>`),
    );
    added = true;
  }
  if (near && added && !S.historyDetached && !S.historyLoading) scrollBottom(true, true);
}

/* ─────────────────────────── State → UI ─────────────────────────── */
// Keep the latest state available to controls. Repaint once per frame.
let stateFrame = 0;
let identityKey = '';
let avatarSig = '';
function scheduleState(s) {
  S.state = s;
  if (!stateFrame) stateFrame = requestAnimationFrame(renderState);
}
function syncLiveAvatars() {
  for (const node of document.querySelectorAll('#list .av[data-av-role], #typing .av[data-av-role]')) {
    const role = node.dataset.avRole;
    if (!role || role === 'other') continue;
    node.replaceWith(h(avatar(role, node.dataset.avName || '')));
  }
}
function renderState() {
  stateFrame = 0;
  renderTyping();
  renderSetupBanner();
  renderMembers();
  renderLinks();
  renderHeader();
  renderApprovals();
  renderControls();
  const nextAvatarSig = JSON.stringify(S.state?.avatars || {});
  if (avatarSig !== nextAvatarSig) {
    const prevSig = avatarSig;
    avatarSig = nextAvatarSig;
    if (prevSig) syncLiveAvatars();
  }
  const key = JSON.stringify([agentsOf().map(([k, a]) => [k, a.display_name]), nextAvatarSig]);
  if (identityKey !== key) {
    identityKey = key;
    renderChips();
  }
  updateHistoryButton();
  if (!$('#settingsModal').hidden) syncSettingsOnState();
}

const APPROVAL_KIND_LABEL = {
  tool_approval: '请求授权',
  auth_required: '需要登录',
  captcha_blocked: '人机验证',
};

function renderApprovals() {
  const dock = $('#approvalDock');
  if (!dock) return;
  const list = Array.isArray(S.state?.approvals) ? S.state.approvals : [];
  dock.hidden = list.length === 0;
  if (list.length === 0) {
    setHTML(dock, '');
    return;
  }

  const cards = list
    .map((item) => {
      const kindText = APPROVAL_KIND_LABEL[item.kind] || '请求确认';
      const kindCls = item.kind === 'tool_approval' ? 'warn' : 'err';
      const desc =
        item.description && item.description !== item.title
          ? `<div class="ap-desc">${esc(item.description)}</div>`
          : '';
      const shot = item.screenshot?.url
        ? `<img class="ap-shot" src="${esc(item.screenshot.url)}" alt="授权截图" data-zoom="${esc(item.screenshot.url)}" title="点击查看大图" />`
        : '';
      const opts = Array.isArray(item.options) ? item.options : [];
      const actions = opts.length
        ? opts
            .map((opt, idx) => {
              const cls =
                opt.role === 'approve'
                  ? 'primary'
                  : opt.role === 'approve_always'
                    ? 'ok-btn'
                    : opt.role === 'deny'
                      ? 'danger-ghost'
                      : '';
              return `<button type="button" class="btn sm ${cls}" data-approval-respond="${esc(item.shortId)}" data-approval-idx="${esc(opt.index ?? idx)}"${
                item.responding ? ' disabled' : ''
              }>${item.responding ? '处理中…' : esc(opt.label)}</button>`;
            })
            .join('')
        : `${
            item.url
              ? `<a class="btn sm primary" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${icon('ext')}前往浏览器处理</a>`
              : ''
          }<button type="button" class="btn sm" data-approval-refresh="1">${icon('refresh')}重新检测</button>`;

      return `
        <div class="ap-card ${kindCls}" style="${toneStyle(item.agent)}">
          <div class="ap-head">
            ${avatar(item.agent, item.agentName)}
            <div class="ap-meta">
              <div class="ap-title-row">
                <span class="ap-id">#${esc(item.shortId)}</span>
                <strong>${esc(item.agentName)}</strong>
                <span class="ap-kind">${esc(kindText)}</span>
              </div>
              <div class="ap-title">${esc(item.title)}</div>
            </div>
            <button type="button" class="icon-btn" data-approval-refresh="1" title="刷新授权状态">${icon('refresh')}</button>
          </div>
          ${desc || shot ? `<div class="ap-body">${desc}${shot}</div>` : ''}
          <div class="ap-actions">
            ${actions}
            <span class="ap-qq-hint">QQ 可回复 <code>/ok${list.length > 1 ? ` ${item.shortId}` : ''}</code> 或 <code>/no${list.length > 1 ? ` ${item.shortId}` : ''}</code></span>
          </div>
        </div>`;
    })
    .join('');

  setHTML(dock, `<div class="ap-inner">${cards}</div>`);
}

function renderSetupBanner() {
  const setup = S.state?.setup;
  const elBanner = $('#setupBanner');
  if (!elBanner) return;
  elBanner.hidden = !setup;
  if (!setup) return;
  const { completed, total, steps } = setup;
  if (!S.ready) { elBanner.className = 'setup-banner'; setHTML(elBanner, '正在确认环境状态…'); return; }
  const allDone = completed >= total;
  const hasErr = steps.some((x) => x.status === 'error');
  const firstPending = steps.find((x) => !x.done);
  elBanner.className = `setup-banner${allDone ? ' done' : ''}${hasErr ? ' has-err' : ''}`;
  if (allDone) {
    setHTML(
      elBanner,
      `<div class="sb-top">${icon('check')}<span>环境已就绪</span><span class="sb-ratio">${completed}/${total}</span>${icon('chevron').replace('class="ico"', 'class="ico sb-arr"')}</div>`,
    );
    return;
  }
  const pct = Math.round((completed / Math.max(1, total)) * 100);
  setHTML(
    elBanner,
    `<div class="sb-top">${icon(hasErr ? 'alert' : 'compass')}<span>${hasErr ? '检查环境异常' : '环境配置引导'}</span><span class="sb-ratio">${completed}/${total}</span>${icon('chevron').replace('class="ico"', 'class="ico sb-arr"')}</div>` +
      `<div class="sb-bar"><i style="width:${pct}%"></i></div>` +
      `<div class="sb-sub">下一步：${esc(firstPending ? firstPending.title : '检查状态')}</div>`,
  );
}

// Shared by the two connection services. Keep credentials and per-account
// actions out of the method descriptions, even when a name or QQ ID is long.
function setupOption({ glyph, title, badge, description, actions, preferred = false }) {
  return `
    <div class="setup-option${preferred ? ' preferred' : ''}">
      <div class="option-head">
        ${icon(glyph)}<strong>${title}</strong>
        ${badge ? `<span>${badge}</span>` : ''}
      </div>
      <div class="option-description">${description}</div>
      <div class="option-actions">${actions}</div>
    </div>`;
}

const EXAMPLE_QQ = { group_id: 123456789, owner_qq: 100000001, muse: 200000001, gemini: 200000002 };
const hasNumber = (key, value) => Number(value) > 0 && Number(value) !== EXAMPLE_QQ[key];

function llbotAccounts(step) {
  const docker = step.docker || {};
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const rows = ['muse', 'gemini'].map(key => {
    const qq = S.state.agents?.[key]?.qq;
    const displayName = agentName(key);
    const name = esc(displayName);
    const {qqOk: connected, qqLabel, recovery} = agentStatus(key, S.state.agents[key]);
    const id = hasNumber(key, qq) ? `QQ ${esc(qq)}` : '未填写 QQ 号';
    const wsUrl = `${wsProto}//${location.host}/onebot/${key}`;
    const webUrl = docker.webUrls?.[key] || `http://127.0.0.1:${key === 'muse' ? 3081 : 3082}`;
    const label = connected || S.state.qq?.connections?.[key]?.qqOnline !== false ? '打开后台' : '扫码登录';
    const webLink = docker.state === 'running'
      ? `<a class="btn sm${connected ? '' : ' primary'}" href="${esc(webUrl)}" target="_blank" rel="noopener noreferrer" aria-label="${name} ${label}">${icon(connected ? 'ext' : 'scan')}${label}</a>`
      : '';
    return `
      <div class="setup-account">
        ${avatar(key, displayName)}
        <div class="account-id"><strong>${name}</strong><span>${id}</span>${recovery ? `<span>${esc(recovery)}</span>` : ''}</div>
        <span class="account-status${connected ? ' connected' : ''}">${qqLabel}</span>
        <div class="account-actions">
          <button class="btn sm" data-copy-text="${esc(wsUrl)}" data-copy-label="已复制 ${name} 的反向 WS 地址" aria-label="复制 ${name} 的反向 WS 地址" title="${esc(wsUrl)}">${icon('copy')}复制 WS 地址</button>
          ${webLink}
        </div>
      </div>`;
  });
  return `<div class="setup-accounts">${rows.join('')}</div>`;
}

function llbotRecoverToggle() {
  const checked = Boolean(S.settingsDraft?.qq?.llbot_auto_recover ?? S.settingsBase?.qq?.llbot_auto_recover);
  const loading = S.settingsConfigLoading && !S.settingsBase;
  return `
    <label class="st-inline-toggle">
      <span class="st-inline-toggle-text">
        <b>断网恢复后自动快速登录（Docker）</b>
        <small>检测到容器掉线且网络恢复时，自动触发小号重连</small>
      </span>
      <span class="switch"><input type="checkbox" id="llbotAutoRecoverToggle"${checked ? ' checked' : ''}${loading ? ' disabled' : ''} /><span class="knob"></span></span>
    </label>`;
}

function llbotOptions(step) {
  const docker = step.docker || {};
  const running = docker.state === 'running';
  const starting = docker.state === 'starting';
  const failed = docker.state === 'error';
  const stop = `<button class="btn sm" data-setup-action="llbot_docker_down">${icon('power')}停止容器</button>`;
  const copyPw = docker.webuiPassword
    ? `<button class="btn sm" data-copy-text="${esc(docker.webuiPassword)}" data-copy-label="已复制 WebUI 密码（两个小号通用）">${icon('copy')}复制 WebUI 密码</button>`
    : '';
  const recover = llbotRecoverToggle();
  if (step.done) return { actions: running ? copyPw + stop : '', details: llbotAccounts(step) + recover };

  const windows = setupOption({
    glyph: 'windows',
    title: 'Windows 桌面版',
    badge: !docker.hasDocker ? '推荐' : '',
    preferred: !docker.hasDocker,
    description: '在 LuckyLilliaBot 启用 OneBot 11 插件并新建反向 WS。<br>粘贴下方小号对应的 WS 地址，保存并启用。',
    actions: `<a class="btn sm${docker.hasDocker ? '' : ' primary'}" href="https://github.com/LuckyLilliaDev/LuckyLilliaBot/releases" target="_blank" rel="noopener noreferrer">${icon('download')}下载 LLBot 桌面版</a>`,
  });

  let description = '自动拉起双 LuckyLilliaBot 容器并预配反向 WS。<br>启动后复制 WebUI 密码，点下方「扫码登录」。';
  let actions = `<button class="btn sm primary" data-setup-action="llbot_docker_up">${icon('play')}${failed ? '重试启动' : '一键启动双容器'}</button>`;
  let badge = '已检测到';
  if (running) {
    badge = '运行中';
    description = '两个容器已启动，反向 WS 已配置。<br>先复制 WebUI 密码，再点下方「扫码登录」。';
    actions = `${copyPw}<button class="btn sm" data-setup-action="llbot_docker_up">${icon('refresh')}重新启动</button>${stop}`;
  } else if (starting) {
    badge = '启动中';
    description = '首次启动需要下载镜像并安装插件，请稍候。<br>就绪后下方会显示扫码入口与 WebUI 密码。';
    actions = `<button class="btn sm spin" disabled>${icon('refresh')}正在启动…</button>`;
  } else if (!docker.hasDocker) {
    badge = '未检测到';
    description = '安装并启动 Docker Desktop，重启中枢。<br>检测到 Docker 后即可一键配置两个小号。';
    actions = `<button class="btn sm" disabled>${icon('play')}一键启动双容器</button>`;
  } else if (failed) {
    badge = '启动失败';
  }
  const containers = setupOption({
    glyph: 'containers', title: 'Docker 容器 (LLBot)', badge, description, actions, preferred: docker.hasDocker && !failed,
  });
  const error = failed && docker.detail
    ? `<div class="setup-error" role="alert">${icon('alert')}<span>${esc(docker.detail)}</span></div>` : '';
  return {
    details: `<div class="setup-options">${windows}${containers}</div>${error}${llbotAccounts(step)}${recover}`,
  };
}

function museOptions(step) {
  const open = `<a class="btn sm" href="https://muse.ai/" target="_blank" rel="noopener noreferrer">${icon('ext')}打开 Meta Muse</a>`;
  const copy = `<button class="btn sm${step.done ? '' : ' primary'}" data-setup-action="muse_main_setup" data-ext-path="${esc(step.extPath || '')}">${icon('copy')}复制扩展路径</button>`;
  if (step.done) return { actions: copy + open + pingButton('muse') };

  const extPage = /Edg\//i.test(navigator.userAgent) ? 'edge://extensions/' : 'chrome://extensions/';
  const browser = setupOption({
    glyph: 'browser', title: '主浏览器', preferred: true,
    description: `在 <button class="inline-copy" data-copy-text="${extPage}" data-copy-label="已复制扩展页地址" title="复制扩展页地址">${extPage}${icon('copy')}</button> 开启开发者模式。<br>选择「加载解压缩的扩展」，粘贴路径并保持 <b>muse.ai</b> 打开。`,
    actions: copy,
  });
  const separate = setupOption({
    glyph: 'panel', title: '独立窗口',
    description: '在预装内置扩展的独立窗口登录 Meta 账号。<br>保持 Muse 聊天页面打开，窗口可最小化。',
    actions: `<button class="btn sm" data-setup-action="muse_launch">${icon('play')}启动独立窗口</button>`,
  });
  return { actions: open, details: `<div class="setup-options">${browser}${separate}</div>` };
}

function geminiOptions(step) {
  const open = `<a class="btn sm" href="https://gemini.google.com/agent" target="_blank" rel="noopener noreferrer">${icon('ext')}打开 Gemini Agent</a>`;
  const copy = `<button class="btn sm${step.done ? '' : ' primary'}" data-setup-action="gemini_main_setup" data-ext-path="${esc(step.extPath || '')}">${icon('copy')}复制扩展路径</button>`;
  if (step.done) return { actions: copy + open + pingButton('gemini') };

  const extPage = /Edg\//i.test(navigator.userAgent) ? 'edge://extensions/' : 'chrome://extensions/';
  const browser = setupOption({
    glyph: 'browser', title: '主浏览器', preferred: true,
    description: `在 <button class="inline-copy" data-copy-text="${extPage}" data-copy-label="已复制扩展页地址" title="复制扩展页地址">${extPage}${icon('copy')}</button> 开启开发者模式。<br>选择「加载解压缩的扩展」，粘贴路径并保持 <b>/agent</b> 打开。`,
    actions: copy,
  });
  const separate = setupOption({
    glyph: 'panel', title: '独立窗口',
    description: '在预装内置扩展的独立窗口登录 Google 账号。<br>保持 Gemini Agent 页面打开，窗口可最小化。',
    actions: `<button class="btn sm" data-setup-action="gemini_launch">${icon('play')}启动独立窗口</button>`,
  });
  return { actions: open, details: `<div class="setup-options">${browser}${separate}</div>` };
}

function pingButton(key) {
  return `<button class="btn sm" data-ping="${key}">${icon('zap')}实测对话</button>`;
}

function setupStep(step) {
  const done = step.done;
  switch (step.id) {
    case 'config':
      return {
        title: 'QQ 群与账号', glyph: 'users',
        summary: done ? step.summary : '填写群号、你的 QQ 号和两个小号。',
        actions: `<button class="btn sm${done ? '' : ' primary'}" data-settings-tab="general">${icon('settings')}${done ? '前往修改' : '填写 QQ 号'}</button>`,
      };
    case 'bridges': {
      const busy = Object.values(S.state.bridge_procs || {}).some(p => ['installing', 'starting'].includes(p.state));
      const conflict = step.conflicts?.length > 0;
      const online = agentsOf().filter(([, a]) => a.health?.ok);
      const summary = !done && !busy && !conflict
        ? online.length ? `${online[0][1].display_name} 已在线，可启动另一个桥接。` : '启动内置 Meta Muse 桥接与 Gemini Agent 桥接（均零依赖开箱即用）。'
        : step.summary;
      const start = busy
        ? `<button class="btn sm spin" disabled>${icon('refresh')}正在启动…</button>`
        : `<button class="btn sm${conflict ? '' : ' primary'}" data-setup-ui="start_bridges">${icon('play')}启动桥接</button>`;
      const port = conflict ? `<button class="btn sm primary" data-setup-ui="open_port_fix">${icon('sliders')}修改端口</button>` : '';
      return {
        title: '本地桥接服务', glyph: 'plug',
        summary: conflict && !done ? `端口 ${step.conflicts.join('、')} 被占用，请关闭占用程序或修改端口。` : summary,
        actions: done ? '' : start + port,
      };
    }
    case 'muse_login': {
      const waiting = !done && step.extReady === false && S.state.bridge_procs?.muse?.managed;
      return {
        title: 'Meta Muse 扩展', agent: 'muse',
        summary: done ? '内置 Meta Muse 扩展已连通。' : waiting ? '正在检查内置扩展目录。'
          : step.summary || '零构建内置扩展已就绪，端口和令牌已预填，任选一种方式加载即可。',
        ...(!waiting && museOptions(step)),
      };
    }
    case 'gemini_ext': {
      const waiting = !done && step.extReady === false && S.state.bridge_procs?.gemini?.managed;
      return {
        title: 'Gemini Agent 扩展', agent: 'gemini',
        summary: done ? '内置 Gemini Agent 扩展已连通。' : waiting ? '正在检查内置扩展目录。'
          : '零构建内置扩展已就绪，端口和令牌已预填，任选一种方式加载即可。',
        ...(!waiting && geminiOptions(step)),
      };
    }
    case 'llbot': {
      return {
        title: 'QQ 协议端接入 (LLBot)', glyph: 'radio',
        status: !done && step.docker?.state === 'error' ? 'error' : step.status,
        summary: step.summary,
        ...llbotOptions(step),
      };
    }
    default:
      return { title: step.title, glyph: 'info', summary: step.summary };
  }
}

function agentStatus(k, a) {
  const nc = S.state.qq?.connections?.[k];
  const proc = S.state.bridge_procs?.[k];
  const bridgeOk = Boolean(a?.health?.ok);
  const tabBlocked = bridgeOk && a.health?.extensionConnected === true && (a.health?.tabDiscarded === true || a.health?.tabFrozen === true);
  const tabLabel = tabBlocked ? (a.health.tabDiscarded === true ? '页面已被丢弃' : '页面已冻结') : '';

  const fresh = S.sse === 'open' && S.ready;
  const qqOk = fresh && nc?.connected === true && nc.qqOnline === true;
  const qqLabel = !fresh ? 'QQ 状态待确认' : !nc?.connected ? 'OneBot 未连接'
    : qqOk ? 'QQ 在线' : nc.qqOnline === false ? 'QQ 已掉线' : 'QQ 状态待确认';
  const booting = !bridgeOk && (proc?.state === 'installing' || proc?.state === 'starting');
  const recovery = fresh && !qqOk ? S.state.setup?.steps?.find(s => s.id === 'llbot')?.recovery?.[k] || '' : '';
  return { nc, proc, bridgeOk, qqOk, qqLabel, recovery, booting, tabBlocked, tabLabel };
}

const PROC_LABEL = { installing: '安装中…', starting: '启动中…' };

function renderMembers() {
  const s = S.state;
  const owner = `
    <button type="button" class="member" style="${toneStyle('owner')}" data-open-member="owner" title="打开 ${esc(ownerName())} 的账号与头像设置">
      ${avatar('owner', ownerName(), { dot: 'ok' })}
      <span class="info">
        <span class="nm">${esc(ownerName())}<span class="you">我</span></span>
        <span class="sub">${Number(s.qq.owner_qq) === 100000001 ? '待填写 QQ 号' : 'QQ ' + esc(s.qq.owner_qq)}</span>
      </span>
      <span class="member-go" aria-hidden="true">${icon('chevron')}</span>
    </button>`;
  const agents = agentsOf()
    .map(([k, a]) => {
      const { proc, bridgeOk, qqOk, qqLabel, recovery, booting, tabBlocked, tabLabel } = agentStatus(k, a);
      const outdated = a.health?.extensionOutdated === true;
      const dot = a.busy || booting ? 'busy' : bridgeOk && qqOk && !outdated && !tabBlocked ? 'ok' : bridgeOk || qqOk ? 'warn' : '';
      const sub = a.busy
        ? '正在思考…'
        : booting
          ? proc.detail || `桥接${PROC_LABEL[proc.state]}`
          : proc?.state === 'port_conflict'
            ? proc.detail
            : a.health?.detail || '尚未检测';
      const status = a.busy || booting || proc?.state === 'port_conflict' ? sub
        : !bridgeOk ? '桥接离线' : a.health.extensionConnected === false ? '等待扩展连接' : tabBlocked ? tabLabel : outdated ? '版本不匹配'
        : a.health.museLoggedIn === false ? '等待登录' : '桥接在线';
      const detail = dot === 'ok' && a.health.extensionConnected !== false && a.health.museLoggedIn !== false && !recovery
        ? '在线' : `${status} · ${qqLabel}${recovery ? ` · ${recovery}` : ''}`;
      return `
      <button type="button" class="member" style="${toneStyle(k)}" data-open-member="${esc(k)}" title="${esc(sub)}${recovery ? ` · ${esc(recovery)}` : ''} · 点击进入成员设置">
        ${avatar(k, a.display_name, { dot: dot || 'idle' })}
        <span class="info">
          <span class="nm">${esc(a.display_name)}<span class="you ai">AI</span></span>
          <span class="sub${a.busy || booting ? ' thinking' : ''}">${esc(detail)}</span>
        </span>
        ${a.unread_count > 0 ? `<span class="unread" title="下次发言将带上这些未读消息">${a.unread_count}</span>` : ''}
        <span class="member-go" aria-hidden="true">${icon('chevron')}</span>
      </button>`;
    })
    .join('');
  setHTML($('#members'), owner + agents);

  const list = agentsOf();
  const ready = list.filter(([, a]) => a.health?.ok).length;
  $('#readyCount').textContent = `桥接在线 ${ready}/${list.length}`;
  const isDefault = Number(s.qq.group_id) === 123456789;
  const settingsBtn = $('#settingsBtn');
  settingsBtn.classList.toggle('needs-setup', isDefault);
  settingsBtn.title = isDefault ? '尚未填写 QQ 群号，点击打开设置' : '打开设置中心';
  const settingsBadge = $('#settingsBadge');
  if (settingsBadge) settingsBadge.hidden = !isDefault;
}

function renderLinks() {
  const items = [
    {
      ic: 'radio',
      label: '实时通道',
      det: S.sse === 'open' ? '已连接' : '重连中…',
      st: S.sse === 'open' ? 'ok' : 'warn',
    },
  ];
  for (const [k, a] of agentsOf()) {
    const { nc, qqOk, qqLabel, recovery } = agentStatus(k, a);
    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${location.host}/onebot/${k}`;
    items.push({
      ic: 'message',
      label: `OneBot · ${a.display_name}`,
      det: qqLabel.replace('OneBot ', ''),
      title: nc?.connected ? `OneBot 通道已连接 · ${qqLabel}${recovery ? ` · ${recovery}` : ''} · 点击复制反向 WS 地址` : `点击复制反向 WS 地址：${wsUrl}`,
      copy: wsUrl,
      copyLabel: `已复制 OneBot 反向 WS 地址`,
      st: qqOk ? 'ok' : nc?.connected ? (nc.qqOnline === false && S.ready ? 'err' : 'warn') : 'idle',
    });
  }
  let canStartAny = false;
  for (const [k, a] of agentsOf()) {
    const { proc, bridgeOk, booting, tabBlocked, tabLabel } = agentStatus(k, a);
    const outdated = a.health?.extensionOutdated === true;
    const supported = ['muse', 'gemini'].includes(k) && proc?.managed;
    const reloading = pendingExtensionReloads.has(k) || a.reloading_extension;
    const reloadReason = reloading ? '正在重载扩展' : S.state.runtime?.extension_reload_blocker ||
      (tabBlocked ? tabLabel + '，请先恢复原标签页' : proc?.state !== 'running' || !bridgeOk || a.health?.extensionConnected === false ? '桥接尚未连通，请先手动加载扩展' : '');
    if (proc?.managed && !bridgeOk && !booting) canStartAny = true;
    items.push({
      ic: 'plug',
      label: `${a.display_name} 桥接`,
      det: reloading ? '重载中' : a.busy ? '思考中' : booting ? PROC_LABEL[proc.state] : proc?.state === 'port_conflict' ? '端口冲突'
        : tabBlocked ? tabLabel : outdated ? (a.health.expectedExtensionVersion && a.health.extensionVersion === a.health.expectedExtensionVersion ? '需刷新网页' : '需重载扩展') : hostOf(a.openai_base_url),
      title: `${a.openai_base_url} · ${tabBlocked || outdated ? a.health.detail : proc?.detail || a.health?.detail || ''}（点击复制地址）`,
      copy: a.openai_base_url || '',
      copyLabel: `已复制 ${a.display_name} 桥接地址`,
      st: a.busy || booting ? 'busy' : bridgeOk ? outdated || tabBlocked ? 'warn' : 'ok' : 'err',
      reloadKey: supported ? k : null,
      reloadReason,
      reloading,
    });
  }
  const startBtn = $('#startBridgesBtn');
  if (startBtn) startBtn.hidden = !canStartAny;
  setHTML(
    $('#links'),
    items
      .map((it) => {
        const link = `<${it.copy ? 'button' : 'div'} class="link ${it.st}${it.copy ? ' clickable' : ''}"${
            it.copy ? ` data-copy-text="${esc(it.copy)}" data-copy-label="${esc(it.copyLabel || '已复制')}"` : ''
          } title="${esc(it.title || it.det)}">${icon(it.ic)}<span class="lbl">${esc(
            it.label,
          )}</span><span class="det">${esc(it.det)}</span><i class="led"></i></${it.copy ? 'button' : 'div'}>`;
        if (!it.reloadKey) return link;
        const title = it.reloadReason || `重载 ${it.label}扩展（不会自动刷新网页）`;
        return `<div class="link-line">${link}<button type="button" class="link-reload${it.reloading ? ' spin' : ''}" data-reload-extension="${esc(it.reloadKey)}" title="${esc(title)}" aria-label="${esc(title)}"${it.reloadReason ? ' disabled' : ''}>${icon('refresh')}重载</button></div>`;
      })
      .join(''),
  );
}

function renderHeader() {
  const s = S.state;
  const list = agentsOf();
  const badge = $('#runBadge');
  const sub = $('#chatSub');
  if (S.sse !== 'open') {
    badge.className = 'run-badge off';
    setHTML(badge, '已断开');
    setHTML(sub, '与中枢的连接中断，正在自动重连…');
  } else {
    badge.className = `run-badge ${s.routing.paused ? 'paused' : 'ok'}`;
    setHTML(badge, s.routing.paused ? '已暂停' : '自动回复');
    const group = Number(s.qq.group_id) === 123456789 ? '本地模拟群' : `群号 ${s.qq.group_id}`;
    setHTML(sub, `${esc(group)}<span> · ${list.length + 1} 位成员</span>`);
  }

  const hour = new Date().getHours();
  const greeting = hour < 5 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好';
  const name = String(s.qq.owner_name || '').trim();
  const title = name && name.length <= 12 ? `${greeting}，${name}` : greeting;
  if ($('#greeting').textContent !== title) $('#greeting').textContent = title;
  const note = $('#welcomeText');
  note.hidden = S.sse === 'open' && !s.routing.paused;
  if (!note.hidden) setHTML(note, S.sse !== 'open' ? '正在重新连接中枢…' : '自动回复已暂停，点击顶部播放键恢复。');
}

function renderControls() {
  const s = S.state;
  const r = s.routing;

  // Power
  const power = $('#power');
  power.classList.toggle('paused', r.paused);
  power.classList.toggle('off', S.sse !== 'open');
  $('#powerTitle').textContent = r.paused ? '自动回复已暂停' : '自动回复已开启';
  $('#powerDesc').textContent = r.paused
    ? '新消息会保留在未读队列中'
    : r.proactive_bot_to_bot && r.max_bot_hops > 0
      ? 'AI 可以互相接话，达到上限后停止'
      : '仅回复群成员，AI 不会互相接话';
  if (S.sse !== 'open') {
    $('#powerTitle').textContent = '状态未知';
    $('#powerDesc').textContent = '控制台正在重新连接中枢';
  }
  const powerBtn = $('#powerBtn');
  powerBtn.disabled = S.sse !== 'open';
  powerBtn.title = r.paused ? '恢复自动回复' : '暂停自动回复';
  powerBtn.setAttribute('aria-label', powerBtn.title);
  setHTML(powerBtn, icon(r.paused ? 'play' : 'pause'));

  // Gauge
  const hops = s.runtime.bot_hops;
  const max = r.max_bot_hops;
  const gauge = $('#gauge');
  gauge.hidden = max === 0;
  gauge.classList.toggle('full', max > 0 && hops >= max);
  setHTML(gauge, Array.from({ length: max }, (_, i) => i < hops ? '<i class="used"></i>' : '<i></i>').join(''));
  $('#hopValue').textContent = max;
  $('#hopMinus').disabled = max <= 0;
  $('#hopPlus').disabled = max >= 20;
  $('#hopHint').textContent = max === 0 ? '互聊已关闭' : hops >= max ? '已达上限' : `已用 ${hops} / ${max} 轮`;

  // Switch / segmented / slider
  $('#proactive').checked = Boolean(r.proactive_bot_to_bot);
  const allAgents = agentsOf();
  const pushEnabled = allAgents.filter(([, a]) => Boolean(a.proactive_poll_enabled));
  const pushSwitch = $('#proactivePush');
  pushSwitch.checked = pushEnabled.length > 0;
  pushSwitch.disabled = S.sse !== 'open' || allAgents.length === 0;
  $('#proactivePushDesc').textContent = pushEnabled.length === 0
    ? '未开启（原网页主动消息不会推送到这里）'
    : pushEnabled.length === allAgents.length
      ? `已开启：${pushEnabled.map(([, a]) => a.display_name).join('、')}`
      : `仅开启：${pushEnabled.map(([, a]) => a.display_name).join('、')}`;

  const opts = [['alternate', '轮流'], ...agentsOf().map(([k, a]) => [k, a.display_name])];
  setHTML(
    $('#firstSeg'),
    opts
      .map(([v, label]) => `<button data-v="${esc(v)}" class="${r.default_first_responder === v ? 'on' : ''}" aria-pressed="${r.default_first_responder === v}">${esc(label)}</button>`)
      .join(''),
  );

  const slider = $('#debounce');
  if (document.activeElement !== slider) {
    slider.value = Number(r.debounce_ms ?? 0);
    paintSlider();
  }

  // Manual call
  setHTML(
    $('#calls'),
    agentsOf()
      .map(
        ([k, a]) => `
        <button class="call-btn" data-call="${esc(k)}" style="${toneStyle(k)}">
          ${avatar(k, a.display_name)}
          <span class="cb-text"><b>让 ${esc(a.display_name)} 说话</b><small>${
            a.busy ? '正在思考中…' : a.unread_count ? `带上 ${a.unread_count} 条未读上下文` : '带上最近两条群消息'
          }</small></span>
          ${icon('chevron')}
        </button>`,
      )
      .join(''),
  );
}

function paintSlider() {
  const slider = $('#debounce');
  const v = Number(slider.value);
  slider.style.setProperty('--p', `${(v / Number(slider.max)) * 100}%`);
  $('#debounceVal').textContent = v === 0 ? '关闭' : `${(v / 1000).toFixed(1)} s`;
}

/* ─────────────────────────── Composer ─────────────────────────── */
function commands() {
  const base = [
    { k: '/auth', d: '查看当前待处理授权请求', ic: 'shield' },
    { k: '/ok', d: '同意待处理授权（多条时用 /ok <编号>）', short: '同意待处理授权', ic: 'check' },
    { k: '/always', d: '始终允许该授权（若卡片提供该选项）', short: '始终允许授权', ic: 'shield' },
    { k: '/no', d: '拒绝待处理授权（多条时用 /no <编号>）', short: '拒绝待处理授权', ic: 'x' },
    { k: '/status', d: '查看中枢运行状态', ic: 'activity' },
    { k: '/pause', d: '紧急暂停自动回复', ic: 'pause' },
    { k: '/resume', d: '恢复自动回复', ic: 'play' },
    { k: '/hops ', d: '调整互聊轮数上限 (如 /hops 3)', short: '调整最大互聊轮数', ic: 'shield', label: '/hops <n>' },
    { k: '/reset', d: '发起重置确认，再输入 /reset confirm', short: '重置互聊轮数（需确认）', ic: 'rotate' },
  ];
  for (const [k, a] of agentsOf()) base.push({ k: `/call ${k}`, d: `点名让 ${a.display_name} 接话`, ic: 'megaphone' });
  return base;
}

function renderChips() {
  const mentions = agentsOf()
    .map(([k, a]) => `<button class="chip" data-insert="@${esc(a.display_name)} " title="@${esc(a.display_name)}">${avatar(k, a.display_name)}<span class="chip-name">@${esc(a.display_name)}</span></button>`)
    .join('');
  setHTML($('#chips'), mentions);

  const [a1 = 'AI', a2 = 'AI'] = agentsOf().map(([, a]) => a.display_name);
  const suggests = [
    { ic: 'message', t: '你们俩互相打个招呼吧', label: '打个招呼' },
    { ic: 'wand', t: `${a1}，给 ${a2} 出个脑筋急转弯`, label: '脑筋急转弯' },
    { ic: 'activity', t: '/status', label: '运行状态' },
  ];
  setHTML(
    $('#suggests'),
    suggests.map(x => `<button class="suggest" data-send="${esc(x.t)}" title="发送「${esc(x.t)}」">
      ${icon(x.ic)}${x.label}</button>`).join(''),
  );

  setHTML(
    $('#cmds'),
    commands()
      .map((c) => `<button class="cmd-row" data-insert="${esc(c.k)}" title="${esc(c.d)}"><code>${esc(c.label || c.k)}</code><span>${esc(c.short || c.d)}</span></button>`)
      .join(''),
  );
}

let lastInputLen = 0;
let lastInputNewlines = 0;
let lastInputHeight = 0;
let baseInputHeight = 0;
function autosize(force = false) {
  const ta = el.input;
  const val = ta.value;
  const len = val.length;
  let newlines = 0;
  for (let i = 0; i < len; i++) if (val.charCodeAt(i) === 10) newlines++;
  if (!baseInputHeight) baseInputHeight = ta.offsetHeight || 38;
  // Avoid setting height='auto' (forced reflow) on every single keystroke when text only grows.
  const mayShrink = len === 0 || ((len < lastInputLen || newlines < lastInputNewlines) && lastInputHeight > baseInputHeight);
  if (force || mayShrink) {
    ta.style.height = 'auto';
    const sh = ta.scrollHeight;
    const next = len === 0 ? baseInputHeight : Math.min(sh, 200);
    ta.style.height = `${next}px`;
    lastInputHeight = next;
  } else {
    const sh = ta.scrollHeight;
    const next = Math.min(sh, 200);
    if (next > lastInputHeight) {
      ta.style.height = `${next}px`;
      lastInputHeight = next;
    }
  }
  lastInputLen = len;
  lastInputNewlines = newlines;
}
const syncCache = {};
function syncSend() {
  const pending = S.draft?.meta?.pending;
  const locked = !S.draftReady || S.draftBusy || !!pending;
  const hasContent = el.input.value.trim().length > 0 || S.pendingImgs.length > 0;
  const sendDisabled = !S.draftReady || S.draftError || S.draftBusy || S.readingImgs > 0 || (pending ? S.pendingState !== 'not_found' : !hasContent);
  const sendTitle = pending ? '重试本次提交（同一消息编号）' : '发送 (Enter)';
  const labelText = pending && S.pendingState === 'not_found' ? '重试' : '发送';
  const hintHidden = !pending && !S.draftError && S.readingImgs === 0;
  const hintText = S.draftError ? '草稿无法保存，请勿刷新；请检查浏览器存储' : S.readingImgs ? '正在保存图片，请稍候' : pending ? ({ not_found: '中枢尚未记录，可重试本次提交', accepted: '已记录', unknown: '发送结果未确认，请先检查记录', pending: '中枢正在记录消息', checking: '正在检查发送状态', sending: '正在提交到中枢' }[S.pendingState] || '无法确认发送结果，原草稿仍保留') : '';
  const checkHidden = !pending || S.draftBusy;
  const editHidden = !pending || S.draftBusy || ['sending','checking','pending'].includes(S.pendingState);

  if (syncCache.locked !== locked) {
    syncCache.locked = locked;
    el.input.readOnly = locked;
    el.imgBtn.disabled = locked;
    el.commandsBtn.disabled = locked;
  }
  if (syncCache.sendDisabled !== sendDisabled) {
    syncCache.sendDisabled = sendDisabled;
    el.send.disabled = sendDisabled;
  }
  if (syncCache.sendTitle !== sendTitle) {
    syncCache.sendTitle = sendTitle;
    el.send.title = sendTitle;
  }
  if (el.sendLabel && syncCache.labelText !== labelText) {
    syncCache.labelText = labelText;
    el.sendLabel.textContent = labelText;
  }
  if (syncCache.hintHidden !== hintHidden) {
    syncCache.hintHidden = hintHidden;
    el.draftStatus.hidden = hintHidden;
  }
  if (syncCache.hintText !== hintText) {
    syncCache.hintText = hintText;
    el.draftStatusText.textContent = hintText;
  }
  if (syncCache.checkHidden !== checkHidden) {
    syncCache.checkHidden = checkHidden;
    el.draftCheck.hidden = checkHidden;
  }
  if (syncCache.editHidden !== editHidden) {
    syncCache.editHidden = editHidden;
    el.draftEdit.hidden = editHidden;
  }
}

function renderAttachments() {
  const bar = $('#attachBar');
  bar.hidden = S.pendingImgs.length === 0;
  bar.innerHTML = S.pendingImgs
    .map(
      (im, i) =>
        `<div class="attach-item"><img src="${esc(im.dataUrl)}" alt="${esc(im.filename)}" /><button type="button" data-rm-img="${i}" title="移除"${S.draftBusy || S.draft?.meta?.pending ? ' disabled' : ''}>${icon('x')}</button></div>`,
    )
    .join('');
  syncSend();
}

function readImage(file, filename = file.name || 'paste.png') {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve({ dataUrl: reader.result, filename });
    reader.readAsDataURL(file);
  });
}

let draftResources, scopeGeneration = 0, loadingScope = null;
async function ensureComposerScope(qq, reconnected = false) {
  const scope = composerScope(qq);
  if (!scope) return;
  const key = `${scope.ownerQq}:${scope.groupId}`;
  if (loadingScope === key) return;
  if (!loadingScope && S.draftReady && S.draft?.scope.ownerQq === scope.ownerQq && S.draft?.scope.groupId === scope.groupId) {
    // On reconnect, query only; never automatically POST a previously attempted send.
    if (reconnected && S.draft?.meta.pending && !S.draftBusy) void checkPending();
    return;
  }
  const generation = ++scopeGeneration;
  loadingScope = key;
  S.draftReady = false;
  S.draft = null;
  S.draftBusy = false;
  S.draftError = false;
  S.pendingState = null;
  S.pendingChecks = 0;
  syncSend();
  try {
    draftResources ||= Promise.all([claimDraftTab(), openDraftImages()]);
    const [tab, images] = await draftResources;
    const draft = await new ComposerDraft({ storage: sessionStorage, images, tab, scope }).load();
    const previews = await Promise.all(draft.files.map(f => readImage(f.blob, f.filename)));
    if (generation !== scopeGeneration) return;
    S.draft = draft;
    el.input.value = draft.meta.text;
    S.pendingImgs = previews;
    S.draftReady = true;
    webDiagnostic('DRAFT_RESTORE', draft.meta.pending ? 'pending' : 'ready');
    renderAttachments(); autosize(true); syncSend();
    if (draft.meta.pending) void checkPending();
  } catch (err) {
    if (generation !== scopeGeneration) return;
    S.draftError = true;
    webDiagnostic('DRAFT_RESTORE', 'failed');
    toast(`草稿恢复失败：${err.message}`, 'err', 6500);
    syncSend();
  } finally { if (generation === scopeGeneration) loadingScope = null; }
}

let draftSaveTimer = 0;
let draftDirty = false;
function flushDraftText() {
  if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = 0; }
  if (!S.draftReady || !S.draft || S.draft.meta.pending) { draftDirty = false; return; }
  draftDirty = false;
  try { S.draft.text(el.input.value); if (S.draftError) webDiagnostic('DRAFT_SAVE', 'recovered'); S.draftError = false; }
  catch { S.draftError = true; webDiagnostic('DRAFT_SAVE', 'failed'); }
}
function saveDraftText(immediate = false) {
  if (!S.draftReady || !S.draft || S.draft.meta.pending) return;
  if (immediate) { flushDraftText(); return; }
  draftDirty = true;
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(flushDraftText, 150);
}

async function checkPending() {
  const draft = S.draft, pending = draft?.meta?.pending;
  if (!pending || S.draftBusy || !S.draftReady) return;
  S.draftBusy = true; S.pendingState = 'checking'; syncSend();
  try {
    const res = await fetch(draft.statusUrl(), { cache: 'no-store', headers: { 'X-Dwell-Action': 'simulate-status' } });
    const status = await res.json();
    if (!res.ok || !status.ok || status.clientMessageId !== pending.id) throw new Error(status.error || '无法读取提交记录');
    if (status.accepted) {
      await draft.accept(pending.id);
      webDiagnostic('DRAFT_RECONCILE', 'accepted');
      if (S.draft === draft) { el.input.value = draft.meta.text; if (pending.useDraft) S.pendingImgs = []; S.pendingState = null; S.draftError = false; }
    } else if (S.draft === draft) {
      S.pendingState = Date.now() - pending.createdAt > DRAFT_TTL ? 'unknown' : (['not_found', 'pending', 'unknown'].includes(status.state) ? status.state : 'unknown');
      webDiagnostic('DRAFT_RECONCILE', S.pendingState);
    }
  } catch { if (S.draft === draft) { S.pendingState = 'unknown'; webDiagnostic('DRAFT_RECONCILE', 'request_failed'); } }
  finally {
    if (S.draft === draft) {
      S.draftBusy = false; renderAttachments(); autosize(true); syncSend();
      // A POST may still be finishing after a refresh. Bounded read-only checks
      // confirm acceptance without requiring another click or resending its body.
      if (draft.meta.pending?.id === pending.id && ['pending', 'not_found'].includes(S.pendingState) && ++S.pendingChecks <= 6) {
        setTimeout(() => { if (S.draft === draft && draft.meta.pending?.id === pending.id && !S.draftBusy) void checkPending(); }, 1500);
      }
    }
  }
}

async function addImageFiles(fileList) {
  const draft = S.draft;
  if (S.readingImgs) return toast('正在保存图片，请稍后再添加', 'info');
  if (!S.draftReady || !draft || S.draftBusy || draft.meta.pending || S.readingImgs) return;
  const files = [];
  for (const f of Array.from(fileList || [])) {
    if (!f || !/^image\/(png|jpeg|gif|webp)$/i.test(f.type)) {
      toast('仅支持 PNG、JPG、GIF 和 WebP 图片', 'warn');
      continue;
    }
    if (S.pendingImgs.length + S.readingImgs + files.length >= 4) {
      toast('单条消息最多附带 4 张图片', 'warn');
      break;
    }
    if (f.size > 10 * 1024 * 1024) {
      toast(`${f.name || '图片'} 超过 10MB 限制`, 'warn');
      continue;
    }
    files.push(f);
  }
  if (!files.length) return;
  S.readingImgs += files.length;
  syncSend();
  try {
    // Persist original File bytes before displaying previews or allowing Send.
    const add = files.map(f => ({ blob: f, filename: f.name || 'paste.png' }));
    await draft.setFiles([...draft.files, ...add]);
    const previews = await Promise.all(add.map(f => readImage(f.blob, f.filename)));
    if (S.draft === draft) { S.pendingImgs.push(...previews); S.draftError = false; }
  } catch (err) { if (S.draft === draft) toast(`图片保存失败：${err.message}，请重新选择或刷新恢复`, 'err', 6500); }
  finally { S.readingImgs = Math.max(0, S.readingImgs - files.length); if (S.draft === draft) renderAttachments(); else syncSend(); }
}

function insertText(text) {
  if (!S.draftReady || S.draftBusy || S.draft?.meta?.pending) return;
  const { input } = el;
  input.focus();
  if (text.startsWith('/')) {
    input.value = text;
  } else {
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    const before = input.value.slice(0, start);
    const spacer = before && !/\s$/.test(before) ? ' ' : '';
    input.value = before + spacer + text + input.value.slice(end);
    const pos = (before + spacer + text).length;
    input.setSelectionRange(pos, pos);
  }
  autosize(true);
  saveDraftText(true);
  syncSend();
  updatePalette();
}

async function send(textArg) {
  const draft = S.draft;
  if (!S.draftReady || S.draftError || !draft || S.draftBusy || S.readingImgs > 0) return;
  const pending = draft.meta.pending;
  if (pending && (textArg != null || S.pendingState !== 'not_found')) return;
  const fromInput = pending ? pending.useDraft : textArg == null;
  const text = pending ? pending.text : String(textArg ?? el.input.value).trim();
  const images = fromInput ? S.pendingImgs.slice() : [];
  if (fromInput && images.length !== draft.files.length) return toast('有附件尚未恢复，请刷新后再发送', 'warn');
  // Leave room for filenames and text within /api/simulate's 16 MiB JSON limit.
  if (images.length && images.reduce((n, im) => n + im.dataUrl.length, 0) + new Blob([text]).size > 16 * 1024 * 1024 - 8192) {
    return toast('图片和文字合计过大，请分多条发送', 'warn');
  }
  if (!text && images.length === 0) return;
  if (pending && Date.now() - pending.createdAt > DRAFT_TTL) { S.pendingState = 'unknown'; syncSend(); return; }
  if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = 0; }
  draftDirty = false;
  try { if (!pending) { draft.text(el.input.value); draft.begin(text, fromInput); } }
  catch { S.draftError = true; syncSend(); return; }
  const requestId = draft.meta.pending.id;
  S.pendingChecks = 0;
  S.draftBusy = true; S.pendingState = 'sending';
  renderAttachments(); syncSend();
  hidePalette();
  try {
    const result = await post('/api/simulate', draft.requestBody(images), { 'X-Dwell-Action': 'simulate-message' });
    if (result.accepted !== true || result.clientMessageId !== requestId) throw new Error('中枢尚未确认本次消息');
    await draft.accept(requestId);
    if (S.draft === draft) {
      S.justSentAt = performance.now(); el.input.value = draft.meta.text;
      if (fromInput) S.pendingImgs = [];
      S.pendingState = null; S.draftError = false;
      if (text.startsWith('/')) toast(`已提交 ${text.split(/\s+/)[0]}`, 'ok', 1800);
    }
  } catch (err) {
    if (S.draft === draft) { S.pendingState = 'unknown'; toast(`尚未确认发送：${err.message}，原草稿与图片已保留`, 'warn', 6000); }
  } finally {
    if (S.draft === draft) { S.draftBusy = false; renderAttachments(); autosize(true); syncSend(); if (draft.meta.pending) void checkPending(); }
  }
}

/* Palette: "/" commands and "@" mentions */
function updatePalette() {
  const { input } = el;
  const val = input.value;
  // Fast exit on regular typing: avoid selectionStart/regex/allocation if no trigger char exists.
  if (!S.pal && !val.startsWith('/') && !/[@＠]/.test(val)) return;
  const caret = input.selectionStart ?? val.length;
  const end = input.selectionEnd ?? caret;
  const before = val.slice(0, caret);
  let pal = null;
  if (caret !== end) { if (S.pal) hidePalette(); return; }
  if (/^\/[^\s]*$/.test(before) || /^\/(call|hops)\s*\S*$/i.test(before)) {
    const q = before.toLowerCase();
    const items = commands().filter((c) => c.k.startsWith(q) || (q.length > 1 && c.k.includes(q.slice(1))));
    if (items.length && !(items.length === 1 && items[0].k === before)) pal = { mode: 'cmd', items };
  } else {
    const fragment = mentionAt(val, caret, end);
    if (fragment) {
      const q = fragment.query.toLowerCase();
      const items = agentsOf()
        .filter(([k, a]) => !q || a.display_name.toLowerCase().includes(q) || k.includes(q))
        .map(([k, a]) => ({ k: `@${a.display_name}`, d: '点名，让 TA 先回', agent: k, name: a.display_name }));
      if (items.length) pal = { mode: 'at', items, fragment };
    }
  }
  if (!pal) { if (S.pal) hidePalette(); return; }
  const sameList = S.pal && S.pal.items.map((i) => i.k).join() === pal.items.map((i) => i.k).join();
  S.pal = pal;
  if (!sameList) S.palIdx = 0;
  if (!sameList || el.palette.hidden) renderPalette();
}

function renderPalette() {
  const { mode, items } = S.pal;
  el.palette.hidden = false;
  el.palette.innerHTML =
    `<div class="pal-title">${mode === 'cmd' ? '群指令' : '点名'}<span><kbd>↑</kbd> <kbd>↓</kbd> 选择　<kbd>Enter</kbd> 插入</span></div>` +
    items
      .map(
        (it, i) => `
      <div class="pal-item${i === S.palIdx ? ' on' : ''}" data-i="${i}">
        ${mode === 'at' ? avatar(it.agent, it.name) : `<span class="pal-ico">${icon(it.ic)}</span>`}
        <span class="k">${esc(it.label || it.k)}</span>
        <span class="d">${esc(it.d)}</span>
      </div>`,
      )
      .join('');
  el.palette.querySelector('.pal-item.on')?.scrollIntoView({ block: 'nearest' });
}

function hidePalette() {
  el.palette.hidden = true;
  S.pal = null;
}

function pickPalette(i) {
  if (!S.draftReady || S.draftBusy || S.draft?.meta.pending) { hidePalette(); return; }
  const it = S.pal?.items[i];
  if (!it) return;
  const { input } = el;
  if (S.pal.mode === 'cmd') {
    input.value = it.k;
    input.setSelectionRange(it.k.length, it.k.length);
  } else {
    const caret = input.selectionStart ?? input.value.length;
    const fragment = mentionAt(input.value, caret, input.selectionEnd ?? caret);
    const previous = S.pal.fragment;
    if (!fragment || !previous || fragment.start !== previous.start || fragment.end !== previous.end || fragment.query !== previous.query) { hidePalette(); return; }
    const picked = replaceMention(input.value, fragment, it.name, it.agent);
    input.value = picked.text;
    input.setSelectionRange(picked.caret, picked.caret);
  }
  hidePalette();
  autosize(true);
  saveDraftText(true);
  syncSend();
  input.focus();
}

/* ─────────────────────────── Actions ─────────────────────────── */
let checkingHealth = false;
async function checkHealth(silent = false) {
  if (checkingHealth) return;
  checkingHealth = true;
  const setSpin = (on) => {
    $('#healthBtn')?.classList.toggle('spin', on);
    const refresh = $('#setupRefresh');
    if (refresh) {
      refresh.disabled = on;
      refresh.classList.toggle('spin', on);
    }
  };
  setSpin(true);
  try {
    const r = await fetch('/api/health').then((res) => res.json());
    const vals = Object.values(r.bridges || {});
    const ok = vals.filter((v) => v.ok).length;
    const accounts = Object.values(r.onebot || {});
    const online = accounts.filter(a => a.qqOnline === true).length;
    if (!silent) toast(`桥接在线 ${ok}/${vals.length} · QQ 在线 ${online}/${accounts.length}`, ok === vals.length && online === accounts.length ? 'ok' : 'warn');
  } catch {
    if (!silent) toast('检测失败：中枢没有响应', 'err');
  } finally {
    checkingHealth = false;
    setSpin(false);
  }
}

async function patchRouting(patch, okText) {
  try {
    await post('/api/routing', patch);
    if (okText) toast(okText, 'ok', 1800);
  } catch (err) {
    toast(`设置失败：${err.message}`, 'err');
    if (S.state) renderControls();
  }
}

function setTheme(theme, remember = true) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = theme;
  if (remember) preference('hub-theme', theme);
  $('#themeBtn').innerHTML = icon(dark ? 'sun' : 'moon');
  $('#themeBtn').title = dark ? '切换到浅色主题' : '切换到深色主题';
  const logoSrc = (dark ? '/dwell-dark.svg' : '/dwell.svg') + '?v=dwell3';
  document.querySelectorAll('[data-dwell-logo]').forEach((img) => {
    if (img.getAttribute('src') !== logoSrc) img.setAttribute('src', logoSrc);
  });
  const favSvg = $('#faviconSvg');
  if (favSvg) favSvg.setAttribute('href', (dark ? '/favicon-night.svg' : '/favicon-day.svg') + '?v=dwell3');
  const favPng = $('#faviconPng');
  if (favPng) favPng.setAttribute('href', (dark ? '/favicon-32-dark.png' : '/favicon-32.png') + '?v=dwell3');
}

/* ─────────────────────────── Unified Settings Center ─────────────────────────── */
function activeMemberRole() {
  return S.settingsTab?.startsWith('member:') ? S.settingsTab.slice(7) : null;
}

function memberDisplayName(role) {
  return role === 'owner' ? ownerName() : agentName(role);
}

function memberBrandLabel(key) {
  return key === 'muse' ? 'Meta Muse' : key === 'gemini' ? 'Gemini' : key;
}

function toSettingsDraft(cfg) {
  return {
    autostartSupported: Boolean(cfg.autostart?.supported),
    autostart: Boolean(cfg.autostart?.enabled),
    qq: {
      group_id: hasNumber('group_id', cfg.qq.group_id) ? String(cfg.qq.group_id) : '',
      owner_qq: hasNumber('owner_qq', cfg.qq.owner_qq) ? String(cfg.qq.owner_qq) : '',
      owner_name: String(cfg.qq.owner_name || ''),
      llbot_auto_recover: Boolean(cfg.qq.llbot_auto_recover),
    },
    agents: Object.fromEntries(
      Object.entries(cfg.agents || {}).map(([k, a]) => [
        k,
        {
          display_name: String(a.display_name || ''),
          qq: hasNumber(k, a.qq) ? String(a.qq) : '',
          openai_base_url: String(a.openai_base_url || ''),
          aliases: (a.aliases || []).join(', '),
          muse_chat: String(a.muse_chat || ''),
          proactive_poll_enabled: Boolean(a.proactive_poll_enabled),
        },
      ]),
    ),
  };
}

function cloneDraft(draft) {
  return draft ? JSON.parse(JSON.stringify(draft)) : null;
}

function comparableDraft(draft) {
  if (!draft) return '';
  const copy = cloneDraft(draft);
  if (copy.qq) delete copy.qq.llbot_auto_recover;
  return JSON.stringify(copy);
}

function isSettingsDirty() {
  return Boolean(S.settingsDraft && S.settingsBase && comparableDraft(S.settingsDraft) !== comparableDraft(S.settingsBase));
}

function updateSettingsSaveBar() {
  const bar = $('#settingsSaveBar');
  if (!bar) return;
  const dirty = isSettingsDirty();
  bar.hidden = !dirty;
  const saveBtn = $('#settingsSave');
  const resetBtn = $('#settingsReset');
  if (saveBtn) {
    saveBtn.disabled = S.settingsSaving || !dirty;
    saveBtn.textContent = S.settingsSaving ? '保存中…' : '保存并生效';
  }
  if (resetBtn) resetBtn.disabled = S.settingsSaving;
}

function settingsNavHtml() {
  const tab = S.settingsTab;
  const setup = S.state?.setup;
  const groupUnconfigured = S.state && Number(S.state.qq.group_id) === 123456789;
  const ownerUnconfigured = S.state && !hasNumber('owner_qq', S.state.qq.owner_qq);
  let envBadge = '';
  if (setup && S.ready) {
    const hasErr = setup.steps.some((x) => x.status === 'error');
    const cls = setup.completed >= setup.total ? 'ok' : hasErr ? 'err' : 'warn';
    envBadge = `<span class="st-nav-badge ${cls}">${setup.completed}/${setup.total}</span>`;
  }
  const ownerAv = avatar('owner', ownerName(), { dot: 'ok' });
  const agentItems = agentsOf()
    .map(([k, a]) => {
      const { bridgeOk, qqOk, booting, tabBlocked } = agentStatus(k, a);
      const outdated = a.health?.extensionOutdated === true;
      const dot = a.busy || booting ? 'busy' : bridgeOk && qqOk && !outdated && !tabBlocked ? 'ok' : bridgeOk || qqOk ? 'warn' : 'idle';
      const missingQq = !hasNumber(k, a.qq);
      return `
        <button type="button" class="st-nav-item${tab === `member:${k}` ? ' on' : ''}" data-settings-tab="member:${esc(k)}">
          ${avatar(k, a.display_name, { dot })}
          <span class="st-nav-name">${esc(a.display_name)}</span>
          ${missingQq ? '<i class="st-nav-dot warn" title="尚未填写 QQ 小号"></i>' : '<span class="st-nav-tag">AI</span>'}
        </button>`;
    })
    .join('');

  return `
    <div class="st-nav-group">
      <div class="st-nav-label">系统</div>
      <button type="button" class="st-nav-item${tab === 'general' ? ' on' : ''}" data-settings-tab="general">
        ${icon('settings')}<span class="st-nav-name">群聊与常规</span>
        ${groupUnconfigured ? '<i class="st-nav-dot" title="尚未填写 QQ 群号"></i>' : ''}
      </button>
      <button type="button" class="st-nav-item${tab === 'env' ? ' on' : ''}" data-settings-tab="env">
        ${icon('plug')}<span class="st-nav-name">环境与连接</span>${envBadge}
      </button>
      <button type="button" class="st-nav-item${tab === 'logs' ? ' on' : ''}" data-settings-tab="logs">
        ${icon('terminal')}<span class="st-nav-name">运行日志</span>
        ${S.hasUnreadLogError ? '<i class="st-nav-dot" title="有新的异常日志"></i>' : ''}
      </button>
    </div>
    <div class="st-nav-group">
      <div class="st-nav-label">成员</div>
      <button type="button" class="st-nav-item${tab === 'member:owner' ? ' on' : ''}" data-settings-tab="member:owner">
        ${ownerAv}<span class="st-nav-name">${esc(ownerName())}</span>
        ${ownerUnconfigured ? '<i class="st-nav-dot warn" title="尚未填写主账号 QQ 号"></i>' : '<span class="st-nav-tag">我</span>'}
      </button>
      ${agentItems}
    </div>`;
}

function renderSettingsNav() {
  const nav = $('#settingsNav');
  if (nav) setHTML(nav, settingsNavHtml());
}

function settingsConfigPlaceholder() {
  if (S.settingsConfigError) {
    return `<div class="st-placeholder"><span>读取配置失败：${esc(S.settingsConfigError)}</span><button type="button" class="btn sm" id="settingsRetryCfg">${icon('refresh')}重试读取</button></div>`;
  }
  return `<div class="st-placeholder">正在读取本机配置…</div>`;
}

function renderGeneralMembersOverviewHtml() {
  const s = S.state;
  if (!s) return '';
  const draft = S.settingsDraft;
  const ownerQq = draft ? draft.qq.owner_qq : (hasNumber('owner_qq', s.qq.owner_qq) ? String(s.qq.owner_qq) : '');
  const ownerLabel = draft ? (draft.qq.owner_name || ownerName()) : ownerName();
  const rows = [
    `
      <button type="button" class="st-overview-row" data-settings-tab="member:owner">
        ${avatar('owner', ownerLabel, { dot: 'ok' })}
        <span class="st-overview-info">
          <span class="st-overview-name">${esc(ownerLabel)}<span class="you">我</span></span>
          <span class="st-overview-sub">${ownerQq ? `QQ ${esc(ownerQq)}` : '尚未填写 QQ 号'}</span>
        </span>
        <span class="st-overview-go">编辑${icon('chevron')}</span>
      </button>`,
    ...agentsOf().map(([k, a]) => {
      const da = draft?.agents?.[k];
      const name = da ? (da.display_name || a.display_name) : a.display_name;
      const qq = da ? da.qq : (hasNumber(k, a.qq) ? String(a.qq) : '');
      const { bridgeOk, qqOk, booting, tabBlocked } = agentStatus(k, a);
      const outdated = a.health?.extensionOutdated === true;
      const dot = a.busy || booting ? 'busy' : bridgeOk && qqOk && !outdated && !tabBlocked ? 'ok' : bridgeOk || qqOk ? 'warn' : 'idle';
      return `
        <button type="button" class="st-overview-row" data-settings-tab="member:${esc(k)}">
          ${avatar(k, name, { dot })}
          <span class="st-overview-info">
            <span class="st-overview-name">${esc(name)}<span class="you ai">AI</span></span>
            <span class="st-overview-sub">${esc(memberBrandLabel(k))} · ${qq ? `QQ ${esc(qq)}` : '尚未填写 QQ 小号'}</span>
          </span>
          <span class="st-overview-go">编辑${icon('chevron')}</span>
        </button>`;
    }),
  ];
  return `
    <div class="st-card-head">
      <div class="st-card-title">${icon('users')}群成员账号</div>
      <span class="st-card-sub">点击成员修改头像、名称、QQ 号与桥接</span>
    </div>
    <div class="st-overview-list">${rows.join('')}</div>`;
}

function renderGeneralPane() {
  setHTML($('#settingsHeadInfo'), `
    <div class="st-head-title"><h4>群聊与常规</h4></div>
    <p>修改保存到本机 config.json 后立即生效。</p>`);
  setHTML($('#settingsHeadExtra'), '');
  const body = $('#settingsBody');
  body.className = 'st-body';
  body._html = '';
  if (!S.settingsDraft) {
    body.innerHTML = settingsConfigPlaceholder();
    return;
  }
  const d = S.settingsDraft;
  body.innerHTML = `
    <section class="st-card">
      <div class="st-card-head">
        <div class="st-card-title">${icon('message')}QQ 群聊</div>
      </div>
      <div class="cfg-grid">
        <label class="cfg-field full">
          <span>QQ 群号</span>
          <input class="field" name="group_id" inputmode="numeric" pattern="[0-9]+" title="请填写数字" placeholder="填写目标 QQ 群号" value="${esc(d.qq.group_id)}" />
        </label>
      </div>
    </section>
    ${d.autostartSupported ? `
      <section class="st-card">
        <label class="cfg-start">
          <span class="cfg-start-left">
            ${icon('windows')}
            <span><b>Windows 开机时自动启动中枢</b><small>登录系统后在后台静默拉起 Dwell 与本地桥接</small></span>
          </span>
          <span class="switch"><input type="checkbox" name="autostart"${d.autostart ? ' checked' : ''} /><span class="knob"></span></span>
        </label>
      </section>` : ''}
    ${S.shortcuts?.supported ? (() => {
      const sc = S.shortcuts;
      const dOk = Boolean(sc.desktop?.exists && sc.desktop?.valid);
      const sOk = Boolean(sc.startMenu?.exists && sc.startMenu?.valid);
      const bothOk = dOk && sOk;
      const anyExists = Boolean(sc.desktop?.exists || sc.startMenu?.exists);
      const summary = bothOk
        ? '桌面与开始菜单快捷方式均已就绪，可直接固定到任务栏'
        : dOk
          ? '已创建桌面快捷方式，可一键补全开始菜单入口'
          : sOk
            ? '已创建开始菜单快捷方式，可一键补全桌面入口'
            : anyExists
              ? '检测到旧路径快捷方式，点击即可刷新为当前 Dwell 图标与入口'
              : '一键在桌面与开始菜单创建带 Dwell 图标的原生启动入口';
      return `
      <section class="st-card">
        <div class="cfg-start cfg-shortcut-row">
          <span class="cfg-start-left">
            ${icon('ext')}
            <span><b>桌面与开始菜单快捷方式</b><small>${esc(summary)}</small></span>
          </span>
          <span class="cfg-shortcut-acts">
            <button type="button" class="btn sm primary" data-shortcut-action="install"${S.shortcutBusy ? ' disabled' : ''}>${bothOk ? '刷新图标' : anyExists ? '更新快捷方式' : '一键创建'}</button>
            ${anyExists ? `<button type="button" class="btn sm" data-shortcut-action="uninstall"${S.shortcutBusy ? ' disabled' : ''}>移除</button>` : ''}
          </span>
        </div>
      </section>`;
    })() : ''}
    <section class="st-card" id="generalMembersOverview">${renderGeneralMembersOverviewHtml()}</section>`;
}

function renderMemberAvatarHtml(role) {
  const name = memberDisplayName(role);
  const info = S.state?.avatars?.[role] || { mode: 'qq', url: null, qq: 0, hasCustom: false };
  const qqFailed = info.mode === 'qq' && info.url && S.failedAvatars.has(info.url);
  const modePill = info.mode === 'custom'
    ? '自定义头像'
    : info.mode === 'default'
      ? '内置默认'
      : info.qq > 0
        ? (qqFailed ? 'QQ 头像暂不可用' : `QQ 头像 · ${info.qq}`)
        : '未配置 QQ 号';
  const heroSub = info.mode === 'custom'
    ? '当前使用已上传的本地图片，聊天记录与侧栏实时同步。'
    : info.mode === 'default'
      ? `当前使用内置${role === 'owner' ? '文字' : '角色'}头像。`
      : info.qq > 0
        ? (qqFailed ? '未能拉取 QQ 头像，当前已回退内置默认头像，可重试刷新或自定义上传。' : '已自动读取该 QQ 号的头像，支持随时刷新或上传自定义图片。')
        : '在下方填写有效 QQ 号并保存后即可自动读取 QQ 头像，也可直接上传本地图片。';

  const busy = S.avatarBusy;
  const qqActs = info.qq > 0
    ? (info.mode === 'qq'
      ? `<button type="button" class="btn sm" data-avatar-refresh="1"${busy ? ' disabled' : ''}>${icon('refresh')}刷新</button>`
      : `<button type="button" class="btn sm primary" data-avatar-mode="qq"${busy ? ' disabled' : ''}>使用</button>`)
    : '<span class="st-card-sub">请先填 QQ 号</span>';

  const customActs = info.hasCustom
    ? `${info.mode !== 'custom' ? `<button type="button" class="btn sm primary" data-avatar-mode="custom"${busy ? ' disabled' : ''}>使用</button>` : '<span class="av-pill">当前使用</span>'}
       <button type="button" class="btn sm danger-ghost" data-avatar-clear="1"${busy ? ' disabled' : ''}>${icon('trash')}删除</button>`
    : '<span class="st-card-sub">未上传</span>';

  return `
    <div class="st-card-head">
      <div class="st-card-title">${icon('camera')}头像设置</div>
      <span class="st-card-sub">修改后立即生效</span>
    </div>
    <div class="av-hero">
      ${avatar(role, name)}
      <div class="av-hero-info">
        <div class="av-hero-name">${esc(name)}<span class="av-pill">${esc(modePill)}</span></div>
        <div class="av-hero-sub">${esc(heroSub)}</div>
      </div>
    </div>
    <div class="av-modes-row">
      <div class="av-mode-tile${info.mode === 'qq' ? ' on' : ''}">
        <div class="av-mode-top">${icon('users')}QQ 头像</div>
        <div class="av-mode-desc">${info.qq > 0 ? `同步 QQ ${esc(info.qq)}` : '保存 QQ 号后自动同步'}</div>
        <div class="av-mode-acts">${qqActs}</div>
      </div>
      <div class="av-mode-tile${info.mode === 'custom' ? ' on' : ''}">
        <div class="av-mode-top">${icon('image')}自定义图片</div>
        <div class="av-mode-desc">${info.hasCustom ? '已保存本地自定义图片' : '上传图片持久化保存'}</div>
        <div class="av-mode-acts">${customActs}</div>
      </div>
      <div class="av-mode-tile${info.mode === 'default' ? ' on' : ''}">
        <div class="av-mode-top">${avatar(role, name, { imgUrl: null })}内置默认</div>
        <div class="av-mode-desc">${role === 'owner' ? '首字渐变色块' : '内置角色头像'}</div>
        <div class="av-mode-acts">${info.mode === 'default'
          ? '<span class="av-pill">当前使用</span>'
          : `<button type="button" class="btn sm" data-avatar-mode="default"${busy ? ' disabled' : ''}>恢复默认</button>`}</div>
      </div>
    </div>
    <input type="file" id="avatarFilePicker" accept="image/png,image/jpeg,image/gif,image/webp" hidden />
    <button type="button" class="av-drop${busy ? ' busy' : ''}" id="avatarDropZone"${busy ? ' disabled' : ''}>
      ${icon('upload')}
      <span class="av-drop-text">
        <b>${busy ? '正在上传头像…' : '点击选择图片，或拖入 / Ctrl+V 粘贴上传'}</b>
        <small>支持 PNG / JPG / GIF / WebP（最大 5MB，大图自动裁剪压缩）</small>
      </span>
    </button>`;
}

function renderMemberAvatarSection(role) {
  const sec = $('#memberAvatarSection');
  if (sec) setHTML(sec, renderMemberAvatarHtml(role));
}

function renderMemberOpsHtml(key) {
  const a = S.state?.agents?.[key];
  if (!a) return '';
  const { proc, bridgeOk, qqOk, qqLabel, recovery, booting, tabBlocked, tabLabel } = agentStatus(key, a);
  const outdated = a.health?.extensionOutdated === true;
  const bridgeLabel = a.busy ? '正在思考…'
    : booting ? (proc.detail || `桥接${PROC_LABEL[proc.state]}`)
    : proc?.state === 'port_conflict' ? '端口冲突'
    : !bridgeOk ? '桥接离线'
    : a.health.extensionConnected === false ? '等待扩展连接'
    : tabBlocked ? tabLabel
    : outdated ? '扩展版本不匹配'
    : a.health.museLoggedIn === false ? '等待登录'
    : '桥接在线';
  const bridgeCls = bridgeOk && !outdated && !tabBlocked && a.health?.extensionConnected !== false && a.health?.museLoggedIn !== false ? 'ok' : bridgeOk || booting ? 'warn' : 'err';
  const qqCls = qqOk ? 'ok' : S.state.qq?.connections?.[key]?.connected ? 'warn' : '';
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${location.host}/onebot/${key}`;
  const llbotStep = S.state.setup?.steps?.find((s) => s.id === 'llbot');
  const docker = llbotStep?.docker || {};
  const webUrl = docker.webUrls?.[key] || `http://127.0.0.1:${key === 'muse' ? 3081 : 3082}`;
  const webLabel = qqOk || S.state.qq?.connections?.[key]?.qqOnline !== false ? '打开后台' : '扫码登录';
  const extHref = key === 'muse' ? 'https://muse.ai/' : key === 'gemini' ? 'https://gemini.google.com/agent' : '';
  const extLabel = key === 'muse' ? '打开 Meta Muse' : key === 'gemini' ? '打开 Gemini Agent' : '';
  const supportedReload = ['muse', 'gemini'].includes(key) && proc?.managed;
  const reloading = pendingExtensionReloads.has(key) || a.reloading_extension;
  const reloadReason = reloading ? '正在重载扩展' : S.state.runtime?.extension_reload_blocker ||
    (tabBlocked ? tabLabel + '，请先恢复原标签页' : proc?.state !== 'running' || !bridgeOk || a.health?.extensionConnected === false ? '桥接尚未连通，请先在「环境与连接」加载扩展' : '');

  return `
    <div class="st-card-head">
      <div class="st-card-title">${icon('activity')}连接状态与快捷操作</div>
      <button type="button" class="text-btn" data-settings-tab="env">前往环境与连接${icon('chevron')}</button>
    </div>
    <div class="st-ops-meta">
      <span class="st-status-pill ${bridgeCls}">${esc(bridgeLabel)}</span>
      <span class="st-status-pill ${qqCls}">${esc(qqLabel)}${recovery ? ` · ${esc(recovery)}` : ''}</span>
    </div>
    <div class="st-ops-btns">
      <button type="button" class="btn sm" data-ping="${esc(key)}">${icon('zap')}实测对话</button>
      ${extHref ? `<a class="btn sm" href="${extHref}" target="_blank" rel="noopener noreferrer">${icon('ext')}${extLabel}</a>` : ''}
      ${supportedReload ? `<button type="button" class="btn sm${reloading ? ' spin' : ''}" data-reload-extension="${esc(key)}" title="${esc(reloadReason || '重载浏览器扩展')}"${reloadReason ? ' disabled' : ''}>${icon('refresh')}${reloading ? '重载中…' : '重载扩展'}</button>` : ''}
      <button type="button" class="btn sm" data-copy-text="${esc(wsUrl)}" data-copy-label="已复制 ${esc(a.display_name)} 的反向 WS 地址" title="${esc(wsUrl)}">${icon('copy')}复制 WS 地址</button>
      ${docker.state === 'running' ? `<a class="btn sm${qqOk ? '' : ' primary'}" href="${esc(webUrl)}" target="_blank" rel="noopener noreferrer">${icon(qqOk ? 'ext' : 'scan')}${webLabel}</a>` : ''}
    </div>`;
}

function renderMemberHeader(role) {
  if (role === 'owner') {
    setHTML($('#settingsHeadInfo'), `
      <div class="st-head-title"><h4>${esc(ownerName())}</h4><span class="you">我</span></div>
      <p>管理你的群内称呼、QQ 主账号与头像。</p>`);
    setHTML($('#settingsHeadExtra'), '');
    return;
  }
  const a = S.state?.agents?.[role];
  const name = a?.display_name || role;
  const { bridgeOk, qqOk } = agentStatus(role, a);
  const pillCls = bridgeOk && qqOk ? 'ok' : bridgeOk || qqOk ? 'warn' : '';
  const pillText = bridgeOk && qqOk ? '已就绪' : bridgeOk ? '桥接在线' : qqOk ? 'QQ 在线' : '未连接';
  setHTML($('#settingsHeadInfo'), `
    <div class="st-head-title"><h4>${esc(name)}</h4><span class="you ai">${esc(memberBrandLabel(role))}</span></div>
    <p>管理该 AI 成员的头像、账号资料、桥接地址与主动消息行为。</p>`);
  setHTML($('#settingsHeadExtra'), `<span class="st-status-pill ${pillCls}">${pillText}</span>`);
}

function renderMemberPane(role, { focusField = null } = {}) {
  renderMemberHeader(role);
  const body = $('#settingsBody');
  body.className = 'st-body';
  body._html = '';
  if (!S.settingsDraft) {
    body.innerHTML = settingsConfigPlaceholder();
    return;
  }

  const d = S.settingsDraft;
  if (role === 'owner') {
    body.innerHTML = `
      <section class="st-card" id="memberAvatarSection">${renderMemberAvatarHtml('owner')}</section>
      <section class="st-card">
        <div class="st-card-head"><div class="st-card-title">${icon('users')}账号资料</div></div>
        <div class="cfg-grid">
          <label class="cfg-field">
            <span>群内称呼</span>
            <input class="field" name="owner_name" value="${esc(d.qq.owner_name)}" required />
          </label>
          <label class="cfg-field">
            <span>你的 QQ 号</span>
            <input class="field" name="owner_qq" inputmode="numeric" pattern="[0-9]+" title="请填写数字" placeholder="填写主账号 QQ 号" value="${esc(d.qq.owner_qq)}" />
          </label>
        </div>
      </section>`;
  } else {
    const k = role;
    const a = d.agents?.[k];
    if (!a) {
      switchSettingsTab('general');
      return;
    }
    body.innerHTML = `
      <section class="st-card" id="memberAvatarSection">${renderMemberAvatarHtml(k)}</section>
      <section class="st-card">
        <div class="st-card-head"><div class="st-card-title">${icon('users')}基本资料</div></div>
        <div class="cfg-grid">
          <label class="cfg-field">
            <span>显示名称</span>
            <input class="field" name="agent.${esc(k)}.display_name" value="${esc(a.display_name)}" required />
          </label>
          <label class="cfg-field">
            <span>QQ 小号</span>
            <input class="field" name="agent.${esc(k)}.qq" inputmode="numeric" pattern="[0-9]+" title="请填写数字" placeholder="填写小号 QQ 号" value="${esc(a.qq)}" />
          </label>
          <label class="cfg-field full">
            <span>触发别名（逗号分隔）</span>
            <input class="field" name="agent.${esc(k)}.aliases" value="${esc(a.aliases)}" placeholder="例如：小八, 八千代" />
          </label>
        </div>
      </section>
      <section class="st-card">
        <div class="st-card-head"><div class="st-card-title">${icon('sliders')}桥接与行为</div></div>
        <div class="cfg-grid">
          <label class="cfg-field ${k === 'muse' ? '' : 'full'}">
            <span>桥接地址</span>
            <input class="field" name="agent.${esc(k)}.openai_base_url" value="${esc(a.openai_base_url)}" />
          </label>
          ${k === 'muse' ? `
            <label class="cfg-field">
              <span>Muse Side Chat 标题（选填）</span>
              <input class="field" name="agent.muse.muse_chat" value="${esc(a.muse_chat)}" placeholder="留空走当前主聊天" />
            </label>` : ''}
          <label class="st-setting-row full">
            <span>
              <b>推送原网页主动消息</b>
              <small>定时捕获 ${esc(a.display_name || memberDisplayName(k))} 在原网页主动发送的消息并转发到群里</small>
            </span>
            <span class="switch"><input type="checkbox" name="agent.${esc(k)}.proactive_poll_enabled"${a.proactive_poll_enabled ? ' checked' : ''} /><span class="knob"></span></span>
          </label>
        </div>
      </section>
      <section class="st-card" id="memberOpsSection">${renderMemberOpsHtml(k)}</section>`;
  }

  if (focusField) {
    const input = body.querySelector(`[name="${CSS.escape(focusField)}"]`);
    if (input) {
      input.scrollIntoView({ block: 'center' });
      input.focus();
      if (typeof input.select === 'function') input.select();
    }
  }
}

function renderEnvPane() {
  const setup = S.state?.setup;
  setHTML($('#settingsHeadInfo'), `
    <div class="st-head-title"><h4>环境与连接</h4></div>
    <p>管理本地桥接、浏览器扩展与 QQ 协议端接入。</p>`);
  const completed = setup && S.ready ? setup.completed : 0;
  const total = setup ? setup.total : 5;
  const pct = Math.round((completed / Math.max(1, total)) * 100);
  setHTML($('#settingsHeadExtra'), `
    <div class="setup-prog" aria-hidden="true"><i id="setupProgBar" style="width:${S.ready ? pct : 0}%"></i></div>
    <span id="setupScore" role="status">${S.ready ? `${completed} / ${total} 已就绪` : '待确认'}</span>
    <button type="button" class="btn sm${checkingHealth ? ' spin' : ''}" id="setupRefresh"${checkingHealth ? ' disabled' : ''}>${icon('refresh')}检测</button>`);

  const body = $('#settingsBody');
  body.className = 'st-body is-env';
  if (!setup) {
    setHTML(body, '<div class="st-placeholder">正在读取环境状态…</div>');
    return;
  }
  if (!S.ready) {
    setHTML(body, '<div class="st-placeholder">等待中枢重新连接，暂时无法确认账号状态。</div>');
    return;
  }
  const labels = { ok: '已就绪', warn: '待完成', error: '异常', pending: '未配置' };
  const html = setup.steps.map((step) => {
    const { title, glyph, agent, summary, actions, details, status = step.status } = setupStep(step);
    const mark = agent ? avatar(agent, agentName(agent)) : `<span class="step-icon">${icon(glyph)}</span>`;
    return `
      <section class="step-card ${esc(status)}" data-step="${esc(step.id)}">
        <div class="step-row">
          ${mark}
          <div class="step-info">
            <div class="step-top">
              <h4>${esc(title)}</h4>
              <span class="step-status">${step.done ? icon('check') : ''}${labels[status] || ''}</span>
            </div>
            <div class="step-desc">${esc(summary)}</div>
          </div>
          ${actions ? `<div class="step-acts">${actions}</div>` : ''}
        </div>
        ${details || ''}
      </section>`;
  }).join('');
  setHTML(body, html);
}

function formatLogRow(e) {
  const det = e.detail ? ` <span class="log-det">| ${esc(e.detail)}</span>` : '';
  return `<div class="log-row ${esc(e.level)}"><time>${hm(e.ts, true)}</time><span class="log-lvl">${esc(e.level.toUpperCase())}</span><span class="log-scope">${esc(e.scope)}</span><span class="log-msg">${esc(e.message)}${det}</span></div>`;
}

function matchesLog(e) {
  if (S.logLevel && e.level !== S.logLevel) return false;
  const q = S.logQuery.trim().toLowerCase();
  return !q || `${e.scope} ${e.message} ${e.detail || ''}`.toLowerCase().includes(q);
}

const emptyLogs = '<div class="log-empty">暂无匹配的日志记录</div>';
function renderLogs() {
  const view = $('#logView');
  if (!view) return;
  const list = S.logs.filter(matchesLog);
  view.innerHTML = list.length ? list.map(formatLogRow).join('') : emptyLogs;
  view.scrollTop = view.scrollHeight;
}

let logFrame = 0;
const logBatch = [];
function isLogsTabOpen() {
  return !$('#settingsModal').hidden && S.settingsTab === 'logs';
}

function onLiveLog(entry) {
  if (!isLogsTabOpen()) {
    if (entry.level === 'error') {
      S.hasUnreadLogError = true;
      $('#openLogsBtn')?.classList.add('needs-setup');
      if (!$('#settingsModal').hidden) renderSettingsNav();
    }
    return;
  }
  logBatch.push(entry);
  if (logBatch.length > LOG_LIMIT) logBatch.shift();
  if (!logFrame) logFrame = requestAnimationFrame(flushLogs);
}

function flushLogs() {
  logFrame = 0;
  const view = $('#logView');
  if (!view) {
    logBatch.length = 0;
    return;
  }
  const stick = view.scrollHeight - view.scrollTop - view.clientHeight < 60;
  const overflow = Math.max(0, S.logs.length + logBatch.length - LOG_LIMIT);
  for (const entry of S.logs.splice(0, overflow)) {
    if (matchesLog(entry)) view.firstElementChild?.remove();
  }
  const html = logBatch.filter(matchesLog).map(formatLogRow).join('');
  S.logs.push(...logBatch);
  logBatch.length = 0;
  if (html) {
    view.querySelector('.log-empty')?.remove();
    view.insertAdjacentHTML('beforeend', html);
    if (stick) view.scrollTop = view.scrollHeight;
  } else if (!view.firstElementChild) {
    view.innerHTML = emptyLogs;
  }
}

function cleanupLogsBuffer() {
  cancelAnimationFrame(logFrame);
  logFrame = 0;
  logBatch.length = 0;
  S.logs = [];
}

function renderLogsPane() {
  setHTML($('#settingsHeadInfo'), `
    <div class="st-head-title"><h4>实时运行日志</h4></div>
    <p id="logFileLabel">${esc(S.logFileText)}</p>`);
  setHTML($('#settingsHeadExtra'), '');
  const body = $('#settingsBody');
  body.className = 'st-body is-logs';
  body._html = '';
  const lvls = [['', '全部'], ['info', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR'], ['debug', 'DEBUG']];
  body.innerHTML = `
    <div class="log-bar">
      <div class="seg" id="logLevelSeg">
        ${lvls.map(([v, label]) => `<button type="button" data-lvl="${v}" class="${S.logLevel === v ? 'on' : ''}">${label}</button>`).join('')}
      </div>
      <input class="field log-search" id="logSearch" placeholder="按模块或关键字过滤…" value="${esc(S.logQuery)}" />
      <button type="button" class="btn sm" id="logCopy">复制</button>
      <a class="btn sm" href="/api/logs/download" download>下载 .log</a>
    </div>
    <div class="log-view" id="logView"></div>`;
  renderLogs();
}

async function loadSettingsLogs() {
  S.hasUnreadLogError = false;
  $('#openLogsBtn')?.classList.remove('needs-setup');
  renderSettingsNav();
  try {
    const res = await fetch('/api/logs?limit=500');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!isLogsTabOpen()) return;
    S.logs = data.logs || [];
    if (data.file) {
      S.logFileText = `日志文件：${data.file}`;
      const label = $('#logFileLabel');
      if (label) label.textContent = S.logFileText;
    }
    renderLogs();
  } catch (err) {
    toast(`读取日志失败：${err.message}`, 'err', 4000);
  }
}

async function loadSettingsConfig() {
  if (S.settingsConfigLoading) return;
  S.settingsConfigLoading = true;
  S.settingsConfigError = null;
  try {
    const [res, scRes] = await Promise.all([
      fetch('/api/config'),
      fetch('/api/shortcuts').catch(() => null),
    ]);
    if (!res.ok) {
      const hint = res.status === 404 ? '后端仍是旧版进程，请退出旧进程后重新双击 Dwell.exe（或 start.vbs）' : `HTTP ${res.status}`;
      throw new Error(hint);
    }
    const cfg = await res.json();
    const scData = scRes && scRes.ok ? await scRes.json().catch(() => null) : null;
    if ($('#settingsModal').hidden) return;
    if (scData?.ok) S.shortcuts = scData;
    S.settingsBase = toSettingsDraft(cfg);
    if (!S.settingsDraft) S.settingsDraft = cloneDraft(S.settingsBase);
    else S.settingsDraft.qq.llbot_auto_recover = S.settingsBase.qq.llbot_auto_recover;
  } catch (err) {
    S.settingsConfigError = err.message;
    if (S.settingsTab === 'general' || activeMemberRole()) {
      toast(`读取配置失败：${err.message}`, 'err', 4500);
    }
  } finally {
    S.settingsConfigLoading = false;
    if (!$('#settingsModal').hidden) {
      renderSettingsNav();
      if (S.settingsTab === 'env') renderEnvPane();
      else if (S.settingsTab === 'general' || activeMemberRole()) renderSettingsPane();
      updateSettingsSaveBar();
    }
  }
}

function renderSettingsPane({ focusField = null } = {}) {
  const tab = S.settingsTab;
  if (tab === 'general') renderGeneralPane();
  else if (tab === 'env') renderEnvPane();
  else if (tab === 'logs') renderLogsPane();
  else if (tab.startsWith('member:')) renderMemberPane(tab.slice(7), { focusField });
  else {
    S.settingsTab = 'general';
    renderGeneralPane();
  }
  updateSettingsSaveBar();
}

function syncSettingsOnState() {
  renderSettingsNav();
  const tab = S.settingsTab;
  if (tab === 'env') {
    renderEnvPane();
  } else if (tab === 'general') {
    const box = $('#generalMembersOverview');
    if (box) setHTML(box, renderGeneralMembersOverviewHtml());
  } else if (tab.startsWith('member:')) {
    const role = tab.slice(7);
    renderMemberHeader(role);
    renderMemberAvatarSection(role);
    if (role !== 'owner') {
      const ops = $('#memberOpsSection');
      if (ops) setHTML(ops, renderMemberOpsHtml(role));
    }
  }
}

function switchSettingsTab(tab, { focusField = null } = {}) {
  if (S.settingsTab === 'logs' && tab !== 'logs') cleanupLogsBuffer();
  S.settingsTab = tab;
  renderSettingsNav();
  $('#settingsNav .st-nav-item.on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  renderSettingsPane({ focusField });
  $('#settingsBody').scrollTop = 0;
  if (tab === 'env') checkHealth(true);
  if (tab === 'logs') void loadSettingsLogs();
  if (!S.settingsBase && !S.settingsConfigLoading) void loadSettingsConfig();
}

function openSettings(tab = 'general', { focusField = null } = {}) {
  closeDrawers();
  const alreadyOpen = !$('#settingsModal').hidden;
  if (alreadyOpen) {
    switchSettingsTab(tab, { focusField });
    return;
  }
  S.settingsTab = tab;
  S.settingsBase = null;
  S.settingsDraft = null;
  S.settingsConfigError = null;
  S.avatarBusy = false;
  if (tab === 'logs') {
    S.hasUnreadLogError = false;
    $('#openLogsBtn')?.classList.remove('needs-setup');
  }
  renderSettingsNav();
  renderSettingsPane({ focusField });
  showDialog($('#settingsModal'));
  $('#settingsNav .st-nav-item.on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  if (tab === 'env') checkHealth(true);
  if (tab === 'logs') void loadSettingsLogs();
  void loadSettingsConfig();
}

function closeSettings({ force = false } = {}) {
  const modal = $('#settingsModal');
  if (modal.hidden) return;
  if (!force && isSettingsDirty() && !confirm('有未保存的配置更改，确定放弃并关闭吗？')) return;
  cleanupLogsBuffer();
  S.settingsBase = null;
  S.settingsDraft = null;
  S.settingsConfigError = null;
  S.settingsConfigLoading = false;
  S.avatarBusy = false;
  hideDialog(modal);
  const body = $('#settingsBody');
  body._html = '';
  body.replaceChildren();
  const nav = $('#settingsNav');
  nav._html = '';
  nav.replaceChildren();
  $('#settingsSaveBar').hidden = true;
}

function syncDraftFromInput(target) {
  const draft = S.settingsDraft;
  const name = target?.name;
  if (!draft || !name) return;
  if (name === 'group_id') draft.qq.group_id = target.value;
  else if (name === 'owner_qq') draft.qq.owner_qq = target.value;
  else if (name === 'owner_name') draft.qq.owner_name = target.value;
  else if (name === 'autostart') draft.autostart = target.checked;
  else {
    for (const [k] of agentsOf()) {
      if (!draft.agents[k]) continue;
      if (name === `agent.${k}.display_name`) { draft.agents[k].display_name = target.value; break; }
      if (name === `agent.${k}.qq`) { draft.agents[k].qq = target.value; break; }
      if (name === `agent.${k}.openai_base_url`) { draft.agents[k].openai_base_url = target.value; break; }
      if (name === `agent.${k}.aliases`) { draft.agents[k].aliases = target.value; break; }
      if (name === `agent.${k}.muse_chat`) { draft.agents[k].muse_chat = target.value; break; }
      if (name === `agent.${k}.proactive_poll_enabled`) { draft.agents[k].proactive_poll_enabled = target.checked; break; }
    }
  }
  updateSettingsSaveBar();
}

function resetSettingsDraft() {
  if (!S.settingsBase) return;
  S.settingsDraft = cloneDraft(S.settingsBase);
  renderSettingsPane();
  updateSettingsSaveBar();
  toast('已还原未保存的更改', 'info', 1800);
}

async function saveSettings() {
  const draft = S.settingsDraft;
  if (!draft || S.settingsSaving) return;

  const parseNumeric = (raw, label, tab, field) => {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return undefined;
    if (!/^\d+$/.test(trimmed)) {
      switchSettingsTab(tab, { focusField: field });
      toast(`${label}请填写纯数字`, 'warn', 3200);
      return null;
    }
    return Number(trimmed);
  };

  const groupId = parseNumeric(draft.qq.group_id, 'QQ 群号', 'general', 'group_id');
  if (groupId === null) return;
  const ownerQq = parseNumeric(draft.qq.owner_qq, '你的 QQ 号', 'member:owner', 'owner_qq');
  if (ownerQq === null) return;
  const ownerNameVal = String(draft.qq.owner_name || '').trim();
  if (!ownerNameVal) {
    switchSettingsTab('member:owner', { focusField: 'owner_name' });
    toast('请填写群内称呼', 'warn', 3000);
    return;
  }

  const agentsPatch = {};
  for (const [k] of agentsOf()) {
    const a = draft.agents?.[k];
    if (!a) continue;
    const displayName = String(a.display_name || '').trim();
    if (!displayName) {
      switchSettingsTab(`member:${k}`, { focusField: `agent.${k}.display_name` });
      toast('请填写显示名称', 'warn', 3000);
      return;
    }
    const agentQq = parseNumeric(a.qq, `${displayName} 的 QQ 小号`, `member:${k}`, `agent.${k}.qq`);
    if (agentQq === null) return;
    const aliases = String(a.aliases || '')
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    agentsPatch[k] = {
      display_name: displayName,
      qq: agentQq,
      openai_base_url: String(a.openai_base_url || '').trim(),
      aliases,
      proactive_poll_enabled: Boolean(a.proactive_poll_enabled),
    };
    if (k === 'muse') {
      agentsPatch[k].muse_chat = String(a.muse_chat || '').trim();
    }
  }

  const patch = {
    ...(draft.autostartSupported ? { autostart: Boolean(draft.autostart) } : {}),
    qq: {
      group_id: groupId,
      owner_qq: ownerQq,
      owner_name: ownerNameVal,
    },
    agents: agentsPatch,
  };

  S.settingsSaving = true;
  updateSettingsSaveBar();
  try {
    await post('/api/config', patch);
    const res = await fetch('/api/config');
    if (res.ok) {
      const fresh = await res.json();
      S.settingsBase = toSettingsDraft(fresh);
      S.settingsDraft = cloneDraft(S.settingsBase);
    } else {
      S.settingsBase = cloneDraft(S.settingsDraft);
    }
    toast('配置已保存并即时生效', 'ok');
    if (!$('#settingsModal').hidden) {
      renderSettingsNav();
      renderSettingsPane();
    }
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err', 4200);
  } finally {
    S.settingsSaving = false;
    updateSettingsSaveBar();
  }
}

/* ─────────────────────────── Avatar editor helpers ─────────────────────────── */
async function prepareAvatarDataUrl(file) {
  if (!file || !/^image\/(png|jpeg|gif|webp)$/i.test(file.type)) {
    throw new Error('仅支持 PNG、JPG、GIF 和 WebP 图片');
  }
  if (file.type === 'image/gif') {
    if (file.size > 5 * 1024 * 1024) throw new Error('GIF 头像不能超过 5MB');
    return (await readImage(file)).dataUrl;
  }
  if (file.size > 20 * 1024 * 1024) {
    throw new Error('图片过大（超过 20MB），请换一张较小的图片');
  }
  if (file.size <= 2 * 1024 * 1024) {
    try {
      const bmp = await createImageBitmap(file);
      const small = bmp.width <= 512 && bmp.height <= 512;
      bmp.close();
      if (small) return (await readImage(file)).dataUrl;
    } catch {
      return (await readImage(file)).dataUrl;
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('图片解码失败'));
      i.src = url;
    });
    const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
    const outSize = Math.min(512, Math.max(1, side));
    const sx = Math.floor(((img.naturalWidth || img.width) - side) / 2);
    const sy = Math.floor(((img.naturalHeight || img.height) - side) / 2);
    const canvas = document.createElement('canvas');
    canvas.width = outSize;
    canvas.height = outSize;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, sx, sy, side, side, 0, 0, outSize, outSize);
    let dataUrl = canvas.toDataURL('image/webp', 0.9);
    if (!dataUrl.startsWith('data:image/webp')) {
      dataUrl = canvas.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.9);
    }
    return dataUrl;
  } catch {
    if (file.size > 5 * 1024 * 1024) throw new Error('头像图片超过 5MB 限制');
    return (await readImage(file)).dataUrl;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function uploadAvatarFile(file) {
  const role = activeMemberRole();
  if (!role || S.avatarBusy) return;
  S.avatarBusy = true;
  renderMemberAvatarSection(role);
  try {
    const dataUrl = await prepareAvatarDataUrl(file);
    const res = await post(`/api/avatar/${encodeURIComponent(role)}`, { dataUrl, filename: file.name || 'avatar.png' });
    if (res.avatars && S.state) {
      S.state.avatars = res.avatars;
      if (res.avatar?.url) S.failedAvatars.delete(res.avatar.url);
      scheduleState(S.state);
    }
    toast(`已更新 ${memberDisplayName(role)} 的自定义头像`, 'ok');
  } catch (err) {
    toast(`上传头像失败：${err.message}`, 'err', 4000);
  } finally {
    S.avatarBusy = false;
    if (!$('#settingsModal').hidden && activeMemberRole() === role) renderMemberAvatarSection(role);
  }
}

async function updateAvatarMode(mode, { refresh = false, clearCustom = false } = {}) {
  const role = activeMemberRole();
  if (!role || S.avatarBusy) return;
  S.avatarBusy = true;
  renderMemberAvatarSection(role);
  try {
    const res = await post(`/api/avatar/${encodeURIComponent(role)}`, { mode, refresh, clearCustom });
    if (res.avatars && S.state) {
      S.state.avatars = res.avatars;
      if (res.avatar?.url) S.failedAvatars.delete(res.avatar.url);
      scheduleState(S.state);
    }
    if (clearCustom) {
      toast(`已删除 ${memberDisplayName(role)} 的自定义头像`, 'ok');
    } else if (mode === 'qq') {
      if (res.qqAvailable === false) {
        toast('未能拉取 QQ 头像，当前已回退默认头像（可改为自定义上传）', 'warn', 4200);
      } else {
        toast(refresh ? '已刷新 QQ 头像' : `已切换为 QQ 头像`, 'ok');
      }
    } else if (mode === 'default') {
      toast(`已恢复 ${memberDisplayName(role)} 的内置默认头像`, 'ok');
    } else {
      toast(`已启用 ${memberDisplayName(role)} 的自定义头像`, 'ok');
    }
  } catch (err) {
    toast(`更新头像失败：${err.message}`, 'err', 4000);
  } finally {
    S.avatarBusy = false;
    if (!$('#settingsModal').hidden && activeMemberRole() === role) renderMemberAvatarSection(role);
  }
}

let returnFocus = null;
function showDialog(dialog) {
  historySearch?.close({ preserve: true, restoreFocus: false });
  closeDrawers();
  returnFocus = document.activeElement;
  $('.app').inert = true;
  dialog.hidden = false;
  dialog.focus();
}
function hideDialog(dialog) {
  if (dialog.hidden) return;
  dialog.hidden = true;
  $('.app').inert = false;
  returnFocus?.focus({ preventScroll: true });
  returnFocus = null;
}

// Wide windows keep sidebars beside the conversation. A compact window uses
// temporary drawers, without overwriting the user's desktop layout.
const sidebars = [
  { rail: $('#railLeft'), toggle: $('#openLeft'), narrow: matchMedia('(max-width: 839px)'), key: 'dwell-members' },
  { rail: $('#railRight'), toggle: $('#openRight'), narrow: matchMedia('(max-width: 1139px)'), key: 'dwell-controls' },
];

function syncSidebar({ rail, toggle, narrow }) {
  const shown = rail.classList.contains(narrow.matches ? 'open' : 'docked') &&
    !(rail.id === 'railRight' && historySearch?.isOpen());
  toggle.setAttribute('aria-expanded', String(shown));
  toggle.title = (shown ? '收起' : '打开') + toggle.getAttribute('aria-label');
}

function toggleSidebar(side) {
  const { rail, toggle, narrow, key } = side;
  const replacingSearch = rail.id === 'railRight' && historySearch?.isOpen();
  if (narrow.matches || replacingSearch) historySearch?.close({ preserve: true, restoreFocus: false });
  if (narrow.matches) {
    closeDrawers();
    rail.classList.add('open');
    $('#scrim').classList.add('show');
    for (const child of el.app.children) child.inert = child !== rail;
    $('[data-close]', rail).focus({ preventScroll: true });
  } else {
    const shown = replacingSearch ? (rail.classList.add('docked'), true) : rail.classList.toggle('docked');
    preference(key, String(shown));
    if (!shown) toggle.focus({ preventScroll: true });
  }
  syncSidebar(side);
}

function closeDrawers() {
  const side = sidebars.find(({ rail }) => rail.classList.contains('open'));
  if (!side) return;
  side.rail.classList.remove('open');
  $('#scrim').classList.remove('show');
  for (const child of el.app.children) child.inert = false;
  syncSidebar(side);
  side.toggle.focus({ preventScroll: true });
}

function syncSearchLayout(open) {
  if (open) closeDrawers();
  const modal = open && sidebars[1].narrow.matches;
  const backdrop = $('#historySearchBackdrop');
  for (const child of el.app.children) child.inert = modal && child !== el.search && child !== backdrop;
  el.search.setAttribute('role', modal ? 'dialog' : 'search');
  if (modal) el.search.setAttribute('aria-modal', 'true');
  else el.search.removeAttribute('aria-modal');
  syncSidebar(sidebars[1]);
}

function bindSidebars() {
  for (const side of sidebars) {
    const { rail, toggle, narrow, key } = side;
    const saved = preference(key);
    if (saved != null) rail.classList.toggle('docked', saved === 'true');
    syncSidebar(side);
    toggle.onclick = () => toggleSidebar(side);
    const close = $('[data-close]', rail);
    close.innerHTML = icon('x');
    close.onclick = () => narrow.matches ? closeDrawers() : toggleSidebar(side);
    narrow.addEventListener('change', () => {
      closeDrawers();
      syncSidebar(side);
      if (historySearch?.isOpen()) syncSearchLayout(true);
    });
  }
  $('#scrim').onclick = closeDrawers;
  const links = $('#links');
  const toggle = $('#toggleLinks');
  toggle.onclick = () => {
    links.hidden = !links.hidden;
    toggle.setAttribute('aria-expanded', String(!links.hidden));
  };
}

async function copyText(text, label = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(label, 'ok', 1600);
}

/* ─────────────────────────── Wire up ─────────────────────────── */
function bind() {
  fillIcons();
  el.send.innerHTML = `<span>发送</span>${icon('up')}`;
  el.sendLabel = el.send.querySelector('span');
  $('#imgBtn').innerHTML = icon('image');
  $('#openLeft').innerHTML = icon('panel');
  if (/Mac|iPhone|iPad/.test(navigator.platform)) $('#searchBtn kbd').textContent = '⌘ K';
  $('#openLogsBtn').innerHTML = icon('terminal');
  $('#settingsClose').innerHTML = icon('x');
  $('#settingsCloseNarrow').innerHTML = icon('x');
  $('#hopMinus').innerHTML = icon('minus');
  $('#hopPlus').innerHTML = icon('plus');
  bindSidebars();
  setTheme(document.documentElement.dataset.theme || 'light', false);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
    if (!preference('hub-theme')) setTheme(e.matches ? 'dark' : 'light', false);
  });
  updateJump();

  historySearch = createHistorySearch({
    panel: el.search, trigger: $('#searchBtn'), getScope: searchScope,
    onLocate: locateHistory, renderAvatar: (role, name) => h(avatar(role, name)),
    formatTime: fullTime, onOpenChange: syncSearchLayout,
  });
  $('#searchBtn').onclick = () => historySearch.toggle();

  // Composer
  $('#commandsBtn').onclick = () => {
    el.input.focus();
    if (!el.input.value) insertText('/');
    else {
      S.pal = { mode: 'cmd', items: commands(), manual: true };
      S.palIdx = 0;
      renderPalette();
    }
  };
  let inputComposing = false;
  el.input.addEventListener('compositionstart', () => { inputComposing = true; hidePalette(); });
  el.input.addEventListener('compositionend', () => {
    inputComposing = false;
    autosize();
    saveDraftText(true);
    syncSend();
    updatePalette();
  });
  el.input.addEventListener('input', () => {
    if (performance.now() - S.justSentAt < 140 && /^\r?\n+$/.test(el.input.value)) {
      el.input.value = '';
    }
    autosize();
    saveDraftText();
    syncSend();
    if (!inputComposing) updatePalette();
  });
  const updateCaretPalette = () => { if (!inputComposing && document.activeElement === el.input) updatePalette(); };
  el.input.addEventListener('click', updateCaretPalette);
  el.input.addEventListener('selectionchange', () => { if (!S.pal?.manual) updateCaretPalette(); });
  el.input.addEventListener('keyup', e => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) updateCaretPalette();
  });
  el.input.addEventListener('blur', () => {
    if (draftDirty) flushDraftText();
    setTimeout(hidePalette, 120);
  });
  el.input.addEventListener('keydown', (e) => {
    if (inputComposing || e.isComposing || e.keyCode === 229) return; // 中文输入法候选中
    const isEnter = e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter';
    if (S.pal) {
      const n = S.pal.items.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        S.palIdx = (S.palIdx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
        renderPalette();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hidePalette();
        return;
      }
      if (e.key === 'Tab' || (isEnter && !e.shiftKey)) {
        e.preventDefault();
        pickPalette(S.palIdx);
        return;
      }
    }
    if (isEnter && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  el.send.onclick = () => send();
  $('#draftCheck').onclick = () => checkPending();
  $('#draftEdit').onclick = () => {
    if (!S.draft?.meta.pending || S.draftBusy || !confirm('中枢可能已经收到这条消息。继续编辑只解除待确认锁，不会重发；再次点击发送将是一条新消息，请先核对聊天记录。继续编辑？')) return;
    try { S.draft.releasePending(); S.pendingState = null; S.draftError = false; renderAttachments(); syncSend(); }
    catch { S.draftError = true; syncSend(); }
  };
  $('#imgBtn').onclick = () => $('#imgPicker').click();
  $('#imgPicker').onchange = (e) => {
    addImageFiles(e.target.files);
    e.target.value = '';
  };
  el.input.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []).filter((it) => it.type.startsWith('image/'));
    if (items.length) {
      e.preventDefault();
      addImageFiles(items.map((it) => it.getAsFile()).filter(Boolean));
    }
  });
  const box = $('#composerBox');
  box.addEventListener('dragover', (e) => { e.preventDefault(); box.classList.add('drag'); });
  box.addEventListener('dragleave', () => box.classList.remove('drag'));
  box.addEventListener('drop', (e) => {
    e.preventDefault();
    box.classList.remove('drag');
    addImageFiles(e.dataTransfer?.files);
  });
  $('#lightbox').onclick = () => { hideDialog($('#lightbox')); };
  el.palette.addEventListener('mousedown', (e) => {
    const item = e.target.closest('.pal-item');
    if (!item) return;
    e.preventDefault();
    pickPalette(Number(item.dataset.i));
  });

  // Avatar image load / fallback handling
  document.addEventListener(
    'load',
    (e) => {
      if (e.target instanceof HTMLImageElement && e.target.classList.contains('av-img')) {
        e.target.classList.add('loaded');
        e.target.closest('.av')?.classList.add('img-loaded');
      }
    },
    true,
  );
  document.addEventListener(
    'error',
    (e) => {
      if (e.target instanceof HTMLImageElement && e.target.classList.contains('av-img')) {
        const src = e.target.getAttribute('src');
        if (src) S.failedAvatars.add(src);
        e.target.closest('.av')?.classList.remove('has-img');
        e.target.remove();
        if (!$('#settingsModal').hidden && activeMemberRole()) renderMemberAvatarSection(activeMemberRole());
      }
    },
    true,
  );

  // Delegated clicks
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-insert],[data-send],[data-copy],[data-copy-text],[data-call],[data-setup-ui],[data-setup-action],[data-ping],[data-retry-message],[data-rm-img],[data-zoom],[data-approval-respond],[data-approval-refresh],[data-open-member],[data-settings-tab],[data-avatar-mode],[data-avatar-refresh],[data-avatar-clear],[data-reload-extension],[data-shortcut-action],#avatarDropZone,#setupRefresh,#logCopy,#settingsRetryCfg,#logLevelSeg button,#firstSeg button');
    if (!t) return;
    if (t.dataset.shortcutAction) {
      const action = t.dataset.shortcutAction;
      if (S.shortcutBusy) return;
      S.shortcutBusy = true;
      renderGeneralPane();
      post('/api/shortcuts', { action }, { 'X-Dwell-Action': 'shortcuts' })
        .then((r) => {
          if (r?.ok) S.shortcuts = r;
          toast(action === 'install' ? '已创建桌面与开始菜单快捷方式' : '已移除快捷方式', 'ok', 2800);
        })
        .catch((err) => toast(`快捷方式操作失败：${err.message}`, 'err', 4000))
        .finally(() => {
          S.shortcutBusy = false;
          if (!$('#settingsModal').hidden && S.settingsTab === 'general') renderGeneralPane();
        });
      return;
    }
    if (t.dataset.openMember) {
      openSettings(`member:${t.dataset.openMember}`);
      return;
    }
    if (t.dataset.settingsTab) {
      openSettings(t.dataset.settingsTab);
      return;
    }
    if (t.id === 'setupRefresh') {
      checkHealth(false);
      return;
    }
    if (t.id === 'settingsRetryCfg') {
      void loadSettingsConfig();
      return;
    }
    if (t.id === 'logCopy') {
      const txt = S.logs.filter(matchesLog)
        .map((e) => `[${fullTime(e.ts)}] [${e.level.toUpperCase()}] [${e.scope}] ${e.message}${e.detail ? ' | ' + e.detail : ''}`)
        .join('\n');
      copyText(txt || '(空)', '已复制当前日志');
      return;
    }
    if (t.closest('#logLevelSeg')) {
      S.logLevel = t.dataset.lvl;
      $('#logLevelSeg')?.querySelectorAll('button').forEach((n) => n.classList.toggle('on', n === t));
      renderLogs();
      return;
    }
    if (t.id === 'avatarDropZone') {
      $('#avatarFilePicker')?.click();
      return;
    }
    if (t.dataset.avatarRefresh) {
      updateAvatarMode('qq', { refresh: true });
      return;
    }
    if (t.dataset.avatarClear) {
      updateAvatarMode('qq', { clearCustom: true });
      return;
    }
    if (t.dataset.avatarMode) {
      updateAvatarMode(t.dataset.avatarMode);
      return;
    }
    if (t.dataset.approvalRefresh) {
      t.disabled = true;
      post('/api/approvals/refresh', {})
        .then((r) => toast(r.approvals?.length ? `检测到 ${r.approvals.length} 条待授权请求` : '当前没有待处理授权', 'info', 2000))
        .catch((err) => toast(`刷新授权失败：${err.message}`, 'err'))
        .finally(() => { t.disabled = false; });
      return;
    }
    if (t.dataset.approvalRespond != null) {
      const shortId = Number(t.dataset.approvalRespond);
      const optionIndex = Number(t.dataset.approvalIdx);
      t.disabled = true;
      post('/api/approvals/respond', { shortId, optionIndex })
        .then((r) => toast(`已执行授权：${r.clickedLabel || '完成'}`, 'ok', 2800))
        .catch((err) => {
          t.disabled = false;
          toast(`授权操作失败：${err.message}`, 'err', 4200);
        });
      return;
    }
    if (t.dataset.rmImg != null) {
      const draft = S.draft, i = Number(t.dataset.rmImg);
      if (!draft || !S.draftReady || draft.meta.pending || S.draftBusy || S.readingImgs || !Number.isInteger(i) || i < 0 || i >= draft.files.length) return;
      S.draftBusy = true; syncSend();
      draft.setFiles(draft.files.filter((_, index) => index !== i)).then(() => {
        if (S.draft === draft) { S.pendingImgs.splice(i, 1); S.draftError = false; }
      }).catch(err => toast(`移除图片失败：${err.message}`, 'err')).finally(() => { if (S.draft === draft) { S.draftBusy = false; renderAttachments(); } });
      return;
    }
    if (t.dataset.zoom) {
      $('#lightboxImg').src = t.dataset.zoom;
      showDialog($('#lightbox'));
      return;
    }
    if (t.dataset.retryMessage) {
      const k = t.dataset.retryTarget;
      t.disabled = true;
      post('/api/messages/retry', { id: t.dataset.retryMessage, agent: k, attempt: Number(t.dataset.retryAttempt) }, { 'X-Dwell-Action': 'retry-message' })
        .then(() => toast(`正在将这条消息重新提交给 ${agentName(k)}…`, 'info'))
        .catch((err) => { t.disabled = false; toast(`重试失败：${err.message}`, 'err'); });
      return;
    }
    if (t.dataset.ping) {
      const k = t.dataset.ping;
      const old = t.innerHTML;
      t.disabled = true;
      t.textContent = '实测中…';
      post('/api/ping', { agent: k })
        .then((r) => {
          if (r.ok) toast(`${agentName(k)} 连通正常 (${(r.latencyMs / 1000).toFixed(1)}s)：${r.reply}`, 'ok', 4200);
          else toast(`${agentName(k)} 实测失败：${r.error}`, 'err', 5000);
        })
        .catch((err) => toast(`实测失败：${err.message}`, 'err', 4500))
        .finally(() => { t.innerHTML = old; t.disabled = false; });
      return;
    }
    if (t.dataset.setupUi) {
      const a = t.dataset.setupUi;
      if (a === 'open_cfg') openSettings('general');
      else if (a === 'open_port_fix' || a === 'open_cfg_adv') {
        const conflictKey = Object.entries(S.state?.bridge_procs || {}).find(([, p]) => p?.state === 'port_conflict')?.[0] || agentsOf()[0]?.[0];
        if (conflictKey) openSettings(`member:${conflictKey}`, { focusField: `agent.${conflictKey}.openai_base_url` });
        else openSettings('general');
      } else if (a === 'refresh_health') checkHealth(false);
      else if (a === 'start_bridges') {
        post('/api/bridges', {})
          .then(() => toast('正在拉起离线桥接，请稍候…', 'info'))
          .catch((err) => toast(`拉起失败：${err.message}`, 'err'));
      }
      return;
    }
    if (t.dataset.reloadExtension) {
      reloadBrowserExtension(t.dataset.reloadExtension);
      return;
    }
    if (t.dataset.setupAction) {
      const action = t.dataset.setupAction;
      if ((action === 'gemini_main_setup' || action === 'muse_main_setup') && t.dataset.extPath) {
        copyText(t.dataset.extPath, '已复制扩展路径。在扩展页选择「加载解压缩的扩展」，粘贴路径并按回车。');
      }
      post('/api/setup/action', { action })
        .then(() => {
          if (action === 'gemini_main_setup' || action === 'muse_main_setup') return;
          toast(
            action === 'muse_launch' || action === 'muse_login'
              ? '已启动预装扩展的 Meta Muse 浏览器，几秒后自动变绿（首次请登录 Meta）'
              : action === 'gemini_launch'
                ? '已启动预装扩展的 Gemini 浏览器，几秒后自动变绿（首次请登录 Google）'
                : action === 'llbot_docker_up'
                  ? '正在用 Docker 拉起双 LuckyLilliaBot 容器（首次需拉取镜像），就绪后复制密码并扫码登录即可'
                  : action === 'llbot_docker_down'
                    ? '已停止 Docker 双 LuckyLilliaBot 容器'
                    : '操作已触发',
            'ok',
            4200,
          );
        })
        .catch((err) => toast(err.message, 'warn', 5500));
      return;
    }
    if (t.dataset.insert != null) {
      closeDrawers();
      insertText(t.dataset.insert);
    } else if (t.dataset.send != null) {
      send(t.dataset.send);
    } else if (t.dataset.copy != null) {
      copyText(t.closest('.bubble')?._raw || '');
    } else if (t.dataset.copyText != null) {
      copyText(t.dataset.copyText, t.dataset.copyLabel || '已复制到剪贴板');
    } else if (t.dataset.call != null) {
      const k = t.dataset.call;
      const hint = $('#hint').value.trim();
      t.disabled = true;
      post('/api/action', { action: 'trigger', agent: k, hint })
        .then(() => {
          toast(`已点名 ${agentName(k)}，等 TA 开口…`, 'info');
          $('#hint').value = '';
        })
        .catch((err) => toast(`点名失败：${err.message}`, 'err'))
        .finally(() => setTimeout(() => (t.disabled = false), 600));
    } else if (t.closest('#firstSeg')) {
      const v = t.dataset.v;
      patchRouting({ default_first_responder: v }, `未点名时：${v === 'alternate' ? '轮流先回' : `${agentName(v)} 优先`}`);
    }
  });

  // Controls
  $('#powerBtn').onclick = () => {
    const paused = !S.state?.routing?.paused;
    patchRouting({ paused }, paused ? '已暂停全部自动回复' : '已恢复自动回复');
  };
  $('#hopMinus').onclick = () => patchRouting({ max_bot_hops: (S.state?.routing?.max_bot_hops ?? 3) - 1 });
  $('#hopPlus').onclick = () => patchRouting({ max_bot_hops: (S.state?.routing?.max_bot_hops ?? 3) + 1 });
  $('#proactive').onchange = (e) =>
    patchRouting({ proactive_bot_to_bot: e.target.checked }, e.target.checked ? '已允许 AI 主动接话' : '已关闭 AI 主动接话');
  $('#proactivePush').onchange = async (e) => {
    const enabled = e.target.checked;
    const allAgents = agentsOf();
    if (!allAgents.length) return;
    e.target.disabled = true;
    try {
      const res = await post('/api/config', {
        agents: Object.fromEntries(allAgents.map(([k]) => [k, { proactive_poll_enabled: enabled }])),
      });
      if (res?.state) scheduleState(res.state);
      toast(enabled ? '已开启推送 AI 主动消息' : '已关闭推送 AI 主动消息', 'ok');
    } catch (err) {
      e.target.checked = !enabled;
      toast(`更新失败：${err.message}`, 'err');
    } finally {
      e.target.disabled = S.sse !== 'open';
    }
  };
  $('#debounce').oninput = paintSlider;
  $('#debounce').onchange = (e) => patchRouting({ debounce_ms: Number(e.target.value) }, `消息防抖：${$('#debounceVal').textContent}`);
  $('#exportBtn').onclick = async () => {
    const button = $('#exportBtn'), scope = composerScope(S.state?.qq);
    if (!scope || !S.ready || S.sse !== 'open') return toast('当前群聊未连接，请稍后导出', 'warn');
    button.disabled = true;
    try {
      const query = new URLSearchParams({ownerQq: String(scope.ownerQq), groupId: String(scope.groupId)});
      const response = await fetch(`/api/history/export?${query}`, { headers: {'X-Dwell-Action':'history-export'}, cache: 'no-store' });
      if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error || `HTTP ${response.status}`); }
      const blob = await response.blob();
      const count = response.headers.get('X-Dwell-Export-Count');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `dwell-chat-${scope.groupId}-${new Date().toISOString().slice(0, 10)}.md`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      toast(`已导出${count == null ? '完整聊天记录' : ` ${count} 条完整聊天记录`}（图片为本地链接）`, 'ok', 5000);
    } catch(err) { toast(`导出失败：${err.message}`, 'err'); }
    finally { button.disabled = false; }
  };
  let dangerousActionPending = false;
  const confirmedControl = async (action) => {
    if (dangerousActionPending || !S.ready || S.sse !== 'open') return toast('当前中枢未就绪，请稍后再试', 'warn');
    const buttons = ['clearChatBtn','resetBtn','shutdownBtn'].map(id => $('#' + id));
    dangerousActionPending = true;
    buttons.forEach(b => { b.disabled = true; });
    try {
      const result = await runConfirmedControl(action, {...S.state, transcript: S.transcript}, {confirm: text => window.confirm(text), post});
      if (result.cancelled) return;
      if (action === 'clear') toast('已清空聊天记录', 'ok'); // Let the authoritative versioned SSE snapshot clear the view.
      else if (action === 'reset') toast('已重置互聊轮数与未读队列', 'ok');
      else toast(result.forced ? '已强制关闭中枢与本地桥接，可关闭此标签页' : '已确认关闭中枢与本地桥接，可关闭此标签页', 'warn', 6000);
    } catch(err) { toast(`操作未执行：${err.message}`, 'warn', 6000); }
    finally { dangerousActionPending = false; buttons.forEach(b => { b.disabled = false; }); }
  };
  $('#clearChatBtn').onclick = () => confirmedControl('clear');
  $('#resetBtn').onclick = () => confirmedControl('reset');
  $('#shutdownBtn').onclick = () => confirmedControl('shutdown');
  $('#healthBtn').onclick = () => checkHealth(false);
  $('#startBridgesBtn').onclick = () =>
    post('/api/bridges', {})
      .then(() => toast('正在拉起离线桥接，请稍候…', 'info'))
      .catch((err) => toast(`拉起失败：${err.message}`, 'err'));
  $('#settingsBtn').onclick = () => openSettings('general');
  $('#setupBanner').onclick = () => openSettings('env');
  $('#openLogsBtn').onclick = () => openSettings('logs');
  $('#settingsClose').onclick = () => closeSettings();
  $('#settingsCloseNarrow').onclick = () => closeSettings();
  $('#settingsModal').onclick = (e) => { if (e.target === $('#settingsModal')) closeSettings(); };
  $('#settingsReset').onclick = resetSettingsDraft;
  $('#settingsSave').onclick = () => { void saveSettings(); };

  let logSearchTimer = 0, logSearchComposing = false;
  const applyLogSearch = (val) => {
    if (logSearchTimer) { clearTimeout(logSearchTimer); logSearchTimer = 0; }
    S.logQuery = val;
    renderLogs();
  };
  const settingsBody = $('#settingsBody');
  settingsBody.addEventListener('compositionstart', (e) => {
    if (e.target.id === 'logSearch') logSearchComposing = true;
  });
  settingsBody.addEventListener('compositionend', (e) => {
    if (e.target.id === 'logSearch') {
      logSearchComposing = false;
      applyLogSearch(e.target.value);
    }
  });
  settingsBody.addEventListener('input', (e) => {
    if (e.target.id === 'logSearch') {
      if (logSearchComposing) return;
      if (logSearchTimer) clearTimeout(logSearchTimer);
      logSearchTimer = setTimeout(() => applyLogSearch(e.target.value), 100);
      return;
    }
    if (e.target.name) syncDraftFromInput(e.target);
  });
  settingsBody.addEventListener('change', async (e) => {
    if (e.target.id === 'avatarFilePicker' && e.target.files?.[0]) {
      uploadAvatarFile(e.target.files[0]);
      e.target.value = '';
      return;
    }
    if (e.target.id === 'llbotAutoRecoverToggle') {
      const enabled = e.target.checked;
      e.target.disabled = true;
      try {
        await post('/api/config', { qq: { llbot_auto_recover: enabled } });
        if (S.settingsBase?.qq) S.settingsBase.qq.llbot_auto_recover = enabled;
        if (S.settingsDraft?.qq) S.settingsDraft.qq.llbot_auto_recover = enabled;
        toast(enabled ? '已开启 Docker 断网自动快速登录' : '已关闭 Docker 断网自动快速登录', 'ok');
      } catch (err) {
        e.target.checked = !enabled;
        toast(`更新失败：${err.message}`, 'err');
      } finally {
        e.target.disabled = false;
      }
      return;
    }
    if (e.target.name) syncDraftFromInput(e.target);
  });
  settingsBody.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.target instanceof HTMLInputElement && e.target.id !== 'logSearch' && e.target.type !== 'checkbox') {
      e.preventDefault();
      if (isSettingsDirty()) void saveSettings();
    }
  });
  settingsBody.addEventListener('dragover', (e) => {
    const zone = e.target.closest('#avatarDropZone');
    if (!zone) return;
    e.preventDefault();
    zone.classList.add('drag');
  });
  settingsBody.addEventListener('dragleave', (e) => {
    e.target.closest('#avatarDropZone')?.classList.remove('drag');
  });
  settingsBody.addEventListener('drop', (e) => {
    const zone = e.target.closest('#avatarDropZone');
    if (!zone) return;
    e.preventDefault();
    zone.classList.remove('drag');
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadAvatarFile(file);
  });
  document.addEventListener('paste', (e) => {
    if ($('#settingsModal').hidden || !activeMemberRole() || S.avatarBusy) return;
    const item = Array.from(e.clipboardData?.items || []).find((it) => it.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (file) {
      e.preventDefault();
      uploadAvatarFile(file);
    }
  });
  $('#themeBtn').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');

  // Follow the bottom through resizing, keyboard changes and late image loads.
  // A reader looking through older messages keeps their place.
  let pinned = true, previousScrollTop = el.feed.scrollTop;
  const keepPinned = () => {
    if (pinned && !autoScrolling && !S.historyDetached && !S.historyLoading) scrollBottom(false);
  };
  new ResizeObserver(keepPinned).observe(el.feed);
  // Opening a sidebar or leaving the welcome scene can rewrap an existing draft.
  let composerWidth;
  new ResizeObserver(([entry]) => {
    if (composerWidth === entry.contentRect.width) return;
    composerWidth = entry.contentRect.width;
    autosize(true);
  }).observe($('#composerBox'));
  el.list.addEventListener('load', keepPinned, true);
  // Stop programmatic smooth-scroll immediately if the user takes over scrolling.
  for (const evtName of ['wheel', 'touchstart', 'pointerdown']) {
    el.feed.addEventListener(evtName, () => { if (autoScrolling) stopSmoothScroll(); }, { passive: true });
  }

  el.feed.addEventListener(
    'scroll',
    () => {
      const down = el.feed.scrollTop > previousScrollTop;
      previousScrollTop = el.feed.scrollTop;
      if (autoScrolling) {
        pinned = true;
        S.unseen = 0;
        if (!el.jump.hidden) updateJump(false);
        return;
      }
      const away = S.historyDetached || !nearBottom();
      pinned = !away;
      if (pinned) S.unseen = 0;
      if (away === el.jump.hidden) updateJump(away);
      if (el.feed.scrollTop < 100 && !pinned) void loadOlderHistory();
      else if (down && S.historyDetached && nearBottom()) void loadNewerHistory();
    },
    { passive: true },
  );
  el.jump.onclick = () => {
    historySearch?.close({ preserve: true, restoreFocus: false });
    pinned = true;
    S.historyFocusSeq = null;
    el.list.querySelector('.bubble.found')?.classList.remove('found');
    if (S.historyDetached) { void loadLatestHistory(); return; }
    if (S.historyLoading) { ++S.historyGeneration; S.historyAbort?.abort(); S.historyAbort = null; S.historyLoading = false; S.historyFetchingLatest = false; S.historyLiveBuffer = []; S.historyBufferOverflow = false; updateHistoryButton(); }
    S.unseen = 0;
    updateJump();
    scrollBottom(true, true);
  };
  $('#historyMore').onclick = () => loadOlderHistory();
  el.historyNewer.onclick = () => loadNewerHistory();

  // Global keys
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key === 'Escape') {
      if (!$('#lightbox').hidden) hideDialog($('#lightbox'));
      else if (!$('#settingsModal').hidden) closeSettings();
      else if ($('.rail.open')) closeDrawers();
      else if (historySearch?.isOpen()) historySearch.close();
      return;
    }
    if (el.app.inert || $('.rail.open')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      historySearch.open();
    }
    if (!typing && e.key === '/' && !e.ctrlKey && !e.metaKey && !(historySearch?.isOpen() && sidebars[1].narrow.matches)) {
      e.preventDefault();
      el.input.focus();
      if (!el.input.value) {
        insertText('/');
      }
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (draftDirty) flushDraftText();
    } else {
      S.hiddenUnread = 0;
      document.title = BASE_TITLE;
      renderTyping();
    }
  });
}

bind();
syncSend();
window.addEventListener('pagehide', () => { if (draftDirty) flushDraftText(); });
window.addEventListener('beforeunload', event => {
  if (draftDirty) flushDraftText();
  if (S.readingImgs || S.draftError) { event.preventDefault(); event.returnValue = ''; }
});
connect();
