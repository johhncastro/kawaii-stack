import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { askUi, browserCommand, openUi, runUi } from '../src/ui/launch.js';
import { HOSTNAME, PORT, UI_PIPE } from '../src/ui/server.js';
import { isAlive } from '../src/treekill.js';
import { freePort, test, uniquePipe, waitFor } from './helpers.js';

const UI_JS = fileURLToPath(new URL('./fixtures/ui.js', import.meta.url));
const LAUNCH_URL = new URL('../src/ui/launch.js', import.meta.url).href;
const ADMIN_TEXT = 'The UI server was started from an admin terminal. Run "stack ui stop" there, then try again.';

// ---- helpers ----------------------------------------------------------

// What openUi() needs to start the test server. Servers it leaves running are
// stopped after the test, over their own pipe.
async function setup(t, { script } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kawaii-stack-test-'));
  const pipe = uniquePipe();
  const port = await freePort();
  const logFile = path.join(dir, 'logs', 'ui.log');
  const urls = [];
  const readLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '');
  // Every script a test starts logs its PID first.
  const pids = () => [...readLog().matchAll(/^pid (\d+)$/gm)].map(match => Number(match[1]));
  let serverArgs = [UI_JS, String(port), pipe, uniquePipe()];
  if (script !== undefined) {
    serverArgs = [path.join(dir, 'server.mjs')];
    fs.writeFileSync(serverArgs[0], `console.log('pid ' + process.pid);\n${script}`);
  }
  t.after(async () => {
    await waitFor(async () => !(await askUi(pipe, 'stop')) && !pids().some(isAlive), 15000);
    // Windows can hold on to the folder for a moment after its processes ended.
    await waitFor(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* try again */ }
      return !fs.existsSync(dir);
    });
  });
  return { options: { pipe, port, serverArgs, logFile, openWindow: url => { urls.push(url); } }, urls, readLog, pids };
}

// Another process can grab a port between freePort() and its use.
async function retryIfTaken(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt === 5 || !/already in use/.test(e.message)) throw e;
    }
  }
}

const launched = (t, before = () => {}) => retryIfTaken(async () => {
  const ui = await setup(t);
  await before(ui);
  await openUi(ui.options);
  return ui;
});

// Opens a window's URL like a browser would. 303 means the ticket was good.
function visit(url) {
  const { host, port, pathname, search } = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname + search, headers: { host }, agent: false }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
  });
}

// A server on a UI pipe that is not ours.
async function fakePipe(t, onConnection) {
  const pipe = uniquePipe();
  const socks = new Set();
  const server = net.createServer(sock => {
    socks.add(sock);
    sock.on('error', () => {});
    onConnection(sock);
  });
  server.listen(pipe);
  await once(server, 'listening');
  t.after(() => { server.close(); for (const sock of socks) sock.destroy(); });
  return pipe;
}

const answering = reply => sock => sock.once('data', () => sock.write(JSON.stringify(reply) + '\n'));

function captureOutput(t) {
  const lines = [];
  for (const name of ['log', 'error']) t.mock.method(console, name, text => { lines.push(text); });
  return lines;
}

// Runs code that uses launch.js in a process of its own.
function runScript(t, code, ...args) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, LAUNCH_URL, ...args]);
  t.after(() => child.kill());
  const run = { child, output: '', exited: once(child, 'close') };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { run.output += chunk; });
  }
  return run;
}

// ---- askUi ------------------------------------------------------------

test('askUi gives null when no server is running', async () => {
  assert.equal(await askUi(uniquePipe(), 'ticket'), null);
});

test('askUi gives null when the server hangs up without an answer', async t => {
  assert.equal(await askUi(await fakePipe(t, sock => sock.end()), 'ticket'), null);
});

