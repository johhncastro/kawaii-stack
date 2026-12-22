// The web UI's server: pages, actions and event streams over HTTP, and a small
// named pipe that hands out sign-in tickets. Who may do what is in access.js.

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { writeMsg, makeLineParser } from '../protocol.js';
import { createAccess, HOSTNAME } from './access.js';

export { HOSTNAME };
export const PORT = 7700;
export const UI_PIPE = '\\\\.\\pipe\\kawaii-stack-ui';

const STATE_EVERY_MS = 2000;
const STREAMS_MAX = 5; // browsers allow 6 connections, and buttons need one
const STREAM_UNSENT_MAX = 1024 * 1024;
const PIPE_LINE_MAX = 4096;
const STOP_REPLY_MS = 1000;

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

// Everything that is served from disk. No path is ever built from a URL.
const FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/style.css', { file: 'style.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/render.js', { file: 'render.js', type: 'text/javascript; charset=utf-8' }],
  ['/cats.js', { file: 'cats.js', type: 'text/javascript; charset=utf-8' }],
  ['/favicon.svg', { file: 'favicon.svg', type: 'image/svg+xml' }],
]);

const ACTION_PATH = /^\/api\/services\/([^/]+)\/(start|stop|restart|build)$/;

const ignore = () => {};

function listen(server, address, where) {
  return new Promise((resolve, reject) => {
    // Stays attached: once listening, an error is one failed connection.
    server.on('error', e => {
      if (server.listening) console.error(e.message);
      else reject(e.code === 'EADDRINUSE' ? Object.assign(new Error(`${where} is already in use`), { code: e.code }) : e);
    });
    server.listen(address, resolve);
  });
}

function decode(text) {
  try { return decodeURIComponent(text); } catch { return null; }
}

function reply(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}

const replyJson = (res, status, data) => reply(res, status, JSON.stringify(data), 'application/json; charset=utf-8');

const eventText = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

