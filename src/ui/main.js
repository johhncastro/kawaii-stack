// The web UI's process, started by `stack ui`. Its output goes to a log file.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PIPE_PATH } from '../protocol.js';
import { Bridge } from './bridge.js';
import { readDomains } from './domains.js';
import { createUiServer, HOSTNAME, PORT, UI_PIPE } from './server.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const bridge = new Bridge({ pipePath: PIPE_PATH, domains: readDomains(path.join(root, 'services.json')) });
const server = createUiServer({ port: PORT, uiPipe: UI_PIPE, bridge, onExit: () => process.exit(0) });

try {
  await server.start();
  console.log(`[${new Date().toISOString()}] kawaii-stack UI on http://${HOSTNAME}:${PORT}, pid ${process.pid}`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1; // nothing is left open, so the process ends by itself
}
