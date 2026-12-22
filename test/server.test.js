import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { createUiServer, HOSTNAME, PORT, UI_PIPE } from '../src/ui/server.js';
import { Bridge } from '../src/ui/bridge.js';
import { PIPE_PATH, makeLineParser } from '../src/protocol.js';
import { freePort, startDaemon, svc, test, uniquePipe, waitFor } from './helpers.js';

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

// ---- helpers ----------------------------------------------------------

// Stands in for a Bridge where a test needs no daemon.
class FakeBridge extends EventEmitter {
  started = 0;
  stopped = 0;
  state = { online: true, services: [], summary: {}, actions: [] };
  start() { this.started++; }
  stop() { this.stopped++; }
  current() { return this.state; }
}

// Every server is made here, so none can take the real port or pipes.
function makeServer(t, { port, uiPipe = uniquePipe(), bridge = new FakeBridge(), ...options }) {
  assert.notEqual(port, PORT);
  assert.notEqual(uiPipe, UI_PIPE);
  assert.notEqual(bridge.pipePath, PIPE_PATH);
  const server = createUiServer({ port, uiPipe, bridge, ...options });
  t.after(() => server.stop());
  return { server, port, uiPipe, bridge };
}

async function startServer(t, { makeBridge = () => new FakeBridge(), ...options } = {}) {
  for (let attempt = 1; ; attempt++) {
    const ui = makeServer(t, { port: await freePort(), bridge: makeBridge(), ...options });
    try {
      await ui.server.start();
    } catch (e) {
      // Another process can grab the port between freePort() and here.
      if (attempt === 5 || !/in use/.test(e.message)) throw e;
      continue;
    }
    ui.origin = `http://${HOSTNAME}:${ui.port}`;
    ui.ticket = async () => (await askPipe(ui.uiPipe, { cmd: 'ticket' })).ticket;
    return ui;
  }
}

// A running server, and a signed-in client for it.
async function setup(t, options) {
  const ui = await startServer(t, options);
  const opened = await request(ui, `/open?ticket=${await ui.ticket()}`);
  ui.cookie = opened.headers['set-cookie'][0].split(';')[0];
  return ui;
}

// The same with a real bridge, on a test daemon with these services.
async function setupDaemon(t, services) {
  const daemon = await startDaemon(services);
  t.after(() => daemon.stop());
  const ui = await setup(t, { makeBridge: () => new Bridge({ pipePath: daemon.pipePath, domains: new Map() }) });
  await waitFor(() => ui.bridge.current().online);
  return { ...ui, daemon };
}

function rawRequest(ui, path, { method = 'GET', address = '127.0.0.1', ...headers } = {}) {
  const all = { host: `${HOSTNAME}:${ui.port}`, cookie: ui.cookie, ...headers };
  for (const name of Object.keys(all)) if (all[name] === undefined) delete all[name];
  return http.request({ host: address, port: ui.port, path, method, headers: all, agent: false });
}

function request(ui, path, { body, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const req = rawRequest(ui, path, options);
    req.on('error', reject);
    req.on('response', res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
      res.on('error', reject);
    });
    req.end(body);
  });
}

const post = (ui, path, options) => request(ui, path, { method: 'POST', origin: ui.origin, ...options });
const actionPath = (id, action) => `/api/services/${encodeURIComponent(id)}/${action}`;

// Opens an event stream and records its events until close().
function openStream(t, ui, query = '') {
  const stream = { events: [], ended: false, headers: null };
  const req = rawRequest(ui, `/api/events${query}`);
  const end = () => { stream.ended = true; };
  req.on('error', end);
  req.on('close', end);
  req.on('response', res => {
    stream.res = res;
    stream.headers = res.headers;
    stream.status = res.statusCode;
    let buf = '';
    res.setEncoding('utf8');
    res.on('error', end);
    res.on('data', chunk => {
      buf += chunk;
      const blocks = buf.split('\n\n');
      buf = blocks.pop();
      for (const block of blocks) {
        const [, event, data] = /^event: (.*)\ndata: (.*)$/.exec(block);
        stream.events.push({ event, data: JSON.parse(data), at: Date.now() });
      }
    });
  });
  stream.of = event => stream.events.filter(e => e.event === event).map(e => e.data);
  stream.close = () => req.destroy();
  t.after(stream.close);
  req.end();
  return stream;
}

