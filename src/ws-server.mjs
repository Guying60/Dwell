import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { logger, diagnostic } from './logger.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_CONTROL_BYTES = 125;

function safeTokenEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Minimal, zero-dependency RFC 6455 WebSocket connection wrapper.
 */
export class SimpleWsConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.connectionId = crypto.randomUUID();
    this.openedAt = Date.now();
    this.readyState = 'OPEN'; // OPEN | CLOSING | CLOSED
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._cleanup());
    socket.on('error', (err) => {
      logger.warn('ws',diagnostic('WS_CONNECTION',{connectionId:this.connectionId,result:'error',reasonCode:'SOCKET_ERROR',elapsedMs:Date.now()-this.openedAt}));
      this._cleanup();
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });
  }

  feedInitialData(head) {
    if (head && head.length > 0) this._onData(head);
  }

  send(data) {
    if (this.readyState !== 'OPEN') return false;
    const isText = typeof data === 'string';
    const payload = isText ? Buffer.from(data, 'utf8') : Buffer.from(data);
    return this._writeFrame(isText ? 0x1 : 0x2, payload);
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.readyState !== 'OPEN') return false;
    const buf = Buffer.from(payload).subarray(0, MAX_CONTROL_BYTES);
    return this._writeFrame(0x9, buf);
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 'CLOSED') return;
    if (code !== 1000) logger.warn('ws',diagnostic('WS_CONNECTION',{connectionId:this.connectionId,stage:'closing',statusCode:code,reasonCode:code===1009?'PAYLOAD_LIMIT':code===1002?'PROTOCOL_ERROR':'CLOSED',elapsedMs:Date.now()-this.openedAt}));
    this.readyState = 'CLOSING';
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, MAX_CONTROL_BYTES - 2);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this._writeFrame(0x8, payload);
      this.socket.end();
    } catch {}
    this._cleanup();
  }

  _writeFrame(opcode, payload) {
    if (this.socket.destroyed) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len <= 0xffff) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
    return true;
  }

  _onData(chunk) {
    if (this.readyState !== 'OPEN') return;
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);

    while (this.readyState === 'OPEN' && this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < offset + 2) return;
        payloadLen = this._buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this._buffer.length < offset + 8) return;
        const bigLen = this._buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || payloadLen > MAX_CONTROL_BYTES)) {
        this.close(1002, 'Invalid control frame');
        return;
      }
      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, 'Message too big');
        return;
      }

      let maskKey = null;
      if (masked) {
        if (this._buffer.length < offset + 4) return;
        maskKey = this._buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if (this._buffer.length < offset + payloadLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      this._buffer.copy(payload, 0, offset, offset + payloadLen);
      this._buffer = this._buffer.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      this.close(1000);
      return;
    }
    if (opcode === 0x9) {
      this._writeFrame(0xA, payload);
      return;
    }
    if (opcode === 0xA) {
      this.emit('pong', payload);
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this._emitMessage(opcode, payload);
      } else {
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
        this._fragBytes = payload.length;
      }
      return;
    }

    if (opcode === 0x0 && this._fragOpcode !== null) {
      this._fragBytes += payload.length;
      if (this._fragBytes > MAX_PAYLOAD_BYTES) {
        this.close(1009, 'Message too big');
        return;
      }
      this._fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragChunks, this._fragBytes);
        const op = this._fragOpcode;
        this._fragOpcode = null;
        this._fragChunks = [];
        this._fragBytes = 0;
        this._emitMessage(op, full);
      }
    }
  }

  _emitMessage(opcode, payload) {
    this.emit('message', opcode === 0x1 ? payload.toString('utf8') : payload);
  }

  _cleanup() {
    if (this.readyState === 'CLOSED') return;
    this.readyState = 'CLOSED';
    logger.debug('ws',diagnostic('WS_CONNECTION',{connectionId:this.connectionId,status:'closed',elapsedMs:Date.now()-this.openedAt}));
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;
    this.emit('close');
  }
}

/**
 * Accepts an HTTP upgrade request and returns a SimpleWsConnection.
 */
export function acceptWebSocketUpgrade(req, socket, head, { protocol = '' } = {}) {
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const key = req.headers['sec-websocket-key'];
  if (upgrade !== 'websocket' || !key || typeof key !== 'string') {
    logger.warn('ws',diagnostic('WS_UPGRADE',{result:'rejected',statusCode:400,reasonCode:'INVALID_HANDSHAKE'}));
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key.trim() + WS_GUID)
    .digest('base64');

  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  if (protocol) lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
  lines.push('\r\n');

  socket.write(lines.join('\r\n'));

  const conn = new SimpleWsConnection(socket, req);
  logger.debug('ws',diagnostic('WS_UPGRADE',{connectionId:conn.connectionId,result:'accepted',statusCode:101}));
  conn.feedInitialData(head);
  return conn;
}

/**
 * Validates OneBot v11 access_token from Authorization header or query string.
 */
export function verifyOneBotToken(req, expectedToken) {
  if (!expectedToken) return true;
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const token = auth.replace(/^(?:Bearer|Token)\s+/i, '').trim();
    if (token && safeTokenEqual(token, expectedToken)) return true;
  }
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const queryToken = url.searchParams.get('access_token');
    if (queryToken && safeTokenEqual(queryToken, expectedToken)) return true;
  } catch {}
  logger.warn('ws',diagnostic('WS_AUTH',{result:'rejected',reasonCode:'INVALID_TOKEN'}));
  return false;
}
