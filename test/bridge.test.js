import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readDomains } from '../src/ui/domains.js';
import { Bridge, cleanLine } from '../src/ui/bridge.js';
import { PIPE_PATH, makeLineParser } from '../src/protocol.js';
import { freePort, startDaemon, svc, test, uniquePipe, waitFor } from './helpers.js';

const BUILD_FAILED = { text: 'Last build failed. Your latest code is not live', tone: 'warn', logs: true };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kawaii-stack-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

// Writes the text to a throwaway services.json and reads it back.
function domainsOf(t, text) {
  const file = path.join(tempDir(t), 'services.json');
  fs.writeFileSync(file, text);
  return [...readDomains(file)];
}

// Every bridge is made here. `states` collects each state event.
function makeBridge(t, pipePath, domains = new Map()) {
  assert.notEqual(pipePath, PIPE_PATH);
  const bridge = new Bridge({ pipePath, domains });
  const states = [];
  bridge.on('state', state => states.push(state));
  t.after(() => bridge.stop());
  bridge.start();
  const view = id => bridge.current().services.find(v => v.id === id);
  const action = id => bridge.current().actions.find(a => a.id === id);
  return {
    bridge,
    states,
    view,
    action,
    online: () => waitFor(() => bridge.current().online),
    label: text => waitFor(() => view('a')?.label === text),
    // The latest action on the id, once it is no longer running.
    result: (id = 'a') => waitFor(() => action(id)?.phase !== 'working' && action(id)),
  };
}

const withoutTime = ({ at, ...action }) => action;

// A test daemon with these services, and a bridge that is online.
async function setup(t, services) {
  const daemon = await startDaemon(services);
  t.after(() => daemon.stop());
  const made = makeBridge(t, daemon.pipePath);
  await made.online();
  return { daemon, ...made };
}

// A bare pipe server, for controlling exactly what the bridge receives.
async function rawServer(t, onMsg) {
  const pipePath = uniquePipe();
  const sockets = [];
  const server = net.createServer(sock => {
    sockets.push(sock);
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', makeLineParser(msg => onMsg(msg, sock)));
  });
  await new Promise(resolve => server.listen(pipePath, resolve));
  t.after(() => new Promise(resolve => { sockets.forEach(s => s.destroy()); server.close(resolve); }));
  return { pipePath, sockets };
}

const lines = (...msgs) => msgs.map(m => JSON.stringify(m) + '\n').join('');

// A project whose last build is up to date, for a service's build config.
function project(t, buildCmd) {
  const projectDir = tempDir(t);
  fs.writeFileSync(path.join(projectDir, 'built'), '');
  return { mode: 'test', projectDir, srcPaths: ['src.js'], marker: 'built', requires: ['built'], buildCmd };
}

// ---- domains ----------------------------------------------------------

test('reads id and domain only', t => {
  const services = [
    { id: 'kawaii', domain: 'kawaiiscan.com', env: { KEY: 'x' }, args: ['x'], cwd: 'C:/x' },
    { id: 'popbot', cwd: 'C:/y' },
    { id: '__proto__', domain: 'a-b.example.net' },
  ];
  assert.deepEqual(domainsOf(t, JSON.stringify({ services })), [
    ['kawaii', 'kawaiiscan.com'],
    ['__proto__', 'a-b.example.net'],
  ]);
});

test('tolerates a byte-order mark; missing or broken file gives an empty map', t => {
  const good = JSON.stringify({ services: [{ id: 'a', domain: 'a.com' }] });
  assert.deepEqual(domainsOf(t, '\uFEFF' + good), [['a', 'a.com']]);
  assert.deepEqual([...readDomains(path.join(tempDir(t), 'none.json'))], []);
  for (const text of ['', '{"services": [', 'null', '{}', '{"services":[{"id":"a","domain":"a.com"},null]}']) {
    assert.deepEqual(domainsOf(t, text), [], text);
  }
});

test('ignores a domain that is not a plain host name', t => {
  const bad = ['javascript:alert(1)', 'a.com/x', 'a b', 'a.com:80', 'u@a.com', '-a.com', 'a..com', 'a.com\n', '', 5, null, ['a.com']];
  const services = bad.map((domain, i) => ({ id: 'bad' + i, domain }));
  services.push({ id: 'good', domain: 'popular.fyi' });
  assert.deepEqual(domainsOf(t, JSON.stringify({ services })), [['good', 'popular.fyi']]);
});