// A client of the UI pipe that records what it is sent.
async function pipeClient(t, pipe) {
  const client = { got: '', messages: [], closed: false };
  const sock = net.connect(pipe);
  client.sock = sock;
  t.after(() => sock.destroy());
  sock.setEncoding('utf8');
  const parse = makeLineParser(msg => client.messages.push(msg));
  sock.on('data', chunk => { client.got += chunk; parse(chunk); });
  sock.on('close', () => { client.closed = true; });
  await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject); });
  sock.on('error', () => {});
  return client;
}

function askPipe(pipe, msg) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(pipe);
    sock.setEncoding('utf8');
    sock.on('error', reject);
    sock.on('connect', () => sock.write(JSON.stringify(msg) + '\n'));
    sock.on('data', makeLineParser(reply => { sock.destroy(); resolve(reply); }));
  });
}

// The HTTP and pipe servers that are created from here on.
function captureServers(t) {
  const servers = [];
  for (const module of [http, net]) {
    const create = module.createServer;
    t.mock.method(module, 'createServer', (...args) => {
      const server = create(...args);
      servers.push(server);
      return server;
    });
  }
  t.after(() => { for (const server of servers) server.close(); });
  return servers;
}

const connectError = options => new Promise(resolve => {
  const sock = net.connect(options);
  sock.on('connect', () => { sock.destroy(); resolve(null); });
  sock.on('error', e => resolve(e.code));
});

// ---- listening --------------------------------------------------------

test('the real port, pipe and name', () => {
  assert.equal(PORT, 7700);
  assert.equal(UI_PIPE, '\\\\.\\pipe\\kawaii-stack-ui');
  assert.equal(HOSTNAME, 'kawaii-stack.localhost');
});

test('listens on 127.0.0.1 and ::1 only', async t => {
  const ui = await setup(t);
  for (const address of ['127.0.0.1', '::1']) {
    assert.equal((await request(ui, '/', { address })).status, 200, address);
  }
  const lan = Object.values(os.networkInterfaces()).flat().find(a => !a.internal && a.family === 'IPv4');
  if (!lan) return t.diagnostic('no LAN address to try');
  assert.equal(await connectError({ host: lan.address, port: ui.port, timeout: 5000 }), 'ECONNREFUSED');
});

test('start fails with the port in the message if either address is taken', async t => {
  for (const address of ['127.0.0.1', '::1']) {
    const port = await freePort();
    const other = net.createServer();
    await new Promise((resolve, reject) => { other.on('error', reject); other.listen(port, address, resolve); });
    t.after(() => other.close());
    const { server, uiPipe, bridge } = makeServer(t, { port });
    await assert.rejects(server.start(), e => e.message.includes(`${port}`) && e.message.includes(address) && /in use/.test(e.message));
    assert.equal(await connectError(uiPipe), 'ENOENT'); // the pipe never opens
    assert.equal(bridge.started, 0);
    // nothing is left listening on the other address
    const free = address === '::1' ? '127.0.0.1' : '::1';
    assert.equal(await connectError({ host: free, port }), 'ECONNREFUSED');
  }
});

test('start fails if the pipe is taken, and frees the port', async t => {
  const first = await setup(t);
  const port = await freePort();
  const { server } = makeServer(t, { port, uiPipe: first.uiPipe });
  await assert.rejects(server.start(), /in use/);
  assert.equal(await connectError({ host: '127.0.0.1', port }), 'ECONNREFUSED');
});

test('start and stop run the bridge; stop ends streams and pipe clients and frees everything', async t => {
  const ui = await setup(t);
  assert.equal(ui.bridge.started, 1);
  const stream = openStream(t, ui);
  await waitFor(() => stream.events.length);
  const client = await pipeClient(t, ui.uiPipe);
  await ui.server.stop();
  assert.equal(ui.bridge.stopped, 1);
  await waitFor(() => stream.ended && client.closed);
  assert.equal(await connectError({ host: '127.0.0.1', port: ui.port }), 'ECONNREFUSED');
  assert.equal(await connectError(ui.uiPipe), 'ENOENT');
  await ui.server.stop(); // a second stop does nothing
  assert.equal(ui.bridge.stopped, 1);
});

