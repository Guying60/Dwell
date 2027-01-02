const $ = (id) => document.getElementById(id);

function showMsg(text, isErr = false) {
  const el = $('msg');
  el.textContent = text;
  el.className = isErr ? 'msg err' : 'msg';
}

function renderStatus(st) {
  if (!st) return;
  const badge = $('statusBadge');
  badge.textContent = st.connected ? '已连通' : '未连接';
  badge.className = st.connected ? 'badge ok' : 'badge err';

  const tab = st.activeTabInfo || {};
  const lines = [];
  lines.push(tab.url ? `当前标签页：${tab.url}` : '未检测到打开的 Muse 标签页');
  lines.push(`登录状态：${tab.authState || 'UNKNOWN'}`);
  if (st.pendingApprovals > 0) lines.push(`待审批项：${st.pendingApprovals} 条`);
  if (st.lastError) lines.push(`提示：${st.lastError}`);
  $('tabInfo').textContent = lines.join('\n');
  $('tabInfo').style.whiteSpace = 'pre-line';

  $('nativeFocusEnabled').checked = st.nativeFocusEnabled !== false;
  const focus = st.nativeFocus?.status;
  const focusText = {active:'任务中：原生焦点模拟开启',foreground:'前台任务：无需开启',occupied:'原标签已有调试会话，未接管',unavailable:'原生焦点模拟不可用，本轮保留原流程',cleanup_failed:'调试会话结束未确认，请关闭浏览器调试提示条',idle:'空闲：未使用调试会话'};
  $('focusStatus').textContent = st.nativeFocusEnabled === false ? '已停用焦点模拟' : (focusText[focus] || '等待任务，仅 Muse 标签使用');
  if (st.config) {
    $('enabled').checked = Boolean(st.config.enabled);
    $('wsUrl').value = st.config.wsUrl || '';
    $('token').value = st.config.token || '';
  }
}

async function refresh() {
  const st = await chrome.runtime.sendMessage({ type: 'POPUP_GET_STATUS' });
  renderStatus(st);
}

$('nativeFocusEnabled').addEventListener('change', async () => {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'POPUP_NATIVE_FOCUS', enabled: $('nativeFocusEnabled').checked });
    if (!res?.ok) throw new Error('设置未保存');
    renderStatus(res.status);
  } catch { showMsg('焦点模拟设置未保存', true); await refresh(); }
});

$('saveBtn').addEventListener('click', async () => {
  showMsg('正在保存…');
  const res = await chrome.runtime.sendMessage({
    type: 'POPUP_SAVE_CONFIG',
    config: {
      enabled: $('enabled').checked,
      wsUrl: $('wsUrl').value.trim(),
      token: $('token').value.trim(),
    },
  });
  if (res?.ok) {
    renderStatus(res.status);
    showMsg('已保存并尝试重连');
    setTimeout(refresh, 1000);
  } else {
    showMsg(res?.error || '保存失败', true);
  }
});

$('openBtn').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'POPUP_OPEN_MUSE' });
  if (res?.ok) showMsg('已打开 Meta Muse');
  else showMsg(res?.error || '打开失败', true);
});

refresh();
