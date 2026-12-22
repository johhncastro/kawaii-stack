// TUI-side IPC client: request/response with ids, event fanout, heartbeat
// watchdog (daemon snapshots every 2s; >5s of silence = daemon gone), and
// a 1s auto-reconnect loop.

import net from 'node:net';
import { EventEmitter } from 'node:events';
import { PIPE_PATH, writeMsg, makeLineParser } from '../protocol.js';

export class IpcClient extends EventEmitter {
  constructor({ pipePath = PIPE_PATH } = {}) {
    super();
    this.pipePath = pipePath;
    this.stopped = false;
    this.sock = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connected = false;
    this.lastBeat = 0;
    this._reconnectTimer = null;
    this._beatTimer = null;
  }

  // A client is single-use: after stop(), make a new one.
  start() {
    if (this.stopped) throw new Error('this IpcClient was stopped and cannot be started again');
    this._connect();
    this._beatTimer = setInterval(() => {
      if (this.connected && Date.now() - this.lastBeat > 5000) this._drop();
    }, 1000);
  }

  stop() {
    this.stopped = true;
    clearInterval(this._beatTimer);
    clearTimeout(this._reconnectTimer);
    if (this.sock) { try { this.sock.destroy(); } catch { /* gone */ } }
  }

  _connect() {
    const sock = net.connect(this.pipePath);
    sock.setEncoding('utf8');
    this.sock = sock;
    sock.on('connect', () => {
      this.connected = true;
      this.lastBeat = Date.now();
      this.emit('online');
      this.request('subscribe').catch(() => {});
    });
    sock.on('data', makeLineParser(msg => {
      if (msg.ev === 'snapshot') this.lastBeat = Date.now();
      if (msg.id && this.pending.has(msg.id)) {
        const res = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        res(msg);
      } else if (msg.ev) {
        this.emit(msg.ev, msg);
      }
    }));
    sock.on('error', () => {});
    sock.on('close', () => this._drop());
  }

  _drop() {
    if (this.sock) { try { this.sock.destroy(); } catch { /* gone */ } this.sock = null; }
    const pending = [...this.pending.values()];
    this.pending.clear();
    const wasConnected = this.connected;
    this.connected = false;
    if (!this.stopped && !this._reconnectTimer) {
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        this._connect();
      }, 1000);
    }
    for (const res of pending) res({ ok: false, error: 'disconnected' });
    if (wasConnected) this.emit('offline');
  }

  // onReply runs once, before the promise resolves. For a real reply that is
  // while the reply is parsed, ahead of any message that follows it. If it
  // throws, the error surfaces as an uncaught exception after the client is done.
  request(cmd, extra = {}, timeoutMs = 120000, onReply = null) {
    return new Promise(resolve => {
      const done = msg => {
        try {
          if (onReply) onReply(msg);
        } catch (e) {
          setImmediate(() => { throw e; });
        } finally {
          resolve(msg);
        }
      };
      if (!this.sock) { done({ ok: false, error: 'not connected' }); return; }
      const id = this.nextId++;
      this.pending.set(id, done);
      writeMsg(this.sock, { id, cmd, ...extra });
      if (timeoutMs) {
        const t = setTimeout(() => {
          if (this.pending.has(id)) {
            this.pending.delete(id);
            done({ ok: false, error: 'request timed out' });
          }
        }, timeoutMs);
        if (t.unref) t.unref();
      }
    });
  }
}
