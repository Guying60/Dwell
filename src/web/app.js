/* Agent Hub · QQ 三人小群中枢 — Web UI（零依赖，原生 ES Module） */

const $ = (sel, root = document) => root.querySelector(sel);

/* ─────────────────────────── Icons (Lucide paths, MIT) ─────────────────────────── */
const ICONS = {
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
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
};
const icon = (name) =>
  `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
const SPARK =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.5c.6 5.6 4.9 9.9 10.5 10.5-5.6.6-9.9 4.9-10.5 10.5C11.4 16.9 7.1 12.6 1.5 12 7.1 11.4 11.4 7.1 12 1.5Z"/></svg>';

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

/** Tiny, safe markdown: ```code```, `inline`, **bold**, links, @mentions. Escapes first. */
function md(src) {
  const parts = String(src ?? '').split('```');
  const unclosed = parts.length % 2 === 0;
  const isCodeAt = (idx) => idx >= 0 && idx < parts.length && idx % 2 === 1 && !(unclosed && idx === parts.length - 1);
  return parts
    .map((p, i) => {
      if (isCodeAt(i)) {
        const nl = p.indexOf('\n');
        let lang = '';
        let code = p;
        if (nl > -1 && /^[\w+#.-]*$/.test(p.slice(0, nl).trim())) {
          lang = p.slice(0, nl).trim();
          code = p.slice(nl + 1);
        }
        const attr = lang ? ` data-lang="${esc(lang)}"` : '';
        return `<pre class="code"${attr}><code>${esc(code.replace(/\r?\n$/, ''))}</code></pre>`;
      }
      let raw = i % 2 === 1 ? '```' + p : p;
      if (isCodeAt(i - 1)) raw = raw.replace(/^\r?\n/, '');
      if (isCodeAt(i + 1)) raw = raw.replace(/\r?\n$/, '');
      let out = esc(raw);
      out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
      out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
      out = out.replace(
        /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]）。，！？])/g,
        '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>',
      );
      out = out.replace(/(^|[\s(（])@([\p{L}\p{N}_-]+)/gu, '$1<span class="mention">@$2</span>');
      return out;
    })
    .join('');
}

/* ─────────────────────────── Identity / colors ─────────────────────────── */
const TONES = {
  owner: ['#60a5fa', '#2563eb'],
  muse: ['#fb7185', '#db2777'],
  gemini: ['#a78bfa', '#5b6cff'],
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
const isGeminiLike = (role, name) => role === 'gemini' || /gemini/i.test(String(name || ''));
function avatar(role, name, { dot } = {}) {
  const inner = isGeminiLike(role, name) ? SPARK : esc(firstChar(name));
  return `<div class="av" style="${toneStyle(role)}">${inner}${dot ? `<i class="dot ${dot}"></i>` : ''}</div>`;
}
function sourceTag(src) {
  if (!src) return null;
  const proactive = src.includes('proactive');
  if (src === 'simulator') return ['网页模拟', 'sim'];
  if (src === 'qq') return ['QQ', 'qq'];
  if (src === 'qq_external') return ['QQ · 外部', 'qq'];
  if (src.startsWith('qq+')) return [proactive ? '主动 · 已发 QQ' : '已发 QQ', 'qq'];
  if (src.startsWith('web_only')) return [proactive ? '主动 · 仅网页' : '仅网页', 'web'];
  return null;
}

/* ─────────────────────────── State ─────────────────────────── */
const S = {
  state: null,
  ready: false,
  sse: 'connecting',
  showLogs: localStorage.getItem('hub-logs') !== '0',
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
  transcript: [],
};
const BASE_TITLE = document.title;

const el = {
  feed: $('#feed'),
  list: $('#list'),
  typing: $('#typing'),
  empty: $('#empty'),
  input: $('#input'),
  send: $('#sendBtn'),
  palette: $('#palette'),
  jump: $('#jumpBtn'),
  toasts: $('#toasts'),
};

const agentsOf = () => Object.entries(S.state?.agents || {});
const agentName = (k) => S.state?.agents?.[k]?.display_name || k;
const ownerName = () => S.state?.qq?.owner_name || '主人';

/* ─────────────────────────── Network ─────────────────────────── */
async function post(url, data) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  let body = {};
  try { body = await res.json(); } catch {}
  if (!res.ok || body.ok === false) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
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

function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => {
    S.sse = 'open';
    if (S.state) applyState(S.state);
  };
  es.onerror = () => {
    S.sse = 'reconnecting';
    S.ready = false; // re-render full transcript when the stream comes back
    if (S.state) applyState(S.state);
  };
  es.onmessage = (e) => {
    let evt;
    try { evt = JSON.parse(e.data); } catch { return; }
    if (evt.type === 'state') {
      S.sse = 'open';
      if (!S.ready) {
        S.ready = true;
        S.state = evt.payload;
        renderTranscript(evt.payload.transcript || []);
        if (!S.healthChecked) {
          S.healthChecked = true;
          checkHealth(true);
        }
      }
      applyState(evt.payload);
    } else if (evt.type === 'message' && S.ready) {
      onLiveMessage(evt.payload);
    } else if (evt.type === 'log') {
      onLiveLog(evt.payload);
    }
  };
}