// ---- cleanLine --------------------------------------------------------

test('strips colour codes and control characters, keeps tabs', () => {
  assert.equal(cleanLine('\x1b[1;38;5;201mpink\x1b[0m\tand \x1b[2Kplain'), 'pink\tand plain');
  assert.equal(cleanLine('\x1b]0;title\x07a\x1b]8;;http://x\x1b\\b\x1b(Bc'), 'abc');
  assert.equal(cleanLine('a\x00b\x07c\nd\x7fe\x85f'), 'abcdef');
  assert.equal(cleanLine('\x9b1;31mred\x9b0m'), 'red');
  assert.equal(cleanLine('\x1b7a\x1b8b\x1bMc\x1b=d\x1b>e\x1bcf'), 'abcdef');
  assert.equal(cleanLine('\x1b]0;never ended'), ']0;never ended');
  assert.equal(cleanLine('caf\u00e9 \u732b <b>&'), 'caf\u00e9 \u732b <b>&');
});

test('keeps only the last state of a progress line', () => {
  assert.equal(cleanLine('10%\r50%\r100%'), '100%');
  assert.equal(cleanLine('10%\r100%\r'), '100%');
  assert.equal(cleanLine('\r'), '');
  assert.equal(cleanLine('10%\r100%\r\x1b[K'), '100%');
  assert.equal(cleanLine(`${'x'.repeat(5000)}\rdone`), 'done');
});

test('keeps the time the daemon put before a progress line', () => {
  const time = '[2026-12-22T10:20:30.456Z] ';
  assert.equal(cleanLine(`${time}10%\r50%\r100%`), `${time}100%`);
  assert.equal(cleanLine(`${time}10%\r100%\r\x1b[K`), `${time}100%`);
  assert.equal(cleanLine(`${time}\rdone`), `${time}done`);
  assert.equal(cleanLine(`${time}\r`), time);
  assert.equal(cleanLine(`${time}plain`), `${time}plain`);
  assert.equal(cleanLine(`${time}10%\r${'x'.repeat(5000)}`), `${time}${'x'.repeat(4000 - time.length)} [cut]`);
  assert.equal(cleanLine('[info] 10%\r100%'), '100%'); // only the daemon's own
  assert.equal(cleanLine(`a ${time}10%\r100%`), '100%');
});

test('cuts a line over 4000 characters and appends " [cut]"', () => {
  assert.equal(cleanLine('x'.repeat(4000)), 'x'.repeat(4000));
  assert.equal(cleanLine('x'.repeat(4001)), 'x'.repeat(4000) + ' [cut]');
  assert.equal(cleanLine('\x1b[31mx'.repeat(20000)), 'x'.repeat(4000) + ' [cut]');
  // never through the middle of a character
  assert.equal(cleanLine('x'.repeat(3998) + '\u{1f431}'.repeat(2)), 'x'.repeat(3998) + '\u{1f431} [cut]');
  assert.equal(cleanLine('x'.repeat(3999) + '\u{1f431}'), 'x'.repeat(3999) + ' [cut]');
});

// ---- state ------------------------------------------------------------

test('needs a pipe path, so it can never fall back to the live daemon', () => {
  assert.throws(() => new Bridge({ domains: new Map() }), /pipePath/);
});

test('goes online, lists services with titles from domains', async t => {
  const daemon = await startDaemon([svc('b', { name: 'bee' }), svc('a', { type: 'web' })]);
  t.after(() => daemon.stop());
  const { bridge, states, online } = makeBridge(t, daemon.pipePath, new Map([['a', 'a.example']]));
  assert.deepEqual(bridge.current().services, []);
  assert.equal(bridge.current().online, false);
  await online();
  await waitFor(() => bridge.current().summary.healthy === 2);
  const { services, summary, actions } = bridge.current();
  assert.deepEqual(services.map(v => [v.id, v.title, v.url]), [
    ['b', 'bee', null],
    ['a', 'a.example', 'https://a.example'],
  ]);
  assert.equal(summary.text, 'The daemon is online.');
  assert.deepEqual(actions, []);
  assert.deepEqual({ ...states.at(-1), age: 0 }, { ...bridge.current(), age: 0 });
  assert.equal(bridge.has('a'), true);
  assert.equal(bridge.has('__proto__'), false);
});

