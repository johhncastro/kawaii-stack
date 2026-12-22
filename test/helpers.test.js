import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { IpcClient } from '../src/tui/ipc-client.js';
import { freePort, startDaemon, svc, test, waitFor } from './helpers.js';

const answers = async port => {
  try { return (await fetch(`http://127.0.0.1:${port}/`)).ok; } catch { return false; }
};

// Every test file must be able to end, also after a failure.
test('every t.after() runs, last one first, when a test or another t.after() fails, or time runs out', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kawaii-stack-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'failing.mjs');
  fs.writeFileSync(file, `
    import { test } from ${JSON.stringify(new URL('./helpers.js', import.meta.url).href)};
    const leave = (t, name) => {
      const timer = setInterval(() => {}, 1000); // keeps the process alive
      t.after(() => { clearInterval(timer); console.log('cleaned ' + name); });
    };
    test('throws', t => {
      leave(t, 'a1');
      t.after(() => { throw new Error('bad cleanup'); });
      leave(t, 'a2');
      throw new Error('bad test');
    });
    test('only its cleanup throws', t => { leave(t, 'b'); t.after(async () => { throw new Error('worse cleanup'); }); });
    test('never ends', { timeout: 300 }, async t => {
      leave(t, 'c1');
      await new Promise(resolve => setTimeout(resolve, 600));
      leave(t, 'c2'); // too late, so at once
      await new Promise(() => {});
    });
    test('fine', { skip: false }, t => leave(t, 'd'));
  `);
  const { NODE_TEST_CONTEXT, ...env } = process.env; // or it would report to this run
  const child = spawn(process.execPath, [file], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  let code = null;
  once(child, 'close').then(([exitCode]) => { code = exitCode; });
  await waitFor(() => code !== null, 20000);
  assert.equal(code, 1);
  assert.deepEqual(output.match(/(?<=cleaned )\w+/g), ['a2', 'a1', 'b', 'c1', 'd', 'c2']);
  assert.deepEqual(output.match(/^(not )?ok .*/gm), [
    'not ok 1 - throws', 'not ok 2 - only its cleanup throws', 'not ok 3 - never ends', 'ok 4 - fine',
  ]);
  assert.match(output, /bad test/);
  assert.match(output, /worse cleanup/);
});

test('svc() runs the fixture with the given flags', async t => {
  const port = await freePort();
  const daemon = await startDaemon([svc('a', { args: ['--http', String(port)] })]);
  t.after(() => daemon.stop());
  await waitFor(() => answers(port));
});

test('svc() leaves the arguments of another command alone', () => {
  const { command, args } = svc('a', { command: 'C:/nope/none.exe', args: ['--x'] });
  assert.deepEqual({ command, args }, { command: 'C:/nope/none.exe', args: ['--x'] });
  assert.deepEqual(svc('a', { command: 'C:/nope/none.exe' }).args, []);
});

// For a daemon that the test itself is to stop.
const endAfter = (t, daemon) => t.after(async () => {
  await daemon.kill();
  await daemon.stop();
});

test('stop() reports a daemon that crashed after ready', async t => {
  // A timeoutMs that is not a number makes the first health probe, 2 s after
  // the start, throw outside any handler.
  const port = await freePort();
  const daemon = await startDaemon([
    svc('a', { args: ['--http', String(port)], health: { mode: 'http', timeoutMs: 'bad' } }),
  ]);
  endAfter(t, daemon);
  const client = new IpcClient({ pipePath: daemon.pipePath });
  t.after(() => client.stop());
  let online = false;
  client.on('online', () => { online = true; });
  client.on('offline', () => { online = false; });
  client.start();
  await waitFor(() => online);
  await waitFor(() => !online);
  await assert.rejects(daemon.stop(), /test daemon exited \(1\).*ERR_INVALID_ARG_TYPE/s);
});

test('stop() after kill() or a clean stop does not throw', async t => {
  const daemon = await startDaemon([svc('a')]);
  endAfter(t, daemon);
  await daemon.stop();
  await daemon.stop();
  const killed = await startDaemon([svc('a')]);
  endAfter(t, killed);
  await killed.kill();
  await killed.stop();
});
