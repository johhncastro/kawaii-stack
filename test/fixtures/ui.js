// Test UI server: the real one on a throwaway port and pipes, which exits by
// itself soon after the last use. Started detached by ../launch.test.js.
//
// Usage: node ui.js <port> <uiPipe> <daemonPipe>

import { PIPE_PATH } from '../../src/protocol.js';
import { Bridge } from '../../src/ui/bridge.js';
import { createUiServer, PORT, UI_PIPE } from '../../src/ui/server.js';

console.log(`pid ${process.pid}`);

const [port, uiPipe, daemonPipe] = process.argv.slice(2);
const real = [PIPE_PATH, UI_PIPE].map(pipe => pipe.toLowerCase());
if (!Number(port) || Number(port) === PORT) throw new Error('test UI server needs its own port');
for (const pipe of [uiPipe, daemonPipe]) {
  if (!pipe || real.includes(pipe.toLowerCase())) throw new Error('test UI server needs its own pipes');
}

const bridge = new Bridge({ pipePath: daemonPipe, domains: new Map() });
const server = createUiServer({ port: Number(port), uiPipe, bridge, idleMs: 5000, onExit: () => process.exit(0) });

try {
  await server.start();
  console.log('ready');
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