test('stop while start is still binding leaves nothing listening', async t => {
  const moments = {
    'at once': () => {},
    'a microtask later': () => Promise.resolve(),
    'an immediate later': () => new Promise(resolve => setImmediate(resolve)),
    '1 ms later': () => sleep(1),
    '3 ms later': () => sleep(3),
    'before start': null,
  };
  for (const [name, wait] of Object.entries(moments)) {
    const port = await freePort();
    const servers = captureServers(t);
    const { server, uiPipe, bridge } = makeServer(t, { port });
    t.mock.restoreAll();
    if (!wait) await server.stop();
    const started = server.start();
    started.catch(() => {});
    await wait?.();
    const stopped = server.stop();
    const all = Promise.allSettled([started, stopped]);
    const results = await Promise.race([all, sleep(5000, null, { ref: false })]);
    assert.ok(results, `${name}: did not settle`);
    assert.equal(results[1].status, 'fulfilled', name);
    await sleep(50); // a bind that was still on its way would be there by now
    assert.deepEqual(servers.map(s => s.listening), [false, false, false], name);
    assert.equal(await connectError(uiPipe), 'ENOENT', name);
    assert.ok(bridge.started <= bridge.stopped, name);
  }
});

test('an error on a server that is listening is logged, and it goes on', async t => {
  const servers = captureServers(t);
  const ui = await setup(t);
  const log = t.mock.method(console, 'error', () => {});
  const listening = servers.filter(s => s.listening);
  assert.equal(listening.length, 3);
  listening.forEach((server, i) => server.emit('error', new Error(`accept failed ${i}`)));
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['accept failed 0'], ['accept failed 1'], ['accept failed 2']]);
  assert.equal((await request(ui, '/')).status, 200);
});

// ---- the UI pipe ------------------------------------------------------

test('a pipe client that sends nothing receives nothing for 500 ms', async t => {
  const ui = await setup(t);
  const client = await pipeClient(t, ui.uiPipe);
  await sleep(500);
  assert.equal(client.got, '');
  assert.equal(client.closed, false);
});

test('the pipe answers one request per line, and refuses unknown ones', async t => {
  const ui = await setup(t);
  const client = await pipeClient(t, ui.uiPipe);
  client.sock.write('{"cmd":"ticket"}\n{"cmd":"ticket"}\n{"cmd":"shutdown-all"}\n{}\nnull\n7\n');
  await waitFor(() => client.messages.length === 6);
  const [first, second, ...rest] = client.messages;
  for (const reply of [first, second]) {
    assert.deepEqual(Object.keys(reply), ['ok', 'ticket']);
    assert.match(reply.ticket, /^[0-9a-f]{64}$/);
  }
  assert.notEqual(first.ticket, second.ticket);
  assert.deepEqual(rest, Array(4).fill({ ok: false }));
});

test('a pipe client that never ends its line is dropped', async t => {
  const ui = await setup(t);
  const client = await pipeClient(t, ui.uiPipe);
  client.sock.write('x'.repeat(200 * 1024));
  await waitFor(() => client.closed);
  assert.match(await ui.ticket(), /^[0-9a-f]{64}$/);
});

test('stop on the pipe replies, then stops everything and calls onExit', async t => {
  let exits = 0;
  const ui = await setup(t, { onExit: () => exits++ });
  assert.deepEqual(await askPipe(ui.uiPipe, { cmd: 'stop' }), { ok: true });
  await waitFor(() => exits);
  assert.equal(ui.bridge.stopped, 1);
  assert.equal(await connectError({ host: '127.0.0.1', port: ui.port }), 'ECONNREFUSED');
  assert.equal(await connectError(ui.uiPipe), 'ENOENT');
  await sleep(1200);
  assert.equal(exits, 1);
});

test('stop works for a client that does not hang up', async t => {
  let exits = 0;
  const ui = await setup(t, { onExit: () => exits++ });
  const sock = net.connect({ path: ui.uiPipe, allowHalfOpen: true });
  t.after(() => sock.destroy());
  sock.on('error', () => {});
  sock.write('{"cmd":"stop"}\n'); // and never reads the reply
  await waitFor(() => exits);
});

// ---- signing in and pages ---------------------------------------------

