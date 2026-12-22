// Test daemon: the real Supervisor and IPC server on a throwaway pipe.
// Forked by startDaemon() in ../helpers.js.
//
// Usage: node daemon.js <pipePath> <configPath> <logDir>

import net from 'node:net';
import path from 'node:path';
import { PIPE_PATH } from '../../src/protocol.js';
import { Supervisor } from '../../src/supervisor.js';
import { attach } from '../../src/ipc-server.js';

const [pipePath, configPath, logDir] = process.argv.slice(2);
if (!pipePath || pipePath.toLowerCase() === PIPE_PATH.toLowerCase()) {
  throw new Error('test daemon needs its own pipe');
}

const childrenPath = path.join(path.dirname(configPath), 'children.json');
const supervisor = new Supervisor(configPath, logDir, { childrenPath });

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await supervisor.shutdownAll();
  process.exit(0);
}
process.on('message', msg => { if (msg === 'stop') shutdown(); });
process.on('disconnect', shutdown); // the test process died: don't linger

const server = net.createServer();
server.listen(pipePath, async () => {
  attach(server, supervisor, { onShutdown: shutdown });
  await supervisor.startAll();
  if (process.connected) process.send('ready');
});