test('daemon stops: online false, last services kept; daemon returns: online true', async t => {
  const { daemon, bridge, states, online } = await setup(t, [svc('a'), svc('b')]);
  await daemon.stop();
  await waitFor(() => !bridge.current().online);
  assert.equal(states.at(-1).online, false);
  assert.deepEqual(bridge.current().services.map(v => v.id), ['a', 'b']);
  const next = await startDaemon([svc('c')], { pipePath: daemon.pipePath });
  t.after(() => next.stop());
  await online();
  assert.deepEqual(bridge.current().services.map(v => v.id), ['c']);
});

test('service whose program cannot be launched is "not running", and restarting it ends failed', async t => {
  const { bridge, label, result } = await setup(t, [svc('a', { command: 'C:/nope/none.exe' })]);
  await label('not running');
  // Start is what the UI offers here. The daemon gets it as a restart.
  assert.deepEqual(bridge.act('a', 'start'), { ok: true });
  assert.deepEqual(withoutTime(await result()), {
    n: 1, id: 'a', action: 'start', phase: 'failed', message: 'Did not come up: not running',
  });
});

test('missed health check: degraded, then healthy with no leftover note', async t => {
  const port = await freePort();
  const { states, label, view } = await setup(t, [svc('a', {
    type: 'web',
    port,
    args: ['--http', String(port), '--skip-request', '2'],
    health: { mode: 'http', intervalMs: 300, timeoutMs: 200 },
  })]);
  const degraded = () => states.map(s => s.services[0]).find(v => v.label === 'degraded');
  await waitFor(degraded);
  assert.deepEqual(degraded().notes, [{ text: 'health probes failing', tone: 'warn' }]);
  await label('healthy');
  assert.deepEqual(view('a').notes, []);
});

test('online only after the first snapshot has arrived', async t => {
  const server = await rawServer(t, (msg, sock) => sock.write(lines({ id: msg.id, ok: true, data: {} })));
  const { bridge, online } = makeBridge(t, server.pipePath);
  await waitFor(() => server.sockets.length === 1);
  await sleep(300);
  assert.equal(bridge.current().online, false);
  server.sockets[0].write(lines({ ev: 'snapshot', services: [] }));
  await online();

  // The same again after a reconnect.
  server.sockets[0].destroy();
  await waitFor(() => server.sockets.length === 2);
  await sleep(300);
  assert.equal(bridge.current().online, false);
  server.sockets[1].write(lines({ ev: 'snapshot', services: [] }));
  await online();
});

test('says how old the last snapshot is, and 0 while offline', async t => {
  const server = await rawServer(t, (msg, sock) => sock.write(lines({ id: msg.id, ok: true, data: {} })));
  const { bridge, states, online } = makeBridge(t, server.pipePath);
  assert.equal(bridge.current().age, 0);
  await waitFor(() => server.sockets.length === 1);
  server.sockets[0].write(lines({ ev: 'snapshot', services: [] }));
  await online();
  await waitFor(() => bridge.current().age >= 1000);
  server.sockets[0].write(lines({ ev: 'snapshot', services: [] }));
  await waitFor(() => states.length === 2);
  assert.ok(states[1].age < 500, `${states[1].age} ms`);
  await waitFor(() => bridge.current().age >= 1000);
  // News about one service says nothing about the others.
  server.sockets[0].write(lines({ ev: 'svc', service: { id: 'a', name: 'a', type: 'bot', state: 'healthy', pid: 1, restarts: 0, note: '', enabled: true } }));
  await waitFor(() => states.length === 3);
  assert.ok(states[2].age >= 1000, `${states[2].age} ms`);
  server.sockets[0].destroy();
  await waitFor(() => !bridge.current().online);
  assert.equal(bridge.current().age, 0);
});

test('tunnel whose readyPattern never appears is healthy with the honest tooltip', async t => {
  const { label, view } = await setup(t, [svc('a', {
    type: 'tunnel',
    health: { mode: 'process', readyPattern: 'Registered', healthyAfterMs: 200 },
  })]);
  await label('healthy');
  assert.equal(view('a').tooltip,
    'It started and is still running. The daemon cannot tell whether it is doing its job, so check the logs if in doubt.');
});

