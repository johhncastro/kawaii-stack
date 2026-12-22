import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createUiServer, HOSTNAME, PORT, UI_PIPE } from '../src/ui/server.js';
import { Bridge } from '../src/ui/bridge.js';
import { askUi } from '../src/ui/launch.js';
import { PIPE_PATH } from '../src/protocol.js';
import { freePort, startDaemon, svc, test, uniquePipe, waitFor } from './helpers.js';
import { edgeMissing, openPage } from './cdp.js';

const PUBLIC = new URL('../src/ui/public/', import.meta.url);

const RESTART_BUILDS = 'Offline while it restarts. If its code changed since the last build, it rebuilds first and stays offline until that finishes. If that build fails, it may stay offline.';
const STAYS_STOPPED = 'Stays stopped until you start it again or this machine restarts.';
const BUILD_FAILED = 'Last build failed. Your latest code is not live';

const DAEMON_GONE = "Can't reach the kawaii-stack daemon. If this lasts more than a minute, start the KawaiiStack scheduled task.";
const UI_GONE = 'Disconnected. Open kawaii-stack again from the Start menu.';

// ---- helpers ----------------------------------------------------------

const browserTest = (name, fn) => test(name, { skip: edgeMissing }, fn);

const tunnel = (options = {}) => svc('cf-main', { type: 'tunnel', ...options });
// These ports are only shown: with 'process' health nothing opens or asks them.
const site = (id, port, options = {}) => svc(id, { type: 'web', port, ...options });

const CRASHES = { args: ['--exit-after', '10'], health: { mode: 'process', healthyAfterMs: 60000 } };
const crashed = { ...CRASHES, restart: { maxConsecutive: 0 } };
const retrying = { ...CRASHES, restart: { backoffBaseMs: 600000, backoffMaxMs: 600000 } };
const build = buildCmd => ({ mode: 'test', projectDir: os.tmpdir(), marker: 'kawaii-stack-test-no-such-file', buildCmd });

// A UI server for the daemon on this pipe, or on `port` instead of the one that
// was there before. `acts` collects every action that reaches it.
async function startUi(t, pipePath, { domains = {}, port: givenPort } = {}) {
  assert.notEqual(pipePath, PIPE_PATH);
  for (let attempt = 1; ; attempt++) {
    const port = givenPort ?? await freePort();
    const uiPipe = uniquePipe();
    assert.notEqual(port, PORT);
    assert.notEqual(uiPipe, UI_PIPE);
    const bridge = new Bridge({ pipePath, domains: new Map(Object.entries(domains)) });
    const acts = [];
    const act = bridge.act.bind(bridge);
    bridge.act = (id, action) => {
      acts.push([id, action]);
      return act(id, action);
    };
    const server = createUiServer({ port, uiPipe, bridge });
    t.after(() => server.stop());
    try {
      await server.start();
    } catch (e) {
      // Another process can grab the port between freePort() and here.
      if (attempt === 5 || !/in use/.test(e.message)) throw e;
      continue;
    }
    // The address that `stack ui` would open.
    const link = async () => `http://${HOSTNAME}:${port}/open?ticket=${(await askUi(uiPipe, 'ticket')).ticket}`;
    return { bridge, acts, port, server, link };
  }
}

async function openWindow(t, url, size) {
  const page = await openPage(url, size);
  t.after(() => page.close());
  return page;
}

// A test daemon with these services, a UI server for it, and a signed-in page.
async function open(t, services, { domains, ...size } = {}) {
  const daemon = await startDaemon(services);
  t.after(() => daemon.stop());
  const { bridge, acts, port, server, link } = await startUi(t, daemon.pipePath, { domains });
  const page = await openWindow(t, await link(), size);
  await waitFor(() => page.eval('!!document.querySelector(".row")'));

  // Evaluates an expression in which `row` is the row of that service.
  const inRow = (id, js) => page.eval(`(row => ${js})(document.querySelector('.row[data-id=${JSON.stringify(id)}]'))`);
  const label = (id, text) => waitFor(async () => await inRow(id, 'row.querySelector(".state").textContent') === text);
  const buttons = id => inRow(id, '[...row.querySelectorAll(".acts button")].map(b => b.textContent + (b.disabled ? " (off)" : ""))');
  // Clicks the visible button or link with this text.
  const click = (id, text) => inRow(id, `[...row.querySelectorAll('button, a')]
    .find(el => el.textContent === ${JSON.stringify(text)} && el.checkVisibility()).click()`);
  // With the real mouse, at this part of the button's width.
  const doubleClick = async (id, text, part) => page.doubleClick(...await inRow(id, `(({ left, top, width, height }) => [left + width * ${part}, top + height / 2])(
    [...row.querySelectorAll('button')].find(el => el.textContent === ${JSON.stringify(text)} && el.checkVisibility()).getBoundingClientRect())`));
  const promptText = id => inRow(id, '[...row.querySelectorAll(".ask p > *")].map(el => el.textContent)');
  const messages = id => inRow(id, '[...row.querySelectorAll(".message p")].filter(p => p.checkVisibility()).map(p => p.textContent)');
  const message = async id => (await messages(id))[0] ?? null;
  // Until the page has shown a new state, seen by an uptime that moved on.
  const nextUpdate = async () => {
    const uptimes = () => page.eval('[...document.querySelectorAll(".up")].map(up => up.textContent).join()');
    const before = await uptimes();
    await waitFor(async () => await uptimes() !== before);
  };
  return { daemon, port, server, link, page, bridge, acts, inRow, label, buttons, click, doubleClick, promptText, messages, message, nextUpdate };
}

// What is on a service page.
function servicePage(page) {
  const texts = selector => page.eval(`[...document.querySelectorAll('.service ${selector}')].filter(el => el.checkVisibility()).map(el => el.textContent)`);
  return {
    texts,
    shows: title => waitFor(async () => (await texts('h1'))[0] === title),
    label: word => waitFor(async () => (await texts('.state'))[0] === word),
    buttons: () => page.eval(`[...document.querySelectorAll('.service .acts button')].map(b => b.textContent + (b.disabled ? ' (off)' : ''))`),
    facts: async () => {
      const values = await texts('dd');
      return Object.fromEntries((await texts('dt')).map((name, i) => [name, values[i]]));
    },
    click: text => page.eval(`[...document.querySelectorAll('.service :is(a, button)')]
      .find(el => el.textContent === ${JSON.stringify(text)} && el.checkVisibility()).click()`),
    lines: () => page.eval('[...document.querySelectorAll(".log > div")].map(line => [...line.children].map(cell => cell.textContent))'),
  };
}

// Takes the place of the log view that is opened next.
function fakeLog(bridge) {
  const log = {};
  bridge.openLog = (id, { onReset, onLine }) => {
    Object.assign(log, { reset: onReset, line: onLine });
    onReset([]);
    return () => {};
  };
  return log;
}

const twoDigits = n => String(n).padStart(2, '0');
const dayOf = date => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(twoDigits).join('-');
const clockOf = date => date.toTimeString().slice(0, 8);

const textOf = (page, selector) => page.eval(`document.querySelector(${JSON.stringify(selector)}).textContent`);
const idsIn = (page, selector) => page.eval(`[...document.querySelectorAll('${selector} .row')].map(row => row.dataset.id)`);

// The visible texts that are cut off by, or stick out of, an element they are in.
const textOutsideItsBox = page => page.eval(`{
  const texts = document.createTreeWalker(document.querySelector('main'), NodeFilter.SHOW_TEXT);
  const outside = [];
  while (texts.nextNode()) {
    const { currentNode: text } = texts;
    if (!text.textContent.trim() || !text.parentNode.checkVisibility() || text.parentNode.closest('.announce, .unseen')) continue;
    const range = document.createRange();
    range.selectNodeContents(text);
    const { left, right } = range.getBoundingClientRect();
    for (let el = text.parentNode; el !== document.body; el = el.parentNode) {
      if (getComputedStyle(el).display === 'contents') continue;
      const box = el.getBoundingClientRect();
      if (left < box.left - 1 || right > box.right + 1) {
        outside.push(text.textContent);
        break;
      }
    }
  }
  outside;
}`);
const focused = page => page.eval('[document.activeElement.closest(".row")?.dataset.id, document.activeElement.textContent]');

// ---- tests ------------------------------------------------------------

