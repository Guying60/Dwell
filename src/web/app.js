/* Dwell · QQ 群聊中枢 — Web UI（零依赖，原生 ES Module） */
import { md } from './markdown.js';
import { ComposerDraft, claimDraftTab, composerScope, openDraftImages, DRAFT_TTL } from './composer-draft.js';
import { HISTORY_WINDOW_LIMIT, HISTORY_PAGE_SIZE, mergeHistory, prependHistory, mergeReconnect } from './history-window.js';
import { animateLiveBatch, contentRevealClass, replyingAgents } from './message-motion.js';
import { runConfirmedControl } from './control-actions.js';
import { HistoryMediaUpdates } from './history-media.js';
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
  send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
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
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  panel: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>',
  down: '<path d="M12 5v14M19 12l-7 7-7-7"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  minus: '<path d="M5 12h14"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  eye: '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><path d="m2 2 20 20"/><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/>',
  message: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
  radio: '<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/>',
  megaphone: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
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
  `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;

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
  owner: ['#8cbcff', '#386bd0'],
  muse: ['#ff9e9c', '#c7455e'],
  gemini: ['#b0a9ff', '#6553cf'],
  other: ['#94a3b8', '#64748b'],
};
const EXTRA_TONES = [['#34d399', '#059669'], ['#fbbf24', '#d97706'], ['#22d3ee', '#0891b2'], ['#f472b6', '#be185d']];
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
    ? `<svg class="av-fb" viewBox="0 0 80 80" aria-hidden="true"><use href="#${role}-face"/></svg>`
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
const S = {
  state: null,
  ready: false,
  sse: 'connecting',
  showLogs: preference('hub-logs') !== '0',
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
  historyLoading: false,
  historyGeneration: 0,
  historyDetached: false,
  historyEnabled: false,
  historyFetchingLatest: false,
  historyLiveBuffer: [],
  historyHighWater: 0,
  transcript: [],
  incoming: [],
  matches: [],
  matchIndex: -1,
  failedAvatars: new Set(),
  avatarRole: null,
  avatarBusy: false,
};
const BASE_TITLE = document.title;

const el = {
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
  palette: $('#palette'),
  jump: $('#jumpBtn'),
  toasts: $('#toasts'),
  search: $('#searchBar'),
  query: $('#searchInput'),
  searchPrev: $('#searchPrev'),
  searchNext: $('#searchNext'),
  searchCount: $('#searchCount'),
  logModal: $('#logModal'),
  logView: $('#logView'),
  logSearch: $('#logSearch'),
};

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
  if (!res.ok || body.ok === false) throw new Error(body.error || `HTTP ${res.status}`);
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
      if (changedScope || changedVersion) historyMedia.clear();
      else if (Array.isArray(evt.payload.transcript)) historyMedia.apply(evt.payload.transcript, composerScope(evt.payload.qq), evt.payload.historyVersion);
      S.historyEnabled = typeof evt.payload.historyHasMore === 'boolean';
      if (!S.ready) {
        S.ready = true;
        S.state = evt.payload;
        if (!changedScope && !changedVersion && S.transcript.length && evt.payload.transcript?.length && S.historyEnabled) {
          const viewingOlder = S.historyDetached || !nearBottom();
          const merged = mergeReconnect(S.transcript, evt.payload.transcript, { reading: viewingOlder, detached: S.historyDetached });
          S.historyHighWater = Math.max(S.historyHighWater, evt.payload.transcript.at(-1)?.historySeq || 0);
          S.historyDetached = merged.detached;
          if (!viewingOlder) S.historyHasMore = evt.payload.historyHasMore || merged.entries.length > evt.payload.transcript.length;
          if (viewingOlder) redrawAtAnchor(merged.entries);
          else renderTranscript(merged.entries);
        } else resetHistory(evt.payload.transcript || [], evt.payload.historyHasMore);
        if (!S.healthChecked) {
          S.healthChecked = true;
          checkHealth(true);
        }
      } else if (changedScope || changedVersion || evt.payload.transcript?.length === 0 && (S.transcript.length || S.incoming.length)) {
        resetHistory(evt.payload.transcript || [], evt.payload.historyHasMore);
        if ((changedScope || changedVersion) && !Array.isArray(evt.payload.transcript) && S.historyEnabled) void loadLatestHistory(evt.payload.qq);
      }
      S.historyScope = historyScope;
      S.historyVersion = evt.payload.historyVersion ?? null;
      scheduleState(evt.payload);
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
  if (!el.search.hidden) findMessages(keepPosition);
  el.list.classList.toggle('hide-logs', !S.showLogs);
  updateEmpty();
  updateJump(keepPosition);
  updateHistoryButton();
  if (!keepPosition && !S.matches.length) scrollBottom(false);
}

function scopeKey(qq) { const s = composerScope(qq); return s ? `${s.ownerQq}:${s.groupId}` : null; }

function resetHistory(entries, hasMore) {
  historyMedia.clear();
  ++S.historyGeneration;
  S.historyLoading = false;
  S.historyFetchingLatest = false;
  S.historyLiveBuffer = [];
  S.historyHighWater = entries.at(-1)?.historySeq || 0;
  S.historyDetached = false;
  S.historyHasMore = Boolean(hasMore);
  renderTranscript(entries);
}

function updateHistoryButton() {
  const button = $('#historyMore');
  button.hidden = !S.historyEnabled || !S.historyHasMore;
  button.disabled = S.historyLoading || S.sse !== 'open';
  button.textContent = S.historyLoading ? '正在加载…' : '加载更早记录';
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

async function requestHistory(qq, before = null) {
  const scope = composerScope(qq);
  if (!scope) throw new Error('当前群聊未就绪');
  const query = new URLSearchParams({ ownerQq: String(scope.ownerQq), groupId: String(scope.groupId), limit: String(HISTORY_PAGE_SIZE) });
  if (before != null) query.set('before', String(before));
  const res = await fetch(`/api/history?${query}`, { headers: { 'X-Dwell-Action': 'history' }, cache: 'no-store' });
  const data = await res.json();
  if (!res.ok || data.ok !== true || !Array.isArray(data.entries)) throw new Error(data.error || '读取聊天记录失败');
  return data;
}

async function loadOlderHistory() {
  const before = S.transcript[0]?.historySeq;
  if (!S.historyEnabled || !S.historyHasMore || S.historyLoading || S.sse !== 'open' || !Number.isSafeInteger(before)) return;
  const generation = S.historyGeneration, scope = S.historyScope;
  S.historyLoading = true; updateHistoryButton();
  try {
    const page = await requestHistory(S.state.qq, before);
    if (generation !== S.historyGeneration || scope !== S.historyScope) return;
    historyMedia.apply(page.entries, composerScope(S.state.qq), S.historyVersion);
    const merged = prependHistory(S.transcript, page.entries.filter(e => e.historySeq < before));
    S.historyHasMore = Boolean(page.hasMore);
    S.historyDetached ||= merged.detached;
    redrawAtAnchor(merged.entries);
  } catch (err) { if (generation === S.historyGeneration) toast(`加载历史失败：${err.message}`, 'err'); }
  finally { if (generation === S.historyGeneration) { S.historyLoading = false; updateHistoryButton(); } }
}

async function loadLatestHistory(qq = S.state?.qq) {
  const generation = ++S.historyGeneration, scope = scopeKey(qq);
  S.historyLoading = true; S.historyFetchingLatest = true; S.historyLiveBuffer = []; updateHistoryButton();
  try {
    const page = await requestHistory(qq);
    if (generation !== S.historyGeneration || scope !== S.historyScope) return;
    historyMedia.apply(page.entries, composerScope(qq), S.historyVersion);
    // Include live messages received after the database page snapshot, without replaying overlaps.
    const newest = page.entries.at(-1)?.historySeq ?? 0;
    const later = S.historyLiveBuffer.filter(e => e.historySeq > newest);
    const joined = mergeHistory(page.entries, later);
    S.historyHighWater = Math.max(S.historyHighWater, joined.at(-1)?.historySeq || 0);
    S.historyHasMore = Boolean(page.hasMore) || joined.length > CHAT_LIMIT;
    S.historyDetached = false;
    renderTranscript(joined.slice(-CHAT_LIMIT));
  } catch (err) { if (generation === S.historyGeneration) toast(`读取最新消息失败：${err.message}`, 'err'); }
  finally { if (generation === S.historyGeneration) { S.historyLoading = false; S.historyFetchingLatest = false; S.historyLiveBuffer = []; updateHistoryButton(); } }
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
  const m = S.transcript.find(entry => entry.historySeq === update.historySeq &&
    entry.historyScope?.ownerQq === scope.ownerQq && entry.historyScope?.groupId === scope.groupId);
  const bubble = m && el.list.querySelector(`.bubble[data-history-seq="${update.historySeq}"]`);
  if (!bubble) return;
  const follow = nearBottom() && !S.historyDetached && !S.historyLoading && !S.matches.length;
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
  const day = dayKey(m.timestamp);
  if (day !== S.lastDay) {
    S.lastDay = day;
    S.last = null;
    target.append(h(`<div class="day"><span>${dayLabel(m.timestamp)}</span></div>`));
  }

  if (m.role === 'system') {
    const lvl = m.level === 'error' || m.level === 'warn' ? m.level : 'info';
    const ic = lvl === 'error' ? 'alert' : lvl === 'warn' ? 'shield' : 'info';
    target.append(
      h(`<div class="sys ${lvl}${live ? ' anim' : ''}"${m.historySeq != null ? ` data-history-seq="${Number(m.historySeq)}"` : ''}><div>${icon(ic)}<span>${esc(m.text)}</span><time>${hm(m.timestamp, true)}</time></div></div>`),
    );
    S.last = null;
    return;
  }

  S.chatCount += 1;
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
  bubble._search = `${m.text || ''}\n${m.senderName || ''}`.toLowerCase();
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
  const day = el.list.firstElementChild;
  const row = day.nextElementSibling;
  if (m.role === 'system') {
    row.remove();
  } else {
    S.chatCount--;
    const bubble = row.querySelector('.bubble');
    if (bubble.nextElementSibling) {
      bubble.remove();
      row.querySelector('time').textContent = hm(S.transcript[0].timestamp);
    } else {
      row.remove();
    }
  }
  if (day.nextElementSibling?.classList.contains('day')) day.remove();
}

let messageFrame = 0;
function onLiveMessage(m) {
  historyMedia.apply([m], composerScope(S.state?.qq), S.historyVersion);
  if (S.historyEnabled && Number.isSafeInteger(m.historySeq)) {
    if (m.historySeq <= S.historyHighWater) return;
    S.historyHighWater = m.historySeq;
  }
  if (document.hidden && m.role !== 'system' && m.role !== 'owner') {
    S.hiddenUnread += 1;
    document.title = `(${S.hiddenUnread}) ${m.senderName}：${String(m.text).slice(0, 24)}`;
  }
  if (S.historyFetchingLatest) {
    S.historyLiveBuffer.push(m);
    if (S.historyLiveBuffer.length > CHAT_LIMIT) S.historyLiveBuffer.shift();
  }
  if (S.historyDetached) {
    // Keep the historical window stable; return-to-latest fetches durable recent history.
    S.unseen += m.role !== 'system' || S.showLogs ? 1 : 0;
    updateJump(true);
    return;
  }
  S.incoming.push(m);
  if (S.incoming.length > CHAT_LIMIT) {
    if (S.historyEnabled) {
      // A throttled/background renderer must never silently splice a gap into history.
      S.historyDetached = true;
      S.unseen += S.incoming.filter(e => e.role !== 'system' || S.showLogs).length;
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
    S.unseen += batch.filter(m => m.role !== 'system' || S.showLogs).length;
    updateJump(true);
    return;
  }
  const follow = !S.matches.length && !S.historyLoading && !S.historyDetached && (autoScrolling || nearBottom());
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
      if (m.role !== 'system' || S.showLogs) visible++;
      continue;
    }
    if (S.transcript.length >= CHAT_LIMIT) { retireEntry(); S.historyHasMore = S.historyEnabled; }
    S.transcript.push(m);
    appendEntry(m, animate);
    if (m.role !== 'system' || S.showLogs) visible++;
  }
  S.handoffRoles = null;
  updateEmpty();
  updateHistoryButton();
  if (!el.search.hidden) findMessages(true);
  if (follow) {
    S.unseen = 0;
    scrollBottom(animate, true);
  } else {
    S.unseen += visible;
  }
  updateJump(!follow);
}

function updateEmpty() {
  const empty = S.chatCount === 0;
  el.empty.hidden = !empty;
  el.list.classList.toggle('no-chat', empty);
}
function updateJump(away = false) {
  el.jump.hidden = !away && !S.unseen && !S.historyDetached;
  setHTML(el.jump, `${icon('down')}${S.unseen ? S.unseen + ' 条新消息' : S.historyDetached ? '回到最新' : '回到底部'}`);
}

function toggleSearch(open) {
  el.search.hidden = !open;
  $('#searchBtn').setAttribute('aria-expanded', String(open));
  if (open) {
    el.query.focus();
    el.query.select();
  } else {
    el.query.value = '';
    findMessages();
    $('#searchBtn').focus();
  }
}

function findMessages(preserve = false) {
  const query = el.query.value.trim().toLowerCase();
  const current = S.matches[S.matchIndex];
  current?.classList.remove('found');
  S.matches = query ? [...el.list.querySelectorAll('.bubble')].filter(b =>
    (b._search ?? `${b._raw || ''}\n${b.closest('.mg')?.querySelector('.name')?.textContent || ''}`.toLowerCase()).includes(query)
  ) : [];
  const previous = preserve ? S.matches.indexOf(current) : -1;
  S.matchIndex = previous >= 0 ? previous : S.matches.length - 1;
  showMatch(0, !preserve);
}

function showMatch(direction, scroll = true) {
  const count = S.matches.length;
  el.searchPrev.disabled = el.searchNext.disabled = count < 2;
  if (count) {
    S.matches[S.matchIndex]?.classList.remove('found');
    S.matchIndex = (S.matchIndex + direction + count) % count;
    const bubble = S.matches[S.matchIndex];
    bubble.classList.add('found');
    if (scroll) {
      stopSmoothScroll();
      bubble.scrollIntoView({ block: 'center' });
    }
  }
  el.searchCount.textContent = el.query.value.trim() ? `${S.matchIndex + 1} / ${count}` : '';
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
  if (near && added && !S.matches.length && !S.historyDetached && !S.historyLoading) scrollBottom(true, true);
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
  if (!$('#setupModal').hidden) renderSetupModal();
  if (!$('#avatarModal').hidden) renderAvatarModal();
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

function llbotOptions(step) {
  const docker = step.docker || {};
  const running = docker.state === 'running';
  const starting = docker.state === 'starting';
  const failed = docker.state === 'error';
  const stop = `<button class="btn sm" data-setup-action="llbot_docker_down">${icon('power')}停止容器</button>`;
  const copyPw = docker.webuiPassword
    ? `<button class="btn sm" data-copy-text="${esc(docker.webuiPassword)}" data-copy-label="已复制 WebUI 密码（两个小号通用）">${icon('copy')}复制 WebUI 密码</button>`
    : '';
  if (step.done) return { actions: running ? copyPw + stop : '', details: llbotAccounts(step) };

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
    details: `<div class="setup-options">${windows}${containers}</div>${error}${llbotAccounts(step)}`,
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
        actions: `<button class="btn sm${done ? '' : ' primary'}" data-setup-ui="open_cfg">${icon('settings')}${done ? '修改账号' : '填写 QQ 号'}</button>`,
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
      const port = conflict ? `<button class="btn sm primary" data-setup-ui="open_cfg_adv">${icon('sliders')}修改端口</button>` : '';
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

function renderSetupModal() {
  const setup = S.state?.setup;
  if (!setup) return;
  if (!S.ready) {
    $('#setupProgBar').style.width = '0%';
    $('#setupScore').textContent = '待确认';
    setHTML($('#setupBody'), '等待中枢重新连接，暂时无法确认账号状态。');
    return;
  }
  const { completed, total, steps } = setup;
  $('#setupProgBar').style.width = `${Math.round(completed / Math.max(1, total) * 100)}%`;
  $('#setupScore').textContent = `${completed} / ${total} 已就绪`;

  const labels = { ok: '已就绪', warn: '待完成', error: '异常', pending: '未配置' };
  const body = $('#setupBody');
  const html = steps.map(step => {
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

function openSetup() {
  closeDrawers();
  renderSetupModal();
  showDialog($('#setupModal'));
  checkHealth(true);
}

function closeSetup() {
  hideDialog($('#setupModal'));
}

function agentStatus(k, a) {
  const nc = S.state.qq?.connections?.[k];
  const proc = S.state.bridge_procs?.[k];
  const bridgeOk = Boolean(a?.health?.ok);
  const fresh = S.sse === 'open' && S.ready;
  const qqOk = fresh && nc?.connected === true && nc.qqOnline === true;
  const qqLabel = !fresh ? 'QQ 状态待确认' : !nc?.connected ? 'OneBot 未连接'
    : qqOk ? 'QQ 在线' : nc.qqOnline === false ? 'QQ 已掉线' : 'QQ 状态待确认';
  const booting = !bridgeOk && (proc?.state === 'installing' || proc?.state === 'starting');
  const recovery = fresh && !qqOk ? S.state.setup?.steps?.find(s => s.id === 'llbot')?.recovery?.[k] || '' : '';
  return { nc, proc, bridgeOk, qqOk, qqLabel, recovery, booting };
}

const PROC_LABEL = { installing: '安装中…', starting: '启动中…' };

function renderMembers() {
  const s = S.state;
  const owner = `
    <div class="member" style="${toneStyle('owner')}">
      <button type="button" class="av-btn" data-edit-avatar="owner" aria-label="更换 ${esc(ownerName())} 的头像" title="点击更换头像（QQ 头像 / 自定义上传）">
        ${avatar('owner', ownerName(), { dot: 'ok' })}
        <span class="av-edit" aria-hidden="true">${icon('camera')}</span>
      </button>
      <button type="button" class="member-main" data-edit-avatar="owner" title="点击更换头像（QQ 头像 / 自定义上传）">
        <span class="info">
          <span class="nm">${esc(ownerName())}<span class="you">我</span></span>
          <span class="sub">${Number(s.qq.owner_qq) === 100000001 ? '待填写 QQ 号' : 'QQ ' + esc(s.qq.owner_qq)}</span>
        </span>
      </button>
    </div>`;
  const agents = agentsOf()
    .map(([k, a]) => {
      const { proc, bridgeOk, qqOk, qqLabel, recovery, booting } = agentStatus(k, a);
      const outdated = a.health?.extensionOutdated === true;
      const dot = a.busy || booting ? 'busy' : bridgeOk && qqOk && !outdated ? 'ok' : bridgeOk || qqOk ? 'warn' : '';
      const sub = a.busy
        ? '正在思考…'
        : booting
          ? proc.detail || `桥接${PROC_LABEL[proc.state]}`
          : proc?.state === 'port_conflict'
            ? proc.detail
            : a.health?.detail || '尚未检测';
      const status = a.busy || booting || proc?.state === 'port_conflict' ? sub
        : !bridgeOk ? '桥接离线' : a.health.extensionConnected === false ? '等待扩展连接' : outdated ? '版本不匹配'
        : a.health.museLoggedIn === false ? '等待登录' : '桥接在线';
      return `
      <div class="member" style="${toneStyle(k)}">
        <button type="button" class="av-btn" data-edit-avatar="${esc(k)}" aria-label="更换 ${esc(a.display_name)} 的头像" title="点击更换 ${esc(a.display_name)} 的头像（QQ 头像 / 自定义上传）">
          ${avatar(k, a.display_name, { dot: dot || 'idle' })}
          <span class="av-edit" aria-hidden="true">${icon('camera')}</span>
        </button>
        <button type="button" class="member-main" data-insert="@${esc(a.display_name)} " title="${esc(sub)}${recovery ? ` · ${esc(recovery)}` : ''} · 点击点名">
          <span class="info">
            <span class="nm">${esc(a.display_name)}<span class="you ai">AI</span></span>
            <span class="sub${a.busy || booting ? ' thinking' : ''}">${esc(status)} · ${qqLabel}${recovery ? ` · ${esc(recovery)}` : ''}</span>
          </span>
          ${a.unread_count > 0 ? `<span class="unread" title="下次发言将带上这些未读消息">${a.unread_count}</span>` : ''}
        </button>
      </div>`;
    })
    .join('');
  setHTML($('#members'), owner + agents);

  const list = agentsOf();
  const ready = list.filter(([, a]) => a.health?.ok).length;
  $('#readyCount').textContent = `${ready}/${list.length} 桥接在线`;
  const isDefault = Number(s.qq.group_id) === 123456789;
  $('#settingsBtn').classList.toggle('needs-setup', isDefault);
  setHTML(
    $('#groupMeta'),
    isDefault
      ? `<b>配置 QQ 群</b><br/>尚未填写群号`
      : `<b>群号 ${esc(s.qq.group_id)}</b><br/>${s.qq.napcat_mode === 'forward_ws' ? '正向' : '反向'} WebSocket`,
  );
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
      det: qqLabel,
      title: nc?.connected ? `OneBot 通道已连接 · ${qqLabel}${recovery ? ` · ${recovery}` : ''} · 点击复制反向 WS 地址` : `点击复制反向 WS 地址：${wsUrl}`,
      copy: wsUrl,
      copyLabel: `已复制 OneBot 反向 WS 地址`,
      st: qqOk ? 'ok' : nc?.connected ? (nc.qqOnline === false && S.ready ? 'err' : 'warn') : 'idle',
    });
  }
  let canStartAny = false;
  for (const [k, a] of agentsOf()) {
    const { proc, bridgeOk, booting } = agentStatus(k, a);
    const outdated = a.health?.extensionOutdated === true;
    const supported = ['muse', 'gemini'].includes(k) && proc?.managed;
    const reloading = pendingExtensionReloads.has(k) || a.reloading_extension;
    const reloadReason = reloading ? '正在重载扩展' : S.state.runtime?.extension_reload_blocker ||
      (proc?.state !== 'running' || !bridgeOk || a.health?.extensionConnected === false ? '桥接尚未连通，请先手动加载扩展' : '');
    if (proc?.managed && !bridgeOk && !booting) canStartAny = true;
    items.push({
      ic: 'plug',
      label: `${a.display_name} 桥接`,
      det: reloading ? '重载中' : a.busy ? '思考中' : booting ? PROC_LABEL[proc.state] : proc?.state === 'port_conflict' ? '端口冲突'
        : outdated ? (a.health.expectedExtensionVersion && a.health.extensionVersion === a.health.expectedExtensionVersion ? '需刷新网页' : '需重载扩展') : hostOf(a.openai_base_url),
      title: `${a.openai_base_url} · ${outdated ? a.health.detail : proc?.detail || a.health?.detail || ''}（点击复制地址）`,
      copy: a.openai_base_url || '',
      copyLabel: `已复制 ${a.display_name} 桥接地址`,
      st: a.busy || booting ? 'busy' : bridgeOk ? outdated ? 'warn' : 'ok' : 'err',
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
  setHTML(
    $('#avatarStack'),
    avatar('owner', ownerName()) + list.map(([k, a]) => avatar(k, a.display_name)).join(''),
  );

  const badge = $('#runBadge');
  const sub = $('#chatSub');
  if (S.sse !== 'open') {
    badge.className = 'run-badge off';
    badge.textContent = '已断开';
    sub.textContent = '与中枢的连接中断，正在自动重连…';
  } else {
    badge.className = `run-badge ${s.routing.paused ? 'paused' : 'ok'}`;
    badge.textContent = s.routing.paused ? '已暂停' : '运行中';
    const group = Number(s.qq.group_id) === 123456789 ? '本地模拟群' : `群号 ${s.qq.group_id}`;
    sub.textContent = `${group} · ${list.length + 1} 位成员`;
  }

  const hops = s.runtime.bot_hops;
  const max = s.routing.max_bot_hops;
  const chip = $('#hopChip');
  const full = max > 0 && hops >= max;
  chip.classList.toggle('full', full);
  const bars =
    max > 0 && max <= 10
      ? `<span class="hop-bars">${Array.from({ length: max }, (_, i) => `<i class="${i < hops ? 'on' : ''}"></i>`).join('')}</span>`
      : '';
  setHTML(chip, `${icon('repeat')}${bars}<span>${max === 0 ? '互聊已关' : `互聊 ${hops}/${max}`}</span>`);

  $('#welcomeText').textContent = s.routing.paused ? '自动回复已暂停。恢复后，发送新消息即可开始。'
    : `和 ${list.map(([, a]) => a.display_name).join('、')} 群聊，用 @ 指定谁先回。`;
}

const GAUGE_C = 2 * Math.PI * 42;
function renderControls() {
  const s = S.state;
  const r = s.routing;

  // Power
  const power = $('#power');
  power.classList.toggle('paused', r.paused);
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
  $('#powerBtn').disabled = S.sse !== 'open';
  setHTML($('#powerBtn'), r.paused ? `${icon('play')}恢复` : `${icon('pause')}暂停`);

  // Gauge
  const hops = s.runtime.bot_hops;
  const max = r.max_bot_hops;
  const ratio = max > 0 ? Math.min(1, hops / max) : 0;
  const bar = $('#gaugeBar');
  bar.style.strokeDasharray = `${GAUGE_C}`;
  bar.style.strokeDashoffset = `${GAUGE_C * (1 - ratio)}`;
  bar.style.opacity = ratio > 0 ? '1' : '0';
  $('#gauge').classList.toggle('full', max > 0 && hops >= max);
  $('#gaugeNow').textContent = max === 0 ? '关' : hops;
  $('#gaugeMax').textContent = max === 0 ? '已禁用' : `/ ${max} 轮`;
  $('#hopValue').textContent = max;
  $('#hopMinus').disabled = max <= 0;
  $('#hopPlus').disabled = max >= 20;
  $('#hopHint').textContent = max > 0 && hops >= max ? '已达上限' : '防止循环回复';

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
    .map(([k, a]) => `<button class="chip" data-insert="@${esc(a.display_name)} ">${avatar(k, a.display_name)}@${esc(a.display_name)}</button>`)
    .join('');
  setHTML($('#chips'), mentions);

  const names = agentsOf().map(([, a]) => a.display_name);
  const [a1 = 'AI', a2 = 'AI'] = names;
  const suggests = [
    { ic: 'message', t: '你们俩互相打个招呼吧' },
    { ic: 'wand', t: `${a1}，给 ${a2} 出个脑筋急转弯` },
    { ic: 'activity', t: '/status', label: '查看中枢运行状态' },
  ];
  setHTML(
    $('#suggests'),
    suggests.map(x => `<button class="suggest" data-send="${esc(x.t)}">${icon(x.ic)}
      <span>${esc(x.label || x.t)}</span>${icon('chevron')}</button>`).join(''),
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
    ta.classList.toggle('scrollable', sh > 200);
  } else {
    const sh = ta.scrollHeight;
    const next = Math.min(sh, 200);
    if (next > lastInputHeight) {
      ta.style.height = `${next}px`;
      lastInputHeight = next;
    }
    const needScroll = sh > 200;
    if (ta.classList.contains('scrollable') !== needScroll) ta.classList.toggle('scrollable', needScroll);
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
    `<div class="pal-title">${mode === 'cmd' ? '群指令' : '点名'}</div>` +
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
async function checkHealth(silent = false) {
  const btn = $('#healthBtn');
  const refresh = $('#setupRefresh');
  if (refresh.disabled) return;
  btn.classList.add('spin');
  refresh.disabled = true;
  refresh.classList.add('spin');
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
    btn.classList.remove('spin');
    refresh.classList.remove('spin');
    refresh.disabled = false;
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
  document.documentElement.dataset.theme = theme;
  if (remember) preference('hub-theme', theme);
  $('#themeBtn').innerHTML = icon(theme === 'dark' ? 'sun' : 'moon');
}

// A new installation contains example IDs. Allow bridge-only edits without
// submitting those examples as user input or replacing the stored IDs with 0.
function qqField(key, value, label, placeholder) {
  const configured = hasNumber(key, value);
  const name = ['group_id', 'owner_qq'].includes(key) ? key : `agent.${esc(key)}.qq`;
  return `<label class="cfg-field">
    <span>${label}</span>
    <input class="field" name="${name}" inputmode="numeric" pattern="[0-9]+" title="请填写数字"
      placeholder="${placeholder}" value="${configured ? esc(value) : ''}"${configured ? ' required' : ''} />
  </label>`;
}

async function openSettings({ expandAdvanced = false } = {}) {
  closeDrawers();
  closeSetup();
  closeAvatarModal();
  try {
    const res = await fetch('/api/config');
    if (!res.ok) {
      const hint = res.status === 404 ? '后端仍是旧版进程，请退出旧进程后重新双击 start.vbs' : `HTTP ${res.status}`;
      throw new Error(hint);
    }
    const cfg = await res.json();
    const entries = Object.entries(cfg.agents || {});
    $('#cfgBody').innerHTML = `
      <section class="cfg-sec">
        <div class="cfg-sec-title">${avatar('owner', cfg.qq.owner_name)}群聊与主账号<button type="button" class="text-btn cfg-av-btn" data-edit-avatar="owner">${icon('camera')}更换头像</button></div>
        <div class="cfg-grid">
          ${qqField('group_id', cfg.qq.group_id, 'QQ 群号', '填写群号')}
          ${qqField('owner_qq', cfg.qq.owner_qq, '你的 QQ 号', '填写主账号 QQ 号')}
          <label class="cfg-field"><span>群内称呼</span><input class="field" name="owner_name" value="${esc(cfg.qq.owner_name)}" required /></label>
          <label class="cfg-check full">断网恢复后自动快速登录（Docker）
            <span class="switch"><input type="checkbox" name="llbot_auto_recover"${cfg.qq.llbot_auto_recover ? ' checked' : ''} /><span class="knob"></span></span>
          </label>
        </div>
      </section>
      <div class="cfg-accounts">
        ${entries.map(([k, a]) => `
          <section class="cfg-sec">
            <div class="cfg-sec-title">${avatar(k, a.display_name)}${esc(k === 'muse' ? 'Meta Muse' : k === 'gemini' ? 'Gemini' : k)}<button type="button" class="text-btn cfg-av-btn" data-edit-avatar="${esc(k)}">${icon('camera')}头像</button></div>
            <div class="cfg-grid">
              <label class="cfg-field"><span>显示名称</span><input class="field" name="agent.${esc(k)}.display_name" value="${esc(a.display_name)}" required /></label>
              ${qqField(k, a.qq, 'QQ 小号', '填写小号 QQ 号')}
            </div>
          </section>`).join('')}
      </div>
      ${cfg.autostart?.supported ? `
        <label class="cfg-check cfg-start">
          ${icon('windows')}Windows 开机时自动启动中枢
          <span class="switch"><input type="checkbox" name="autostart"${cfg.autostart.enabled ? ' checked' : ''} /><span class="knob"></span></span>
        </label>` : ''}
      <details class="cfg-adv"${expandAdvanced ? ' open' : ''}>
        <summary>${icon('sliders')}高级设置<small>桥接地址、别名与 Muse 对话</small>${icon('chevron')}</summary>
        <div class="cfg-sec">
          ${entries
            .map(
              ([k, a]) => `
            <div class="cfg-grid">
              <div class="cfg-sec-title full">${avatar(k, a.display_name)}${esc(a.display_name)}</div>
              <label class="cfg-field full"><span>桥接地址</span><input class="field" name="agent.${esc(k)}.openai_base_url" value="${esc(a.openai_base_url)}" /></label>
              <label class="cfg-field ${k === 'muse' ? '' : 'full'}"><span>触发别名（逗号分隔）</span><input class="field" name="agent.${esc(k)}.aliases" value="${esc((a.aliases || []).join(', '))}" /></label>
              ${
                k === 'muse'
                  ? `<label class="cfg-field"><span>Muse Side Chat 标题（选填）</span><input class="field" name="agent.muse.muse_chat" value="${esc(a.muse_chat || '')}" placeholder="留空走当前主聊天" /></label>`
                  : ''
              }
              <label class="cfg-check full"><input type="checkbox" name="agent.${esc(k)}.proactive_poll_enabled"${a.proactive_poll_enabled ? ' checked' : ''} /><span>定时捕获 ${esc(a.display_name)} 在原网页主动发送的消息并转发到群里</span></label>
            </div>`,
            )
            .join('')}
        </div>
      </details>`;
    showDialog($('#cfgModal'));
    const advanced = $('.cfg-adv');
    if (expandAdvanced) advanced.scrollIntoView({ block: 'start' });
    else $('#cfgBody').scrollTop = 0;
    advanced.ontoggle = () => {
      if (advanced.open) advanced.scrollIntoView({ block: 'start' });
    };
  } catch (err) {
    toast(`读取配置失败：${err.message}`, 'err', 4500);
  }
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
  const list = S.logs.filter(matchesLog);
  const view = $('#logView');
  view.innerHTML = list.length ? list.map(formatLogRow).join('') : emptyLogs;
  view.scrollTop = view.scrollHeight;
}

let logFrame = 0;
const logBatch = [];
function onLiveLog(entry) {
  if ($('#logModal').hidden) {
    if (entry.level === 'error') $('#openLogsBtn').classList.add('needs-setup');
    return; // Opening the log viewer fetches a fresh snapshot.
  }
  logBatch.push(entry);
  if (logBatch.length > LOG_LIMIT) logBatch.shift();
  if (!logFrame) logFrame = requestAnimationFrame(flushLogs);
}

function flushLogs() {
  logFrame = 0;
  const view = $('#logView');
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

async function openLogs() {
  closeDrawers();
  $('#openLogsBtn').classList.remove('needs-setup');
  try {
    const res = await fetch('/api/logs?limit=500');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    S.logs = data.logs || [];
    if (data.file) $('#logFileLabel').textContent = `日志文件：${data.file}`;
    showDialog($('#logModal'));
    renderLogs();
  } catch (err) {
    toast(`读取日志失败：${err.message}`, 'err', 4000);
  }
}

function closeLogs() {
  hideDialog($('#logModal'));
  cancelAnimationFrame(logFrame);
  logFrame = 0;
  logBatch.length = 0;
  S.logs = [];
  $('#logView').replaceChildren();
}

function closeSettings() {
  hideDialog($('#cfgModal'));
  $('#cfgBody').replaceChildren();
}

/* ─────────────────────────── Avatar editor ─────────────────────────── */
function memberDisplayName(role) {
  return role === 'owner' ? ownerName() : agentName(role);
}

function renderAvatarModal() {
  const role = S.avatarRole;
  if (!role || !S.state) return;
  const name = memberDisplayName(role);
  const info = S.state.avatars?.[role] || { mode: 'qq', url: null, qq: 0, hasCustom: false };
  const qqFailed = info.mode === 'qq' && info.url && S.failedAvatars.has(info.url);

  $('#avatarModalTitle').textContent = `更换头像 · ${name}`;
  const modePill = info.mode === 'custom'
    ? '自定义头像'
    : info.mode === 'default'
      ? '内置默认头像'
      : info.qq > 0
        ? (qqFailed ? 'QQ 头像暂不可用' : `QQ 头像 · ${info.qq}`)
        : '未配置 QQ 号';
  const heroSub = info.mode === 'custom'
    ? '当前使用你上传的本地图片，所有聊天记录与侧栏已同步更新。'
    : info.mode === 'default'
      ? `当前使用内置${role === 'owner' ? '文字' : '吉祥物'}头像。`
      : info.qq > 0
        ? (qqFailed ? '未能拉取 QQ 头像，当前已回退内置默认头像，你可以重试刷新或上传自定义图片。' : '已自动读取该 QQ 号的头像，支持随时刷新或改用自定义上传。')
        : '填写该成员的真实 QQ 号后即可自动读取 QQ 头像，也可以直接上传自定义图片。';

  const busy = S.avatarBusy;
  const qqActions = info.qq > 0
    ? `${info.mode === 'qq'
        ? `<button type="button" class="btn sm" data-avatar-refresh="1"${busy ? ' disabled' : ''}>${icon('refresh')}刷新</button>`
        : `<button type="button" class="btn sm primary" data-avatar-mode="qq"${busy ? ' disabled' : ''}>使用 QQ 头像</button>`}`
    : `<button type="button" class="btn sm" data-setup-ui="open_cfg">${icon('settings')}填写 QQ 号</button>`;

  const customActs = info.hasCustom
    ? `${info.mode !== 'custom' ? `<button type="button" class="btn sm primary" data-avatar-mode="custom"${busy ? ' disabled' : ''}>使用已上传</button>` : ''}
       <button type="button" class="btn sm danger-ghost" data-avatar-clear="1"${busy ? ' disabled' : ''}>${icon('trash')}删除</button>`
    : '';

  const html = `
    <div class="av-hero">
      ${avatar(role, name)}
      <div class="av-hero-info">
        <div class="av-hero-name">${esc(name)}<span class="av-pill">${esc(modePill)}</span></div>
        <div class="av-hero-sub">${esc(heroSub)}</div>
      </div>
    </div>
    <div class="av-modes">
      <div class="av-card${info.mode === 'qq' ? ' on' : ''}">
        <div class="av-card-row">
          <span class="av-card-ico">${icon('users')}</span>
          <div class="av-card-text">
            <b>QQ 头像</b>
            <small>${info.qq > 0 ? `自动同步 QQ ${esc(info.qq)} 的头像` : '尚未填写有效 QQ 号'}</small>
          </div>
          <div class="av-card-acts">${qqActions}</div>
        </div>
      </div>

      <div class="av-card${info.mode === 'custom' ? ' on' : ''}">
        <div class="av-card-row">
          <span class="av-card-ico">${icon('image')}</span>
          <div class="av-card-text">
            <b>自定义上传</b>
            <small>${info.hasCustom ? '已保存自定义图片，可随时重新上传覆盖' : '上传本地图片作为专属头像，持久化保存'}</small>
          </div>
          ${customActs ? `<div class="av-card-acts">${customActs}</div>` : ''}
        </div>
        <input type="file" id="avatarFilePicker" accept="image/png,image/jpeg,image/gif,image/webp" hidden />
        <button type="button" class="av-drop${busy ? ' busy' : ''}" id="avatarDropZone"${busy ? ' disabled' : ''}>
          ${icon('upload')}
          <b>${busy ? '正在上传头像…' : '点击选择图片，或拖入 / Ctrl+V 粘贴'}</b>
          <small>支持 PNG / JPG / GIF / WebP（最大 5MB，大图自动裁剪压缩）</small>
        </button>
      </div>

      <div class="av-card${info.mode === 'default' ? ' on' : ''}">
        <div class="av-card-row">
          ${avatar(role, name, { imgUrl: null })}
          <div class="av-card-text">
            <b>内置默认</b>
            <small>使用内置${role === 'owner' ? '首字色块' : '吉祥物'}头像，不拉取 QQ 头像</small>
          </div>
          <div class="av-card-acts">
            ${info.mode === 'default'
              ? '<span class="av-pill">当前使用</span>'
              : `<button type="button" class="btn sm" data-avatar-mode="default"${busy ? ' disabled' : ''}>恢复默认</button>`}
          </div>
        </div>
      </div>
    </div>`;
  setHTML($('#avatarBody'), html);
}

function openAvatarModal(role) {
  if (!role || !S.state) return;
  closeDrawers();
  closeSetup();
  closeSettings();
  S.avatarRole = role;
  S.avatarBusy = false;
  renderAvatarModal();
  showDialog($('#avatarModal'));
}

function closeAvatarModal() {
  hideDialog($('#avatarModal'));
  S.avatarRole = null;
  S.avatarBusy = false;
  const body = $('#avatarBody');
  body._html = '';
  body.replaceChildren();
}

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
  const role = S.avatarRole;
  if (!role || S.avatarBusy) return;
  S.avatarBusy = true;
  renderAvatarModal();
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
    if (!$('#avatarModal').hidden) renderAvatarModal();
  }
}

async function updateAvatarMode(mode, { refresh = false, clearCustom = false } = {}) {
  const role = S.avatarRole;
  if (!role || S.avatarBusy) return;
  S.avatarBusy = true;
  renderAvatarModal();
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
    if (!$('#avatarModal').hidden) renderAvatarModal();
  }
}

async function submitSettings(e) {
  e.preventDefault();
  const fd = new FormData($('#cfgForm'));
  const number = name => fd.get(name) ? Number(fd.get(name)) : undefined;
  const hasAuto = Boolean($('#cfgForm input[name="autostart"]'));
  const patch = {
    ...(hasAuto ? { autostart: fd.get('autostart') === 'on' } : {}),
    qq: {
      group_id: number('group_id'),
      owner_qq: number('owner_qq'),
      owner_name: String(fd.get('owner_name') || '').trim(),
      llbot_auto_recover: fd.get('llbot_auto_recover') === 'on',
    },
    agents: {},
  };
  for (const [k] of agentsOf()) {
    const aliases = String(fd.get(`agent.${k}.aliases`) || '')
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    patch.agents[k] = {
      display_name: String(fd.get(`agent.${k}.display_name`) || '').trim(),
      qq: number(`agent.${k}.qq`),
      openai_base_url: String(fd.get(`agent.${k}.openai_base_url`) || '').trim(),
      aliases,
      proactive_poll_enabled: fd.get(`agent.${k}.proactive_poll_enabled`) === 'on',
    };
    if (k === 'muse') {
      patch.agents[k].muse_chat = String(fd.get('agent.muse.muse_chat') || '').trim();
    }
  }
  const btn = $('#cfgSave');
  btn.disabled = true;
  try {
    await post('/api/config', patch);
    closeSettings();
    toast('配置已保存并即时生效', 'ok');
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function setLogs(show) {
  S.showLogs = show;
  preference('hub-logs', show ? '1' : '0');
  el.list.classList.toggle('hide-logs', !show);
  const b = $('#logToggle');
  b.innerHTML = icon(show ? 'eye' : 'eyeOff');
  b.classList.toggle('on', show);
  b.title = show ? '隐藏系统消息' : '显示系统消息';
  b.setAttribute('aria-pressed', String(show));
}

let returnFocus = null;
function showDialog(dialog) {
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

function openDrawer(which) {
  closeDrawers();
  const drawer = $(which === 'left' ? '#railLeft' : '#railRight');
  drawer.classList.add('open');
  $('#scrim').classList.add('show');
  for (const child of $('.app').children) child.inert = child !== drawer;
  $('[data-close]', drawer).focus({ preventScroll: true });
}
function closeDrawers() {
  const drawer = $('.rail.open');
  if (!drawer) return;
  drawer.classList.remove('open');
  $('#scrim').classList.remove('show');
  for (const child of $('.app').children) child.inert = false;
  $(drawer.id === 'railLeft' ? '#openLeft' : '#openRight').focus({ preventScroll: true });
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
  el.send.innerHTML = `<span>发送</span>${icon('send')}`;
  el.sendLabel = el.send.querySelector('span');
  $('#imgBtn').innerHTML = icon('image');
  $('#openLeft').innerHTML = icon('menu');
  $('#openRight').innerHTML = icon('panel');
  $('#openLogsBtn').innerHTML = icon('terminal');
  $('#logClose').innerHTML = icon('x');
  $('#setupClose').innerHTML = icon('x');
  $('#settingsBtn').innerHTML = icon('settings');
  $('#cfgClose').innerHTML = icon('x');
  $('#avatarClose').innerHTML = icon('x');
  $('#hopMinus').innerHTML = icon('minus');
  $('#hopPlus').innerHTML = icon('plus');
  document.querySelectorAll('[data-close]').forEach((b) => {
    b.innerHTML = icon('x');
    b.onclick = closeDrawers;
  });
  setTheme(document.documentElement.dataset.theme || 'light', false);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
    if (!preference('hub-theme')) setTheme(e.matches ? 'dark' : 'light', false);
  });
  setLogs(S.showLogs);
  updateJump();

  $('#searchBtn').onclick = () => toggleSearch(el.search.hidden);
  $('#searchClose').onclick = () => toggleSearch(false);
  el.searchPrev.onclick = () => showMatch(-1);
  el.searchNext.onclick = () => showMatch(1);
  let searchTimer = 0, searchComposing = false;
  const runSearchNow = () => {
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = 0; }
    findMessages();
  };
  el.query.addEventListener('compositionstart', () => { searchComposing = true; });
  el.query.addEventListener('compositionend', () => { searchComposing = false; runSearchNow(); });
  el.query.oninput = () => {
    if (searchComposing) return;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearchNow, 80);
  };
  el.query.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (searchTimer) runSearchNow();
      else showMatch(e.shiftKey ? -1 : 1);
    }
  };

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
        if (!$('#avatarModal').hidden) renderAvatarModal();
      }
    },
    true,
  );

  // Delegated clicks
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-insert],[data-send],[data-copy],[data-copy-text],[data-call],[data-setup-ui],[data-setup-action],[data-ping],[data-retry-message],[data-rm-img],[data-zoom],[data-approval-respond],[data-approval-refresh],[data-edit-avatar],[data-avatar-mode],[data-avatar-refresh],[data-avatar-clear],[data-reload-extension],#avatarDropZone,#firstSeg button');
    if (!t) return;
    if (t.dataset.editAvatar) {
      openAvatarModal(t.dataset.editAvatar);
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
      if (a === 'open_cfg') openSettings();
      else if (a === 'open_cfg_adv') openSettings({ expandAdvanced: true });
      else if (a === 'refresh_health') checkHealth(false);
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
      else toast('已确认关闭中枢与本地桥接，可关闭此标签页', 'warn', 6000);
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
  $('#settingsBtn').onclick = () => openSettings();
  $('#groupMeta').onclick = () => openSettings();
  $('#setupBanner').onclick = openSetup;
  $('#setupClose').onclick = closeSetup;
  $('#setupRefresh').onclick = () => checkHealth(false);
  $('#setupModal').onclick = (e) => { if (e.target === $('#setupModal')) closeSetup(); };
  $('#cfgClose').onclick = closeSettings;
  $('#cfgCancel').onclick = closeSettings;
  $('#cfgModal').onclick = (e) => { if (e.target === $('#cfgModal')) closeSettings(); };
  $('#cfgForm').onsubmit = submitSettings;
  $('#avatarClose').onclick = closeAvatarModal;
  $('#avatarModal').onclick = (e) => { if (e.target === $('#avatarModal')) closeAvatarModal(); };
  $('#avatarBody').addEventListener('change', (e) => {
    if (e.target.id === 'avatarFilePicker' && e.target.files?.[0]) {
      uploadAvatarFile(e.target.files[0]);
      e.target.value = '';
    }
  });
  $('#avatarBody').addEventListener('dragover', (e) => {
    const zone = e.target.closest('#avatarDropZone');
    if (!zone) return;
    e.preventDefault();
    zone.classList.add('drag');
  });
  $('#avatarBody').addEventListener('dragleave', (e) => {
    e.target.closest('#avatarDropZone')?.classList.remove('drag');
  });
  $('#avatarBody').addEventListener('drop', (e) => {
    const zone = e.target.closest('#avatarDropZone');
    if (!zone) return;
    e.preventDefault();
    zone.classList.remove('drag');
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadAvatarFile(file);
  });
  document.addEventListener('paste', (e) => {
    if ($('#avatarModal').hidden || S.avatarBusy) return;
    const item = Array.from(e.clipboardData?.items || []).find((it) => it.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (file) {
      e.preventDefault();
      uploadAvatarFile(file);
    }
  });
  $('#openLogsBtn').onclick = openLogs;
  $('#logClose').onclick = closeLogs;
  $('#logModal').onclick = (e) => { if (e.target === $('#logModal')) closeLogs(); };
  $('#logLevelSeg').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    S.logLevel = b.dataset.lvl;
    $('#logLevelSeg').querySelectorAll('button').forEach((n) => n.classList.toggle('on', n === b));
    renderLogs();
  };
  let logSearchTimer = 0, logSearchComposing = false;
  const applyLogSearch = () => {
    if (logSearchTimer) { clearTimeout(logSearchTimer); logSearchTimer = 0; }
    S.logQuery = el.logSearch.value;
    renderLogs();
  };
  el.logSearch.addEventListener('compositionstart', () => { logSearchComposing = true; });
  el.logSearch.addEventListener('compositionend', () => { logSearchComposing = false; applyLogSearch(); });
  el.logSearch.oninput = () => {
    if (logSearchComposing) return;
    if (logSearchTimer) clearTimeout(logSearchTimer);
    logSearchTimer = setTimeout(applyLogSearch, 100);
  };
  $('#logCopy').onclick = () => {
    const txt = S.logs.filter(matchesLog)
      .map((e) => `[${fullTime(e.ts)}] [${e.level.toUpperCase()}] [${e.scope}] ${e.message}${e.detail ? ' | ' + e.detail : ''}`)
      .join('\n');
    copyText(txt || '(空)', '已复制当前日志');
  };
  $('#themeBtn').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  $('#logToggle').onclick = () => setLogs(!S.showLogs);
  $('#openLeft').onclick = () => openDrawer('left');
  $('#openRight').onclick = () => openDrawer('right');
  $('#scrim').onclick = closeDrawers;
  for (const query of ['(max-width: 1139px)', '(max-width: 839px)']) {
    matchMedia(query).addEventListener('change', closeDrawers);
  }

  // Follow the bottom through resizing, keyboard changes and late image loads.
  // A reader looking through older messages keeps their place.
  let pinned = true;
  const keepPinned = () => {
    if (pinned && !autoScrolling && !S.historyDetached && !S.historyLoading && !S.matches.length) scrollBottom(false);
  };
  new ResizeObserver(keepPinned).observe(el.feed);
  el.list.addEventListener('load', keepPinned, true);
  // Stop programmatic smooth-scroll immediately if the user takes over scrolling.
  for (const evtName of ['wheel', 'touchstart', 'pointerdown']) {
    el.feed.addEventListener(evtName, () => { if (autoScrolling) stopSmoothScroll(); }, { passive: true });
  }

  el.feed.addEventListener(
    'scroll',
    () => {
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
      if (el.feed.scrollTop < 100 && !pinned && !S.matches.length) void loadOlderHistory();
    },
    { passive: true },
  );
  el.jump.onclick = () => {
    if (!el.search.hidden) toggleSearch(false);
    pinned = true;
    if (S.historyDetached) { void loadLatestHistory(); return; }
    if (S.historyLoading) { ++S.historyGeneration; S.historyLoading = false; S.historyFetchingLatest = false; S.historyLiveBuffer = []; updateHistoryButton(); }
    S.unseen = 0;
    updateJump();
    scrollBottom(true, true);
  };
  $('#historyMore').onclick = () => loadOlderHistory();

  // Global keys
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key === 'Escape') {
      if (!$('#lightbox').hidden) hideDialog($('#lightbox'));
      else if (!$('#avatarModal').hidden) closeAvatarModal();
      else if (!$('#cfgModal').hidden) closeSettings();
      else if (!$('#logModal').hidden) closeLogs();
      else if (!$('#setupModal').hidden) closeSetup();
      else if ($('.rail.open')) closeDrawers();
      else if (!el.search.hidden) toggleSearch(false);
      return;
    }
    if ($('.app').inert || $('.rail.open')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      toggleSearch(true);
    }
    if (!typing && e.key === '/' && !e.ctrlKey && !e.metaKey) {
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