// ---- actions ----------------------------------------------------------

test('restart: working then done, only after the service is healthy again', async t => {
  const { bridge, states, label, view, result } = await setup(t, [
    svc('a', { health: { mode: 'process', healthyAfterMs: 600 } }),
  ]);
  await label('healthy');
  const { pid } = view('a');
  states.length = 0;
  const before = Date.now();
  assert.deepEqual(bridge.act('a', 'restart'), { ok: true });
  const [{ at }] = states.at(-1).actions;
  assert.ok(at >= before && at <= Date.now(), `${at}`);
  assert.deepEqual(states.at(-1).actions, [{ n: 1, id: 'a', action: 'restart', at, phase: 'working', message: '' }]);
  assert.deepEqual(await result(), { n: 1, id: 'a', action: 'restart', at, phase: 'done', message: '' });
  const seen = states.map(s => `${s.actions[0].phase} ${s.services[0].label}`);
  assert.ok(seen.includes('working starting'), seen.join());
  assert.equal(seen.find(s => !s.startsWith('working')), 'done healthy');
  assert.notEqual(view('a').pid, pid);
});

test('a watched action is judged from a snapshot alone', async t => {
  const status = (state, pid) => ({ id: 'a', name: 'a', type: 'bot', port: null, state, pid, note: '', enabled: true });
  const snapshot = (...args) => ({ ev: 'snapshot', services: [status(...args)] });
  const server = await rawServer(t, (msg, sock) => {
    if (msg.cmd === 'subscribe') sock.write(lines(snapshot('healthy', 1)));
    if (msg.cmd === 'restart') {
      sock.write(lines(snapshot('starting', 2), { id: msg.id, ok: true, data: { result: 'starting' } }));
    }
  });
  const { bridge, states, online, action, result } = makeBridge(t, server.pipePath);
  await online();
  for (const [state, phase] of [['healthy', 'done'], ['backoff', 'failed']]) {
    states.length = 0;
    assert.equal(bridge.act('a', 'restart').ok, true);
    await waitFor(() => states.length === 3); // the action, the snapshot, the reply
    assert.equal(action('a').phase, 'working');
    server.sockets[0].write(lines(snapshot(state, 2)));
    assert.equal((await result()).phase, phase);
  }
});

test('second restart while one is pending returns 409', async t => {
  const { bridge, label, action, result } = await setup(t, [svc('a')]);
  await label('healthy');
  assert.equal(bridge.act('a', 'restart').ok, true);
  assert.deepEqual(bridge.act('a', 'restart'), {
    ok: false, status: 409, reason: 'Another action on it is still running',
  });
  assert.equal(action('a').n, 1);
  assert.equal((await result()).phase, 'done');
});

test('stop during a watched restart reports only the stop', async t => {
  const { bridge, states, label, result } = await setup(t, [
    svc('a', { health: { mode: 'process', healthyAfterMs: 2000 } }),
  ]);
  await label('healthy');
  bridge.act('a', 'restart');
  await waitFor(() => bridge.act('a', 'stop').ok); // possible once the daemon has replied
  const stopped = { n: 2, id: 'a', action: 'stop', phase: 'done', message: '' };
  assert.deepEqual(withoutTime(await result()), stopped);
  await sleep(300);
  assert.deepEqual(bridge.current().actions.map(withoutTime), [stopped]);
  const seen = new Set(states.flatMap(s => s.actions).map(a => `${a.action} ${a.phase}`));
  assert.deepEqual([...seen], ['restart working', 'stop working', 'stop done']);
});

test('a new action replaces the last result and has a higher n', async t => {
  const { bridge, label, result } = await setup(t, [svc('a'), svc('b')]);
  await label('healthy');
  await waitFor(() => bridge.act('b', 'stop').ok);
  assert.equal((await result('b')).n, 1);
  bridge.act('a', 'stop');
  assert.equal((await result('a')).n, 2);
  bridge.act('b', 'start');
  assert.deepEqual(withoutTime(await result('b')), { n: 3, id: 'b', action: 'start', phase: 'done', message: '' });
  assert.equal(bridge.current().actions.length, 2);
});