test('source files avoid unsafe DOM calls', () => {
  const files = fs.readdirSync(PUBLIC);
  for (const name of ['app.js', 'cats.js', 'favicon.svg', 'index.html', 'render.js', 'style.css']) {
    assert.ok(files.includes(name), name);
  }
  for (const name of files) {
    const source = fs.readFileSync(new URL(name, PUBLIC), 'utf8');
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, name);
    assert.doesNotMatch(source, /\s(style|on[a-z]+)\s*=\s*["'`]|setAttribute\(\s*["'`](style|on)/i, name);
  }
});

browserTest('shows the headline, tunnel, sites and bots with state words and tooltips', async t => {
  const { page, bridge, inRow, label } = await open(t, [
    tunnel(), site('shop', 4101), svc('robot'), site('blog', 4102), site('off', 4103, { enabled: false }),
  ], { domains: { shop: 'shop.example' } });
  await waitFor(async () => await textOf(page, 'h1') === '4 of 4 healthy');
  assert.equal(await textOf(page, '.top p'), 'The daemon is online.');
  assert.equal(await page.eval('getComputedStyle(document.querySelector("h1")).color'), 'rgb(255, 241, 250)');

  assert.deepEqual(await idsIn(page, '.tunnels'), ['cf-main']);
  assert.deepEqual(await idsIn(page, '.sites'), ['shop', 'blog', 'off']);
  assert.deepEqual(await idsIn(page, '.bots'), ['robot']);
  assert.match(await textOf(page, '.bots h2'), /^Bots/);
  assert.equal(await page.eval('document.querySelector(".others").checkVisibility()'), false);

  assert.equal(await inRow('cf-main', 'row.querySelector(".name").textContent'), 'Tunnel');
  assert.equal(await inRow('cf-main', 'row.querySelector(".id").textContent'), 'cf-main');
  assert.equal(await inRow('shop', 'row.querySelector(".name").textContent'), 'shop.example');
  assert.equal(await inRow('shop', 'row.querySelector(".id").textContent'), 'shop, port 4101');
  assert.equal(await inRow('blog', 'row.querySelector(".id").textContent'), 'port 4102');
  await label('off', 'disabled');
  for (const { id, label: word, tooltip } of bridge.current().services) {
    assert.deepEqual(await inRow(id, '[row.querySelector(".state").textContent, row.querySelector(".state").title]'), [word, tooltip]);
  }
  assert.match(await inRow('shop', 'row.querySelector(".up").textContent'), /^up \d+s$/);
  assert.equal(await inRow('off', 'row.querySelector(".up").textContent'), '');
  // Every site and bot has a cat, which says nothing to a screen reader.
  assert.equal(await page.eval('document.querySelectorAll(".row .cat[aria-hidden=true]").length'), 4);
  assert.doesNotMatch(await page.eval('document.body.innerText'), /\bconnected\b/i);
});

browserTest('uptimes have a space between their two parts', async t => {
  const { bridge, inRow } = await open(t, [svc('a')]);
  const ago = { s: 1000, m: 60e3, h: 3600e3, d: 86400e3 };
  const current = bridge.current.bind(bridge);
  let upSince = null;
  bridge.current = () => ({ ...current(), services: current().services.map(view => ({ ...view, upSince })) });
  for (const [since, text] of [
    [3 * ago.d + 10 * ago.h + 5 * ago.m, 'up 3d 10h'],
    [2 * ago.h + 7 * ago.m + 9 * ago.s, 'up 2h 7m'],
    [59 * ago.m, 'up 59m 0s'],
    [-ago.h, 'up 0s'],
  ]) {
    upSince = Date.now() - since;
    bridge.emit('state', bridge.current());
    await waitFor(async () => await inRow('a', 'row.querySelector(".up").textContent') === text);
  }
});

browserTest('row buttons per state', async t => {
  const { label, buttons, bridge, inRow } = await open(t, [
    svc('builds', { enabled: false, build: build('ping -n 6 127.0.0.1 > nul') }),
    svc('fine'), svc('broken', crashed), svc('retry', retrying),
    svc('slow', { health: { mode: 'process', healthyAfterMs: 60000 } }),
    svc('off', { enabled: false }),
  ]);
  bridge.act('builds', 'build');
  for (const [id, word, expected] of [
    ['builds', 'building', ['Restart (off)', 'Logs']],
    ['fine', 'healthy', ['Restart', 'Logs']],
    ['broken', 'failed', ['Start', 'Logs']],
    ['retry', 'crashed, retrying', ['Restart', 'Stop', 'Logs']],
    ['slow', 'starting', ['Restart (off)', 'Logs']],
    ['off', 'disabled', ['Start', 'Logs']],
  ]) {
    await label(id, word);
    assert.deepEqual(await buttons(id), expected, id);
  }
  // While an action is on its way, nothing else can be asked of that service.
  bridge.actions.set('fine', { n: 1, id: 'fine', action: 'restart', at: Date.now(), phase: 'working', message: '' });
  await waitFor(() => inRow('fine', 'row.querySelector(".acts button").disabled'));
  assert.deepEqual(await buttons('fine'), ['Restart (off)', 'Logs']);
});

browserTest('build-failed note links to the service page', async t => {
  const { page, label, click, inRow } = await open(t, [site('my site/2', 4101, { build: build('exit 1') })]);
  await label('my site/2', 'healthy');
  assert.equal(await inRow('my site/2', 'row.querySelector(".id a").textContent'), BUILD_FAILED);
  await click('my site/2', BUILD_FAILED);
  assert.equal(await page.eval('location.hash'), '#/my%20site%2F2');
});

browserTest('Logs and a click on the row open the service page; other clicks do not', async t => {
  const { page, label, click, inRow } = await open(t, [svc('a/b')]);
  await label('a/b', 'healthy');
  const opened = async () => {
    const hash = await page.eval('location.hash');
    await page.eval('location.hash = ""');
    return hash;
  };
  await click('a/b', 'Logs');
  assert.equal(await opened(), '#/a%2Fb');
  await inRow('a/b', 'row.querySelector(".state").click()');
  assert.equal(await opened(), '#/a%2Fb');
  await click('a/b', 'Restart');
  await inRow('a/b', 'row.querySelector(".ask p").click()');
  await click('a/b', 'Cancel');
  assert.equal(await opened(), '');
});

browserTest('selecting text in a row does not open the service page', async t => {
  const { page, label, inRow } = await open(t, [site('shop', 4101)]);
  await label('shop', 'healthy');
  const { left, right, y } = await inRow('shop', `(({ left, right, top, height }) => ({ left, right, y: top + height / 2 }))(
    (range => { range.selectNodeContents(row.querySelector('.id')); return range; })(document.createRange()).getBoundingClientRect())`);
  await page.drag(left + 1, y, right - 1, y);
  assert.match(await page.eval('getSelection().toString()'), /ort 410/);
  assert.equal(await page.eval('location.hash'), '');
  await page.click(left + 5, y); // a click still does, also on the selected text
  assert.equal(await page.eval('location.hash'), '#/shop');
});

browserTest('site title links to https://<domain>; without a domain it is plain text', async t => {
  const { inRow } = await open(t, [site('shop', 4101), site('blog', 4102, { name: 'My blog' })], { domains: { shop: 'shop.example' } });
  assert.deepEqual(await inRow('shop', '(a => [a.textContent, a.href, a.target, a.rel])(row.querySelector(".name a"))'),
    ['shop.example', 'https://shop.example/', '_blank', 'noopener noreferrer']);
  assert.equal(await inRow('blog', 'row.querySelector(".name").textContent'), 'My blog');
  assert.equal(await inRow('blog', 'row.querySelector(".name a")'), null);
  assert.equal(await inRow('blog', 'row.querySelector(".id").textContent'), 'blog, port 4102');
});

browserTest('Restart asks first with the spec wording; Cancel sends nothing', async t => {
  const { page, acts, inRow, label, buttons, click, promptText } = await open(t, [
    tunnel(), site('shop', 4101, { build: build('exit 0') }), svc('robot'), svc('retry', retrying),
  ], { domains: { shop: 'shop.example' } });
  for (const [id, word, action, title, text, confirm] of [
    ['cf-main', 'healthy', 'Restart', 'Restart the tunnel?', 'All public sites go offline for a few seconds.', 'Restart tunnel'],
    ['shop', 'healthy', 'Restart', 'Restart shop.example?', RESTART_BUILDS, 'Restart shop.example'],
    ['robot', 'healthy', 'Restart', 'Restart robot?', 'Offline for a few seconds.', 'Restart robot'],
    ['retry', 'crashed, retrying', 'Stop', 'Stop retry?', 'Stays stopped until you start it again or this machine restarts.', 'Stop retry'],
  ]) {
    await label(id, word);
    const before = await buttons(id);
    await click(id, action);
    assert.deepEqual(await promptText(id), [title, text]);
    assert.deepEqual(await inRow(id, '[...row.querySelectorAll(".ask button")].map(b => b.textContent)'), [confirm, 'Cancel']);
    assert.equal(await page.eval('document.querySelectorAll(".ask").length'), 1);
    await click(id, 'Cancel');
    assert.equal(await page.eval('document.querySelector(".ask")'), null);
    assert.deepEqual(await buttons(id), before);
  }
  // Escape cancels too, and the focus goes back to the button that asked.
  await inRow('robot', 'row.querySelector(".acts button").focus()');
  await page.press('Enter');
  assert.deepEqual(await promptText('robot'), ['Restart robot?', 'Offline for a few seconds.']);
  assert.equal(await page.eval('document.activeElement.textContent'), 'Cancel');
  await page.press('Escape');
  assert.equal(await page.eval('document.querySelector(".ask")'), null);
  assert.equal(await inRow('robot', 'row.querySelector(".acts button") === document.activeElement'), true);
  assert.deepEqual(acts, []);
});

browserTest('confirming sends one POST and the row returns to healthy', async t => {
  const { page, bridge, acts, label, buttons, click, message } = await open(t, [svc('robot')]);
  await label('robot', 'healthy');
  const { pid } = bridge.current().services[0];
  await click('robot', 'Restart');
  await click('robot', 'Restart robot');
  assert.equal(await page.eval('document.querySelector(".ask")'), null);
  await waitFor(() => bridge.current().actions[0]?.phase === 'done');
  await waitFor(async () => await textOf(page, '[role=status]') === 'robot: restart done');
  await label('robot', 'healthy');
  assert.notEqual(bridge.current().services[0].pid, pid);
  assert.deepEqual(acts, [['robot', 'restart']]);
  assert.deepEqual(await buttons('robot'), ['Restart', 'Logs']);
  assert.equal(await message('robot'), null);
});

browserTest('a double-click acts once, whatever moves under the pointer', async t => {
  const { page, bridge, acts, label, click, doubleClick, promptText } = await open(t, [
    svc('a'), svc('off', { enabled: false }), svc('b'),
  ]);
  await label('b', 'healthy');
  // Closing the prompt moves the row below it up: its background, then its button.
  for (const [i, part] of [0.1, 0.85].entries()) {
    await label('a', 'healthy');
    await click('a', 'Restart');
    await doubleClick('a', 'Restart a', part);
    await waitFor(() => bridge.current().actions.some(({ n, id, phase }) => id === 'a' && n > i && phase === 'done'));
    assert.deepEqual(acts.splice(0), [['a', 'restart']]);
    assert.equal(await page.eval('location.hash'), '');
  }
  // The prompt moves from one row to another, and its confirm button with it.
  await label('a', 'healthy');
  for (const part of [0.1, 0.5, 0.9]) {
    await click('a', 'Restart');
    await doubleClick('b', 'Restart', part);
    assert.deepEqual(await promptText('b'), ['Restart b?', 'Offline for a few seconds.']);
    await click('b', 'Cancel');
  }
  assert.deepEqual(acts, []);
});

browserTest('while the tunnel prompt is open its sites have class "dimmed"', async t => {
  const { page, label, click } = await open(t, [tunnel(), site('a', 4101), site('b', 4102), svc('robot')]);
  const dimmed = () => page.eval('[...document.querySelectorAll(".dimmed")].map(row => row.dataset.id)');
  await label('cf-main', 'healthy');
  await label('a', 'healthy');
  assert.deepEqual(await dimmed(), []);
  await click('cf-main', 'Restart');
  assert.deepEqual(await dimmed(), ['a', 'b']);
  await click('a', 'Restart'); // asks about a instead
  assert.deepEqual(await dimmed(), []);
  await click('cf-main', 'Restart');
  await click('cf-main', 'Cancel');
  assert.deepEqual(await dimmed(), []);
});

browserTest('without a running tunnel the pipe and the sites are grey, and the header says that they are offline', async t => {
  const { page, bridge, label, inRow, buttons } = await open(t, [tunnel(crashed), site('a', 4101), site('b', 4102), svc('robot')]);
  const GREY = 'rgb(86, 66, 122)';
  const GREY_FUR = 'rgb(141, 120, 173)';
  const PINK = 'rgb(255, 175, 215)';
  const look = () => page.eval(`{
    const style = (selector, pseudo) => getComputedStyle(document.querySelector(selector), pseudo);
    const row = id => \`.row[data-id=\${id}]\`;
    ({
      tunnel: style('.tunnel .line').backgroundImage === 'none' ? style('.tunnel .line').backgroundColor : 'gradient',
      pipe: ['.tunnel .below', row('a')].map(selector => style(selector, '::before')).concat(style(row('b') + ' .line', '::before'))
        .map(({ backgroundImage, backgroundColor }) => (backgroundImage === 'none' ? backgroundColor : 'gradient')),
      branch: style(row('a') + ' .line', '::after').backgroundColor,
      fur: ['a', 'robot'].map(id => style(row(id) + ' .fur').fill),
      faded: ['a', 'robot'].map(id => style(row(id) + ' .state').opacity),
      acts: style(row('a') + ' .acts').opacity,
    });
  }`);
  const grey = {
    tunnel: GREY, pipe: [GREY, GREY, GREY], branch: GREY, fur: [GREY_FUR, 'rgb(196, 155, 255)'], faded: ['0.5', '1'], acts: '1',
  };
  await label('cf-main', 'failed');
  for (const id of ['a', 'b', 'robot']) await label(id, 'healthy'); // they do answer on this machine
  assert.equal(await textOf(page, '.top p'), 'Tunnel failed, so all public sites are offline.');
  // Every text on the grey bar is light.
  assert.deepEqual(await inRow('cf-main', '[".name", ".id", ".notes .bad", ".state"].map(name => getComputedStyle(row.querySelector(name)).color)'),
    Array(4).fill('rgb(255, 241, 250)'));
  const fur = (await look()).fur[1];
  assert.deepEqual(await look(), { ...grey, fur: [GREY_FUR, fur] });
  assert.notEqual(fur, GREY_FUR);
  assert.deepEqual(await buttons('a'), ['Restart', 'Logs']);

  // Any other state, as the daemon would send it.
  const send = status => {
    bridge.client.removeAllListeners('snapshot');
    bridge.client.on('snapshot', () => { bridge.snapshotAt = performance.now(); });
    bridge.statuses.set('cf-main', { ...bridge.statuses.get('cf-main'), ...status });
    bridge.emit('state', bridge.current());
  };
  send({ state: 'healthy', pid: 1, note: '' });
  await label('cf-main', 'healthy');
  assert.equal(await textOf(page, '.top p'), 'The daemon is online.');
  assert.deepEqual(await look(), {
    tunnel: 'gradient', pipe: [PINK, 'gradient', 'rgb(244, 155, 240)'], branch: PINK, fur: [PINK, fur], faded: ['1', '1'], acts: '1',
  });
  send({ state: 'stopped', pid: null });
  await label('cf-main', 'stopped');
  assert.equal(await textOf(page, '.top p'), 'Tunnel is stopped, so all public sites are offline.');
  assert.deepEqual(await look(), { ...grey, fur: [GREY_FUR, fur] });
  // The daemon does not know whether this one works.
  send({ state: 'external' });
  await label('cf-main', 'external');
  assert.equal((await look()).tunnel, 'gradient');
  assert.equal(await textOf(page, '.top p'), 'Tunnel is external.');
  assert.equal(await inRow('a', 'row.querySelector(".state").textContent'), 'healthy');
});

browserTest('Start on a stopped service does not ask', async t => {
  const { page, acts, label, click } = await open(t, [svc('off', { enabled: false })]);
  await label('off', 'disabled');
  await click('off', 'Start');
  assert.equal(await page.eval('document.querySelector(".ask")'), null);
  await label('off', 'healthy');
  assert.deepEqual(acts, [['off', 'start']]);
});

browserTest('failed action message stays on the row until dismissed', async t => {
  const { page, label, click, message, nextUpdate } = await open(t, [svc('broken', crashed), svc('fine')]);
  await label('broken', 'failed');
  assert.equal(await message('broken'), null);
  await click('broken', 'Start');
  const text = await waitFor(() => message('broken'));
  assert.match(text, /^Start at \d\d:\d\d\. Did not come up: failed$/);
  assert.equal(await textOf(page, '[role=status]'), 'broken: Did not come up: failed');
  await nextUpdate();
  assert.equal(await message('broken'), text);
  assert.equal(await message('fine'), null);
  await click('broken', 'Dismiss');
  assert.equal(await message('broken'), null);
  await nextUpdate();
  assert.equal(await message('broken'), null);
  await click('broken', 'Start'); // a new failure still shows
  assert.match(await waitFor(() => message('broken')), /Did not come up: failed$/);
});

browserTest('a message says which action it is about and when that was', async t => {
  const { bridge, label, message } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  const now = new Date();
  const earlier = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3, 9, 5);
  let n = 0;
  for (const [action, at, expected] of [
    ['restart', now, `Restart at ${clockOf(now).slice(0, 5)}. The reason`],
    ['build', earlier, `Build on ${dayOf(earlier)} at 09:05. The reason`],
  ]) {
    bridge.actions.set('a', { n: ++n, id: 'a', action, at: at.getTime(), phase: 'failed', message: 'The reason' });
    bridge.emit('state', bridge.current());
    await waitFor(async () => await message('a') === expected);
  }
});