test('ticket -> /open -> 303 to / with cookie -> page loads', async t => {
  const ui = await setup(t);
  const opened = await request(ui, `/open?ticket=${await ui.ticket()}`, { cookie: undefined });
  assert.equal(opened.status, 303);
  assert.equal(opened.headers.location, '/');
  // Another program may have used this address before.
  assert.equal(opened.headers['clear-site-data'], '"cache", "storage"');
  const [setCookie] = opened.headers['set-cookie'];
  assert.match(setCookie, /^kawaii_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/$/);
  const page = await request(ui, '/', { cookie: setCookie.split(';')[0] });
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.match(page.body, /<!doctype html>/i);
  assert.equal((await request(ui, '/?x=1')).status, 200);
});

test('used ticket gives 403 and says to open kawaii-stack again', async t => {
  const ui = await setup(t);
  const url = `/open?ticket=${await ui.ticket()}`;
  assert.equal((await request(ui, url)).status, 303);
  for (const refused of [url, '/open', '/open?ticket=', '/open?ticket=%', `/open?ticket=${'0'.repeat(64)}`]) {
    const { status, headers, body } = await request(ui, refused);
    assert.equal(status, 403, refused);
    assert.match(body, /Open kawaii-stack again from the Start menu/);
    assert.match(headers['content-type'], /^text\/(plain|html); charset=utf-8$/);
    assert.equal(headers['set-cookie'], undefined);
  }
});

test('only GET redeems a ticket', async t => {
  const ui = await setup(t);
  const url = `/open?ticket=${await ui.ticket()}`;
  for (const method of ['HEAD', 'POST', 'PUT', 'OPTIONS']) {
    const { status, headers } = await request(ui, url, { method, origin: ui.origin });
    assert.equal(status, 405, method);
    assert.equal(headers['set-cookie'], undefined);
  }
  assert.equal((await request(ui, url)).status, 303); // still unused
});

test('requests are refused without the right host, cookie and origin', async t => {
  const ui = await setup(t);
  assert.equal((await request(ui, '/', { host: 'evil.com' })).status, 421);
  const signedOut = await request(ui, '/', { cookie: undefined });
  assert.equal(signedOut.status, 401);
  assert.match(signedOut.body, /Open kawaii-stack again from the Start menu/);
  assert.equal((await request(ui, '/api/events', { cookie: undefined })).status, 401);
  assert.equal((await post(ui, actionPath('a', 'stop'), { origin: 'http://evil.com' })).status, 403);
  assert.equal((await post(ui, actionPath('a', 'stop'), { origin: undefined })).status, 403);
});

test('only GET and POST exist', async t => {
  const ui = await setup(t);
  for (const method of ['HEAD', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    const { status, headers } = await request(ui, '/', { method, origin: ui.origin });
    assert.equal(status, 405, method);
    assert.equal(headers.allow, 'GET, POST');
  }
});

test('every response has the security headers', async t => {
  const ui = await setup(t);
  ui.bridge.act = () => ({ ok: true });
  const stream = openStream(t, ui);
  await waitFor(() => stream.headers);
  const responses = {
    200: await request(ui, '/'),
    202: await post(ui, actionPath('a', 'stop')),
    303: await request(ui, `/open?ticket=${await ui.ticket()}`),
    401: await request(ui, '/', { cookie: undefined }),
    403: await request(ui, '/open'),
    404: await request(ui, '/nope'),
    405: await request(ui, '/', { method: 'PUT', origin: ui.origin }),
    421: await request(ui, '/', { host: 'evil.com' }),
    stream,
  };
  // Node would answer this one by itself.
  const expect = await request(ui, '/', { expect: 'something' });
  assert.equal(expect.status, 200);
  responses.expect = expect;
  for (const [name, response] of Object.entries(responses)) {
    if (Number(name)) assert.equal(response.status, Number(name));
    for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(response.headers[header], value, `${name} ${header}`);
    }
  }
});

test('a request with no Host header gets the same refusal as a wrong one', async t => {
  const ui = await setup(t);
  const sock = net.connect(ui.port, '127.0.0.1');
  t.after(() => sock.destroy());
  let text = '';
  sock.setEncoding('utf8');
  sock.on('data', chunk => { text += chunk; });
  sock.write('GET / HTTP/1.1\r\nConnection: close\r\n\r\n');
  await waitFor(() => text.includes('\r\n\r\n'));
  assert.match(text, /^HTTP\/1\.1 421 /);
  assert.match(text, /content-security-policy: default-src 'none'/i);
});