test('stop works on a crash-looping service', async t => {
  const { bridge, label, result } = await setup(t, [svc('a', {
    args: ['--exit-after', '100'],
    health: { mode: 'process', healthyAfterMs: 5000 },
    restart: { backoffBaseMs: 5000, backoffMaxMs: 5000, maxConsecutive: 2 },
  })]);
  await label('crashed, retrying');
  assert.deepEqual(bridge.act('a', 'stop'), { ok: true });
  assert.equal((await result()).phase, 'done');
  await label('stopped');
});

test('start on a failed service gives it a full set of retries', async t => {
  const { bridge, label, view, result } = await setup(t, [svc('a', {
    args: ['--exit-after', '50'],
    health: { mode: 'process', healthyAfterMs: 5000 },
  })]);
  await label('failed');
  assert.equal(view('a').restarts, 2);
  assert.deepEqual(bridge.act('a', 'start'), { ok: true });
  assert.deepEqual(withoutTime(await result()), {
    n: 1, id: 'a', action: 'start', phase: 'failed', message: 'Did not come up: crashed, retrying',
  });
  await label('failed');
  assert.equal(view('a').restarts, 4);
});

test('failed build of a running service reports failed and leaves it healthy', async t => {
  const { bridge, label, view, result } = await setup(t, [svc('a', { build: project(t, 'exit 1') })]);
  await label('healthy');
  const { pid } = view('a');
  assert.deepEqual(bridge.act('a', 'build'), { ok: true });
  assert.deepEqual(withoutTime(await result()), {
    n: 1, id: 'a', action: 'build', phase: 'failed', message: 'The build failed',
  });
  assert.equal(view('a').label, 'healthy');
  assert.equal(view('a').pid, pid);
  assert.deepEqual(view('a').notes, [BUILD_FAILED]);
});

test('build of a running service ends done only once it is healthy on the new build', async t => {
  const { bridge, states, label, view, result } = await setup(t, [svc('a', { build: project(t, 'exit 0') })]);
  await label('healthy');
  const { pid } = view('a');
  bridge.act('a', 'build');
  assert.equal((await result()).phase, 'done');
  const first = states.find(s => s.actions[0]?.phase === 'done').services[0];
  assert.equal(first.label, 'healthy');
  assert.notEqual(first.pid, pid);
});

test('stale restart with a failing build and an old build present ends done, with the build-failed note', async t => {
  const build = project(t, 'exit 1');
  const { bridge, label, view, result } = await setup(t, [svc('a', { build })]);
  await label('healthy');
  assert.deepEqual(view('a').notes, []);
  const src = path.join(build.projectDir, 'src.js');
  fs.writeFileSync(src, '');
  const later = new Date(Date.now() + 60000);
  fs.utimesSync(src, later, later);
  assert.deepEqual(bridge.act('a', 'restart'), { ok: true });
  assert.equal((await result()).phase, 'done');
  assert.equal(view('a').label, 'healthy');
  assert.deepEqual(view('a').notes, [BUILD_FAILED]);
});

test('daemon vanishes during an action: phase unknown', async t => {
  // Something that never answers on its port keeps the start of 'a' waiting
  // for a reply. 'b' gets its reply, and is then watched.
  const silent = net.createServer(sock => sock.on('error', () => {}));
  const port = await freePort();
  await new Promise(resolve => silent.listen(port, '127.0.0.1', resolve));
  t.after(() => silent.close());
  const { daemon, bridge, action, view } = await setup(t, [
    svc('a', { enabled: false, port, health: { mode: 'http' } }),
    svc('b', { enabled: false, health: { mode: 'process', healthyAfterMs: 5000 } }),
  ]);
  assert.equal(bridge.act('a', 'start').ok, true);
  assert.equal(bridge.act('b', 'start').ok, true);
  await waitFor(() => view('b').label === 'starting');
  assert.equal(action('a').phase, 'working');
  assert.equal(action('b').phase, 'working');
  await daemon.kill();
  await waitFor(() => !bridge.current().online);
  const message = 'Outcome unknown. The daemon did not reply.';
  assert.deepEqual(bridge.current().actions.map(withoutTime), [
    { n: 1, id: 'a', action: 'start', phase: 'unknown', message },
    { n: 2, id: 'b', action: 'start', phase: 'unknown', message },
  ]);
});

