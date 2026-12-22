import test from 'node:test';
import assert from 'node:assert/strict';
import { IpcClient } from '../src/tui/ipc-client.js';
import { freePort, startDaemon, svc, waitFor } from './helpers.js';

const answers = async port => {
  try { return (await fetch(`http://127.0.0.1:${port}/`)).ok; } catch { return false; }
};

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

test('stop() reports a daemon that crashed after ready', async t => {
  // A timeoutMs that is not a number makes the first health probe, 2 s after
  // the start, throw outside any handler.
  const port = await freePort();
  const daemon = await startDaemon([
    svc('a', { args: ['--http', String(port)], health: { mode: 'http', timeoutMs: 'bad' } }),
  ]);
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

test('stop() after kill() or a clean stop does not throw', async () => {
  const daemon = await startDaemon([svc('a')]);
  await daemon.stop();
  await daemon.stop();
  const killed = await startDaemon([svc('a')]);
  await killed.kill();
  await killed.stop();
});