test('unknown paths and "/../package.json" give 404', async t => {
  const ui = await setup(t);
  const paths = ['/nope', '/../package.json', '/..%2fpackage.json', '/index.html', '//', '/api', '/api/events/',
    '/api/services/a/stop', '/__proto__', '/constructor'];
  for (const path of paths) assert.equal((await request(ui, path)).status, 404, path);
  for (const path of ['/', '/api/events', '/nope']) assert.equal((await post(ui, path)).status, 404, path);
});

// ---- event streams ----------------------------------------------------

test('state event arrives at once, then at least every 2 seconds, also while the daemon is offline', async t => {
  const ui = await setup(t, { makeBridge: () => new Bridge({ pipePath: uniquePipe(), domains: new Map() }) });
  const opened = Date.now();
  const stream = openStream(t, ui);
  await waitFor(() => stream.events.length >= 3);
  assert.equal(stream.status, 200);
  assert.match(stream.headers['content-type'], /^text\/event-stream/);
  const times = stream.events.map(e => e.at);
  assert.ok(times[0] - opened < 1000, 'the first one is late');
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] < 3000, 'a gap of over 3 seconds');
  for (const { event, data } of stream.events) {
    assert.equal(event, 'state');
    assert.deepEqual(data, ui.bridge.current());
    assert.equal(data.online, false);
  }
});

test('every change in the bridge is sent to every stream', async t => {
  const ui = await setup(t);
  const streams = [openStream(t, ui), openStream(t, ui)];
  await waitFor(() => streams.every(s => s.events.length));
  const state = { online: true, services: [], summary: { text: 'a\n\nb \u2014 \u732b' }, actions: [] };
  ui.bridge.emit('state', state);
  await waitFor(() => streams.every(s => s.of('state').some(data => data.summary.text)));
  for (const stream of streams) assert.deepEqual(stream.of('state').find(data => data.summary.text), state);
});

test('sixth stream gets one "full" event and ends; closing one frees a slot', async t => {
  const ui = await setup(t);
  const streams = Array.from({ length: 5 }, () => openStream(t, ui));
  await waitFor(() => streams.every(s => s.events.length));
  const sixth = openStream(t, ui);
  await waitFor(() => sixth.ended);
  assert.deepEqual(sixth.events.map(({ event, data }) => ({ event, data })), [{ event: 'full', data: {} }]);
  assert.ok(streams.every(s => !s.ended));
  streams[2].close();
  await waitFor(async () => {
    const next = openStream(t, ui);
    await waitFor(() => next.events.length);
    return next.events[0].event === 'state';
  });
});

test('a stream that does not read is closed, the others go on', async t => {
  const ui = await setup(t);
  const slow = openStream(t, ui);
  const good = openStream(t, ui);
  await waitFor(() => slow.events.length && good.events.length);
  slow.res.pause();
  const state = { ...ui.bridge.state, summary: { text: 'x'.repeat(200 * 1024) } };
  // The sockets in between hold some of it.
  let sent = 0;
  await waitFor(() => {
    ui.bridge.emit('state', state);
    sent++;
    return slow.res.destroyed || slow.ended || sent > 100;
  }, 20000);
  slow.res.resume();
  await waitFor(() => slow.ended);
  await waitFor(() => good.of('state').filter(data => data.summary.text).length === sent);
  assert.equal(good.ended, false);
});