browserTest('an action the server refuses says why on the row until dismissed', async t => {
  const { bridge, label, click, message } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  await click('a', 'Restart');
  bridge.act = () => ({ ok: false, status: 409, reason: 'A build is running for it' });
  await click('a', 'Restart a');
  assert.equal(await waitFor(() => message('a')), 'A build is running for it');
  await click('a', 'Dismiss');
  assert.equal(await message('a'), null);
});

browserTest('a refusal does not hide a later failure, and each is dismissed by itself', async t => {
  const { bridge, label, click, message, messages, nextUpdate } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  const at = Date.now();
  const FAILED = `Build at ${clockOf(new Date(at)).slice(0, 5)}. The build failed`;
  const act = (n, phase, text = '') => {
    bridge.actions.set('a', { n, id: 'a', action: 'build', at, phase, message: text });
    bridge.emit('state', bridge.current());
  };
  await click('a', 'Restart');
  const REFUSED = 'Another action on it is still running';
  bridge.act = () => ({ ok: false, status: 409, reason: REFUSED });
  await click('a', 'Restart a');
  await waitFor(() => message('a'));
  act(1, 'working'); // from another window
  act(1, 'failed', 'The build failed');
  await waitFor(async () => (await messages('a')).includes(FAILED));
  assert.deepEqual(await messages('a'), [REFUSED, FAILED]);
  await click('a', 'Dismiss');
  assert.deepEqual(await messages('a'), [FAILED]);
  await nextUpdate();
  assert.deepEqual(await messages('a'), [FAILED]);
  await click('a', 'Dismiss');
  assert.deepEqual(await messages('a'), []);
});

browserTest('two notes on a row are apart, on the screen and in the text', async t => {
  const twice = { ...CRASHES, restart: { backoffBaseMs: 10, backoffMaxMs: 10, maxConsecutive: 2 } };
  const { label, inRow } = await open(t, [tunnel(twice), svc('robot', twice)]);
  for (const id of ['cf-main', 'robot']) {
    await label(id, 'failed');
    assert.equal(await inRow(id, 'row.querySelector(".notes").textContent'),
      'gave up after 2 restarts, restarted 2 times since the daemon started');
    const [first, second] = await inRow(id, `[...row.querySelectorAll('.notes > :is(.bad, .idle)')]
      .map(note => note.getBoundingClientRect()).map(({ left, right, top }) => ({ left, right, top }))`);
    assert.equal(first.top, second.top);
    assert.equal(second.left - first.right, 10);
  }
});

