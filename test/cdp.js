// Drives headless Edge over its DevTools WebSocket, for the page tests.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { treeKill } from '../src/treekill.js';
import { waitFor } from './helpers.js';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

// For the skip option of a test.
export const edgeMissing = fs.existsSync(EDGE) ? false : 'Microsoft Edge is not installed';

const START_MS = 30000;
const ANSWER_MS = 30000;
const EXIT_MS = 5000;

const FLAGS = [
  '--headless=new',
  '--remote-debugging-port=0', // a free one, written to its profile folder
  '--do-not-de-elevate', // from an admin terminal it would hand over to a second process
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-extensions',
  '--disable-sync',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-background-timer-throttling',
  // Nothing but this machine can be reached.
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE *.localhost, EXCLUDE localhost, EXCLUDE 127.0.0.1',
];

const KEYS = {
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  PageUp: { code: 'PageUp', windowsVirtualKeyCode: 33 },
  End: { code: 'End', windowsVirtualKeyCode: 35 },
};

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`cannot connect to ${url}`));
  });
  const waiting = new Map(); // message id -> { resolve, reject }
  let lastId = 0;
  ws.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const caller = waiting.get(id);
    waiting.delete(id);
    if (error) caller?.reject(new Error(error.message));
    else caller?.resolve(result);
  };
  ws.onclose = () => {
    for (const { reject } of waiting.values()) reject(new Error('the browser closed the connection'));
    waiting.clear();
  };
  return (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) {
      reject(new Error('not connected to the browser'));
      return;
    }
    const id = ++lastId;
    waiting.set(id, { resolve, reject });
    setTimeout(() => {
      if (waiting.delete(id)) reject(new Error(`the browser does not answer ${method}`));
    }, ANSWER_MS).unref();
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

// Opens the url in a new browser. Everything it returns belongs to that browser.
export async function openPage(url, { width = 1160, height = 860 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kawaii-stack-edge-'));
  const child = spawn(EDGE, [...FLAGS, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let running = true;
  const exited = once(child, 'exit').catch(() => {}).then(() => { running = false; });
  let send;

  async function close() {
    if (running) {
      await send?.('Browser.close').catch(() => {});
      await Promise.race([exited, sleep(send ? EXIT_MS : 0, undefined, { ref: false })]);
      if (running) await treeKill(child.pid);
      await exited;
    }
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }

  async function openTab(tabUrl) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);

    async function evaluate(js) {
      const { result, exceptionDetails: thrown } = await call('Runtime.evaluate',
        { expression: js, awaitPromise: true, returnByValue: true });
      if (thrown) throw new Error(thrown.exception?.description ?? thrown.text);
      return result.value;
    }

    async function press(key) {
      const { text, ...codes } = KEYS[key];
      await call('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, text, ...codes });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key, ...codes });
    }

    // The real mouse: it acts on whatever is at that place by then.
    const mouse = (type, x, y, clickCount = 1) => call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });

    async function click(x, y, clickCount = 1) {
      await mouse('mousePressed', x, y, clickCount);
      await mouse('mouseReleased', x, y, clickCount);
    }

    async function doubleClick(x, y) {
      await click(x, y);
      await sleep(100);
      await click(x, y, 2);
    }

    async function drag(x, y, toX, toY) {
      await mouse('mousePressed', x, y);
      await mouse('mouseMoved', toX, toY);
      await mouse('mouseReleased', toX, toY);
    }

    // Edge will not make a window this narrow.
    const setHeight = value => call('Emulation.setDeviceMetricsOverride', { width, height: value, deviceScaleFactor: 1, mobile: false });

    async function showScrollbars(shown) {
      await call('Emulation.setScrollbarsHidden', { hidden: !shown });
      await setHeight(height + 1); // only a new size makes room for them, or takes it back
      await setHeight(height);
    }

    // The whole page, at 2x.
    async function screenshot(file) {
      await call('Page.bringToFront'); // a tab in the background is never drawn
      await showScrollbars(false); // they would cut off their own width
      const { cssContentSize } = await call('Page.getLayoutMetrics');
      const { data } = await call('Page.captureScreenshot',
        { captureBeyondViewport: true, clip: { ...cssContentSize, scale: 2 } });
      await showScrollbars(true);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    }

    await setHeight(height);
    // Otherwise only one tab has the focus.
    await call('Emulation.setFocusEmulationEnabled', { enabled: true });
    const { errorText } = await call('Page.navigate', { url: tabUrl });
    if (errorText) throw new Error(`cannot open ${tabUrl}: ${errorText}`);
    await waitFor(() => evaluate('location.href !== "about:blank" && document.readyState === "complete"'));
    return { eval: evaluate, press, click, doubleClick, drag, screenshot, openTab, close };
  }

  try {
    const [port, socketPath] = await waitFor(() => {
      if (!running) throw new Error('Edge ended before its DevTools were ready');
      try {
        const lines = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
        return lines.length === 2 && lines;
      } catch {
        return null; // not written yet
      }
    }, START_MS);
    send = await connect(`ws://127.0.0.1:${port}${socketPath}`);
    return await openTab(url);
  } catch (e) {
    await close();
    throw e;
  }
}
