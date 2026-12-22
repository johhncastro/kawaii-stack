// Shared test helpers.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import nodeTest from 'node:test';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PIPE_PATH } from '../src/protocol.js';

const DAEMON_JS = fileURLToPath(new URL('./fixtures/daemon.js', import.meta.url));
const SVC_JS = fileURLToPath(new URL('./fixtures/svc.js', import.meta.url));

const TEST_MS = 180000;
const DAEMON_START_MS = 30000;

// node:test, but every t.after() function runs, the last one first. Its own
// t.after() skips the rest when one throws, and what those would have stopped
// keeps the process alive. The time limit is for a test that hangs.
export function test(name, ...rest) {
  const fn = rest.pop();
  return nodeTest(name, { timeout: TEST_MS, ...rest[0] }, t => {
    const cleanups = [];
    let over = false;
    t.after(async () => {
      over = true;
      const errors = [];
      while (cleanups.length) {
        try { await cleanups.pop()(); } catch (e) { errors.push(e); }
      }
      if (errors.length) throw errors[0];
    });
    // A test that ran out of time goes on, and may still start something.
    t.after = cleanup => (over ? cleanup() : cleanups.push(cleanup));
    return fn(t);
  });
}

export const uniquePipe = () => `\\\\.\\pipe\\kawaii-stack-test-${process.pid}-${randomUUID()}`;

// Overridden args are flags for the fixture, unless command is overridden too.
export function svc(id, { args = [], ...overrides } = {}) {
  return {
    id,
    type: 'bot',
    command: 'node',
    args: overrides.command ? args : [SVC_JS, ...args],
    cwd: os.tmpdir(),
    health: { mode: 'process', healthyAfterMs: 200 },
    restart: { backoffBaseMs: 100, backoffMaxMs: 200, maxConsecutive: 2 },
    ...overrides,
  };
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export async function waitFor(fn, ms = 10000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`waitFor: timed out after ${ms}ms`);
    await new Promise(r => setTimeout(r, 50));
  }
}

export async function startDaemon(services, { pipePath = uniquePipe() } = {}) {
  if (pipePath.toLowerCase() === PIPE_PATH.toLowerCase()) {
    throw new Error('startDaemon: refusing to use the real daemon pipe');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kawaii-stack-test-'));
  const configPath = path.join(dir, 'services.json');
  fs.writeFileSync(configPath, JSON.stringify({ services }));
  const removeDir = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

  const child = fork(DAEMON_JS, [pipePath, configPath, path.join(dir, 'logs')],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('close', resolve));

  const late = setTimeout(() => child.kill(), DAEMON_START_MS);
  try {
    await new Promise((resolve, reject) => {
      child.once('message', resolve); // the only message it sends is 'ready'
      child.once('error', reject);
      exited.then(code => reject(new Error(`test daemon exited (${code}) before ready:\n${stderr}`)));
    });
  } catch (e) {
    removeDir();
    throw e;
  } finally {
    clearTimeout(late);
  }

  // Kills only the forked fixture, by its own handle.
  let killed = false;
  const kill = async () => {
    killed = true;
    child.kill();
    await exited;
  };

  // Throws if the fixture crashed or hung, unless kill() ended it.
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      if (child.connected) child.send('stop', () => {}); // it may be dying already
      const hung = setTimeout(() => child.kill(), 15000);
      exited.then(() => clearTimeout(hung));
    }
    const code = await exited;
    removeDir();
    if (code !== 0 && !killed) {
      throw new Error(`test daemon exited (${code ?? child.signalCode}) before or during stop():\n${stderr}`);
    }
  };

  return { pipePath, configPath, dir, stop, kill };
}