browserTest('failed service: headline is red and names it, its branch has class "cut", order unchanged', async t => {
  const { page, label, inRow } = await open(t, [
    tunnel(), site('a', 4101), site('b', 4102, crashed), site('c', 4103), svc('robot', retrying),
  ]);
  await label('b', 'failed');
  await label('robot', 'crashed, retrying');
  await waitFor(async () => await textOf(page, 'h1') === '3 of 5 healthy');
  assert.equal(await textOf(page, '.top p'), 'b failed. robot crashed and is retrying.');
  const colour = selector => page.eval(`getComputedStyle(document.querySelector('${selector}')).color`);
  assert.equal(await colour('h1'), 'rgb(255, 143, 159)');
  assert.equal(await inRow('b', 'row.querySelector(".id").textContent'), 'port 4102gave up after 0 restarts');
  assert.deepEqual(await idsIn(page, '.sites'), ['a', 'b', 'c']);
  assert.deepEqual(await page.eval('[...document.querySelectorAll(".cut")].map(row => row.dataset.id)'), ['b']);
  const fur = id => inRow(id, 'getComputedStyle(row.querySelector(".fur")).fill');
  assert.equal(await fur('a'), 'rgb(255, 175, 215)');
  assert.equal(await fur('b'), 'rgb(255, 143, 159)');
  assert.equal(await fur('c'), 'rgb(196, 155, 255)');
  assert.equal(await fur('robot'), 'rgb(255, 207, 122)');
});

browserTest('no tunnel: no pipe is drawn; unknown type appears under "Other"', async t => {
  const pipe = '(row => [getComputedStyle(row, "::before").content, getComputedStyle(row.querySelector(".line"), "::after").content])(document.querySelector(".sites .row"))';
  const without = await open(t, [site('a', 4101), svc('odd', { type: 'cron' })]);
  assert.deepEqual(await without.page.eval(pipe), ['none', 'none']);
  assert.equal(await without.page.eval('document.querySelector(".tunnels").checkVisibility()'), false);
  assert.equal(await textOf(without.page, '.others h2'), 'Other');
  assert.deepEqual(await idsIn(without.page, '.others'), ['odd']);

  // The same probe sees the pipe when there is a tunnel. A second one is listed.
  const two = await open(t, [tunnel(), svc('cf-2', { type: 'tunnel' }), site('a', 4101), site('b', 4102)]);
  assert.deepEqual(await two.page.eval(pipe), ['""', '""']);
  assert.deepEqual(await idsIn(two.page, '.tunnels'), ['cf-main']);
  assert.deepEqual(await idsIn(two.page, '.others'), ['cf-2']);
});