// Like its bridge, a server is single-use. onExit is called after the server
// has stopped by itself: when idle, or when asked to over the pipe.
export function createUiServer({ port, uiPipe, bridge, idleMs = 600000, onExit = ignore }) {
  const access = createAccess({ port });
  const pages = new Map(); // path -> { type, body }
  const streams = new Set();
  const pipeSockets = new Set();
  let stateTimer = null;
  let idleTimer = null;
  let starting = null;
  let stopping = null;
  let exiting = false;

  // ---- event streams --------------------------------------------------

  function push(res, text) {
    if (res.destroyed) return;
    res.write(text);
    // It has stopped reading. The browser connects again if it is still there.
    if (res.writableLength > STREAM_UNSENT_MAX) res.destroy();
  }

  function broadcast(state) {
    const text = eventText('state', state);
    for (const res of streams) push(res, text);
  }

  function openStream(req, res, logId) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (streams.size >= STREAMS_MAX) {
      res.end(eventText('full', {}));
      return;
    }
    clearTimeout(idleTimer);
    streams.add(res);
    push(res, eventText('state', bridge.current()));
    const closeLog = logId === null ? ignore : bridge.openLog(logId, {
      onReset: lines => push(res, eventText('log-reset', { lines })),
      onLine: line => push(res, eventText('log', { line })),
    });
    req.socket.once('close', () => {
      closeLog();
      streams.delete(res);
      if (!streams.size) startIdleTimer();
    });
  }

  function startIdleTimer() {
    if (stopping) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(exit, idleMs);
  }

  // ---- HTTP -----------------------------------------------------------

  function handle(req, res) {
    req.on('error', ignore);
    res.on('error', ignore);
    req.resume(); // no route takes a body
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);

    const refusal = access.check(req);
    if (refusal) return reply(res, refusal.status, refusal.reason);

    const [path] = req.url.split('?');
    const query = new URLSearchParams(req.url.slice(path.length));
    const allowed = path === '/open' ? ['GET'] : ['GET', 'POST'];
    if (!allowed.includes(req.method)) {
      res.setHeader('Allow', allowed.join(', '));
      return reply(res, 405, 'Method not allowed');
    }

    if (path === '/open') return signIn(res, query.get('ticket'));
    if (req.method === 'POST') return act(res, path);
    if (path === '/api/events') return openStream(req, res, query.get('logs'));
    const page = pages.get(path);
    if (page) return reply(res, 200, page.body, page.type);
    return reply(res, 404, 'Not found');
  }

  function signIn(res, ticket) {
    const cookie = access.redeem(ticket);
    if (!cookie) {
      return reply(res, 403, 'This link was already used or is too old. Open kawaii-stack again from the Start menu.');
    }
    // Whatever had this port before could have left scripts in the browser that
    // would now run in our pages.
    res.writeHead(303, { Location: '/', 'Set-Cookie': cookie, 'Clear-Site-Data': '"cache", "storage"' });
    res.end();
  }

  function act(res, path) {
    const [, idText, action] = ACTION_PATH.exec(path) ?? [];
    const id = idText && decode(idText);
    if (!id) return reply(res, 404, 'Not found');
    const result = bridge.act(id, action);
    if (result.ok) return replyJson(res, 202, {});
    return replyJson(res, result.status, { reason: result.reason });
  }

  function createHttpServer() {
    // Without the option Node answers a missing Host itself, without HEADERS.
    const server = http.createServer({ requireHostHeader: false }, handle);
    server.on('checkExpectation', handle);
    server.on('clientError', (e, sock) => sock.destroy());
    server.on('connection', sock => sock.on('error', ignore));
    return server;
  }

  // ---- the UI pipe ----------------------------------------------------

  // Only ever answers: other accounts on this machine can listen in on a pipe
  // that speaks first.
  function onPipeConnection(sock) {
    pipeSockets.add(sock);
    sock.on('error', ignore);
    sock.on('close', () => pipeSockets.delete(sock));
    sock.setEncoding('utf8');
    const parse = makeLineParser(msg => {
      if (msg?.cmd === 'ticket') {
        writeMsg(sock, { ok: true, ticket: access.issueTicket() });
        if (!streams.size) startIdleTimer(); // time for the window to open
      } else if (msg?.cmd === 'stop') {
        writeMsg(sock, { ok: true });
        // Gives the client time to read that before its connection is cut.
        sock.once('close', exit);
        setTimeout(exit, STOP_REPLY_MS);
        sock.end();
      } else {
        writeMsg(sock, { ok: false });
      }
    });
    let unfinished = 0; // length of the line that has not ended yet
    sock.on('data', chunk => {
      const end = chunk.lastIndexOf('\n');
      unfinished = end < 0 ? unfinished + chunk.length : chunk.length - end - 1;
      if (unfinished > PIPE_LINE_MAX) sock.destroy();
      else parse(chunk);
    });
  }

  // ---- lifecycle ------------------------------------------------------

  const servers = [createHttpServer(), createHttpServer(), net.createServer(onPipeConnection)];
  const [v4, v6, pipe] = servers;

  async function bind(server, address, where) {
    const refuseIfStopping = () => { if (stopping) throw new Error('The server was stopped while it was starting'); };
    refuseIfStopping();
    await listen(server, address, where);
    refuseIfStopping();
  }

  // One after the other, so that of two racing servers one gets everything.
  // The pipe is last: when it answers, the pages are ready too.
  async function listenAll() {
    for (const [path, { file, type }] of FILES) {
      pages.set(path, { type, body: fs.readFileSync(new URL(`./public/${file}`, import.meta.url)) });
    }
    await bind(v4, { port, host: '127.0.0.1' }, `Port ${port} on 127.0.0.1`);
    try {
      await bind(v6, { port, host: '::1' }, `Port ${port} on ::1`);
    } catch (e) {
      // Fine when this machine has no IPv6 loopback.
      if (e.code !== 'EADDRNOTAVAIL' && e.code !== 'EAFNOSUPPORT') throw e;
    }
    await bind(pipe, uiPipe, `The pipe ${uiPipe}`);
    bridge.on('state', broadcast);
    bridge.start();
    stateTimer = setInterval(() => broadcast(bridge.current()), STATE_EVERY_MS);
    startIdleTimer();
  }

  async function start() {
    try {
      starting = listenAll();
      await starting;
    } catch (e) {
      await stop();
      throw e;
    }
  }

  function stop() {
    stopping ??= close();
    return stopping;
  }

  async function close() {
    // A server that is still binding cannot be closed yet.
    await starting?.catch(ignore);
    clearInterval(stateTimer);
    clearTimeout(idleTimer);
    bridge.off('state', broadcast);
    bridge.stop();
    const closed = servers.map(server => new Promise(resolve => server.close(resolve)));
    for (const server of [v4, v6]) server.closeAllConnections();
    for (const sock of pipeSockets) sock.destroy();
    await Promise.all(closed);
  }

  async function exit() {
    if (exiting) return;
    exiting = true;
    await stop();
    onExit();
  }

  return { start, stop };
}