test('a server that never answers is an error that names its log', async t => {
  const lines = captureOutput(t);
  const { options, urls } = await setup(t);
  const pipe = await fakePipe(t, () => {});
  const message = logFile => `The UI server is running but does not answer. Its log is ${logFile}`;
  const realLog = fileURLToPath(new URL('../logs/ui.log', import.meta.url));
  await Promise.all([
    assert.rejects(openUi({ ...options, pipe }), { message: message(options.logFile) }),
    runUi(['stop'], { askUi: askOn(pipe) }).then(code => assert.equal(code, 1)),
  ]);
  assert.deepEqual(lines, [message(realLog)]);
  assert.deepEqual(urls, []);
  assert.equal(fs.existsSync(options.logFile), false); // nothing was started
});

test('a server that may not be reached gives the admin terminal message', async t => {
  const ui = await setup(t);
  // Windows refuses to open a folder like this with the same error code.
  await assert.rejects(askUi(os.tmpdir(), 'ticket'), { message: ADMIN_TEXT });
  await assert.rejects(openUi({ ...ui.options, pipe: os.tmpdir() }), { message: ADMIN_TEXT });
  assert.deepEqual(ui.urls, []);
  assert.equal(fs.existsSync(ui.options.logFile), false); // nothing was started
});

// ---- openUi -----------------------------------------------------------

test('no server: starts one, then opens the window', async t => {
  const { options, urls, pids } = await launched(t); // also makes the log folder
  assert.equal(urls.length, 1);
  const prefix = `http://${HOSTNAME}:${options.port}/open?ticket=`;
  assert.ok(urls[0].startsWith(prefix), urls[0]);
  assert.match(urls[0].slice(prefix.length), /^[0-9a-f]{64}$/);
  assert.equal(await visit(urls[0]), 303);
  assert.equal(pids().length, 1);
});

test('server already running: no new process, window opened with a valid ticket', async t => {
  const { options, urls } = await launched(t);
  const otherLog = path.join(path.dirname(options.logFile), 'other.log');
  await openUi({ ...options, serverArgs: ['-e', ''], logFile: otherLog });
  assert.equal(fs.existsSync(otherLog), false);
  assert.equal(urls.length, 2);
  assert.notEqual(urls[0], urls[1]);
  assert.equal(await visit(urls[1]), 303);
});

test('the launching process ends, and its server goes on', async t => {
  const ui = await retryIfTaken(async () => {
    const attempt = await setup(t);
    const run = runScript(t, `
      const [url, options] = process.argv.slice(1);
      const { openUi } = await import(url);
      await openUi({ ...JSON.parse(options), openWindow: url => console.log(url) });
    `, JSON.stringify(attempt.options));
    const [code] = await run.exited;
    if (code !== 0) throw new Error(run.output);
    return { ...attempt, url: run.output.trim() };
  });
  assert.equal(await visit(ui.url), 303);
});

test('server that cannot start: error contains the end of its log', async t => {
  const { options, urls, readLog } = await setup(t, {
    script: `for (let i = 1; i <= 50; i++) console.log('line ' + i + '.');\nthrow new Error('broken on purpose');`,
  });
  fs.mkdirSync(path.dirname(options.logFile));
  fs.writeFileSync(options.logFile, 'from an earlier run\n');
  const started = Date.now();
  await assert.rejects(openUi({ ...options, timeoutMs: 20000 }), e => {
    assert.match(e.message, /^The UI server did not start/);
    assert.match(e.message, /broken on purpose/);
    assert.match(e.message, /line 50\./);
    assert.doesNotMatch(e.message, /line 1\./);
    return true;
  });
  const ms = Date.now() - started;
  assert.ok(ms >= 1000 && ms < 15000, `after ${ms} ms`); // another launch may have won
  assert.match(readLog(), /^from an earlier run\n/);
  assert.deepEqual(urls, []);
});

test('only what this launch logged is shown', async t => {
  const { options } = await setup(t, { script: 'process.exitCode = 1;' });
  fs.mkdirSync(path.dirname(options.logFile));
  fs.writeFileSync(options.logFile, 'from an earlier run\n');
  await assert.rejects(openUi(options), e => /^pid \d+$/m.test(e.message) && !e.message.includes('earlier'));
});

