import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/web/app.js', import.meta.url), 'utf8');
function fixture() {
  function node(id, ...classes) {
    const names = new Set(classes), attrs = new Map();
    return { id, inert: false, classList: {
      contains: name => names.has(name), add: name => names.add(name), remove: name => names.delete(name),
      toggle(name) { if (names.delete(name)) return false; names.add(name); return true; },
    }, setAttribute: (k, v) => attrs.set(k, v), getAttribute: k => attrs.get(k) || id,
    removeAttribute: k => attrs.delete(k), focus() {}, };
  }
  const left = node('railLeft', 'docked'), right = node('railRight', 'docked'), chat = node('chat');
  const panel = node('historySearchPanel'), backdrop = node('historySearchBackdrop'), scrim = node('scrim');
  const leftToggle = node('openLeft'), rightToggle = node('openRight'), close = node('close');
  const nodes = { railLeft: left, railRight: right, historySearchBackdrop: backdrop, scrim, openLeft: leftToggle, openRight: rightToggle };
  const media = [{ matches: false }, { matches: false }];
  let open = false;
  const settings = new Map(), el = { app: { children: [left, chat, right, panel, backdrop] }, search: panel };
  const ctx = vm.createContext({ el, $: selector => nodes[selector.slice(1)] || close,
    matchMedia: query => query.includes('839') ? media[0] : media[1],
    preference: (k, v) => settings.set(k, v),
    historySearch: { isOpen: () => open, close() { open = false; ctx.syncSearchLayout(false); } } });
  vm.runInContext(source.slice(source.indexOf('const sidebars = ['), source.indexOf('function bindSidebars()')), ctx);
  const sidebar = index => vm.runInContext('sidebars[' + index + ']', ctx);
  return { ctx, left, right, chat, panel, backdrop, rightToggle, media, settings, sidebar,
    open() { open = true; ctx.syncSearchLayout(true); }, close() { open = false; ctx.syncSearchLayout(false); },
    isOpen: () => open };
}

test('branded desktop docks and search share the right slot without changing saved sidebar preferences', () => {
  const f = fixture();
  f.open();
  assert.equal(f.rightToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(f.right.classList.contains('docked'), true);
  assert.equal(f.chat.inert, false);
  f.ctx.toggleSidebar(f.sidebar(0));
  assert.equal(f.left.classList.contains('docked'), false);
  assert.equal(f.isOpen(), true);
  f.ctx.toggleSidebar(f.sidebar(1));
  assert.equal(f.isOpen(), false);
  assert.equal(f.right.classList.contains('docked'), true);
  assert.equal(f.rightToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(f.settings.get('dwell-controls'), 'true');
});

test('compact search modal isolates background, restores it on resize/close, and never overlaps drawers', () => {
  const f = fixture();
  f.media[1].matches = true;
  f.ctx.toggleSidebar(f.sidebar(1));
  assert.equal(f.right.classList.contains('open'), true);
  f.open();
  assert.equal(f.right.classList.contains('open'), false);
  assert.equal(f.chat.inert, true);
  assert.equal(f.panel.getAttribute('aria-modal'), 'true');
  assert.equal(f.panel.inert, false);
  assert.equal(f.backdrop.inert, false);
  f.media[1].matches = false;
  f.ctx.syncSearchLayout(true);
  assert.equal(f.chat.inert, false);
  assert.equal(f.panel.getAttribute('role'), 'search');
  f.media[1].matches = true;
  f.ctx.syncSearchLayout(true);
  f.close();
  assert.equal(f.chat.inert, false);
  assert.equal(f.right.inert, false);
});

test('served branding layout retains the same search entry point and a flex-based dock', async () => {
  const html = await readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
  const css = await readFile(new URL('../src/web/history-search.css', import.meta.url), 'utf8');
  assert.match(html, /id="searchBtn"[^>]+aria-controls="historySearchPanel"/);
  assert.match(html, /id="searchBtn"[^>]*>.*?<kbd>Ctrl K<\/kbd>/);
  assert.match(html, /id="openRight"[^>]+aria-controls="railRight"/);
  assert.match(html, /class="rail rail-left docked"/);
  assert.match(css, /flex: none; width: clamp\(320px, 28vw, 420px\)/);
  assert.doesNotMatch(css, /\.app\.history-search-open\s*\{\s*grid-template-columns/);
});


test('search scope is unavailable until the reconnected stream provides a trusted current state', () => {
  const S = { state: { qq: { owner_qq: 1, group_id: 2 } }, historyScope: '1:2',
    historyEnabled: true, historyVersion: 4, ready: true, sse: 'open' };
  const ctx = vm.createContext({ S, composerScope: qq => ({ ownerQq: qq.owner_qq, groupId: qq.group_id }),
    scopeKey: qq => qq.owner_qq + ':' + qq.group_id, ownerName: () => 'Owner', agentsOf: () => [] });
  vm.runInContext(source.slice(source.indexOf('function searchScope()'), source.indexOf('function renderTyping()')), ctx);
  assert.equal(ctx.searchScope().historyVersion, 4);
  S.ready = false; S.sse = 'reconnecting';
  assert.equal(ctx.searchScope(), null);
  S.sse = 'open';
  assert.equal(ctx.searchScope(), null);
  S.ready = true; S.historyVersion = 5;
  assert.equal(ctx.searchScope().historyVersion, 5);
});