test('unknown id gives 404; offline gives 503', async t => {
  const { daemon, bridge } = await setup(t, [svc('a')]);
  for (const id of ['nope', '__proto__', '']) {
    assert.deepEqual(bridge.act(id, 'stop'), { ok: false, status: 404, reason: 'Unknown service' });
  }
  await daemon.stop();
  await waitFor(() => !bridge.current().online);
  assert.deepEqual(bridge.act('a', 'start'), {
    ok: false, status: 503, reason: "Can't reach the kawaii-stack daemon",
  });
  assert.deepEqual(bridge.current().actions, []);
});

// ---- logs -------------------------------------------------------------

const numberOf = line => Number(/line (\d+)( |$)/.exec(line)?.[1] ?? NaN);

// Opens a log view that records what it is given.
function record(bridge, id) {
  const log = { resets: [], live: [] };
  log.close = bridge.openLog(id, {
    onReset: reset => { log.resets.push(reset); log.live = []; },
    onLine: line => log.live.push(line),
  });
  return log;
}

test('no gaps or duplicates on a busy log, 20 times 10 opens at once', async t => {
  // Slow enough for the daemon to keep up with on a loaded machine. It is the
  // opens at once that put live lines right behind a tail reply.
  const { bridge } = await setup(t, [svc('a', { args: ['--spam', '5'] })]);
  for (let i = 0; i < 20; i++) {
    const logs = Array.from({ length: 10 }, () => record(bridge, 'a'));
    await waitFor(() => logs.every(log => log.resets.length && log.live.length > 100), 30000);
    for (const log of logs) {
      log.close();
      assert.equal(log.resets.length, 1);
      assert.ok(log.resets[0].length <= 200);
      const got = log.resets[0].concat(log.live).map(numberOf).filter(Number);
      const jump = got.findIndex((n, k) => k > 0 && n !== got[k - 1] + 1);
      assert.equal(jump, -1, `round ${i}: ${got[jump - 1]} is followed by ${got[jump]}`);
    }
  }
});

test('no gaps with long lines on a busy log', async t => {
  // The lines are what makes the tail reply large. More of them per tick is more
  // than the daemon can keep up with on a loaded machine.
  const { bridge } = await setup(t, [svc('a', { args: ['--spam', '1', '--pad', '6000'] })]);
  for (let i = 0; i < 10; i++) {
    const log = record(bridge, 'a');
    await waitFor(() => log.live.length > 50, 30000);
    log.close();
    assert.equal(log.resets.length, 1);
    const got = log.resets[0].concat(log.live).map(numberOf).filter(Number);
    const jump = got.findIndex((n, k) => k > 0 && n !== got[k - 1] + 1);
    assert.equal(jump, -1, `open ${i}: ${got[jump - 1]} is followed by ${got[jump]}`);
  }
});

test('lines logged while a large tail reply drains are not lost', async t => {
  // Treats a slow client like the daemon does, and logs right after each reply.
  const all = [];
  const asked = [];
  const write = (sock, count) => {
    for (let i = 0; i < count; i++) {
      const line = `line ${all.length + 1} ${'x'.repeat(5000)}`;
      all.push(line);
      if (sock && sock.writableLength < 256 * 1024) sock.write(lines({ ev: 'log', svc: 'a', line }));
    }
  };
  write(null, 300);
  const server = await rawServer(t, (msg, sock) => {
    if (msg.cmd !== 'logs.tail') return;
    asked.push(msg.lines);
    sock.write(lines({ id: msg.id, ok: true, data: { lines: all.slice(-msg.lines) } }));
    write(sock, 5);
  });
  const { bridge } = makeBridge(t, server.pipePath);
  const log = record(bridge, 'a');
  await waitFor(() => log.resets.length && numberOf(log.live.at(-1)) === all.length);
  const got = log.resets[0].concat(log.live).map(numberOf);
  assert.deepEqual(got, got.map((_, i) => got[0] + i));
  assert.equal(log.resets.length, 1);
  assert.ok(log.resets[0].length >= 10, `only ${log.resets[0].length} old lines`);
  assert.equal(asked[0], 200);
  assert.equal(server.sockets.length, 2); // the bridge's own, and one for the log
});