// Ending it could end a server that another launch has just begun to use.
test('server that does not get ready in time: left running, with its PID and log in the error', async t => {
  const { options, urls, pids } = await setup(t, { script: `console.log('still busy'); setTimeout(() => {}, 8000);` });
  await assert.rejects(openUi({ ...options, timeoutMs: 3000 }), e => {
    const [pid] = pids();
    assert.ok(e.message.startsWith(`The UI server did not start in time. It is still running, as process ${pid}. `), e.message);
    assert.match(e.message, /still busy/);
    assert.equal(isAlive(pid), true);
    return true;
  });
  assert.deepEqual(urls, []);
});

test('a started server that opens its pipe but never answers: its PID and log are in the error', async t => {
  const { options, pids } = await setup(t, {
    script: `import net from 'node:net';
      net.createServer(sock => sock.on('error', () => {})).listen(process.argv[2]);
      setTimeout(() => process.exit(), 10000);`,
  });
  await assert.rejects(openUi({ ...options, serverArgs: [...options.serverArgs, options.pipe] }), e => {
    assert.equal(e.message, `The UI server is running but does not answer. Its log is ${options.logFile}\n`
      + `This command started process ${pids()[0]}, which is still running.`);
    return true;
  });
});

test('two launches at once both open a window and leave one server', async t => {
  const { urls, pids } = await retryIfTaken(async () => {
    const ui = await setup(t);
    const results = await Promise.allSettled([openUi(ui.options), openUi(ui.options)]);
    const failed = results.find(result => result.status === 'rejected');
    // If one of the two servers got the port, nothing else had taken it.
    if (failed && /^ready$/m.test(ui.readLog())) assert.fail(new Error('a launch lost against the other one', { cause: failed.reason }));
    if (failed) throw failed.reason;
    return ui;
  });
  assert.equal(urls.length, 2);
  assert.notEqual(urls[0], urls[1]);
  await waitFor(() => pids().length === 2 && pids().filter(isAlive).length === 1);
  for (const url of urls) assert.equal(await visit(url), 303);
});

test('a ticket that is not 64 hex characters is refused', async t => {
  const { options, urls } = await setup(t);
  const good = 'a'.repeat(64);
  const bad = [good.slice(1), good + 'a', good.toUpperCase(), good + '\n', `${good.slice(4)}" -x`, '', null, 7, undefined];
  for (const ticket of bad) {
    const pipe = await fakePipe(t, answering({ ok: true, ticket }));
    await assert.rejects(openUi({ ...options, pipe }), /ticket/, String(ticket));
  }
  assert.deepEqual(urls, []);
  assert.equal(fs.existsSync(options.logFile), false);
});

test('the log is emptied first when it is over 1 MB', async t => {
  const prefill = size => ({ options }) => {
    fs.mkdirSync(path.dirname(options.logFile));
    fs.writeFileSync(options.logFile, 'x'.repeat(size - 1) + '\n');
  };
  const big = await launched(t, prefill(1024 * 1024 + 1));
  assert.match(big.readLog(), /^pid \d+\n/);
  const small = await launched(t, prefill(1024 * 1024));
  assert.match(small.readLog(), /^x+\npid \d+\n/);
});

test('a window that cannot be opened is an error', async t => {
  const pipe = await fakePipe(t, answering({ ok: true, ticket: 'a'.repeat(64) }));
  const { options } = await setup(t);
  const openWindow = async () => { throw new Error('no browser'); };
  await assert.rejects(openUi({ ...options, pipe, openWindow }), /no browser/);
});

// ---- browserCommand ---------------------------------------------------

