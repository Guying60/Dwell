const reasons = {
  RELOAD_BOUND_MISSING: '未找到原标签页，请先打开页面',
  RELOAD_BOUND_CHANGED: '原标签页已变化，请确认原页面',
  RELOAD_TAB_FROZEN: '标签页已被浏览器冻结，请先恢复原标签页',
  RELOAD_TAB_DISCARDED: '标签页已被浏览器丢弃，请先恢复原标签页',
  RELOAD_TAB_LOADING: '标签页仍在加载，请稍后重试',
  RELOAD_CONTENT_UNKNOWN: '无法确认页面脚本已就绪，请先保存草稿并检查原标签页',
  RELOAD_CONTENT_NOT_READY: '编辑区未就绪，无法安全确认无草稿',
  RELOAD_DRAFT: '编辑区检测到未发出的文字或附件，请先确认草稿',
  RELOAD_ACTIVE_TURN: '正在处理任务，请等待完成',
  RELOAD_APPROVAL: '有待处理的授权，请先处理',
  RELOAD_GENERATING: '正在生成回复，请等待完成',
  RELOAD_PENDING: '扩展正在重载，请稍后重试',
  RELOAD_BINDING_RECOVERY: '上次扩展重载尚未恢复，请先保存草稿并检查原标签页',
  RELOAD_CHECK_TIMEOUT: '页面检查超时，请先恢复原标签页',
  RELOAD_RPC_REFUSED: '扩展拒绝重载，无法确认原页面状态',
  RELOAD_RPC_TIMEOUT: '未收到确定的重载回执，请稍后检查连接状态，勿重复重载',
  RELOAD_DAEMON_BUSY: '有任务或审批正在处理，暂不重载',
  RELOAD_EXTENSION_DISCONNECTED: '扩展未连接或连接已断开，请检查重载状态',
};
export function reloadReason(value, fallback = 'RELOAD_RPC_REFUSED') {
  return typeof value === 'string' && Object.hasOwn(reasons, value) ? value : fallback;
}
export function reloadReasonMessage(agent, code) {
  return (agent === 'muse' ? 'Muse' : 'Gemini') + '：' + reasons[reloadReason(code)];
}
export function safeReloadDiagnostic(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (['preflight','first','confirm','accepted','recovery','release'].includes(raw.checkStage)) out.checkStage = raw.checkStage;
  for (const key of ['draftText','ready','busy','active','frozen','discarded','hidden','focused','tabLoading']) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  for (const key of ['draftFiles','draftPreviews','editorCount']) {
    if (Number.isSafeInteger(raw[key]) && raw[key] >= 0 && raw[key] <= 10000) out[key] = raw[key];
  }
  return out;
}
export function reloadAckFields(msg) {
  const accepted = msg.ok !== false && msg.data?.accepted === true;
  return { accepted, ...(!accepted ? { reasonCode: reloadReason(msg.data?.reasonCode) } : {}),
    ...safeReloadDiagnostic(msg.data?.diagnostic) };
}
export function reloadFailure(agent, data) {
  const reasonCode = reloadReason(data?.reasonCode);
  const code = ['RELOAD_BUSY','RELOAD_MANUAL_REFRESH','RELOAD_UNAVAILABLE'].includes(data?.code) ? data.code : 'RELOAD_UNAVAILABLE';
  return { statusCode: code === 'RELOAD_BUSY' ? 409 : 503,
    error: { code, reasonCode, message: reloadReasonMessage(agent, reasonCode), diagnostic: safeReloadDiagnostic(data?.diagnostic) } };
}