test('one enormous last line still opens the log', async t => {
  const server = await rawServer(t, (msg, sock) => {
    if (msg.cmd !== 'logs.tail') return;
    sock.write(lines({ id: msg.id, ok: true, data: { lines: ['old', 'x'.repeat(300000)].slice(-msg.lines) } }));
  });
  const { bridge } = makeBridge(t, server.pipePath);
  const log = record(bridge, 'a');
  await waitFor(() => log.resets.length);
  assert.deepEqual(log.resets, [['x'.repeat(4000) + ' [cut]']]);
});

test('after a daemon restart the log view resets and continues', async t => {
  const services = [svc('a', { args: ['--spam', '1'] })];
  const { daemon, bridge } = await setup(t, services);
  const log = record(bridge, 'a');
  t.after(() => log.close());
  await waitFor(() => log.live.length > 20);
  await daemon.kill();
  await waitFor(() => !bridge.current().online);
  assert.equal(log.resets.length, 1); // the old lines stay up during the outage
  const next = await startDaemon(services, { pipePath: daemon.pipePath });
  t.after(() => next.stop());
  await waitFor(() => log.resets.length === 2 && log.live.length > 20);
  const got = log.resets[1].concat(log.live).map(numberOf).filter(Number);
  assert.equal(got.findIndex((n, k) => k > 0 && n !== got[k - 1] + 1), -1);
});

test('a connection lost before the last lines arrive does not count as an empty log', async t => {
  let tails = 0;
  const server = await rawServer(t, (msg, sock) => {
    if (msg.cmd !== 'logs.tail') return;
    if (++tails === 1) sock.destroy();
    else sock.write(lines({ id: msg.id, ok: true, data: { lines: ['x'] } }));
  });
  const { bridge } = makeBridge(t, server.pipePath);
  const log = record(bridge, 'a');
  await waitFor(() => tails === 2 && log.resets.length);
  assert.deepEqual(log.resets, [['x']]);
});

test('close() ends its pipe connection', async t => {
  let closed = 0;
  const server = await rawServer(t, (msg, sock) => {
    sock.once('close', () => closed++);
    if (msg.cmd !== 'logs.tail') return;
    assert.equal(msg.lines, 200);
    sock.write(lines(
      { ev: 'log', svc: 'a', line: 'before the tail' },
      { id: msg.id, ok: true, data: { lines: ['\x1b[31mold'] } },
      { ev: 'log', svc: 'a', line: '\x1b[31mnew' },
      { ev: 'log', svc: 'a', line: 'after close' },
    ));
  });
  const { bridge } = makeBridge(t, server.pipePath);
  await waitFor(() => server.sockets.length === 1);
  const got = [];
  const close = bridge.openLog('a', {
    onReset: reset => got.push(reset),
    onLine: line => { got.push(line); close(); },
  });
  await waitFor(() => closed);
  await sleep(1300); // longer than the client's reconnect delay
  assert.deepEqual(got, [['old'], 'new']);
  assert.equal(server.sockets.length, 2);
});

test('stop() ends open log views too', async t => {
  const { bridge } = await setup(t, [svc('a', { args: ['--spam', '1'] })]);
  const log = record(bridge, 'a');
  await waitFor(() => log.live.length);
  bridge.stop();
  const { length } = log.live;
  await sleep(300);
  assert.equal(log.live.length, length);
});

test('openLog() after stop() opens no connection', async t => {
  const server = await rawServer(t, () => {});
  const { bridge } = makeBridge(t, server.pipePath);
  await waitFor(() => server.sockets.length === 1);
  bridge.stop();
  const log = record(bridge, 'a');
  await sleep(300);
  assert.equal(server.sockets.length, 1);
  log.close();
});

test('an unknown id gives no lines and does not throw', async t => {
  const { bridge } = await setup(t, [svc('a', { args: ['--spam', '1'] })]);
  for (const id of ['nope', '__proto__', 'a/../b']) {
    const log = record(bridge, id);
    await waitFor(() => log.resets.length);
    await sleep(100);
    log.close();
    assert.deepEqual(log.resets, [[]]);
    assert.deepEqual(log.live, []);
  }
});
