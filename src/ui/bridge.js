// Live core of the UI server: one daemon connection for states and actions,
// plus one per open log view. The rules themselves are in state.js.

import { EventEmitter } from 'node:events';
import { IpcClient } from '../tui/ipc-client.js';
import { viewOf, summarize, checkAction, judgeReply, judgeState } from './state.js';

const ACTION_TIMEOUT_MS = 30 * 60 * 1000; // a build can take minutes
const LOG_LINES = 200;
const LINE_MAX = 4000;

const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]+[0-~])/g;
const CONTROLS = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g; // all but tab

export function cleanLine(text) {
  const clean = text.replace(ESCAPES, '').replace(CONTROLS, '');
  return clean.length > LINE_MAX ? clean.slice(0, LINE_MAX) + ' [cut]' : clean;
}

// Emits 'state' (same object as current()) on every change. Like its client,
// a bridge is single-use.
export class Bridge extends EventEmitter {
  constructor({ pipePath, domains }) {
    super();
    // IpcClient would fall back to the live daemon.
    if (!pipePath) throw new Error('Bridge needs a pipePath');
    this.pipePath = pipePath;
    this.domains = domains;
    this.online = false;       // connected, and the first snapshot has arrived
    this.statuses = new Map(); // id -> latest daemon status, in the daemon's order
    this.actions = new Map();  // id -> latest action
    this.lastN = 0;
    this.pending = new Set();  // ids waiting for the daemon's reply
    this.watched = new Set();  // ids whose next states decide the outcome
    this.logClients = new Set();

    this.client = new IpcClient({ pipePath });
    this.client.on('snapshot', ({ services }) => {
      this.online = true;
      this.statuses = new Map(services.map(s => [s.id, s]));
      for (const id of this.watched) this._judge(id);
      this._changed();
    });
    this.client.on('svc', ({ service }) => {
      this.statuses.set(service.id, service);
      if (this.watched.has(service.id)) this._judge(service.id);
      this._changed();
    });
    // By now the client has already answered every pending action itself.
    this.client.on('offline', () => {
      this.online = false;
      for (const id of this.watched) this._unknown(id);
      this._changed();
    });
  }

  start() {
    this.client.start();
  }

  stop() {
    this.client.stop();
    for (const client of this.logClients) client.stop();
  }

  current() {
    const services = [...this.statuses.values()].map(s => viewOf(s, this.domains.get(s.id)));
    return {
      online: this.online,
      services,
      summary: summarize(services),
      actions: [...this.actions.values()],
    };
  }

  has(id) {
    return this.statuses.has(id);
  }

  // Returns at once. The result arrives later, in the state's actions.
  act(id, action) {
    const refuse = (status, reason) => ({ ok: false, status, reason });
    if (!this.online) return refuse(503, "Can't reach the kawaii-stack daemon");
    const status = this.statuses.get(id);
    if (!status) return refuse(404, 'Unknown service');
    const check = checkAction(status, action, this.pending.has(id));
    if (!check.ok) return refuse(409, check.reason);

    this.watched.delete(id); // this action replaces the one being watched
    this.pending.add(id);
    this.actions.set(id, { n: ++this.lastN, id, action, phase: 'working', message: '' });
    this.client.request(check.cmd, { svc: id }, ACTION_TIMEOUT_MS, reply => {
      this.pending.delete(id);
      const verdict = judgeReply(action, reply, !!status.pid);
      if (verdict === 'watch') {
        this.watched.add(id);
        this._judge(id);
      } else if (verdict === 'unknown') {
        this._unknown(id);
      } else if (verdict === 'done') {
        this._finish(id, 'done');
      } else {
        this._finish(id, 'failed', verdict.failed);
      }
      this._changed();
    });
    this._changed();
    return { ok: true };
  }

  // Follows a service's log on its own connection until close() is called.
  // onReset gets the last lines on every (re)connect, onLine each later one.
  openLog(id, { onReset, onLine }) {
    const client = new IpcClient({ pipePath: this.pipePath });
    let live = false; // the tail has arrived, so later lines are new
    client.on('online', () => {
      client.request('logs.follow', { svc: id });
      client.request('logs.tail', { svc: id, lines: LOG_LINES }, undefined, reply => {
        if (!client.connected) return; // lost, not refused: the next connect asks again
        live = true;
        onReset(reply.ok ? reply.data.lines.map(cleanLine) : []);
      });
    });
    client.on('log', ({ line }) => {
      // Lines parsed from the same chunk still arrive after close().
      if (live && !client.stopped) onLine(cleanLine(line));
    });
    client.on('offline', () => { live = false; });
    this.logClients.add(client);
    client.start();
    return () => {
      client.stop();
      this.logClients.delete(client);
    };
  }

  // ---- internals ------------------------------------------------------

  _judge(id) {
    const status = this.statuses.get(id);
    const verdict = judgeState(status);
    if (verdict === 'done') this._finish(id, 'done');
    if (verdict === 'failed') this._finish(id, 'failed', `Did not come up: ${viewOf(status).label}`);
  }

  _unknown(id) {
    this._finish(id, 'unknown', 'Outcome unknown. The daemon did not reply.');
  }

  _finish(id, phase, message = '') {
    this.watched.delete(id);
    this.actions.set(id, { ...this.actions.get(id), phase, message });
  }

  _changed() {
    this.emit('state', this.current());
  }
}
