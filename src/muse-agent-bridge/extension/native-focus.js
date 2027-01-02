// An owned, task-scoped CDP session. No page/network data or generic CDP RPC.
const COMMAND = 'Emulation.setFocusEmulationEnabled';
const HARD_LIMIT = 420000;

export function createNativeFocus({ chrome, enabled, current, diagnose, onUserStop, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const leases = new Map();
  let session = null, queue = Promise.resolve(), timer = null;
  let status = 'idle';
  const muse = url => { try { return new URL(url).origin === 'https://muse.ai'; } catch { return false; } };
  // Deduplicate skip reasons across repeated focus/timer probes. Bound by recent tasks.
  const reportedSkips = new Map();
  const report = (entry, stage, code, fields = {}) => {
    if (!/^turn_[a-z0-9]+_[a-f0-9]{8}$/.test(entry?.taskId || '')) return;
    if (stage === 'native_focus_skipped') {
      let codes = reportedSkips.get(entry.taskId);
      if (!codes) {
        if (reportedSkips.size >= 30) reportedSkips.delete(reportedSkips.keys().next().value);
        reportedSkips.set(entry.taskId, codes = new Set());
      }
      if (codes.has(code)) return;
      codes.add(code);
    }
    try { diagnose(entry.taskId, stage, { ...(Number.isSafeInteger(entry.tabId) ? {tabId:entry.tabId} : {}), code, ...fields }); } catch {}
  };
  const skip = (entry, code) => report(entry, 'native_focus_skipped', code);
  const invalid = (entry, tab) => !enabled() ? 'FOCUS_DISABLED' : !live(entry) ? 'FOCUS_STALE_TASK' : !tab || tab.discarded || tab.frozen ? 'FOCUS_TARGET_UNAVAILABLE' : 'FOCUS_INVALID_BINDING';
  const live = entry => leases.get(entry.taskId) === entry && entry.expires > now() && enabled() && current(entry);
  const same = (tab, entry) => tab?.id === entry.tabId && tab.url === entry.url && muse(tab.url) && !tab.discarded && !tab.frozen;
  const target = entry => ({ tabId: entry.tabId });
  function bounded(promise, ms) {
    let timeout;
    return Promise.race([promise, new Promise((_, reject) => { timeout = setTimer(() => reject(new Error('FOCUS_TIMEOUT')), ms); })]).finally(() => clearTimer(timeout));
  }
  function prune() {
    for (const entry of leases.values()) if (!live(entry)) { skip(entry, !enabled() ? 'FOCUS_DISABLED' : entry.expires <= now() ? 'FOCUS_EXPIRED' : 'FOCUS_STALE_TASK'); leases.delete(entry.taskId); }
    if (session && now() >= session.deadline) {
      for (const entry of leases.values()) if (entry.tabId === session.tabId) leases.delete(entry.taskId);
    }
  }
  function schedule() {
    clearTimer(timer); timer = null;
    const dates = [...leases.values()].map(x => x.expires);
    if (session && !session.cleanupFailed) dates.push(session.deadline);
    if (dates.length) timer = setTimer(() => { void sync(); }, Math.max(0, Math.min(...dates) - now()));
  }
  async function close(reason) {
    const s = session;
    if (!s || s.detached || s.cleanupFailed || !s.owned) return;
    s.closing = true;
    let reset = !s.attempted;
    // A navigation may have moved this tab off-origin. Detaching the owned
    // Chrome session resets its emulation without sending a CDP command there.
    try {
      const tab = await bounded(chrome.tabs.get(s.tabId), 1000).catch(() => null);
      if (s.attempted && muse(tab?.url) && !s.detached) {
        await bounded(chrome.debugger.sendCommand(target(s), COMMAND, { enabled: false }), 1500);
        reset = true;
      }
    } catch {}
    try {
      if (!s.detached) await bounded(chrome.debugger.detach(target(s)), 3000);
      s.detached = true;
      if (session === s) session = null;
      status = 'idle';
      report(s, 'native_focus_released', reset ? reason : 'FOCUS_DETACH_RESET', {focusReset:reset,focusDetached:true,focusCleanupFailed:false});
    } catch {
      if (s.detached) return;
      s.cleanupFailed = true; status = 'cleanup_failed';
      report(s, 'native_focus_error', 'FOCUS_DETACH_FAILED', {focusReset:reset,focusDetached:false,focusCleanupFailed:true});
      // Never attach a new session while ownership of a prior one is uncertain.
    }
  }
  async function reconcile(reason) {
    prune();
    if (session?.cleanupFailed) { for (const entry of leases.values()) skip(entry, 'FOCUS_CLEANUP_PENDING'); return; }
    const entry = [...leases.values()].find(live);
    if (!entry) { await close(reason); return; }
    if (session && (session.tabId !== entry.tabId || session.url !== entry.url)) await close('FOCUS_BINDING_CHANGED');
    if (session) { skip(entry, session.cleanupFailed ? 'FOCUS_CLEANUP_PENDING' : 'FOCUS_SESSION_REUSED'); return; }
    const api = chrome.debugger;
    if (!api?.attach || !api?.getTargets || !api?.sendCommand || !api?.detach) {
      leases.delete(entry.taskId); status = 'unavailable'; report(entry, 'native_focus_skipped', 'FOCUS_PERMISSION'); return;
    }
    let s;
    try {
      const tab = await chrome.tabs.get(entry.tabId);
      if (!live(entry) || !same(tab, entry)) { skip(entry, invalid(entry,tab)); leases.delete(entry.taskId); return; }
      const win = await chrome.windows.get(tab.windowId).catch(() => null);
      if (tab.active && win?.focused !== false && win?.state !== 'minimized') { status = 'foreground'; skip(entry, 'FOCUS_FOREGROUND'); return; }
      // getTargets is only used to check the matching tab's occupied flag;
      // no other target's URL/title/content is read, recorded or acted on.
      const matching = (await api.getTargets()).filter(t => t.tabId === entry.tabId && t.type === 'page');
      if (matching.length !== 1 || matching[0].attached !== false) {
        leases.delete(entry.taskId); status = 'occupied'; report(entry, 'native_focus_skipped', 'FOCUS_OCCUPIED'); return;
      }
      if (!live(entry)) { skip(entry,invalid(entry,tab)); return; }
      const freshTab = await chrome.tabs.get(entry.tabId);
      if (!same(freshTab, entry)) { skip(entry,invalid(entry,freshTab)); return; }
      s = { ...entry, deadline: now() + HARD_LIMIT, owned: false, attempted: false, detached: false, closing: false };
      session = s;
      // Ownership is obtained only after attach succeeds; never detach a failed attach.
      await api.attach(target(s), '1.3');
      s.owned = true;
      if (s.detached || session !== s) return;
      if (!live(entry) || !same(await chrome.tabs.get(entry.tabId), entry)) { await close('FOCUS_CANCELLED'); return; }
      s.attempted = true;
      await bounded(api.sendCommand(target(s), COMMAND, { enabled: true }), 5000);
      if (s.detached || session !== s) return;
      if (!live(entry) || !same(await chrome.tabs.get(entry.tabId), entry)) { await close('FOCUS_CANCELLED'); return; }
      status = 'active'; report(entry, 'native_focus_attached', 'OK');
    } catch {
      leases.delete(entry.taskId);
      status = 'unavailable'; report(entry, 'native_focus_error', s?.owned ? 'FOCUS_ENABLE_FAILED' : 'FOCUS_ATTACH_FAILED');
      if (s?.owned && session === s) await close('FOCUS_ERROR');
      else if (session === s) session = null;
    }
  }
  function sync(reason = 'FOCUS_FINISHED') {
    queue = queue.catch(() => {}).then(() => reconcile(reason)).finally(schedule);
    return queue;
  }
  function removeEntries(match, reason) {
    let changed = false;
    for (const [id, entry] of leases) if (match(entry)) { leases.delete(id); changed = true; }
    return changed ? sync(reason) : queue;
  }
  const manager = {
    begin(taskId, tab, connection, duration) {
      if (!/^turn_[a-z0-9]+_[a-f0-9]{8}$/.test(taskId || '')) return Promise.resolve();
      if (!enabled()) { skip({taskId,tabId:tab?.id},'FOCUS_DISABLED'); return Promise.resolve(); }
      if (!muse(tab?.url) || !Number.isSafeInteger(tab?.id)) { skip({taskId,tabId:tab?.id},'FOCUS_INVALID_BINDING'); return Promise.resolve(); }
      if (leases.has(taskId)) return queue;
      const entry = { taskId, tabId: tab.id, url: tab.url, connection, expires: now() + Math.min(240000, Math.max(1000, Number(duration) || 240000)) };
      leases.set(taskId, entry);
      return sync();
    },
    retainLate(taskId, expires) {
      const entry = leases.get(taskId);
      if (entry) { entry.lateDeadline = Math.min(expires, now() + 180000, session?.deadline ?? Infinity); entry.expires = Math.min(entry.lateDeadline, now() + 12000); schedule(); }
    },
    refreshLate(taskId) {
      const entry = leases.get(taskId);
      if (entry?.lateDeadline && live(entry)) { entry.expires = Math.min(entry.lateDeadline, now() + 12000); schedule(); }
    },
    release(taskId, reason) { return removeEntries(entry => entry.taskId === taskId, reason); },
    releaseTab(tabId, reason) { return removeEntries(entry => entry.tabId === tabId, reason); },
    rebind(tabId, url) { return removeEntries(entry => entry.tabId !== tabId || entry.url !== url, 'FOCUS_BINDING_CHANGED'); },
    releaseAll(reason) { return removeEntries(() => true, reason); },
    refresh() { if (leases.size) return sync(); },
    state() { return { status, tasks: leases.size, owned: Boolean(session?.owned && !session.detached) }; },
  };
  chrome.debugger?.onDetach?.addListener((debuggee, reason) => {
    const s = session;
    if (!s || s.tabId !== debuggee?.tabId) return;
    s.detached = true; session = null; status = 'idle';
    for (const [id, entry] of leases) if (entry.tabId === s.tabId) leases.delete(id);
    report(s, 'native_focus_detached', reason === 'canceled_by_user' ? 'FOCUS_USER_STOP' : 'FOCUS_TARGET_CLOSED');
    if (!s.closing && reason === 'canceled_by_user') onUserStop();
    schedule();
  });
  return manager;
}