test('?logs=<id> adds log-reset and log events; an unknown id still gets state events, never 404', async t => {
  const ui = await setupDaemon(t, [svc('my bot', { args: ['--print', 'hello'] }), svc('b', { args: ['--spam', '1'] })]);
  const idle = openStream(t, ui, '?logs=my%20bot');
  await waitFor(() => idle.of('log-reset').length);
  const [reset] = idle.of('log-reset');
  assert.deepEqual(Object.keys(reset), ['lines']);
  await waitFor(() => [...reset.lines, ...idle.of('log').map(data => data.line)].some(line => line.endsWith('] hello')));

  const busy = openStream(t, ui, '?logs=b');
  await waitFor(() => busy.of('log').length > 10);
  assert.equal(busy.of('log-reset').length, 1);
  assert.match(busy.of('log')[0].line, /line \d+$/);
  assert.deepEqual(Object.keys(busy.of('log')[0]), ['line']);
  assert.ok(busy.of('state').length);

  for (const query of ['?logs=nope', '?logs=__proto__', '?logs=', '?logs=%', '?logs=a%2F..%2Fb']) {
    const stream = openStream(t, ui, query);
    await waitFor(() => stream.of('state').length && stream.of('log-reset').length);
    assert.equal(stream.status, 200);
    assert.deepEqual(stream.of('log-reset'), [{ lines: [] }], query);
    stream.close();
    await waitFor(() => ui.bridge.logClients.size === 2); // its log view is closed with it
  }
  const plain = openStream(t, ui);
  await waitFor(() => plain.of('state').length >= 2);
  assert.deepEqual(plain.of('log-reset'), []);
});

test('state events never contain env, args, cwd or command', async t => {
  const secret = 'do-not-send-me';
  const ui = await setupDaemon(t, [svc('a', { args: ['--print', secret], env: { SECRET: secret } })]);
  await waitFor(() => ui.bridge.current().summary.healthy === 1);
  assert.equal((await post(ui, actionPath('a', 'restart'))).status, 202);
  const stream = openStream(t, ui);
  await waitFor(() => stream.of('state').some(data => data.actions[0]?.phase === 'done'));
  const text = JSON.stringify(stream.of('state'));
  assert.doesNotMatch(text, /"(env|args|cwd|command)":/);
  assert.ok(!text.includes(secret));
  assert.ok(!text.includes('svc.js'));
});

// ---- actions ----------------------------------------------------------

test('POST action gives 202, then its result in state.actions', async t => {
  const ui = await setupDaemon(t, [svc('a')]);
  const stream = openStream(t, ui);
  await waitFor(() => stream.of('state').at(-1)?.summary.healthy === 1);
  assert.equal((await post(ui, actionPath('a', 'stop'))).status, 202);
  await waitFor(() => stream.of('state').some(data => data.actions[0]?.phase === 'done'));
  const phases = stream.of('state').flatMap(data => data.actions).map(a => `${a.id} ${a.action} ${a.phase}`);
  assert.equal(phases[0], 'a stop working');
  assert.equal(phases.at(-1), 'a stop done');
});

test('POST with a wrong action gives 404; blocked action gives 409 with the reason as JSON', async t => {
  const ui = await setupDaemon(t, [svc('a')]);
  await waitFor(() => ui.bridge.current().summary.healthy === 1);
  for (const action of ['shutdown-all', 'Stop', 'st%6Fp', '__proto__', '', 'stop/', 'stop/x']) {
    assert.equal((await post(ui, `/api/services/a/${action}`)).status, 404, action);
  }
  const { status, headers, body } = await post(ui, actionPath('a', 'start'));
  assert.equal(status, 409);
  assert.match(headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(body), { reason: 'Not possible while its state is "healthy"' });
  assert.deepEqual(ui.bridge.current().actions, []);
});

test('POST while the daemon is offline gives 503 with the reason as JSON', async t => {
  const ui = await setup(t, { makeBridge: () => new Bridge({ pipePath: uniquePipe(), domains: new Map() }) });
  const { status, body } = await post(ui, actionPath('a', 'stop'));
  assert.equal(status, 503);
  assert.deepEqual(JSON.parse(body), { reason: "Can't reach the kawaii-stack daemon" });
});

test('POST for ids "a/b", "my bot" and "__proto__" works when they exist and gives 404 when they do not', async t => {
  const ids = ['a/b', 'my bot', '__proto__'];
  const ui = await setupDaemon(t, ids.map(id => svc(id)));
  await waitFor(() => ui.bridge.current().summary.healthy === 3);
  for (const id of ids) {
    assert.equal((await post(ui, actionPath(id, 'stop'))).status, 202, id);
    await waitFor(() => ui.bridge.current().services.find(v => v.id === id).label === 'stopped');
  }
  const none = await setupDaemon(t, [svc('a')]);
  await waitFor(() => none.bridge.current().summary.healthy === 1);
  for (const id of [...ids, 'constructor']) {
    assert.equal((await post(none, actionPath(id, 'stop'))).status, 404, id);
  }
  for (const id of ['%', '%zz', '%ff', 'a%']) {
    assert.equal((await post(none, `/api/services/${id}/stop`)).status, 404, id);
  }
  assert.equal(none.bridge.current().services[0].label, 'healthy');
});

