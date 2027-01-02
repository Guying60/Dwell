import { composerScope } from './composer-draft.js';

const actions = {
  clear: { path: '/api/setup/action', body: { action: 'clear_chat' } },
  reset: { path: '/api/action', body: { action: 'reset' } },
  shutdown: { path: '/api/shutdown', body: {} },
};

export function controlBlocker(action, state) {
  const blockers = state?.runtime?.control_blockers;
  if (blockers && Object.hasOwn(blockers, action)) return blockers[action];
  if (state?.approvals?.length) return '还有等待处理的授权，请先完成或取消授权';
  if (Object.values(state?.agents || {}).some(a => a.busy || a.replying || a.reloading_extension)) return 'AI 或桥接正在处理任务，请等当前任务结束';
  return action === 'reset' ? null : state?.runtime?.extension_reload_blocker || null;
}

export function controlPrompt(action, state, { blocker = null } = {}) {
  const scope = composerScope(state?.qq);
  const unread = Object.values(state?.agents || {}).reduce((n,a) => n + (Number(a.unread_count) || 0), 0);
  const uncertain = (state?.transcript || []).some(m => Object.values(m.deliveries || {}).some(d => d.state === 'unknown' && !['completed','silent','approval','skipped'].includes(d.reply)));
  const warning = uncertain ? '\n当前可见历史中还有结果未确认的提交，请先核对原网页；本操作不会重新发送。' : '';
  if (action === 'clear') return `确定清空群 ${scope?.groupId} 的本地聊天历史？\n\n将删除该群在中枢保存的历史及逐条送达/重试记录，无法通过中枢撤销。首次迁移的旧备份、图片文件和未读队列不会一并删除；如有未读上下文，须先单独重置。${unread ? `\n当前各 Agent 合计还有 ${unread} 项未读上下文。` : ''}${warning}`;
  if (action === 'reset') return `确定重置群 ${scope?.groupId} 的互聊轮数与未读队列？\n\n将把互聊轮数归零、取消待调度的回合，并丢弃各 Agent 合计 ${unread} 项未读上下文。现有聊天历史及图片不删除；明确未发送的原消息保留单条重试。正在生成中的回合不能直接重置。${warning}`;
  if (action === 'shutdown') {
    if (blocker) {
      return `当前仍有任务正在处理：${blocker}\n\n确定要强制关闭中枢及本地桥接服务吗？\n强制退出将中断当前任务、断开两路 QQ 连接并停止自动回复，需自行重新启动；不会关闭浏览器、退出 QQ 小号或删除历史。${unread ? `\n当前各 Agent 合计还有 ${unread} 项未读上下文不会自动继续发送。` : ''}${warning}`;
    }
    return `确定关闭中枢及本地桥接服务？\n\n会断开两路 QQ 连接并停止自动回复，需自行重新启动；不会关闭浏览器、退出 QQ 小号或删除历史。${unread ? `\n当前各 Agent 合计还有 ${unread} 项未读上下文不会自动继续发送。` : ''}\n如果此时有新消息或授权正在处理，将再次提示是否强制退出。${warning}`;
  }
  throw new Error('未知危险操作');
}

// Cancel is purely local. Only an explicit confirmation requests a fresh single-use
// server challenge; even a stale or directly replayed request cannot perform the action.
export async function runConfirmedControl(action, state, { confirm, post }) {
  const config = actions[action], scope = composerScope(state?.qq);
  if (!config || !scope) throw new Error('当前群聊未就绪');
  const execute = async (force = false) => {
    const confirmBody = force ? { action, scope, force: true } : { action, scope };
    const grant = await post('/api/control/confirm', confirmBody, { 'X-Dwell-Action': 'control-confirm' });
    if (grant?.ok !== true || typeof grant.challenge !== 'string' || !grant.challenge) throw new Error('未取得有效确认，请重试');
    const res = await post(config.path, { ...config.body, challenge: grant.challenge }, { 'X-Dwell-Action': `control-${action}` });
    return force ? { ...res, forced: true } : res;
  };
  const blocker = controlBlocker(action, state);
  if (blocker) {
    if (action !== 'shutdown' || blocker === '中枢正在关闭') throw new Error(blocker);
    if (!confirm(controlPrompt(action, state, { blocker }))) return { cancelled: true };
    return execute(true);
  }
  if (!confirm(controlPrompt(action, state))) return { cancelled: true };
  try {
    return await execute(false);
  } catch (err) {
    if (action === 'shutdown' && err?.status === 409 && err.message && err.message !== '中枢正在关闭') {
      if (!confirm(controlPrompt(action, state, { blocker: err.message }))) return { cancelled: true };
      return execute(true);
    }
    throw err;
  }
}
