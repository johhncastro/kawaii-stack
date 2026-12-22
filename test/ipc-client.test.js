import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { IpcClient } from '../src/tui/ipc-client.js';
import { PIPE_PATH, makeLineParser } from '../src/protocol.js';
import { startDaemon, svc, uniquePipe, waitFor } from './helpers.js';

// Every client is made here: throws before anything can dial the live daemon.
function makeClient(t, pipePath) {
  const client = new IpcClient({ pipePath });
  if (client.pipePath !== pipePath || pipePath === PIPE_PATH) {
    throw new Error('IpcClient is not using the test pipe');
  }
  t.after(() => client.stop());
  return client;
}

// A bare pipe server, for controlling exactly what the client receives.
async function rawServer(t, onMsg = () => {}) {
  const pipePath = uniquePipe();
  const sockets = [];
  const server = net.createServer(sock => {
    sockets.push(sock);
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', makeLineParser(msg => onMsg(msg, sock)));
  });
  await new Promise(resolve => server.listen(pipePath, resolve));
  const dropAll = () => sockets.forEach(s => s.destroy());
  t.after(() => new Promise(resolve => { dropAll(); server.close(resolve); }));
  return { pipePath, sockets, dropAll };
}

test('connects to the given pipe and receives a snapshot', async t => {
  const daemon = await startDaemon([svc('a')]);
  t.after(() => daemon.stop());
  const client = makeClient(t, daemon.pipePath);
  let snapshot = null;
  client.on('snapshot', m => { snapshot = m; });
  client.start();
  await waitFor(() => snapshot);
  assert.deepEqual(snapshot.services.map(s => s.id), ['a']);
});

test('onReply runs before later messages in the same chunk are emitted', async t => {
  const server = await rawServer(t, (msg, sock) => {
    if (msg.cmd !== 'status') return;
    sock.write(JSON.stringify({ id: msg.id, ok: true, data: {} }) + '\n'
      + '{"ev":"log","svc":"a","line":"x"}\n');
  });
  const client = makeClient(t, server.pipePath);
  const order = [];
  client.on('log', () => order.push('log'));
  client.start();
  await waitFor(() => client.connected);
  await client.request('status', {}, 5000, () => order.push('reply'));
  await waitFor(() => order.length === 2);
  assert.deepEqual(order, ['reply', 'log']);
});

test('stop() does not reconnect', async t => {
  const server = await rawServer(t);
  const client = makeClient(t, server.pipePath);
  client.start();
  await waitFor(() => client.connected && server.sockets.length === 1);
  client.stop();
  await sleep(1500);
  assert.equal(server.sockets.length, 1);
});

test('onReply runs once for a timeout, a disconnect and not connected', async t => {
  const server = await rawServer(t);
  const client = makeClient(t, server.pipePath);

  // Sends one request and records every onReply call made for it.
  const send = timeoutMs => {
    const replies = [];
    const done = client.request('status', {}, timeoutMs, msg => replies.push(msg));
    return { replies, done };
  };
  // onReply must already have run by the time the promise resolves.
  const check = async ({ replies, done }, error) => {
    const result = await done;
    assert.deepEqual(replies, [{ ok: false, error }]);
    assert.deepEqual(result, { ok: false, error });
  };

  const unconnected = send(100);
  await check(unconnected, 'not connected');

  client.start();
  await waitFor(() => client.connected && server.sockets.length === 1);
  const timedOut = send(100);
  await check(timedOut, 'request timed out');

  const dropped = send(200);
  server.dropAll();
  await check(dropped, 'disconnected');

  await sleep(300); // past every timeout: nothing may fire a second time
  for (const r of [unconnected, timedOut, dropped]) assert.equal(r.replies.length, 1);
});