test('a POST body is ignored, however large', async t => {
  const ui = await setup(t);
  const acts = [];
  ui.bridge.act = (...args) => { acts.push(args); return { ok: true }; };
  assert.equal((await post(ui, actionPath('a', 'stop'), { body: '{"action":"build"}' })).status, 202);
  assert.deepEqual(acts, [['a', 'stop']]);
  // Answered before the body has arrived, which then never ends.
  const req = rawRequest(ui, actionPath('b', 'stop'), { method: 'POST', origin: ui.origin });
  t.after(() => req.destroy());
  req.on('error', () => {});
  const response = new Promise(resolve => req.on('response', resolve));
  req.write('x'.repeat(100000));
  assert.equal((await response).statusCode, 202);
});

// ---- clients that vanish ----------------------------------------------

test('clients that disconnect at any moment do no harm', async t => {
  // An uncaught error in the server would fail this whole file.
  const ui = await setupDaemon(t, [svc('a', { args: ['--spam', '20'] })]);
  const head = `Host: ${HOSTNAME}:${ui.port}\r\nCookie: ${ui.cookie}\r\nOrigin: ${ui.origin}\r\n`;
  const texts = [
    '', 'GET', 'nonsense\r\n\r\n', `GET / HTTP/1.1\r\n${head}`, `GET / HTTP/1.1\r\n${head}\r\n`,
    `GET /api/events?logs=a HTTP/1.1\r\n${head}\r\n`,
    `POST /api/services/nope/stop HTTP/1.1\r\n${head}Content-Length: 50\r\n\r\nxx`,
    `CONNECT a:1 HTTP/1.1\r\n${head}\r\n`,
    `GET / HTTP/1.1\r\n${head}Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
  ];
  for (const text of texts) {
    for (const wait of [0, 30]) {
      const sock = net.connect(ui.port, '127.0.0.1');
      sock.on('error', () => {});
      await new Promise(resolve => sock.write(text || ' ', resolve));
      await sleep(wait);
      sock.resetAndDestroy();
    }
  }
  for (const text of ['', '{"cmd":', '{"cmd":"ticket"}\n'.repeat(500)]) {
    const client = await pipeClient(t, ui.uiPipe);
    client.sock.write(text);
    client.sock.destroy();
  }
  await waitFor(() => ui.bridge.logClients.size === 0);
  assert.equal((await request(ui, '/')).status, 200);
  assert.match(await ui.ticket(), /^[0-9a-f]{64}$/);
});

// ---- idle exit --------------------------------------------------------

test('idle exit fires after idleMs with no streams, and not while one is open', async t => {
  let exitedAt = 0;
  const started = Date.now();
  const unused = await startServer(t, { idleMs: 300, onExit: () => { exitedAt = Date.now(); } });
  await waitFor(() => exitedAt);
  assert.ok(exitedAt - started >= 290, `after ${exitedAt - started} ms`);
  assert.equal(unused.bridge.stopped, 1);
  assert.equal(await connectError({ host: '127.0.0.1', port: unused.port }), 'ECONNREFUSED');

  let exits = 0;
  const ui = await setup(t, { idleMs: 1000, onExit: () => exits++ });
  const first = openStream(t, ui);
  await waitFor(() => first.events.length);
  const second = openStream(t, ui);
  await waitFor(() => second.events.length);
  await ui.ticket(); // does not start the timer while a stream is open
  await sleep(1300);
  first.close();
  await sleep(1300);
  assert.equal(exits, 0); // one is still open
  const closed = Date.now();
  second.close();
  await waitFor(() => exits);
  assert.ok(Date.now() - closed >= 900);
  assert.equal(exits, 1);
});

test('handing out a ticket restarts the idle timer', async t => {
  let exitedAt = 0;
  const ui = await startServer(t, { idleMs: 2000, onExit: () => { exitedAt = Date.now(); } });
  await sleep(1000);
  const asked = Date.now();
  await ui.ticket();
  await waitFor(() => exitedAt);
  assert.ok(exitedAt - asked >= 1990, `after ${exitedAt - asked} ms`);
});