/* ─────────────────────────── Transcript ─────────────────────────── */
const nearBottom = () => el.feed.scrollHeight - el.feed.scrollTop - el.feed.clientHeight < 140;
function scrollBottom(smooth) {
  requestAnimationFrame(() => {
    el.feed.scrollTo({ top: el.feed.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  });
}

function renderTranscript(list) {
  el.list.innerHTML = '';
  S.transcript = Array.isArray(list) ? list.slice() : [];
  S.last = null;
  S.lastDay = null;
  S.chatCount = 0;
  S.unseen = 0;
  for (const m of S.transcript) appendEntry(m, false);
  el.list.classList.toggle('hide-logs', !S.showLogs);
  updateEmpty();
  updateJump();
  scrollBottom(false);
}

function appendEntry(m, live) {
  const day = dayKey(m.timestamp);
  if (day !== S.lastDay) {
    S.lastDay = day;
    S.last = null;
    el.list.append(h(`<div class="day"><span>${dayLabel(m.timestamp)}</span></div>`));
  }

  if (m.role === 'system') {
    const lvl = m.level === 'error' || m.level === 'warn' ? m.level : 'info';
    const ic = lvl === 'error' ? 'alert' : lvl === 'warn' ? 'shield' : 'info';
    const retry = m.retryAgent
      ? `<button type="button" class="sys-retry" data-retry="${esc(m.retryAgent)}">重试</button>`
      : '';
    el.list.append(
      h(`<div class="sys ${lvl}${live ? ' anim' : ''}"><div>${icon(ic)}<span>${esc(m.text)}</span>${retry}<time>${hm(m.timestamp, true)}</time></div></div>`),
    );
    S.last = null;
    return;
  }

  S.chatCount += 1;
  const role = m.role || 'other';
  const grouped =
    S.last && S.last.role === role && S.last.name === m.senderName && m.timestamp - S.last.ts < 3 * 60 * 1000;

  let body;
  if (grouped) {
    body = S.last.body;
  } else {
    const out = role === 'owner';
    const src = sourceTag(m.source);
    const group = h(`
      <div class="mg ${out ? 'out' : 'in'}${live ? ' anim' : ''}" style="${toneStyle(role)}">
        ${avatar(role, m.senderName)}
        <div class="mg-body">
          <div class="mg-meta">
            <span class="name">${esc(m.senderName || '')}</span>
            ${src ? `<span class="src ${src[1]}">${src[0]}</span>` : ''}
            <time>${hm(m.timestamp)}</time>
          </div>
        </div>
      </div>`);
    el.list.append(group);
    body = group.querySelector('.mg-body');
  }

  const imgs = Array.isArray(m.images) && m.images.length
    ? `<div class="msg-imgs">${m.images.map((im) => `<img src="${esc(im.url)}" alt="${esc(im.filename || '图片')}" data-zoom="${esc(im.url)}" loading="lazy" />`).join('')}</div>`
    : '';
  const showTxt = m.text && !(imgs && m.text.trim() === '[图片]');
  const bubble = h(
    `<div class="bubble${live && grouped ? ' anim' : ''}" title="${esc(fullTime(m.timestamp))}">${
      showTxt ? `<div class="txt">${md(m.text)}</div>` : ''
    }${imgs}<button class="act" data-copy title="复制">${icon('copy')}</button></div>`,
  );
  bubble._raw = m.text;
  body.append(bubble);
  S.last = { role, name: m.senderName, ts: m.timestamp, body };
}

function onLiveMessage(m) {
  const near = nearBottom();
  S.transcript.push(m);
  if (S.transcript.length > 200) S.transcript.shift();
  appendEntry(m, true);
  updateEmpty();
  const visible = m.role !== 'system' || S.showLogs;
  if (near || m.role === 'owner') {
    scrollBottom(true);
  } else if (visible) {
    S.unseen += 1;
    updateJump();
  }
  if (document.hidden && m.role !== 'system' && m.role !== 'owner') {
    S.hiddenUnread += 1;
    document.title = `(${S.hiddenUnread}) ${m.senderName}：${String(m.text).slice(0, 24)}`;
  }
}

function updateEmpty() {
  el.empty.hidden = S.chatCount > 0;
}
function updateJump() {
  el.jump.hidden = S.unseen === 0;
  el.jump.innerHTML = `${icon('down')}${S.unseen} 条新消息`;
}

function renderTyping() {
  const busy = agentsOf().filter(([, a]) => a.busy);
  const key = busy.map(([k]) => k).join(',');
  if (key === S.typingKey) return;
  S.typingKey = key;
  const near = nearBottom();
  el.typing.innerHTML = busy
    .map(
      ([k, a]) => `
      <div class="mg in typing" style="${toneStyle(k)}">
        ${avatar(k, a.display_name)}
        <div class="mg-body">
          <div class="mg-meta"><span class="name">${esc(a.display_name)}</span><span class="muted">正在输入…</span></div>
          <div class="bubble"><span class="dots"><i></i><i></i><i></i></span></div>
        </div>
      </div>`,
    )
    .join('');
  if (near && busy.length) scrollBottom(true);
}

/* ─────────────────────────── State → UI ─────────────────────────── */
function applyState(s) {
  S.state = s;
  renderSetupBanner();
  renderMembers();
  renderLinks();
  renderHeader();
  renderControls();
  renderChips();
  renderTyping();
  if (!$('#setupModal').hidden) renderSetupModal();
}

function renderSetupBanner() {
  const setup = S.state?.setup;
  const elBanner = $('#setupBanner');
  if (!elBanner) return;
  elBanner.hidden = !setup;
  if (!setup) return;
  const { completed, total, steps } = setup;
  const allDone = completed >= total;
  const hasErr = steps.some((x) => x.status === 'error');
  const firstPending = steps.find((x) => !x.done);
  elBanner.className = `setup-banner${allDone ? ' done' : ''}${hasErr ? ' has-err' : ''}`;
  if (allDone) {
    setHTML(
      elBanner,
      `<div class="sb-top">${icon('check')}<span>外部环境全部就绪</span><span class="sb-ratio">${completed}/${total}</span>${icon('chevron').replace('class="ico"', 'class="ico sb-arr"')}</div>`,
    );
    return;
  }
  const pct = Math.round((completed / Math.max(1, total)) * 100);
  setHTML(
    elBanner,
    `<div class="sb-top">${icon(hasErr ? 'alert' : 'compass')}<span>${hasErr ? '环境有异常待处理' : '外部环境配置引导'}</span><span class="sb-ratio">${completed}/${total}</span>${icon('chevron').replace('class="ico"', 'class="ico sb-arr"')}</div>` +
      `<div class="sb-bar"><i style="width:${pct}%"></i></div>` +
      `<div class="sb-sub">下一步：${esc(firstPending ? firstPending.title : '检查状态')}</div>`,
  );
}

function renderSetupModal() {
  const setup = S.state?.setup;
  if (!setup) return;
  const { completed, total, steps } = setup;
  const pct = Math.round((completed / Math.max(1, total)) * 100);
  $('#setupProgBar').style.width = `${pct}%`;
  const score = $('#setupScore');
  score.textContent = `${completed} / ${total} 已就绪`;
  score.className = `run-badge ${completed >= total ? 'ok' : steps.some((x) => x.status === 'error') ? 'off' : 'paused'}`;

  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsMuse = `${wsProto}//${location.host}/onebot/muse`;
  const wsGemini = `${wsProto}//${location.host}/onebot/gemini`;
  const statusLabel = { ok: '已就绪', warn: '待完成', error: '异常', pending: '未配置' };
  const tagCls = { ok: 'ok', error: 'err', warn: '', pending: '' };

  const actionsFor = (st) => {
    if (st.id === 'config') {
      return `<button class="btn sm${st.done ? '' : ' primary'}" data-setup-ui="open_cfg">${icon('settings')}${st.done ? '修改账号' : '填写 QQ 号'}</button>`;
    }
    if (st.id === 'bridges') {
      if (st.done) return '';
      return [
        `<button class="btn sm primary" data-setup-ui="start_bridges">${icon('play')}拉起桥接</button>`,
        st.conflicts?.length ? `<button class="btn sm" data-setup-ui="open_cfg_adv">${icon('sliders')}改端口</button>` : '',
      ].join('');
    }
    if (st.id === 'muse_login') {
      return [
        `<button class="btn sm${st.done ? '' : ' primary'}" data-setup-action="muse_login">${icon('ext')}${st.done ? '重新登录' : '登录 Muse'}</button>`,
        `<button class="btn sm" data-ping="muse">${icon('zap')}实测对话</button>`,
      ].join('');
    }
    if (st.id === 'gemini_ext') {
      const isEdge = /Edg\//i.test(navigator.userAgent);
      const extPage = isEdge ? 'edge://extensions/' : 'chrome://extensions/';
      if (st.done) {
        return [
          `<button class="btn sm" data-ping="gemini">${icon('zap')}实测对话</button>`,
          `<a class="btn sm" href="https://gemini.google.com/app" target="_blank" rel="noopener noreferrer">${icon('ext')}打开 Gemini</a>`,
          `<button class="btn sm" data-setup-action="gemini_main_setup" data-ext-path="${esc(st.extPath || '')}">${icon('copy')}复制扩展路径</button>`,
        ].join('');
      }
      return [
        `<button class="btn sm" data-copy-text="${extPage}" data-copy-label="已复制 ${extPage}">${icon('copy')}① 复制 ${extPage}</button>`,
        `<button class="btn sm primary" data-setup-action="gemini_main_setup" data-ext-path="${esc(st.extPath || '')}">${icon('copy')}② 复制扩展路径</button>`,
        `<a class="btn sm" href="https://gemini.google.com/app" target="_blank" rel="noopener noreferrer">${icon('ext')}打开 Gemini</a>`,
        `<button class="btn sm" data-setup-action="gemini_launch">${icon('play')}独立窗口启动</button>`,
      ].join('');
    }
    if (st.id === 'napcat') {
      const dk = st.docker || {};
      const mUrl = dk.webUrls?.muse || 'http://127.0.0.1:6099/webui';
      const gUrl = dk.webUrls?.gemini || 'http://127.0.0.1:6100/webui';
      if (st.done) {
        return [
          `<button class="btn sm" data-copy-text="${esc(wsMuse)}" data-copy-label="已复制八千代反向 WS 地址">${icon('copy')}八千代 WS ✓</button>`,
          `<button class="btn sm" data-copy-text="${esc(wsGemini)}" data-copy-label="已复制 Gemini 反向 WS 地址">${icon('copy')}Gemini WS ✓</button>`,
          dk.state === 'running' ? `<button class="btn sm" data-setup-action="napcat_docker_down">停止 Docker 容器</button>` : '',
        ].join('');
      }
      const museQQ = S.state?.agents?.muse?.qq || '';
      const gemQQ = S.state?.agents?.gemini?.qq || '';
      return `
        <div class="napcat-grid">
          <div class="napcat-opt${!dk.hasDocker ? ' rec' : ''}">
            <div class="napcat-opt-head"><span>方式一：Windows 桌面版</span>${!dk.hasDocker ? '<em>推荐</em>' : ''}</div>
            <ol class="napcat-steps">
              <li>下载并打开 <b>NapCatQQ-Desktop</b>，分别扫码登录八千代（${esc(museQQ)}）和 Gemini（${esc(gemQQ)}）两个小号。</li>
              <li>在每个小号进「网络配置 → 新建 → <b>WebSocket 客户端</b>」，粘贴下面对应地址并开启保存即可。</li>
            </ol>
            <div class="step-acts">
              <a class="btn sm primary" href="https://github.com/NapNeko/NapCatQQ-Desktop/releases" target="_blank" rel="noopener noreferrer">${icon('ext')}下载 NapCat 桌面版</a>
              <button class="btn sm" data-copy-text="${esc(wsMuse)}" data-copy-label="已复制八千代反向 WS 地址">${icon('copy')}八千代 WS${st.museConnected ? ' ✓' : ''}</button>
              <button class="btn sm" data-copy-text="${esc(wsGemini)}" data-copy-label="已复制 Gemini 反向 WS 地址">${icon('copy')}Gemini WS${st.geminiConnected ? ' ✓' : ''}</button>
            </div>
          </div>
          <div class="napcat-opt${dk.hasDocker ? ' rec' : ''}">
            <div class="napcat-opt-head"><span>方式二：Docker 一键拉起</span>${dk.hasDocker ? '<em>已检测到 Docker</em>' : ''}</div>
            <ol class="napcat-steps">
              <li>点下方一键启动，自动写好两个小号的反向 WS 配置并拉起容器（免手动进后台配网络）。</li>
              <li>拉起后分别点两个扫码入口，用手机 QQ 扫一下码，左侧两盏灯自动变绿。</li>
            </ol>
            <div class="step-acts">
              ${
                dk.state === 'starting'
                  ? `<button class="btn sm primary" disabled>正在拉起容器中…</button>`
                  : `<button class="btn sm primary" data-setup-action="napcat_docker_up">${icon('play')}${dk.state === 'running' ? '重新拉起容器' : 'Docker 一键启动双小号'}</button>`
              }
              ${
                dk.state === 'running'
                  ? `<a class="btn sm" href="${esc(mUrl)}" target="_blank" rel="noopener noreferrer">${icon('ext')}扫码 · 八千代${st.museConnected ? ' ✓' : ''}</a>
                     <a class="btn sm" href="${esc(gUrl)}" target="_blank" rel="noopener noreferrer">${icon('ext')}扫码 · Gemini${st.geminiConnected ? ' ✓' : ''}</a>
                     <button class="btn sm" data-setup-action="napcat_docker_down">停止</button>`
                  : ''
              }
            </div>
          </div>
        </div>`;
    }
    return '';
  };

  const noteFor = (st) => {
    if (st.id === 'gemini_ext' && !st.done) {
      const extPage = /Edg\//i.test(navigator.userAgent) ? 'edge://extensions/' : 'chrome://extensions/';
      return `主浏览器打开 ${extPage} 开「开发人员模式」→「加载解压缩的扩展」→ Ctrl+V 选中；或直接点「独立窗口启动」。`;
    }
    return '';
  };

  const bodyEl = $('#setupBody');
  const prevScroll = bodyEl.scrollTop;
  setHTML(
    bodyEl,
    steps
      .map((st, idx) => {
        const badge = st.status === 'ok' ? icon('check') : st.status === 'error' ? icon('alert') : `${idx + 1}`;
        const note = noteFor(st);
        const acts = actionsFor(st);
        return `
        <div class="step-card ${esc(st.status)}">
          <div class="step-num">${badge}</div>
          <div class="step-main">
            <div class="step-top">
              <b>${esc(st.title)}</b>
              <span class="tag ${tagCls[st.status] || ''}">${statusLabel[st.status] || ''}</span>
            </div>
            <div class="step-desc">${esc(st.summary)}</div>
            ${note ? `<div class="step-note">${esc(note)}</div>` : ''}
            ${acts ? (st.id === 'napcat' && !st.done ? acts : `<div class="step-acts">${acts}</div>`) : ''}
          </div>
        </div>`;
      })
      .join(''),
  );
  bodyEl.scrollTop = prevScroll;
}

function openSetup() {
  closeDrawers();
  renderSetupModal();
  $('#setupModal').hidden = false;
  checkHealth(true);
}

function closeSetup() {
  $('#setupModal').hidden = true;
}

function agentStatus(k, a) {
  const nc = S.state.qq?.connections?.[k];
  const proc = S.state.bridge_procs?.[k];
  const bridgeOk = Boolean(a.health?.ok);
  const qqOk = Boolean(nc?.connected);
  const booting = !bridgeOk && (proc?.state === 'installing' || proc?.state === 'starting');
  return { nc, proc, bridgeOk, qqOk, booting };
}

const PROC_LABEL = { installing: '安装中…', starting: '启动中…' };

function renderMembers() {
  const s = S.state;
  const owner = `
    <div class="member" style="${toneStyle('owner')}">
      ${avatar('owner', ownerName(), { dot: 'ok' })}
      <div class="info">
        <div class="nm">${esc(ownerName())}<span class="you">你 · 主人</span></div>
        <div class="sub">QQ ${esc(s.qq.owner_qq)}</div>
      </div>
    </div>`;
  const agents = agentsOf()
    .map(([k, a]) => {
      const { proc, bridgeOk, qqOk, booting } = agentStatus(k, a);
      const dot = a.busy || booting ? 'busy' : bridgeOk && qqOk ? 'ok' : bridgeOk || qqOk ? 'warn' : '';
      const sub = a.busy
        ? '正在思考…'
        : booting
          ? proc.detail || `桥接${PROC_LABEL[proc.state]}`
          : proc?.state === 'port_conflict'
            ? proc.detail
            : a.health?.detail || '尚未检测';
      const bridgeTagTxt = bridgeOk ? '桥接在线' : booting ? `桥接${PROC_LABEL[proc.state].replace('…', '')}` : '桥接离线';
      return `
      <div class="member clickable" data-insert="@${esc(a.display_name)} " style="${toneStyle(k)}" title="点击在输入框中 @${esc(a.display_name)}">
        ${avatar(k, a.display_name, { dot: dot || 'idle' })}
        <div class="info">
          <div class="nm">${esc(a.display_name)}</div>
          <div class="sub${a.busy || booting ? ' thinking' : ''}" title="${esc(a.health?.detail || proc?.detail || '')}">${esc(sub)}</div>
          <div class="tags">
            <span class="tag ${bridgeOk ? 'ok' : booting ? '' : 'err'}">${bridgeTagTxt}</span>
            <span class="tag ${qqOk ? 'ok' : ''}">${qqOk ? 'QQ 已接入' : 'QQ 未接入'}</span>
          </div>
        </div>
        ${a.unread_count > 0 ? `<span class="unread" title="待读消息（下次发言时一并带上）">${a.unread_count}</span>` : ''}
      </div>`;
    })
    .join('');
  setHTML($('#members'), owner + agents);

  const list = agentsOf();
  const ready = list.filter(([, a]) => a.health?.ok).length;
  $('#readyCount').textContent = `${ready}/${list.length} 位 AI 就绪`;
  const isDefault = Number(s.qq.group_id) === 123456789;
  $('#settingsBtn').classList.toggle('needs-setup', isDefault);
  setHTML(
    $('#groupMeta'),
    isDefault
      ? `群号 <b>未填写</b><br/>点此或右侧齿轮填写 QQ`
      : `群号 <b>${esc(s.qq.group_id)}</b><br/>接入方式 <b>${esc(s.qq.napcat_mode || 'reverse_ws')}</b>`,
  );
}

function renderLinks() {
  const items = [
    {
      ic: 'radio',
      label: '控制台实时通道',
      det: S.sse === 'open' ? '已连接' : '重连中…',
      st: S.sse === 'open' ? 'ok' : 'warn',
    },
  ];
  for (const [k, a] of agentsOf()) {
    const { nc, qqOk } = agentStatus(k, a);
    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${location.host}/onebot/${k}`;
    items.push({
      ic: 'message',
      label: `NapCat · ${a.display_name}`,
      det: qqOk ? `QQ ${nc.selfId ?? ''}` : '未接入',
      title: qqOk ? `已连接 (${nc.mode}) · 点击复制反向 WS 地址` : `点击复制反向 WS 地址：${wsUrl}`,
      copy: wsUrl,
      copyLabel: `已复制 NapCat 反向 WS 地址`,
      st: qqOk ? 'ok' : 'idle',
    });
  }
  let canStartAny = false;
  for (const [k, a] of agentsOf()) {
    const { proc, bridgeOk, booting } = agentStatus(k, a);
    if (proc?.managed && !bridgeOk && !booting) canStartAny = true;
    items.push({
      ic: 'plug',
      label: `${a.display_name} 桥接`,
      det: a.busy ? '思考中' : booting ? PROC_LABEL[proc.state] : proc?.state === 'port_conflict' ? '端口冲突' : hostOf(a.openai_base_url),
      title: `${a.openai_base_url} · ${proc?.detail || a.health?.detail || ''}（点击复制地址）`,
      copy: a.openai_base_url || '',
      copyLabel: `已复制 ${a.display_name} 桥接地址`,
      st: a.busy || booting ? 'busy' : bridgeOk ? 'ok' : 'err',
    });
  }
  const startBtn = $('#startBridgesBtn');
  if (startBtn) startBtn.hidden = !canStartAny;
  setHTML(
    $('#links'),
    items
      .map(
        (it) =>
          `<div class="link ${it.st}${it.copy ? ' clickable' : ''}"${
            it.copy ? ` data-copy-text="${esc(it.copy)}" data-copy-label="${esc(it.copyLabel || '已复制')}"` : ''
          } title="${esc(it.title || it.det)}">${icon(it.ic)}<span class="lbl">${esc(
            it.label,
          )}</span><span class="det">${esc(it.det)}</span><i class="led"></i></div>`,
      )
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
    const names = [ownerName(), ...list.map(([, a]) => a.display_name)].join('、');
    const ready = list.filter(([, a]) => a.health?.ok).length;
    sub.textContent = `群 ${s.qq.group_id} · ${names} · ${ready} 位 AI 就绪`;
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

  const anyQQ = list.some(([k]) => s.qq.connections?.[k]?.connected);
  const dh = $('#deliveryHint');
  dh.className = anyQQ ? 'qq' : '';
  dh.textContent = anyQQ ? 'NapCat 已接入 · AI 回复会同步发到 QQ 群' : '网页模拟发言 · 未接 NapCat 也能测试';
}

const GAUGE_C = 2 * Math.PI * 42;
function renderControls() {
  const s = S.state;
  const r = s.routing;

  // Power
  const power = $('#power');
  power.classList.toggle('paused', r.paused);
  $('#powerTitle').textContent = r.paused ? '已暂停' : '运行中';
  $('#powerDesc').textContent = r.paused
    ? '新消息只会进入未读缓冲，不会触发任何 AI 回复'
    : r.proactive_bot_to_bot
      ? '自动回复已开启，两位 AI 可以互相接茬'
      : '自动回复已开启，AI 之间不会主动接话';
  setHTML($('#powerBtn'), r.paused ? `${icon('play')}恢复自动回复` : `${icon('pause')}暂停自动回复`);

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
  $('#gaugeMax').textContent = max === 0 ? '互聊已禁用' : `/ ${max} 轮`;
  $('#hopValue').textContent = max;
  $('#hopMinus').disabled = max <= 0;
  $('#hopPlus').disabled = max >= 20;
  $('#hopHint').textContent = max > 0 && hops >= max ? '已熔断' : '';

  // Switch / segmented / slider
  $('#proactive').checked = Boolean(r.proactive_bot_to_bot);

  const opts = [['alternate', '轮流'], ...agentsOf().map(([k, a]) => [k, a.display_name])];
  setHTML(
    $('#firstSeg'),
    opts
      .map(([v, label]) => `<button data-v="${esc(v)}" class="${r.default_first_responder === v ? 'on' : ''}">${esc(label)}</button>`)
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
    { k: '/status', d: '查看中枢运行状态', ic: 'activity' },
    { k: '/pause', d: '紧急暂停自动回复', ic: 'pause' },
    { k: '/resume', d: '恢复自动回复', ic: 'play' },
    { k: '/hops ', d: '调整互聊轮数上限 (如 /hops 3)', short: '调整最大互聊轮数', ic: 'shield', label: '/hops <n>' },
    { k: '/reset', d: '清空未读并重置轮数', ic: 'rotate' },
  ];
  for (const [k, a] of agentsOf()) base.push({ k: `/call ${k}`, d: `点名让 ${a.display_name} 接话`, ic: 'megaphone' });
  return base;
}

function renderChips() {
  const mentions = agentsOf()
    .map(([k, a]) => `<button class="chip" data-insert="@${esc(a.display_name)} ">${avatar(k, a.display_name)}@${esc(a.display_name)}</button>`)
    .join('');
  const cmds = ['/status', '/reset']
    .map((c) => `<button class="chip cmd" data-send="${c}">${c}</button>`)
    .join('');
  setHTML($('#chips'), mentions + cmds);

  const names = agentsOf().map(([, a]) => a.display_name);
  const [a1 = 'AI', a2 = 'AI'] = names;
  const suggests = [
    { ic: 'message', t: '你们俩互相打个招呼吧', d: '看看两位 AI 怎么接茬' },
    { ic: 'wand', t: `${a1}，给 ${a2} 出个脑筋急转弯`, d: `点名 ${a1}，${a2} 可能会插话` },
    { ic: 'activity', t: '/status', d: '查看中枢运行状态' },
  ];
  setHTML(
    $('#suggests'),
    suggests
      .map((x) => `<button class="suggest" data-send="${esc(x.t)}">${icon(x.ic)}<b>${esc(x.t)}</b><small>${esc(x.d)}</small></button>`)
      .join(''),
  );

  setHTML(
    $('#cmds'),
    commands()
      .map((c) => `<button class="cmd-row" data-insert="${esc(c.k)}" title="${esc(c.d)}"><code>${esc(c.label || c.k)}</code><span>${esc(c.short || c.d)}</span></button>`)
      .join(''),
  );
}

function autosize() {
  el.input.style.height = 'auto';
  el.input.style.height = `${Math.min(el.input.scrollHeight, 200)}px`;
}
function syncSend() {
  el.send.disabled = !el.input.value.trim() && S.pendingImgs.length === 0;
}

function renderAttachments() {
  const bar = $('#attachBar');
  bar.hidden = S.pendingImgs.length === 0;
  bar.innerHTML = S.pendingImgs
    .map(
      (im, i) =>
        `<div class="attach-item"><img src="${im.dataUrl}" alt="${esc(im.filename)}" /><button type="button" data-rm-img="${i}" title="移除">${icon('x')}</button></div>`,
    )
    .join('');
  syncSend();
}

function addImageFiles(fileList) {
  for (const f of Array.from(fileList || [])) {
    if (!f || !String(f.type || '').startsWith('image/')) continue;
    if (S.pendingImgs.length >= 4) {
      toast('单条消息最多附带 4 张图片', 'warn');
      break;
    }
    if (f.size > 10 * 1024 * 1024) {
      toast(`${f.name || '图片'} 超过 10MB 限制`, 'warn');
      continue;
    }
    const reader = new FileReader();
    reader.onload = () => {
      S.pendingImgs.push({ dataUrl: String(reader.result || ''), filename: f.name || 'paste.png' });
      renderAttachments();
    };
    reader.readAsDataURL(f);
  }
}

function insertText(text) {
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
  autosize();
  syncSend();
  updatePalette();
}

async function send(textArg) {
  const fromInput = textArg == null;
  const text = String(textArg ?? el.input.value).trim();
  const images = fromInput ? S.pendingImgs.slice() : [];
  if (!text && images.length === 0) return;
  if (fromInput) {
    S.justSentAt = performance.now();
    el.input.value = '';
    S.pendingImgs = [];
    renderAttachments();
    autosize();
    syncSend();
  }
  hidePalette();
  try {
    await post('/api/simulate', { text, images });
    if (text.startsWith('/')) toast(`已执行 ${text.split(/\s+/)[0]}`, 'ok', 1800);
  } catch (err) {
    toast(`发送失败：${err.message}`, 'err');
    if (fromInput && !el.input.value) {
      el.input.value = text;
      S.pendingImgs = images;
      renderAttachments();
      autosize();
      syncSend();
    }
  }
}

/* Palette: "/" commands and "@" mentions */
function updatePalette() {
  const { input } = el;
  const before = input.value.slice(0, input.selectionStart ?? input.value.length);
  let pal = null;
  if (/^\/[^\s]*$/.test(before) || /^\/(call|hops)\s*\S*$/i.test(before)) {
    const q = before.toLowerCase();
    const items = commands().filter((c) => c.k.startsWith(q) || (q.length > 1 && c.k.includes(q.slice(1))));
    if (items.length && !(items.length === 1 && items[0].k === before)) pal = { mode: 'cmd', items };
  } else {
    const m = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (m) {
      const q = m[1].toLowerCase();
      const items = agentsOf()
        .filter(([k, a]) => !q || a.display_name.toLowerCase().includes(q) || k.includes(q))
        .map(([k, a]) => ({ k: `@${a.display_name}`, d: '点名，让 TA 先回', agent: k, name: a.display_name, q: m[1] }));
      if (items.length) pal = { mode: 'at', items };
    }
  }
  if (!pal) return hidePalette();
  const sameList = S.pal && S.pal.items.map((i) => i.k).join() === pal.items.map((i) => i.k).join();
  S.pal = pal;
  if (!sameList) S.palIdx = 0;
  renderPalette();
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
  const it = S.pal?.items[i];
  if (!it) return;
  const { input } = el;
  if (S.pal.mode === 'cmd') {
    input.value = it.k;
    input.setSelectionRange(it.k.length, it.k.length);
  } else {
    const caret = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, caret).replace(/@([^\s@]*)$/, `${it.k} `);
    input.value = before + input.value.slice(caret);
    input.setSelectionRange(before.length, before.length);
  }
  hidePalette();
  autosize();
  syncSend();
  input.focus();
}

/* ─────────────────────────── Actions ─────────────────────────── */
async function checkHealth(silent = false) {
  const btn = $('#healthBtn');
  btn.classList.add('spin');
  try {
    const r = await fetch('/api/health').then((res) => res.json());
    const vals = Object.values(r.bridges || {});
    const ok = vals.filter((v) => v.ok).length;
    if (!silent) toast(`检测完成 · ${ok}/${vals.length} 个桥接在线`, ok === vals.length ? 'ok' : 'warn');
  } catch {
    if (!silent) toast('检测失败：中枢没有响应', 'err');
  } finally {
    setTimeout(() => btn.classList.remove('spin'), 400);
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

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('hub-theme', theme);
  $('#themeBtn').innerHTML = icon(theme === 'dark' ? 'sun' : 'moon');
}

async function openSettings({ expandAdvanced = false } = {}) {
  closeDrawers();
  closeSetup();
  try {
    const res = await fetch('/api/config');
    if (!res.ok) {
      const hint = res.status === 404 ? '后端仍是旧版进程，请退出旧进程后重新双击 start.vbs' : `HTTP ${res.status}`;
      throw new Error(hint);
    }
    const cfg = await res.json();
    const entries = Object.entries(cfg.agents || {});
    $('#cfgBody').innerHTML = `
      <div class="cfg-sec">
        <div class="cfg-sec-title">QQ 群与主人账号</div>
        <div class="cfg-grid">
          <label class="cfg-field"><span>QQ 群号</span><input class="field" name="group_id" inputmode="numeric" value="${esc(cfg.qq.group_id)}" required /></label>
          <label class="cfg-field"><span>你的 QQ 大号</span><input class="field" name="owner_qq" inputmode="numeric" value="${esc(cfg.qq.owner_qq)}" required /></label>
          <label class="cfg-field"><span>你的群内称呼</span><input class="field" name="owner_name" value="${esc(cfg.qq.owner_name)}" required /></label>
          <label class="cfg-field"><span>OneBot Token（选填）</span><input class="field" name="token" value="${esc(cfg.qq.onebot_access_token)}" placeholder="与 NapCat 一致，可留空" /></label>
          ${
            cfg.autostart?.supported
              ? `<label class="cfg-check full"><input type="checkbox" name="autostart"${cfg.autostart.enabled ? ' checked' : ''} /><span>Windows 开机自动静默启动中枢（后台托盘常驻）</span></label>`
              : ''
          }
        </div>
      </div>
      ${entries
        .map(
          ([k, a]) => `
        <div class="cfg-sec">
          <div class="cfg-sec-title">${avatar(k, a.display_name)}${esc(a.display_name)}（${esc(k)}）</div>
          <div class="cfg-grid">
            <label class="cfg-field"><span>显示名称</span><input class="field" name="agent.${esc(k)}.display_name" value="${esc(a.display_name)}" required /></label>
            <label class="cfg-field"><span>QQ 小号</span><input class="field" name="agent.${esc(k)}.qq" inputmode="numeric" value="${esc(a.qq)}" required /></label>
          </div>
        </div>`,
        )
        .join('')}
      <details class="cfg-adv"${expandAdvanced ? ' open' : ''}>
        <summary>高级设置（桥接地址 / 触发别名 / Muse 对话标题与主动消息）</summary>
        <div class="cfg-sec">
          ${entries
            .map(
              ([k, a]) => `
            <div class="cfg-grid">
              <label class="cfg-field full"><span>${esc(a.display_name)} 桥接地址</span><input class="field" name="agent.${esc(k)}.openai_base_url" value="${esc(a.openai_base_url)}" /></label>
              <label class="cfg-field ${k === 'muse' ? '' : 'full'}"><span>触发别名（逗号分隔）</span><input class="field" name="agent.${esc(k)}.aliases" value="${esc((a.aliases || []).join(', '))}" /></label>
              ${
                k === 'muse'
                  ? `<label class="cfg-field"><span>Muse Side Chat 标题（选填）</span><input class="field" name="agent.muse.muse_chat" value="${esc(a.muse_chat || '')}" placeholder="留空走当前主聊天" /></label>
                     <label class="cfg-field full"><span>Muse 复用已有浏览器 CDP 地址（选填）</span><input class="field" name="agent.muse.muse_cdp" value="${esc(a.muse_cdp || '')}" placeholder="留空用独立窗口；如要连当前 Edge 可填 http://127.0.0.1:9222" /></label>
                     <label class="cfg-check full"><input type="checkbox" name="agent.muse.proactive_poll_enabled"${a.proactive_poll_enabled ? ' checked' : ''} /><span>定时捕获 Muse 后台主动消息并转发到群里</span></label>`
                  : ''
              }
            </div>`,
            )
            .join('')}
        </div>
      </details>`;
    $('#cfgModal').hidden = false;
  } catch (err) {
    toast(`读取配置失败：${err.message}`, 'err', 4500);
  }
}

function formatLogRow(e) {
  const det = e.detail ? ` <span class="log-det">| ${esc(e.detail)}</span>` : '';
  return `<div class="log-row ${esc(e.level)}"><time>${hm(e.ts, true)}</time><span class="log-lvl">${esc(e.level.toUpperCase())}</span><span class="log-scope">${esc(e.scope)}</span><span class="log-msg">${esc(e.message)}${det}</span></div>`;
}

function filteredLogs() {
  const q = S.logQuery.trim().toLowerCase();
  return S.logs.filter((e) => {
    if (S.logLevel && e.level !== S.logLevel) return false;
    if (!q) return true;
    return `${e.scope} ${e.message} ${e.detail || ''}`.toLowerCase().includes(q);
  });
}

function renderLogs() {
  const list = filteredLogs();
  const view = $('#logView');
  view.innerHTML = list.length ? list.map(formatLogRow).join('') : '<div class="log-empty">暂无匹配的日志记录</div>';
  view.scrollTop = view.scrollHeight;
}

function onLiveLog(entry) {
  S.logs.push(entry);
  if (S.logs.length > 600) S.logs.shift();
  const modal = $('#logModal');
  if (modal.hidden) {
    if (entry.level === 'error') $('#openLogsBtn').classList.add('needs-setup');
    return;
  }
  const view = $('#logView');
  const stick = view.scrollHeight - view.scrollTop - view.clientHeight < 60;
  if ((!S.logLevel || entry.level === S.logLevel) && (!S.logQuery || `${entry.scope} ${entry.message} ${entry.detail || ''}`.toLowerCase().includes(S.logQuery.trim().toLowerCase()))) {
    view.querySelector('.log-empty')?.remove();
    view.insertAdjacentHTML('beforeend', formatLogRow(entry));
    if (stick) view.scrollTop = view.scrollHeight;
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
    $('#logModal').hidden = false;
    renderLogs();
  } catch (err) {
    toast(`读取日志失败：${err.message}`, 'err', 4000);
  }
}

function closeLogs() {
  $('#logModal').hidden = true;
}

function closeSettings() {
  $('#cfgModal').hidden = true;
}

async function submitSettings(e) {
  e.preventDefault();
  const fd = new FormData($('#cfgForm'));
  const hasAuto = Boolean($('#cfgForm input[name="autostart"]'));
  const patch = {
    ...(hasAuto ? { autostart: fd.get('autostart') === 'on' } : {}),
    qq: {
      group_id: Number(fd.get('group_id')),
      owner_qq: Number(fd.get('owner_qq')),
      owner_name: String(fd.get('owner_name') || '').trim(),
      onebot_access_token: String(fd.get('token') || '').trim(),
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
      qq: Number(fd.get(`agent.${k}.qq`)),
      openai_base_url: String(fd.get(`agent.${k}.openai_base_url`) || '').trim(),
      aliases,
    };
    if (k === 'muse') {
      patch.agents[k].muse_chat = String(fd.get('agent.muse.muse_chat') || '').trim();
      patch.agents[k].muse_cdp = String(fd.get('agent.muse.muse_cdp') || '').trim();
      patch.agents[k].proactive_poll_enabled = fd.get('agent.muse.proactive_poll_enabled') === 'on';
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
  localStorage.setItem('hub-logs', show ? '1' : '0');
  el.list.classList.toggle('hide-logs', !show);
  const b = $('#logToggle');
  b.innerHTML = icon(show ? 'eye' : 'eyeOff');
  b.classList.toggle('on', show);
  b.title = show ? '隐藏系统日志' : '显示系统日志';
}

function openDrawer(which) {
  closeDrawers();
  $(which === 'left' ? '#railLeft' : '#railRight').classList.add('open');
  $('#scrim').classList.add('show');
}
function closeDrawers() {
  $('#railLeft').classList.remove('open');
  $('#railRight').classList.remove('open');
  $('#scrim').classList.remove('show');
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
  el.send.innerHTML = icon('send');
  $('#imgBtn').innerHTML = icon('image');
  $('#openLeft').innerHTML = icon('menu');
  $('#openRight').innerHTML = icon('panel');
  $('#openLogsBtn').innerHTML = icon('terminal');
  $('#logClose').innerHTML = icon('x');
  $('#setupClose').innerHTML = icon('x');
  $('#settingsBtn').innerHTML = icon('settings');
  $('#cfgClose').innerHTML = icon('x');
  $('#hopMinus').innerHTML = icon('minus');
  $('#hopPlus').innerHTML = icon('plus');
  document.querySelectorAll('[data-close]').forEach((b) => {
    b.innerHTML = icon('x');
    b.onclick = closeDrawers;
  });
  setTheme(document.documentElement.dataset.theme || 'dark');
  setLogs(S.showLogs);
  updateJump();

  // Composer
  el.input.addEventListener('input', () => {
    if (performance.now() - S.justSentAt < 140 && /^\r?\n+$/.test(el.input.value)) {
      el.input.value = '';
    }
    autosize();
    syncSend();
    updatePalette();
  });
  el.input.addEventListener('click', updatePalette);
  el.input.addEventListener('blur', () => setTimeout(hidePalette, 120));
  el.input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 中文输入法候选中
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
  $('#lightbox').onclick = () => { $('#lightbox').hidden = true; };
  el.palette.addEventListener('mousedown', (e) => {
    const item = e.target.closest('.pal-item');
    if (!item) return;
    e.preventDefault();
    pickPalette(Number(item.dataset.i));
  });

  // Delegated clicks
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-insert],[data-send],[data-copy],[data-copy-text],[data-call],[data-setup-ui],[data-setup-action],[data-ping],[data-retry],[data-rm-img],[data-zoom],#firstSeg button');
    if (!t) return;
    if (t.dataset.rmImg != null) {
      S.pendingImgs.splice(Number(t.dataset.rmImg), 1);
      renderAttachments();
      return;
    }
    if (t.dataset.zoom) {
      $('#lightboxImg').src = t.dataset.zoom;
      $('#lightbox').hidden = false;
      return;
    }
    if (t.dataset.retry) {
      const k = t.dataset.retry;
      t.disabled = true;
      post('/api/action', { action: 'trigger', agent: k })
        .then(() => toast(`正在重新触发 ${agentName(k)}…`, 'info'))
        .catch((err) => toast(`重试失败：${err.message}`, 'err'));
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
    if (t.dataset.setupAction) {
      const action = t.dataset.setupAction;
      if (action === 'gemini_main_setup' && t.dataset.extPath) {
        copyText(t.dataset.extPath, '扩展已预配置并复制路径！在扩展页点「加载解压缩的扩展」后 Ctrl+V 回车即可');
      }
      post('/api/setup/action', { action })
        .then(() => {
          if (action === 'gemini_main_setup') return;
          toast(
            action === 'muse_login'
              ? '已弹出独立登录窗口，完成 Meta 登录后会自动验证并关闭'
              : action === 'gemini_launch'
                ? '已启动预装扩展的 Gemini 浏览器，几秒后自动变绿（首次请登录 Google）'
                : action === 'napcat_docker_up'
                  ? '正在用 Docker 拉起双 NapCat 容器（首次需拉取镜像），就绪后直接点扫码登录即可'
                  : action === 'napcat_docker_down'
                    ? '已停止 Docker 双 NapCat 容器'
                    : '操作已触发',
            'ok',
            4200,
          );
        })
        .catch((err) => toast(err.message, 'warn', 5500));
      return;
    }
    if (t.dataset.insert != null) {
      insertText(t.dataset.insert);
      closeDrawers();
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
      $('#firstSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === t));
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
  $('#debounce').oninput = paintSlider;
  $('#debounce').onchange = (e) => patchRouting({ debounce_ms: Number(e.target.value) }, `消息防抖：${$('#debounceVal').textContent}`);
  $('#exportBtn').onclick = () => {
    const rows = S.transcript.filter((m) => m.role !== 'system');
    if (!rows.length) return toast('当前没有可导出的聊天记录', 'warn');
    const mdDoc = [
      `# QQ 三人群聊记录（群 ${S.state?.qq?.group_id || ''}）`,
      `导出时间：${fullTime(Date.now())}`,
      '',
      ...rows.map((m) => {
        const imgs = (m.images || []).map((im) => `\n![${im.filename || '图片'}](${im.url})`).join('');
        return `### ${m.senderName} · ${fullTime(m.timestamp)}\n${m.text || ''}${imgs}\n`;
      }),
    ].join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([mdDoc], { type: 'text/markdown;charset=utf-8' }));
    a.download = `qq-group-chat-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`已导出 ${rows.length} 条聊天记录`, 'ok');
  };
  $('#clearChatBtn').onclick = () => {
    if (!confirm('确定清空当前展示和本地保存的聊天记录吗？')) return;
    post('/api/setup/action', { action: 'clear_chat' })
      .then(() => { renderTranscript([]); toast('已清空聊天记录', 'ok'); })
      .catch((err) => toast(`清空失败：${err.message}`, 'err'));
  };
  $('#resetBtn').onclick = () =>
    post('/api/action', { action: 'reset' })
      .then(() => toast('已重置互聊轮数与未读队列', 'ok'))
      .catch((err) => toast(`重置失败：${err.message}`, 'err'));
  $('#shutdownBtn').onclick = () => {
    if (!confirm('确定关闭 QQ 三人 Agent 小群中枢及本地桥接服务吗？')) return;
    post('/api/shutdown', {})
      .then(() => toast('中枢与本地桥接已关闭，可关闭此标签页', 'warn', 6000))
      .catch((err) => toast(`关闭失败：${err.message}`, 'err'));
  };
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
  $('#logSearch').oninput = (e) => { S.logQuery = e.target.value; renderLogs(); };
  $('#logCopy').onclick = () => {
    const txt = filteredLogs()
      .map((e) => `[${fullTime(e.ts)}] [${e.level.toUpperCase()}] [${e.scope}] ${e.message}${e.detail ? ' | ' + e.detail : ''}`)
      .join('\n');
    copyText(txt || '(空)', '已复制当前日志');
  };
  $('#themeBtn').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  $('#logToggle').onclick = () => setLogs(!S.showLogs);
  $('#openLeft').onclick = () => openDrawer('left');
  $('#openRight').onclick = () => openDrawer('right');
  $('#scrim').onclick = closeDrawers;

  // Scroll / jump
  el.feed.addEventListener(
    'scroll',
    () => {
      if (S.unseen && nearBottom()) {
        S.unseen = 0;
        updateJump();
      }
    },
    { passive: true },
  );
  el.jump.onclick = () => {
    S.unseen = 0;
    updateJump();
    scrollBottom(true);
  };

  // Global keys
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
    if (e.key === 'Escape') { closeDrawers(); closeSettings(); closeLogs(); closeSetup(); $('#lightbox').hidden = true; }
    if (!typing && e.key === '/' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      el.input.focus();
      if (!el.input.value) {
        el.input.value = '/';
        syncSend();
        updatePalette();
      }
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      S.hiddenUnread = 0;
      document.title = BASE_TITLE;
    }
  });
}

bind();
connect();