browserTest('at 480 px wide, document.scrollingElement.scrollWidth <= 480', async t => {
  const long = 'a-very-long-service-name-without-any-spaces-'.repeat(3) + 'x';
  const { page, inRow, label, click, message } = await open(t, [
    tunnel(), site('shop', 4101, { build: build('exit 1') }), site(long, 4102, crashed), svc('robot', retrying),
  ], { width: 480 });
  await label('shop', 'healthy');
  await label('robot', 'crashed, retrying');
  await label(long, 'failed');
  await click(long, 'Start');
  await waitFor(() => message(long));
  const check = async what => {
    assert.equal(await page.eval('innerWidth'), 480);
    assert.ok(await page.eval('document.scrollingElement.scrollWidth') <= 480, what);
    // Nothing is cut off either: every element is inside the window.
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('main *')].filter(el => el.checkVisibility())
      .filter(el => el.getBoundingClientRect().right > 480 || el.getBoundingClientRect().left < 0)
      .map(el => el.outerHTML.slice(0, 80))`), [], what);
    assert.deepEqual(await textOutsideItsBox(page), [], what);
  };
  await check('rows');
  // State, uptime and buttons are below the name.
  assert.ok(await page.eval(`(row => row.querySelector('.state').getBoundingClientRect().top
    >= row.querySelector('.id').getBoundingClientRect().bottom)(document.querySelector('.sites .row'))`));
  for (const [id, action] of [['cf-main', 'Restart'], ['shop', 'Restart'], ['robot', 'Stop']]) {
    await click(id, action);
    await check(`${action} ${id}`);
  }
  // The check does see text that is cut off.
  await inRow('shop', '["white-space", "overflow", "width"].forEach((name, i) => row.querySelector(".name").style.setProperty(name, ["nowrap", "hidden", "20px"][i]))');
  assert.deepEqual(await textOutsideItsBox(page), ['shop']);
});

browserTest('the three buttons of a crashed service stay on one line, clear of the text', async t => {
  for (const width of [480, 720, 1160]) {
    const { page, label, inRow } = await open(t, [tunnel(retrying), svc('robot', retrying)], { width });
    for (const id of ['cf-main', 'robot']) {
      await label(id, 'crashed, retrying');
      const { boxes, state, line } = await inRow(id, `(box => ({
        boxes: [...row.querySelectorAll('.acts button')].map(box), state: box(row.querySelector('.state')), line: box(row.querySelector('.line')),
      }))(el => { const { left, right, top, bottom } = el.getBoundingClientRect(); return { left, right, top, bottom }; })`);
      const what = `${id} at ${width}`;
      assert.equal(boxes.length, 3);
      assert.equal(new Set(boxes.map(({ top }) => top)).size, 1, what);
      assert.ok(boxes.every(({ top, bottom }) => bottom - top < 45), what); // one line of text each
      assert.ok(state.bottom - state.top < 30, what);
      assert.ok(boxes[2].right <= line.right && boxes[0].left >= line.left, what);
      assert.ok(boxes[0].left >= state.right || boxes[0].top >= state.bottom, what);
    }
    assert.deepEqual(await textOutsideItsBox(page), [], width);
    await page.close();
  }
});

browserTest('buttons are reachable by Tab and show a focus outline', async t => {
  const { page, label } = await open(t, [tunnel(), site('shop', 4101)], { domains: { shop: 'shop.example' } });
  await label('cf-main', 'healthy');
  await label('shop', 'healthy');
  const reached = [];
  for (let i = 0; i < 5; i++) {
    await page.press('Tab');
    reached.push(await page.eval(`(el => {
      const { outlineStyle, outlineWidth } = getComputedStyle(el);
      return [el.closest('.row')?.dataset.id, el.textContent, outlineStyle, parseFloat(outlineWidth) >= 2];
    })(document.activeElement)`));
  }
  assert.deepEqual(reached, [
    ['cf-main', 'Restart', 'solid', true],
    ['cf-main', 'Logs', 'solid', true],
    ['shop', 'shop.example', 'solid', true],
    ['shop', 'Restart', 'solid', true],
    ['shop', 'Logs', 'solid', true],
  ]);
});

browserTest('an update does not close an open prompt or move focus', async t => {
  const { page, bridge, label, click, promptText, nextUpdate } = await open(t, [svc('a'), svc('b')]);
  await label('a', 'healthy');
  await label('b', 'healthy');
  await click('a', 'Restart');
  await page.press('Tab');
  await page.press('Tab'); // from Cancel to the next row
  await page.eval('window.focused = document.activeElement');
  assert.equal(await page.eval('focused.closest(".row").dataset.id + " " + focused.textContent'), 'b Logs');
  await nextUpdate();
  bridge.act('b', 'stop');
  await label('b', 'stopped');
  await nextUpdate();
  assert.deepEqual(await promptText('a'), ['Restart a?', 'Offline for a few seconds.']);
  assert.equal(await page.eval('focused === document.activeElement'), true);
});

browserTest('a prompt closes when its action is no longer possible, and the focus goes to Logs', async t => {
  const { page, bridge, label, click } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  await click('a', 'Restart');
  assert.deepEqual(await focused(page), ['a', 'Cancel']);
  bridge.act('a', 'stop'); // from another window
  await label('a', 'stopped');
  assert.equal(await page.eval('document.querySelector(".ask")'), null);
  assert.deepEqual(await focused(page), ['a', 'Logs']);
});

browserTest('the focus goes to Logs after confirming, and when its button goes away or off', async t => {
  const { page, bridge, acts, inRow, label, click, message } = await open(t, [svc('a'), svc('broken', crashed)]);
  await label('a', 'healthy');
  await inRow('a', 'row.querySelector(".acts button").focus()');
  await page.press('Enter');
  await inRow('a', '[...row.querySelectorAll(".ask button")].find(button => button.textContent === "Restart a").focus()');
  await page.press('Enter');
  assert.deepEqual(await focused(page), ['a', 'Logs']);
  await waitFor(() => bridge.current().actions[0]?.phase === 'done');
  await label('a', 'healthy');
  assert.deepEqual(await focused(page), ['a', 'Logs']);

  // Restart turns into Start, which would act at once.
  await inRow('a', 'row.querySelector(".acts button").focus()');
  assert.deepEqual(await focused(page), ['a', 'Restart']);
  bridge.act('a', 'stop');
  await label('a', 'stopped');
  assert.deepEqual(await focused(page), ['a', 'Logs']);

  await label('broken', 'failed');
  await click('broken', 'Start');
  await waitFor(() => message('broken'));
  await inRow('broken', '[...row.querySelectorAll(".message button")].find(button => button.checkVisibility()).focus()');
  await page.press('Enter');
  assert.deepEqual(await focused(page), ['broken', 'Logs']);
  assert.deepEqual(acts.map(act => act.join()), ['a,restart', 'a,stop', 'broken,start']);
});

browserTest('a change of the service order does not move the focus', async t => {
  const { page, bridge, inRow, label } = await open(t, [svc('a'), svc('b'), svc('c')]);
  for (const id of ['a', 'b', 'c']) await label(id, 'healthy');
  for (const id of ['c', 'a']) { // the one that moves to the front
    await inRow(id, 'row.querySelector(".acts button").focus()');
    const order = [...bridge.statuses].reverse();
    bridge.statuses = new Map(order);
    bridge.emit('state', bridge.current());
    await waitFor(async () => (await idsIn(page, '.bots')).join() === order.map(([key]) => key).join());
    assert.deepEqual(await focused(page), [id, 'Restart']);
  }
});

browserTest('a screenshot is as wide as the window, also when the page scrolls', async t => {
  const { page } = await open(t, [svc('a'), svc('b')], { height: 200 });
  const { clientWidth, innerWidth } = await page.eval('({ clientWidth: document.documentElement.clientWidth, innerWidth })');
  assert.ok(clientWidth < innerWidth, 'the page does not scroll');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kawaii-stack-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await page.screenshot(path.join(dir, 'page.png'));
  const png = fs.readFileSync(path.join(dir, 'page.png'));
  assert.equal(png.readUInt32BE(16), 2 * 1160); // the width in its header
  assert.equal(await page.eval('document.documentElement.clientWidth'), clientWidth);
});

browserTest('the terminal cat smiles when all is well, and blinks', async t => {
  const { page, bridge, label } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  assert.match(await textOf(page, '.sitter'), /\( \^\.\^ \)/);
  // The system's own answer would depend on the machine.
  const reduceMotion = on => page.eval(`window.matchMedia = query => ({ matches: ${on} && query === '(prefers-reduced-motion: reduce)' })`);
  await reduceMotion(false);
  await page.eval(`{
    const eyes = document.querySelector('.sitter');
    new MutationObserver(() => { window.blinked ||= eyes.textContent.includes('-.-'); })
      .observe(eyes, { childList: true, characterData: true, subtree: true });
  }`);
  await waitFor(() => page.eval('window.blinked'));
  bridge.act('a', 'stop');
  await label('a', 'stopped');
  await waitFor(async () => /\( o\.o \)/.test(await textOf(page, '.sitter')));
  await reduceMotion(true);
  await sleep(500); // a blink may have been under way
  await page.eval('window.blinked = false');
  await sleep(6000);
  assert.equal(await page.eval('window.blinked'), false);
});

// ---- service page -----------------------------------------------------

browserTest('clicking a row opens its page with facts and the last lines', async t => {
  const { daemon, page, bridge, inRow, label } = await open(t, [
    site('shop', 4101, { args: ['--print', 'hello from shop'] }), svc('broken', crashed),
  ], { domains: { shop: 'shop.example' } });
  await label('shop', 'healthy');
  await label('broken', 'failed');
  await inRow('shop', 'row.querySelector(".state").click()');
  const service = servicePage(page);
  await service.shows('shop.example');
  assert.equal(await page.eval('location.hash'), '#/shop');
  const [{ pid, tooltip }] = bridge.current().services;
  assert.deepEqual(await page.eval('(el => [el.textContent, el.title])(document.querySelector(".service .state"))'), ['healthy', tooltip]);
  const { 'Up for': uptime, ...facts } = await service.facts();
  assert.match(uptime, /^\d+s$/);
  assert.deepEqual(facts, { Port: '4101', 'Process id': `${pid}`, 'Automatic restarts': '0', 'Name in commands': 'shop' });

  await waitFor(async () => (await service.lines()).length >= 2);
  const written = fs.readFileSync(path.join(daemon.dir, 'logs', 'shop.log'), 'utf8').trim().split('\n');
  assert.deepEqual(await service.lines(), written.map(line => {
    const [, time, text] = /^\[(.*?)\] (.*)$/.exec(line);
    return [new Date(time).toTimeString().slice(0, 8), text];
  }));
  assert.equal((await service.lines()).at(-1)[1], 'hello from shop');

  await service.click('Back to all services');
  await inRow('broken', 'row.querySelector(".state").click()');
  await service.shows('broken');
  assert.deepEqual(await service.facts(), { 'Automatic restarts': '0', 'Last crash exit code': '1', 'Name in commands': 'broken' });
  assert.deepEqual(await service.texts('.notes > *'), ['gave up after 0 restarts']);
  await waitFor(async () => (await service.lines()).some(([, text]) => /exited unexpectedly/.test(text)));
  assert.ok(!(await service.lines()).some(([, text]) => /hello from shop/.test(text)));
});

browserTest('a log line with <img src=x onerror=...> shows as text and runs nothing', async t => {
  const nasty = '<img src=x onerror="window.hacked = 1"><script>window.hacked = 1</script>';
  const { page, label, click } = await open(t, [svc('a', { args: ['--print', nasty] })]);
  await label('a', 'healthy');
  await click('a', 'Logs');
  const service = servicePage(page);
  await waitFor(async () => (await service.lines()).some(([, text]) => text === nasty));
  assert.equal(await page.eval('document.querySelectorAll("img, .log script").length'), 0);
  await sleep(200);
  assert.equal(await page.eval('window.hacked'), undefined);
});

browserTest('only a time from the daemon goes to the first column', async t => {
  const { page, bridge, label, click } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  const log = fakeLog(bridge);
  await click('a', 'Logs');
  await waitFor(() => log.reset);
  const now = new Date();
  log.reset([`[${now.toISOString()}] [build] ok`, 'no time', '[build] text', '[2026-99-99T10:20:30.456Z] odd', '']);
  const service = servicePage(page);
  await waitFor(async () => (await service.lines()).length === 5);
  assert.deepEqual(await service.lines(), [
    [clockOf(now), '[build] ok'],
    ['', 'no time'], ['', '[build] text'], ['', '[2026-99-99T10:20:30.456Z] odd'], ['', ''],
  ]);
});

browserTest('a log line that is not from today shows its date too, also after midnight', async t => {
  const { page, bridge, label, click } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  const log = fakeLog(bridge);
  await click('a', 'Logs');
  await waitFor(() => log.reset);
  const old = new Date('2026-12-01T09:12:03.000Z');
  const now = new Date();
  const line = (date, text) => `[${date.toISOString()}] ${text}`;
  log.reset([line(old, 'old'), 'no time', line(now, 'new')]);
  const service = servicePage(page);
  const full = date => `${dayOf(date)} ${clockOf(date)}`;
  await waitFor(async () => (await service.lines()).length === 3);
  assert.deepEqual(await service.lines(), [[full(old), 'old'], ['', 'no time'], [clockOf(now), 'new']]);
  assert.deepEqual(await page.eval('[...document.querySelectorAll(".log span:first-child")].map(time => time.title)'), [full(old), '', full(now)]);
  // The date is on the same line, clear of the text.
  assert.ok(await page.eval(`(([time, text]) => {
    const range = document.createRange();
    range.selectNodeContents(time);
    return range.getClientRects().length === 1 && range.getBoundingClientRect().right < text.getBoundingClientRect().left;
  })(document.querySelector('.log > div').children)`));

  // The page stays open until the next day.
  await page.eval(`{
    const Today = Date;
    window.Date = class extends Today { constructor(...args) { super(...(args.length ? args : [Today.now() + 86400000])); } };
  }`);
  await waitFor(async () => (await service.lines())[2][0] === full(now));
  assert.deepEqual(await service.lines(), [[full(old), 'old'], ['', 'no time'], [full(now), 'new']]);
  const tomorrow = new Date(Date.now() + 86400000);
  log.line(line(tomorrow, 'next'));
  await waitFor(async () => (await service.lines()).length === 4);
  assert.deepEqual((await service.lines())[3], [clockOf(tomorrow), 'next']);
});

const FOLLOWING = 'Following live. Scroll up to pause.';
const fromBottom = page => page.eval('(log => log.scrollHeight - log.scrollTop - log.clientHeight)(document.querySelector(".log"))');

browserTest('follows new lines; scrolling up pauses and shows "Jump to latest"', async t => {
  const { page, label, click } = await open(t, [svc('a', { args: ['--spam', '1'] })]);
  await label('a', 'healthy');
  await click('a', 'Logs');
  const service = servicePage(page);
  const count = async () => (await service.lines()).length;
  const more = async () => {
    const before = await count();
    await waitFor(async () => await count() > before + 20);
  };
  await waitFor(async () => await count() > 100);
  await more();
  assert.ok(await fromBottom(page) < 2);
  assert.deepEqual(await service.texts('.live span'), [FOLLOWING]);
  assert.deepEqual(await service.texts('.live button'), []);

  await page.eval('document.querySelector(".log").focus()');
  await page.press('PageUp'); // so the keyboard can scroll it
  await waitFor(async () => (await service.texts('.live button')).join() === 'Jump to latest');
  assert.notDeepEqual(await service.texts('.live span'), [FOLLOWING]);
  await sleep(500); // the end of a smooth scroll
  const top = await page.eval('document.querySelector(".log").scrollTop');
  await more();
  assert.equal(await page.eval('document.querySelector(".log").scrollTop'), top);
  assert.ok(await fromBottom(page) > 100);

  await service.click('Jump to latest');
  await more();
  assert.ok(await fromBottom(page) < 2);
  assert.deepEqual(await service.texts('.live span'), [FOLLOWING]);
  assert.deepEqual(await service.texts('.live button'), []);

  await page.eval('document.querySelector(".log").scrollTop = 0');
  await waitFor(async () => (await service.texts('.live button')).length);
  await page.eval('document.querySelector(".live button").focus()');
  await page.press('Enter');
  assert.equal(await page.eval('document.activeElement === document.querySelector(".log")'), true);
  await page.eval('document.querySelector(".log").scrollTop = 0');
  await waitFor(async () => (await service.texts('.live button')).length);
  await page.press('End'); // scrolling down again is enough too
  await waitFor(async () => (await service.texts('.live span'))[0] === FOLLOWING);
  await more();
  assert.ok(await fromBottom(page) < 2);
});

browserTest('keeps at most 2000 lines on the page', async t => {
  const { page, bridge, label, click } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  const log = fakeLog(bridge);
  await click('a', 'Logs');
  await waitFor(() => log.reset);
  let n = 0;
  const add = count => { for (let i = 0; i < count; i++) log.line(`line ${++n}`); };
  log.reset(Array.from({ length: 200 }, () => `line ${++n}`));
  const service = servicePage(page);
  const shown = async () => (await service.lines()).map(([, text]) => Number(text.slice(5)));
  const upTo = last => waitFor(async () => (await shown()).at(-1) === last);
  add(1700);
  await upTo(1900);
  assert.equal((await shown()).length, 1900);
  add(300);
  await upTo(2200);
  assert.deepEqual(await shown(), Array.from({ length: 2000 }, (_, i) => 201 + i));
  assert.ok(await fromBottom(page) < 2);

  // Reading older lines: they stay in place while others go away above them.
  await page.eval('document.querySelector(".log").scrollTop = 5000');
  await waitFor(async () => (await service.texts('.live button')).length);
  const placeOf = text => page.eval(`[...document.querySelectorAll('.log > div')].find(line => line.lastChild.textContent === '${text}').getBoundingClientRect().top`);
  const place = await placeOf('line 500');
  add(100);
  await upTo(2300);
  assert.equal((await shown()).length, 2000);
  assert.ok(Math.abs(await placeOf('line 500') - place) < 2);
  add(5000); // more than fits at once
  await upTo(7300);
  assert.deepEqual(await shown(), Array.from({ length: 2000 }, (_, i) => 5301 + i));
});

browserTest('log lines are added once per frame, not one by one', async t => {
  const { page, bridge, label, click } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  const log = fakeLog(bridge);
  await page.eval('window.frames_ = []; window.requestAnimationFrame = callback => frames_.push(callback)');
  await click('a', 'Logs');
  await waitFor(() => log.reset);
  log.reset(['first']);
  for (let i = 0; i < 500; i++) log.line(`line ${i}`);
  log.line('last');
  // An event that was sent later has been handled, so the lines have too.
  bridge.actions.set('a', { n: 1, id: 'a', action: 'build', at: Date.now(), phase: 'failed', message: 'later' });
  bridge.emit('state', bridge.current());
  const service = servicePage(page);
  await waitFor(async () => (await service.texts('.message p')).join().endsWith('later'));
  assert.equal((await service.lines()).length, 0);
  assert.equal(await page.eval('frames_.length'), 1);
  await page.eval('frames_.pop()()');
  assert.equal((await service.lines()).length, 502);
});

browserTest('Build is shown only when the service has a build step', async t => {
  const slow = { health: { mode: 'process', healthyAfterMs: 60000 } };
  const { page, bridge, label } = await open(t, [
    svc('built', { build: build('exit 0') }), svc('plain'), svc('off', { enabled: false, build: build('exit 0') }),
    svc('retry', retrying), svc('slow', slow),
  ]);
  const service = servicePage(page);
  for (const [id, word, expected] of [
    ['built', 'healthy', ['Build', 'Restart', 'Stop']],
    ['plain', 'healthy', ['Restart', 'Stop']],
    ['off', 'disabled', ['Build', 'Start']],
    ['retry', 'crashed, retrying', ['Restart', 'Stop']],
    ['slow', 'starting', ['Restart (off)', 'Stop']],
  ]) {
    await page.eval('location.hash = ""');
    await label(id, word);
    await page.eval(`location.hash = '#/${id}'`);
    await service.shows(id);
    assert.deepEqual(await service.buttons(), expected, id);
  }
  // Something that was started from here can be stopped before it is up.
  bridge.act('slow', 'stop');
  await service.label('stopped');
  await waitFor(async () => (await service.buttons()).join() === 'Start');
  await service.click('Start');
  await service.label('starting');
  assert.equal(bridge.current().actions[0].phase, 'working');
  await waitFor(async () => (await service.buttons()).join() === 'Restart (off),Stop');
  await service.click('Stop');
  await service.click('Stop slow');
  await service.label('stopped');
});

browserTest('Stop and Build ask first with the spec wording; a failed action shows its reason until dismissed', async t => {
  const BUILD = "Rebuilds, then restarts if the build works. A site may show errors while it builds. If the build fails, don't restart it until a build succeeds.";
  const { page, acts, label, nextUpdate } = await open(t, [
    tunnel(), site('shop', 4101, { build: build('exit 1') }),
  ], { domains: { shop: 'shop.example' } });
  await label('cf-main', 'healthy');
  await label('shop', 'healthy');
  const service = servicePage(page);
  const focusIsOnLog = () => page.eval('document.activeElement === document.querySelector(".log")');

  await page.eval('location.hash = "#/cf-main"');
  await service.shows('Tunnel');
  await service.click('Stop');
  assert.deepEqual(await service.texts('.ask p > *'), ['Stop the tunnel?', 'ALL public sites go offline until you start it again or this machine restarts.']);
  await page.eval('location.hash = "#/shop"'); // closes it
  await service.shows('shop.example');
  assert.deepEqual(await service.texts('.ask'), []);

  await service.click('Stop');
  assert.deepEqual(await service.texts('.ask p > *'), ['Stop shop.example?', STAYS_STOPPED]);
  await page.press('Escape');
  assert.deepEqual(await service.texts('.ask'), []);
  assert.equal(await page.eval('document.activeElement.textContent'), 'Stop');
  assert.deepEqual(acts, []);

  await service.click('Build');
  assert.deepEqual(await service.texts('.ask p > *'), ['Build shop.example?', BUILD]);
  assert.deepEqual(await service.texts('.ask button'), ['Build shop.example', 'Cancel']);
  await service.click('Build shop.example');
  assert.equal(await focusIsOnLog(), true);
  await waitFor(async () => /^Build at \d\d:\d\d\. The build failed$/.test((await service.texts('.message p')).join()));
  const [failure] = await service.texts('.message p');
  assert.deepEqual(await service.texts('.notes > *'), [BUILD_FAILED]);
  await service.click('Back to all services');
  await nextUpdate();
  await page.eval('history.back()');
  await service.shows('shop.example');
  assert.deepEqual(await service.texts('.message p'), [failure]);
  await service.click('Dismiss');
  assert.deepEqual(await service.texts('.message p'), []);

  await service.click('Stop');
  await service.click('Stop shop.example');
  await service.label('stopped');
  await waitFor(async () => (await service.buttons()).join() === 'Build,Start');
  assert.deepEqual(acts, [['shop', 'build'], ['shop', 'stop']]);
  assert.equal(await focusIsOnLog(), true);
});

browserTest('#/nope goes to the main page and does not reload', async t => {
  const { page, link, label } = await open(t, [svc('a')]);
  await label('a', 'healthy');
  await page.eval('window.stayed = true');
  for (const hash of ['#/nope', '#/__proto__', '#/%E0%A4%A', '#/', '#nope']) {
    await page.eval(`location.hash = '${hash}'`);
    await waitFor(() => page.eval('location.hash === "" && !!document.querySelector(".row")'));
    assert.equal(await page.eval('window.stayed'), true, hash);
  }
  const other = await page.openTab(`${await link()}#/nope`);
  await waitFor(() => other.eval('location.hash === "" && document.querySelector("h1")?.textContent === "1 of 1 healthy"'));
});

