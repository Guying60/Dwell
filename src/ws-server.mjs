import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024; // 16 MiB guard

/**
 * Minimal, zero-dependency RFC 6455 WebSocket connection wrapper.
 */
export class SimpleWsConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.readyState = 'OPEN'; // OPEN | CLOSING | CLOSED
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._cleanup('close'));
    socket.on('error', (err) => {
      this.emit('error', err);
      this._cleanup('error');
    });
  }

  feedInitialData(head) {
    if (head && head.length > 0) {
      this._onData(head);
    }
  }

  send(data) {
    if (this.readyState !== 'OPEN') return false;
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    const opcode = typeof data === 'string' ? 0x1 : 0x2;
    return this._writeFrame(opcode, payload);
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.readyState !== 'OPEN') return false;
    return this._writeFrame(0x9, Buffer.from(payload));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 'CLOSED') return;
    this.readyState = 'CLOSING';
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this._writeFrame(0x8, payload);
    } catch {
      // Ignore write error on closing socket
    }
    try {
      this.socket.end();
    } catch {
      // Ignore
    }
    this._cleanup('close');
  }

  _writeFrame(opcode, payload) {
    if (this.socket.destroyed) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
    return true;
  }

  _onData(chunk) {
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 2) {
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
    // Control frames
    if (opcode === 0x8) {
      // Close frame
      this.close(1000);
      return;
    }
    if (opcode === 0x9) {
      // Ping -> respond with Pong
      this._writeFrame(0xA, payload);
      return;
    }
    if (opcode === 0xA) {
      // Pong
      this.emit('pong', payload);
      return;
    }

    // Data frames (text=0x1, binary=0x2, continuation=0x0)
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this._emitMessage(opcode, payload);
      } else {
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
      }
      return;
    }

    if (opcode === 0x0 && this._fragOpcode !== null) {
      this._fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragChunks);
        const op = this._fragOpcode;
        this._fragOpcode = null;
        this._fragChunks = [];
        this._emitMessage(op, full);
      }
    }
  }

  _emitMessage(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('message', payload.toString('utf8'));
    } else {
      this.emit('message', payload);
    }
  }

  _cleanup() {
    if (this.readyState === 'CLOSED') return;
    this.readyState = 'CLOSED';
    this.emit('close');
  }
}

/**
 * Accepts an HTTP upgrade request and returns a SimpleWsConnection.
 */
export function acceptWebSocketUpgrade(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key || typeof key !== 'string') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key.trim() + WS_GUID)
    .digest('base64');

  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n');

  socket.write(headers);
  const conn = new SimpleWsConnection(socket, req);
  conn.feedInitialData(head);
  return conn;
}

/**
 * Validates OneBot v11 access_token from Authorization header or query string.
 */
export function verifyOneBotToken(req, expectedToken) {
  if (!expectedToken) return true;
  const auth = req.headers['authorization'];
  if (typeof auth === 'string') {
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (token === expectedToken) return true;
  }
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.searchParams.get('access_token') === expectedToken) {
      return true;
    }
  } catch {
    // Ignore malformed URL
  }
  return false;
}