test('browserCommand prefers Edge, then Chrome, then the default browser', () => {
  const url = 'http://example.localhost:1/open?ticket=0';
  const having = (...names) => file => names.some(name => file.endsWith(name));
  const edge = browserCommand(url, having('msedge.exe', 'chrome.exe'));
  assert.match(edge.file, /^[A-Z]:\\.*\\Microsoft\\Edge\\Application\\msedge\.exe$/i);
  assert.ok(edge.args.includes(`--app=${url}`));
  const chrome = browserCommand(url, having('chrome.exe'));
  assert.match(chrome.file, /^[A-Z]:\\.*\\Google\\Chrome\\Application\\chrome\.exe$/i);
  assert.ok(chrome.args.includes(`--app=${url}`));
  assert.deepEqual(browserCommand(url, () => false), {
    file: path.join(process.env.SystemRoot, 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', url],
  });
});

// ---- runUi ------------------------------------------------------------

test('no argument opens the real server', async t => {
  const lines = captureOutput(t);
  for (const args of [[], ['--from-shortcut']]) {
    const calls = [];
    assert.equal(await runUi(args, { openUi: async options => { calls.push(options); } }), 0);
    assert.equal(calls.length, 1);
    const [{ pipe, port, serverArgs, logFile, openWindow }] = calls;
    const root = fileURLToPath(new URL('..', import.meta.url));
    assert.equal(pipe, UI_PIPE);
    assert.equal(port, PORT);
    assert.deepEqual(serverArgs, [path.join(root, 'src', 'ui', 'main.js')]);
    assert.equal(logFile, path.join(root, 'logs', 'ui.log'));
    assert.equal(typeof openWindow, 'function');
  }
  assert.deepEqual(lines, []);
});

test('a failed open prints the reason and returns 1', async t => {
  const lines = captureOutput(t);
  assert.equal(await runUi([], { openUi: async () => { throw new Error('the reason'); } }), 1);
  assert.deepEqual(lines, ['the reason']);
});

test('--from-shortcut waits for a key after a failure, so the reason can be read', async t => {
  const run = runScript(t, `
    const { runUi } = await import(process.argv[1]);
    process.exitCode = await runUi(['--from-shortcut'], { openUi: async () => { throw new Error('the reason'); } });
  `);
  await waitFor(() => /the reason[^]*Press any key/.test(run.output));
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(run.child.exitCode, null);
  run.child.stdin.write('x');
  assert.deepEqual(await run.exited, [1, null]);
});

// The real askUi, on a test pipe instead of the real one.
const askOn = pipe => (given, ...rest) => {
  assert.equal(given, UI_PIPE);
  return askUi(pipe, ...rest);
};

test('stop stops the server, and returns when it is gone', async t => {
  const { options } = await launched(t);
  const lines = captureOutput(t);
  assert.equal(await runUi(['stop'], { askUi: askOn(options.pipe) }), 0);
  assert.deepEqual(lines, ['The UI server has stopped.']);
  assert.equal(await askUi(options.pipe, 'ticket'), null);
});

test('stop says so when no server is running', async t => {
  const lines = captureOutput(t);
  assert.equal(await runUi(['stop'], { askUi: askOn(uniquePipe()) }), 0);
  assert.deepEqual(lines, ['The UI server is not running.']);
});

test('stop fails when the server goes on answering, or may not be reached', async t => {
  const lines = captureOutput(t);
  assert.equal(await runUi(['stop'], { askUi: async () => ({ ok: true }) }), 1);
  assert.equal(await runUi(['stop'], { askUi: askOn(os.tmpdir()) }), 1);
  assert.deepEqual(lines, ['The UI server did not stop.', ADMIN_TEXT]);
});

test('anything else prints usage and returns 1', async t => {
  const lines = captureOutput(t);
  const never = async () => assert.fail('should not be called');
  for (const args of [['start'], ['--help'], ['stop', 'now'], ['--from-shortcut', 'x'], ['--install', 'x'], ['']]) {
    lines.length = 0;
    assert.equal(await runUi(args, { openUi: never, askUi: never, installShortcut: never }), 1, args.join(' '));
    assert.match(lines.join('\n'), /^usage:\n  stack ui .*\n  stack ui stop .*\n  stack ui --install /);
  }
});