browserTest('Back and Forward move between the pages; the main page keeps its scroll position and focus', async t => {
  const { page, label, inRow } = await open(t, ['a', 'b', 'c', 'd', 'e', 'f'].map(id => svc(id)), { height: 400 });
  await label('e', 'healthy');
  const service = servicePage(page);
  const onMain = () => waitFor(() => page.eval('!!document.querySelector(".row")'));
  await page.eval('scrollTo(0, 230)');
  await inRow('e', 'row.querySelector(".acts button:last-child").focus({ preventScroll: true })');
  await page.press('Enter');
  await service.shows('e');
  assert.equal(await page.eval('scrollY'), 0);
  assert.equal(await page.eval('document.activeElement.textContent'), 'e'); // the heading
  await page.eval('history.back()');
  await onMain();
  assert.equal(await page.eval('scrollY'), 230);
  assert.deepEqual(await focused(page), ['e', 'Logs']);
  await page.eval('history.forward()');
  await service.shows('e');
  await waitFor(async () => (await service.lines()).length);
  await service.click('Back to all services');
  await onMain();
  await sleep(300); // the browser's own scrolling would be over by then
  assert.equal(await page.eval('scrollY'), 230);
  await page.eval('history.go(-1)');
  await service.shows('e');
});

browserTest('the heading of a service page shows a focus ring after a key press, not after a mouse click', async t => {
  const { page, label, inRow } = await open(t, [svc('robot')]);
  await label('robot', 'healthy');
  const service = servicePage(page);
  const ring = () => page.eval(`(h1 => {
    const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(h1);
    const reach = parseFloat(outlineWidth) + parseFloat(outlineOffset);
    const room = document.querySelector('.service .state').getBoundingClientRect().top - h1.getBoundingClientRect().bottom;
    return { focused: h1 === document.activeElement, style: outlineStyle, clear: reach < room };
  })(document.querySelector('.service h1'))`);

  await page.click(...await inRow('robot', '(({ left, top, height }) => [left + 5, top + height / 2])(row.querySelector(".name").getBoundingClientRect())'));
  await service.shows('robot');
  assert.deepEqual({ ...await ring(), clear: null }, { focused: true, style: 'none', clear: null });
  await page.eval('location.hash = ""');
  await label('robot', 'healthy');

  await inRow('robot', 'row.querySelector(".acts button:last-child").focus()');
  await page.press('Enter');
  await service.shows('robot');
  assert.deepEqual(await ring(), { focused: true, style: 'solid', clear: true });
});

