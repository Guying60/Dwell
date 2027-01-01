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
  lines.push(tab.url ? `当前标签页：${tab.url}` : '未检测到打开的 Gemini 标签页');
  lines.push(`模式：${tab.pageMode || 'unknown'} · 状态：${tab.authState || 'UNKNOWN'}`);
  if (st.pendingApprovals > 0) lines.push(`待审批项：${st.pendingApprovals} 条`);
  if (!st.connected && st.lastError) lines.push(`提示：${st.lastError}`);
  $('tabInfo').textContent = lines.join('\n');
  $('tabInfo').style.whiteSpace = 'pre-line';

  if (st.config) {
    $('enabled').checked = Boolean(st.config.enabled);
    $('wsUrl').value = st.config.wsUrl || '';
    $('token').value = st.config.token || '';
    $('preferMode').value = st.config.preferMode === 'app' ? 'app' : 'agent';
  }
}

async function refresh() {
  const st = await chrome.runtime.sendMessage({ type: 'POPUP_GET_STATUS' });
  renderStatus(st);
}

$('saveBtn').addEventListener('click', async () => {
  showMsg('正在保存…');
  const res = await chrome.runtime.sendMessage({
    type: 'POPUP_SAVE_CONFIG',
    config: {
      enabled: $('enabled').checked,
      wsUrl: $('wsUrl').value.trim(),
      token: $('token').value.trim(),
      preferMode: $('preferMode').value,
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
  const res = await chrome.runtime.sendMessage({ type: 'POPUP_OPEN_AGENT' });
  if (res?.ok) showMsg('已打开 Gemini Agent');
  else showMsg(res?.error || '打开失败', true);
});

refresh();
