import assert from 'node:assert/strict';
import fs from 'node:fs';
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
const BUILD_FAILED = 'Last build failed. Your latest code is not live';

// ---- helpers ----------------------------------------------------------

const browserTest = (name, fn) => test(name, { skip: edgeMissing }, fn);

const tunnel = (options = {}) => svc('cf-main', { type: 'tunnel', ...options });
// These ports are only shown: with 'process' health nothing opens or asks them.
const site = (id, port, options = {}) => svc(id, { type: 'web', port, ...options });

const CRASHES = { args: ['--exit-after', '10'], health: { mode: 'process', healthyAfterMs: 60000 } };
const crashed = { ...CRASHES, restart: { maxConsecutive: 0 } };
const retrying = { ...CRASHES, restart: { backoffBaseMs: 600000, backoffMaxMs: 600000 } };
const build = buildCmd => ({ mode: 'test', projectDir: os.tmpdir(), marker: 'kawaii-stack-test-no-such-file', buildCmd });

// A test daemon with these services, a UI server for it, and a signed-in page.
// `acts` collects every action that reaches the server.
async function open(t, services, { domains = {}, ...size } = {}) {
  const daemon = await startDaemon(services);
  t.after(() => daemon.stop());
  assert.notEqual(daemon.pipePath, PIPE_PATH);

  const acts = [];
  let bridge;
  let port;
  let uiPipe;
  for (let attempt = 1; ; attempt++) {
    port = await freePort();
    uiPipe = uniquePipe();
    assert.notEqual(port, PORT);
    assert.notEqual(uiPipe, UI_PIPE);
    bridge = new Bridge({ pipePath: daemon.pipePath, domains: new Map(Object.entries(domains)) });
    const act = bridge.act.bind(bridge);
    bridge.act = (id, action) => {
      acts.push([id, action]);
      return act(id, action);
    };
    const server = createUiServer({ port, uiPipe, bridge });
    t.after(() => server.stop());
    try {
      await server.start();
      break;
    } catch (e) {
      // Another process can grab the port between freePort() and here.
      if (attempt === 5 || !/in use/.test(e.message)) throw e;
    }
  }

  const { ticket } = await askUi(uiPipe, 'ticket');
  const page = await openPage(`http://${HOSTNAME}:${port}/open?ticket=${ticket}`, size);
  t.after(() => page.close());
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
  return { page, bridge, acts, inRow, label, buttons, click, doubleClick, promptText, messages, message, nextUpdate };
}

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
  bridge.actions.set('fine', { n: 1, id: 'fine', action: 'restart', phase: 'working', message: '' });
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
  assert.equal(text, 'Did not come up: failed');
  assert.equal(await textOf(page, '[role=status]'), 'broken: Did not come up: failed');
  await nextUpdate();
  assert.equal(await message('broken'), text);
  assert.equal(await message('fine'), null);
  await click('broken', 'Dismiss');
  assert.equal(await message('broken'), null);
  await nextUpdate();
  assert.equal(await message('broken'), null);
  await click('broken', 'Start'); // a new failure still shows
  assert.equal(await waitFor(() => message('broken')), text);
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
  const act = (n, phase, text = '') => {
    bridge.actions.set('a', { n, id: 'a', action: 'build', phase, message: text });
    bridge.emit('state', bridge.current());
  };
  await click('a', 'Restart');
  const REFUSED = 'Another action on it is still running';
  bridge.act = () => ({ ok: false, status: 409, reason: REFUSED });
  await click('a', 'Restart a');
  await waitFor(() => message('a'));
  act(1, 'working'); // from another window
  act(1, 'failed', 'The build failed');
  await waitFor(async () => (await messages('a')).includes('The build failed'));
  assert.deepEqual(await messages('a'), [REFUSED, 'The build failed']);
  await click('a', 'Dismiss');
  assert.deepEqual(await messages('a'), ['The build failed']);
  await nextUpdate();
  assert.deepEqual(await messages('a'), ['The build failed']);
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