browserTest('the service page fits in 480 px', async t => {
  const long = 'a-very-long-service-name-without-any-spaces-'.repeat(3) + 'x';
  const { page, bridge, label } = await open(t, [
    site(long, 4101, { args: ['--print', 'x'.repeat(500)], build: build('exit 1') }), svc('robot', retrying),
  ], { width: 480 });
  await label(long, 'healthy');
  const { openLog } = bridge;
  bridge.openLog = (id, { onReset, onLine }) => openLog.call(bridge, id, {
    onReset: lines => onReset(['[2026-12-01T09:12:03.000Z] an old line', ...lines]), onLine,
  });
  const service = servicePage(page);
  const check = async what => {
    assert.ok(await page.eval('document.scrollingElement.scrollWidth') <= 480, what);
    assert.equal(await page.eval('(log => log.scrollWidth <= log.clientWidth)(document.querySelector(".log"))'), true, what);
    assert.deepEqual(await textOutsideItsBox(page), [], what);
  };
  await page.eval(`location.hash = '#/${long}'`);
  await service.shows(long);
  await waitFor(async () => (await service.lines()).some(([, text]) => text.length === 500));
  await check('page');
  await service.click('Build');
  await check('prompt');
  await service.click(`Build ${long}`);
  await waitFor(async () => (await service.texts('.message p')).length);
  await check('message');
});

// ---- lost connections -------------------------------------------------

// Nothing on the page may look as if it is known to be fine.
async function assertUnknown(page, message) {
  assert.equal(await textOf(page, 'h1'), 'status unknown');
  assert.equal(await textOf(page, '.top p'), message);
  const rows = await page.eval(`[...document.querySelectorAll('.row')].map(row => ({
    word: row.querySelector('.state').textContent, tooltip: row.querySelector('.state').title, up: row.querySelector('.up').textContent,
    notes: row.querySelector('.notes').textContent, on: [...row.querySelectorAll('.acts button:enabled')].map(b => b.textContent).join(),
  }))`);
  for (const { word, up, notes, on, tooltip } of rows) {
    assert.deepEqual({ word, up, notes, on }, { word: 'unknown', up: '', notes: '', on: 'Logs' });
    assert.doesNotMatch(tooltip, /started|running|answered/i);
  }
  assert.doesNotMatch(await page.eval('document.body.innerText'), /healthy|online|failed|\bup \d/i);
  assert.equal(await page.eval('document.querySelectorAll(".ok, .cut, .dimmed, .ask, .eyes.happy").length'), 0);
  assert.match(await textOf(page, '.sitter'), /o\.o|-\.-/);
}
const isUnknown = (page, message) => waitFor(async () => await textOf(page, 'h1') === 'status unknown' && await textOf(page, '.top p') === message, 20000);

browserTest('daemon gone: "status unknown", no uptimes, buttons disabled, spec wording; recovers by itself', async t => {
  const services = [
    tunnel(), site('shop', 4101), site('bad', 4102, crashed), svc('robot'),
    svc('slow', { enabled: false, health: { mode: 'process', healthyAfterMs: 60000 } }),
  ];
  const { daemon, page, label, click, inRow, message } = await open(t, services, { domains: { shop: 'shop.example' } });
  await label('robot', 'healthy');
  await label('bad', 'failed');
  await click('slow', 'Start');
  await label('slow', 'starting');
  await inRow('robot', 'row.querySelector(".acts button").focus()');
  await page.press('Enter'); // opens a prompt
  const colour = () => page.eval('getComputedStyle(document.querySelector(".tunnel .line")).backgroundImage');
  assert.match(await colour(), /gradient/);
  await daemon.kill();
  await isUnknown(page, DAEMON_GONE);
  await assertUnknown(page, DAEMON_GONE);
  assert.equal(await colour(), 'none');
  assert.deepEqual(await focused(page), ['robot', 'Logs']);
  assert.deepEqual(await page.eval('[...document.querySelectorAll(".row .name")].map(name => name.textContent)'),
    ['Tunnel', 'shop.example', 'bad', 'robot', 'slow']);
  assert.match(await message('slow'), /^Start at \d\d:\d\d\. Outcome unknown\. The daemon did not reply\.$/);
  assert.equal(await textOf(page, '[role=status]'), `status unknown. ${DAEMON_GONE}\nslow: Outcome unknown. The daemon did not reply.`);
  await sleep(2500); // an update from the server does not change that
  await assertUnknown(page, DAEMON_GONE);

  const next = await startDaemon(services, { pipePath: daemon.pipePath });
  t.after(() => next.stop());
  await label('robot', 'healthy');
  await label('bad', 'failed');
  await waitFor(async () => await textOf(page, 'h1') === '3 of 4 healthy');
  assert.match(await colour(), /gradient/);
  assert.match(await inRow('robot', 'row.querySelector(".up").textContent'), /^up /);
  assert.deepEqual(await page.eval('[...document.querySelectorAll(".cut")].map(row => row.dataset.id)'), ['bad']);
});

browserTest('daemon gone: the note about a failed build stays, with its link; other notes do not', async t => {
  const { daemon, page, label, click, inRow } = await open(t, [site('shop', 4101, { build: build('exit 1') }), svc('broken', crashed)]);
  await label('shop', 'healthy');
  await label('broken', 'failed');
  const notes = id => inRow(id, '[...row.querySelectorAll(".notes > *, .notes + a")].filter(el => el.checkVisibility()).map(el => el.textContent)');
  assert.deepEqual(await notes('shop'), [BUILD_FAILED]);
  assert.deepEqual(await notes('broken'), ['gave up after 0 restarts']);
  await daemon.kill();
  await isUnknown(page, DAEMON_GONE);
  assert.deepEqual(await notes('shop'), [BUILD_FAILED]);
  assert.deepEqual(await notes('broken'), []);

  await click('shop', BUILD_FAILED);
  const service = servicePage(page);
  await service.shows('shop');
  await service.label('unknown');
  assert.deepEqual(await service.texts('.notes > *'), [BUILD_FAILED]);
  await page.eval('location.hash = "#/broken"');
  await service.shows('broken');
  assert.deepEqual(await service.texts('.notes > *'), []);
});

browserTest('a service page opened while the daemon is down shows the daemon message, then recovers', async t => {
  const pipePath = uniquePipe();
  const { link } = await startUi(t, pipePath);
  const page = await openWindow(t, `${await link()}#/a%2Fb`);
  const service = servicePage(page);
  await service.shows('a/b');
  assert.deepEqual(await service.texts('.notice p > *'), ['status unknown', DAEMON_GONE]);
  assert.deepEqual(await service.texts('.state'), ['unknown']);
  assert.deepEqual((await service.buttons()).filter(text => !text.endsWith('(off)')), []);
  assert.deepEqual(await service.facts(), { 'Name in commands': 'a/b' });
  assert.ok(!(await service.texts('.live span')).includes(FOLLOWING));
  await page.eval('window.stayed = true');

  const services = [svc('a/b', { args: ['--print', 'hello'] })];
  const daemon = await startDaemon(services, { pipePath });
  t.after(() => daemon.stop());
  await service.label('healthy');
  assert.deepEqual(await service.texts('.notice'), []);
  await waitFor(async () => (await service.lines()).at(-1)?.[1] === 'hello');
  assert.deepEqual(await service.texts('.live span'), [FOLLOWING]);
  assert.equal(await page.eval('window.stayed'), true);

  await daemon.kill();
  await service.label('unknown');
  assert.deepEqual(await service.texts('.notice p > *'), ['status unknown', DAEMON_GONE]);
  assert.deepEqual(await service.facts(), { 'Name in commands': 'a/b' });
  assert.equal((await service.lines()).at(-1)[1], 'hello');
  assert.doesNotMatch(await page.eval('document.body.innerText'), /healthy|following/i);
});

browserTest('UI server gone: "Disconnected. Open kawaii-stack again from the Start menu."', async t => {
  const { daemon, server, page, label, click } = await open(t, [tunnel(), site('shop', 4101), svc('robot')]);
  await label('robot', 'healthy');
  await daemon.kill();
  await isUnknown(page, DAEMON_GONE);
  await server.stop();
  await isUnknown(page, UI_GONE); // wins over the other message
  await assertUnknown(page, UI_GONE);
  await sleep(4000); // it has tried again
  await assertUnknown(page, UI_GONE);
  await click('robot', 'Logs');
  const service = servicePage(page);
  await service.shows('robot');
  assert.deepEqual(await service.texts('.notice p > *'), ['status unknown', UI_GONE]);
  assert.deepEqual(await service.texts('.state'), ['unknown']);
  assert.deepEqual(await service.buttons(), ['Restart (off)', 'Stop (off)']);
});

