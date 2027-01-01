import { pipeline } from 'node:stream/promises';
import { diagnostic, logger } from './logger.mjs';

const MEDIA_ID = /^[a-zA-Z0-9_-]+\.(?:png|jpg|gif|webp)$/;
const mdLabel = value => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[\\[\]<>`*_#!]/g, '\\$&');
const fullTime = value => new Date(value).toLocaleString('zh-CN', { hour12: false });

export async function streamHistoryExport(res, store, scope, origin) {
  const now = new Date();
  let count = 0, imageCount = 0;
  const entries = store.exportEntries(scope);
  async function* markdown() {
    yield `# QQ 三人群聊记录（群 ${scope.groupId}）\n导出时间：${fullTime(now)}\n\n图片以本地链接保留，需要中枢服务和原图片文件；未嵌入图片数据。\n\n`;
    for await (const message of entries) {
      if (message.role === 'system') continue;
      const images = (Array.isArray(message.images) ? message.images : []).flatMap(image => {
        if (!image || typeof image.id !== 'string' || !MEDIA_ID.test(image.id) || image.url !== `/api/media/${image.id}`) return [];
        const url = new URL(`/api/media/${encodeURIComponent(image.id)}`, origin).href;
        return [`![${mdLabel(image.filename || '图片')}](${url})`];
      });
      count++;
      imageCount += images.length;
      yield `### ${mdLabel(message.senderName || message.role || '消息')} · ${fullTime(message.timestamp)}\n${message.text || ''}${images.length ? '\n' + images.join('\n') : ''}\n\n`;
    }
  }
  res.writeHead(200, {
    'Content-Type': 'text/markdown;charset=utf-8',
    'Content-Disposition': `attachment; filename="qq-group-chat-${now.toISOString().slice(0, 10)}.md"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  try {
    await pipeline(markdown(), res);
    logger.info('history', diagnostic('HISTORY_EXPORT', { result: 'completed', count, imageCount, elapsedMs: Date.now() - now.getTime() }));
  } catch (err) {
    logger.warn('history', diagnostic('HISTORY_EXPORT', { result: 'failed', reasonCode: 'STREAM_ABORTED', count, elapsedMs: Date.now() - now.getTime() }));
    throw err;
  }
}