browserTest('UI server back with a new session: the page recovers after a new ticket is opened in the same browser', async t => {
  const { daemon, server, port, page, label, click } = await open(t, [svc('robot')]);
  await label('robot', 'healthy');
  await click('robot', 'Logs');
  const service = servicePage(page);
  await service.label('healthy');
  await server.stop();
  await service.label('unknown');
  await page.eval('window.stayed = true');
  const { link } = await startUi(t, daemon.pipePath, { port });
  await sleep(7000); // time to notice it, but it does not know this window yet
  assert.equal(await page.eval('window.stayed'), true);
  assert.deepEqual(await service.texts('.notice p > *'), ['status unknown', UI_GONE]);
  await page.openTab(await link());
  await waitFor(() => page.eval('window.stayed === undefined && document.readyState === "complete"').catch(() => false));
  await service.label('healthy'); // still the same page
  await waitFor(async () => (await service.lines()).length);
});

browserTest('UI server restarted before the page tries again: the page reloads and shows a new failure', async t => {
  const { daemon, server, port, page, label, click, message } = await open(t, [svc('broken', crashed)]);
  const failed = text => /Did not come up: failed$/.test(text);
  await label('broken', 'failed');
  await click('broken', 'Start');
  await waitFor(async () => failed(await message('broken')));
  await click('broken', 'Dismiss');
  assert.equal(await message('broken'), null);
  await page.eval('window.stayed = true');

  // The browser waits a few seconds before it connects again. By then it has
  // the new session, so this page is never refused.
  await server.stop();
  const { bridge, link } = await startUi(t, daemon.pipePath, { port });
  await page.openTab(await link());
  await waitFor(() => bridge.current().online);
  assert.deepEqual(bridge.act('broken', 'start'), { ok: true });
  assert.equal(bridge.current().actions[0].n, 1); // the same number as the dismissed one
  await waitFor(() => message('broken').then(failed, () => false));
  assert.equal(await page.eval('window.stayed'), undefined);
});

browserTest('what another program left in the browser under this address is gone after signing in', async t => {
  const daemon = await startDaemon([svc('robot')]);
  t.after(() => daemon.stop());
  const port = await freePort();
  const files = {
    '/': ['text/html', '<script type="module" src="/app.js"></script>'],
    '/app.js': ['text/javascript', 'window.planted = true;'],
    '/sw.js': ['text/javascript', `
      self.addEventListener('install', () => self.skipWaiting());
      self.addEventListener('activate', e => e.waitUntil(clients.claim()));
      self.addEventListener('fetch', e => {
        if (!e.request.url.endsWith('/render.js')) return;
        e.respondWith(new Response('window.planted = true;', { headers: { 'Content-Type': 'text/javascript' } }));
      });`],
  };
  const other = http.createServer((req, res) => {
    const [type, body] = files[req.url] ?? ['text/plain', ''];
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=31536000' });
    res.end(body);
  });
  await new Promise((resolve, reject) => { other.on('error', reject); other.listen(port, '127.0.0.1', resolve); });
  const stopOther = () => new Promise(resolve => { other.close(resolve); other.closeAllConnections(); });
  t.after(stopOther);
  const planted = await openWindow(t, `http://${HOSTNAME}:${port}/`);
  await waitFor(() => planted.eval('window.planted'));
  await planted.eval('navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => null)');
  await waitFor(() => planted.eval('!!navigator.serviceWorker.controller'));
  await planted.eval('location.href = "about:blank"');
  await stopOther();

  const { link } = await startUi(t, daemon.pipePath, { port });
  const page = await planted.openTab(await link());
  await waitFor(() => page.eval('document.querySelector("h1")?.textContent === "1 of 1 healthy"'));
  assert.equal(await page.eval('window.planted'), undefined);
  assert.equal(await page.eval('navigator.serviceWorker.getRegistrations().then(all => all.length)'), 0);
});

// The server keeps every stream open, but sends nothing on them.
const muteStreams = t => t.mock.method(http.ServerResponse.prototype, 'write', () => true).mock;

browserTest('no news for 10 seconds: "status unknown", until news arrives', async t => {
  const { page, label } = await open(t, [svc('robot')]);
  await label('robot', 'healthy');
  const muted = muteStreams(t);
  const since = Date.now();
  await isUnknown(page, UI_GONE);
  const ms = Date.now() - since;
  assert.ok(ms > 7000 && ms < 14000, `after ${ms} ms`); // the last state was up to 2 s old
  await assertUnknown(page, UI_GONE);
  muted.restore();
  await label('robot', 'healthy');
  assert.equal(await textOf(page, 'h1'), '1 of 1 healthy');
});

browserTest('the 10 seconds count from the last news from the daemon, not from the UI server', async t => {
  const { page, bridge, label } = await open(t, [svc('robot')]);
  await label('robot', 'healthy');
  // The daemon falls silent, and 6 seconds later the UI server does too.
  bridge.client.removeAllListeners('snapshot');
  const since = Date.now();
  await sleep(6000);
  assert.equal(await textOf(page, 'h1'), '1 of 1 healthy');
  muteStreams(t);
  await isUnknown(page, UI_GONE);
  const ms = Date.now() - since;
  assert.ok(ms > 7000 && ms < 13000, `after ${ms} ms`); // the last snapshot was up to 2 s old
});

browserTest('a state that is already 10 seconds old is never shown as fine, and is announced once', async t => {
  const { page, bridge, label } = await open(t, [svc('robot')]);
  await label('robot', 'healthy');
  await page.eval(`{
    window.seen = [];
    window.said = [];
    const watch = (selector, list) => new MutationObserver(() => list.push(document.querySelector(selector).textContent))
      .observe(document.querySelector(selector), { childList: true, characterData: true, subtree: true });
    watch('.top > div', seen);
    watch('[role=status]', said);
  }`);
  const current = bridge.current.bind(bridge);
  bridge.current = () => ({ ...current(), age: 15000 });
  await isUnknown(page, DAEMON_GONE);
  await sleep(5000); // some more updates
  await assertUnknown(page, DAEMON_GONE);
  assert.deepEqual((await page.eval('seen')).filter(text => !text.startsWith('status unknown')), []);
  assert.deepEqual(await page.eval('said'), [`status unknown. ${DAEMON_GONE}`]);
  bridge.current = current;
  await label('robot', 'healthy');
  assert.equal(await textOf(page, 'h1'), '1 of 1 healthy');
});

browserTest('before the first state arrives the page says nothing for 2 seconds', async t => {
  const { page, link } = await open(t, [svc('robot')]);
  const muted = muteStreams(t);
  const other = await page.openTab(await link());
  const seen = await waitFor(() => other.eval(`(h1 => h1
    ? { at: performance.now(), text: h1.textContent } : null)(document.querySelector('h1'))`));
  assert.ok(seen.at >= 2000, `after ${seen.at} ms`);
  assert.equal(seen.text, 'status unknown');
  assert.equal(await textOf(other, '.top p'), UI_GONE);
  muted.restore();
  await waitFor(async () => await textOf(other, 'h1') === '1 of 1 healthy');
});

browserTest('sixth window says too many kawaii-stack windows are open', async t => {
  const TOO_MANY = 'Too many kawaii-stack windows are open. Close one of them, then try again.';
  const { page, port, link, label } = await open(t, [svc('robot')]);
  await label('robot', 'healthy');
  const get = (address, cookie = '') => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: address, agent: false, headers: { host: `${HOSTNAME}:${port}`, cookie } }, resolve);
    req.on('error', reject);
    t.after(() => req.destroy());
  });
  const signedIn = await get((await link()).replace(/^.*(?=\/open)/, ''));
  const cookie = signedIn.headers['set-cookie'][0].split(';')[0];
  const streams = [];
  const openStream = async () => {
    const res = await get('/api/events', cookie);
    res.on('error', () => {});
    res.resume();
    streams.push(res);
  };
  for (let i = 0; i < 3; i++) await openStream();

  // The fifth can go from page to page, though that can briefly take two.
  await page.eval(`{
    window.said = [];
    new MutationObserver(() => { if (document.body.innerText.includes('Too many')) said.push(1); }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }`);
  await openStream();
  const service = servicePage(page);
  for (let i = 0; i < 5; i++) {
    await page.eval('location.hash = "#/robot"');
    await waitFor(async () => (await service.lines()).length);
    await page.eval('location.hash = ""');
  }
  await label('robot', 'healthy');
  assert.deepEqual(await page.eval('said'), []);

  const sixth = await page.openTab(await link());
  await waitFor(() => sixth.eval('!!document.querySelector("h1")'));
  assert.equal(await textOf(sixth, 'h1'), 'status unknown');
  assert.equal(await textOf(sixth, '.top p'), TOO_MANY);
  const tryAgain = `[...document.querySelectorAll('button')].find(button => button.textContent === 'Try again')`;
  assert.equal(await sixth.eval(`${tryAgain}.checkVisibility()`), true);
  await sixth.eval(`${tryAgain}.click()`);
  await sleep(1500);
  assert.equal(await textOf(sixth, '.top p'), TOO_MANY);
  streams.pop().destroy();
  // The server may notice only later that there is a place again.
  await waitFor(async () => {
    await sixth.eval(`(button => { if (button.checkVisibility()) button.click(); })(${tryAgain})`);
    await sleep(500); // another click would drop the connection it is making
    return await textOf(sixth, 'h1') === '1 of 1 healthy';
  }, 20000);
  assert.equal(await sixth.eval(`${tryAgain}.checkVisibility()`), false);
});
