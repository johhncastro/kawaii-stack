import assert from 'node:assert/strict';
import { viewOf, summarize, checkAction, judgeReply, judgeState } from '../src/ui/state.js';
import { test } from './helpers.js';

// A healthy web service, in the shape of Service.status().
const st = (overrides = {}) => ({
  id: 'popular-fyi',
  name: 'popular',
  type: 'web',
  port: 3005,
  state: 'healthy',
  pid: 1234,
  startedAt: 1700000000000,
  restarts: 0,
  lastExit: null,
  buildState: null,
  note: '',
  enabled: true,
  hasBuild: true,
  ...overrides,
});

const bot = overrides => st({ id: 'popbot', name: 'popbot', type: 'bot', port: null, hasBuild: false, ...overrides });
const down = (state, overrides) => ({ state, pid: null, ...overrides });
const texts = status => viewOf(status).notes.map(n => n.text);

const BUILD_FAILED = { text: 'Last build failed. Your latest code is not live', tone: 'warn', logs: true };
const GAVE_UP = 'gave up after 8 restarts — press r to retry';

// Every situation the daemon can report, by the label it should get.
const SITUATIONS = [
  { label: 'healthy', status: st(), tone: 'ok', face: 'happy', healthy: true },
  { label: 'not running', status: st({ pid: null }), tone: 'bad', face: 'out', healthy: false },
  { label: 'building', status: st(down('building')), tone: 'warn', face: 'open', healthy: false },
  { label: 'starting', status: st({ state: 'starting' }), tone: 'warn', face: 'open', healthy: false },
  { label: 'stopping', status: st(down('stopping')), tone: 'warn', face: 'asleep', healthy: false },
  { label: 'degraded', status: st({ state: 'degraded' }), tone: 'warn', face: 'ouch', healthy: false },
  { label: 'crashed, retrying', status: st(down('backoff')), tone: 'warn', face: 'ouch', healthy: false },
  { label: 'failed', status: st(down('failed')), tone: 'bad', face: 'out', healthy: false },
  { label: 'external', status: st(down('external')), tone: 'warn', face: 'open', healthy: false },
  { label: 'stopped', status: st(down('stopped')), tone: 'idle', face: 'asleep', healthy: false },
  { label: 'disabled', status: st(down('stopped', { enabled: false })), tone: 'idle', face: 'asleep', healthy: false },
];

// ---- viewOf -----------------------------------------------------------

for (const { status, ...expected } of SITUATIONS) {
  test(`look: ${expected.label}`, () => {
    const { label, tone, face, healthy } = viewOf(status);
    assert.deepEqual({ label, tone, face, healthy }, expected);
  });
}

test('down: every label without a process, but not one that the daemon does not know', () => {
  const labels = SITUATIONS.filter(({ status }) => viewOf(status).down).map(({ label }) => label);
  assert.deepEqual(labels, ['not running', 'building', 'stopping', 'crashed, retrying', 'failed', 'stopped', 'disabled']);
  assert.equal(viewOf(st({ state: 'paused' })).down, false);
});

test('look: a pid left out by the daemon counts as missing', () => {
  // A program that cannot be launched has pid undefined, which JSON drops.
  const { pid, ...status } = st();
  assert.equal(viewOf(status).label, 'not running');
  assert.equal(viewOf(status).pid, null);
});

test('look: healthy while building a new version has open eyes', () => {
  const { label, tone, face, healthy } = viewOf(st({ buildState: 'building' }));
  assert.deepEqual({ label, tone, face, healthy }, { label: 'healthy', tone: 'ok', face: 'open', healthy: true });
});

test('passes on the plain facts and nothing else from the status', () => {
  const view = viewOf(st({ restarts: 2, lastExit: 0, cwd: 'C:/x', env: { A: '1' }, args: ['x'], command: 'node' }));
  const { id, name, type, port, pid, restarts, lastExit, hasBuild, enabled } = view;
  assert.deepEqual({ id, name, type, port, pid, restarts, lastExit, hasBuild, enabled }, {
    id: 'popular-fyi', name: 'popular', type: 'web', port: 3005, pid: 1234,
    restarts: 2, lastExit: 0, hasBuild: true, enabled: true,
  });
  assert.deepEqual(Object.keys(view).sort(), [
    'confirm', 'down', 'enabled', 'face', 'hasBuild', 'healthy', 'id', 'label', 'lastExit', 'name', 'notes',
    'offers', 'pid', 'port', 'restarts', 'title', 'tone', 'tooltip', 'type', 'upSince', 'url',
  ]);
});

test('title and url', () => {
  const pick = ({ title, url }) => ({ title, url });
  assert.deepEqual(pick(viewOf(st(), 'popular.fyi')), { title: 'popular.fyi', url: 'https://popular.fyi' });
  assert.deepEqual(pick(viewOf(st())), { title: 'popular', url: null });
  assert.deepEqual(pick(viewOf(st({ type: 'tunnel' }))), { title: 'Tunnel', url: null });
});

test('uptime only for starting, healthy, degraded', () => {
  const shown = SITUATIONS.filter(s => viewOf(s.status).upSince !== null).map(s => s.label);
  assert.deepEqual(shown, ['healthy', 'starting', 'degraded']);
  assert.equal(viewOf(st()).upSince, 1700000000000);
  assert.equal(viewOf(st({ state: 'starting', pid: undefined })).upSince, null);
});

test('daemon note hidden while healthy', () => {
  assert.deepEqual(viewOf(st({ note: 'health probes failing' })).notes, []);
  assert.deepEqual(viewOf(st({ state: 'degraded', note: 'health probes failing' })).notes,
    [{ text: 'health probes failing', tone: 'warn' }]);
});

test('terminal hint removed from failed note', () => {
  assert.deepEqual(viewOf(st(down('failed', { note: GAVE_UP }))).notes,
    [{ text: 'gave up after 8 restarts', tone: 'bad' }]);
});

test('terminal hint removed from an external note left on another state', () => {
  assert.deepEqual(texts(st(down('stopped', { note: 'unmanaged process on port 3005 — stop it, then restart' }))),
    ['unmanaged process on port 3005']);
});

test('disabled is said once, by the label', () => {
  assert.deepEqual(viewOf(st(down('stopped', { enabled: false, note: 'disabled' }))).notes, []);
});

test('background build adds "building a new version..."', () => {
  assert.deepEqual(viewOf(st({ buildState: 'building' })).notes, [{ text: 'building a new version...', tone: 'warn' }]);
  assert.deepEqual(texts(st(down('building', { buildState: 'building', note: 'building (stale sources)' }))),
    ['building (stale sources)']);
});

test('build-failed note shows in every state, next to the daemon note', () => {
  for (const { label, status } of SITUATIONS) {
    assert.deepEqual(viewOf({ ...status, buildState: 'build-failed' }).notes.at(-1), BUILD_FAILED, label);
  }
  assert.deepEqual(viewOf(st(down('failed', { buildState: 'build-failed', note: GAVE_UP }))).notes,
    [{ text: 'gave up after 8 restarts', tone: 'bad' }, BUILD_FAILED]);
  assert.deepEqual(viewOf(st(down('failed', { buildState: 'build-failed', note: 'build failed and no previous build exists' }))).notes,
    [{ text: 'build failed and no previous build exists', tone: 'bad' }, BUILD_FAILED]);
});

test('build-failed note replaces the daemon wording for the same thing', () => {
  for (const note of ['build failed — old build untouched', 'stale (build failed) — serving previous build']) {
    assert.deepEqual(viewOf(st(down('stopped', { buildState: 'build-failed', note }))).notes, [BUILD_FAILED]);
    // The daemon leaves its note behind after a later build succeeds.
    assert.deepEqual(viewOf(st(down('stopped', { buildState: 'built', note }))).notes, []);
  }
});

test('external note names the port', () => {
  assert.deepEqual(viewOf(st(down('external', { note: 'unmanaged process on port 3005 — stop it, then restart' }))).notes,
    [{ text: 'Something else was using port 3005 when this last started', tone: 'warn' }]);
});

test('restarted N times since the daemon started, only when N > 0', () => {
  assert.deepEqual(viewOf(st({ restarts: 0 })).notes, []);
  assert.deepEqual(viewOf(st({ restarts: 3 })).notes,
    [{ text: 'restarted 3 times since the daemon started', tone: 'idle' }]);
  assert.deepEqual(texts(st({ restarts: 1 })), ['restarted 1 time since the daemon started']);
});

test('tooltips never say connected', () => {
  assert.match(viewOf(st()).tooltip, /answered on its local port/);
  for (const type of ['bot', 'tunnel']) assert.match(viewOf(st({ type })).tooltip, /started and is still running/);
  for (const type of ['web', 'bot', 'tunnel']) {
    for (const { label, status } of SITUATIONS) {
      const { tooltip } = viewOf({ ...status, type });
      assert.match(tooltip, /logs/, label);
      assert.doesNotMatch(tooltip, /connected/i, label);
      if (label !== 'healthy') assert.doesNotMatch(tooltip, /It answered on|started and is still running/, label);
    }
  }
});

test('confirm wording', () => {
  const stop = 'Stays stopped until you start it again or this machine restarts.';
  const build = "Rebuilds, then restarts if the build works. A site may show errors while it builds. If the build fails, don't restart it until a build succeeds.";
  const rebuildRestart = 'Offline while it restarts. If its code changed since the last build, it rebuilds first and stays offline until that finishes. If that build fails, it may stay offline.';
  const tunnel = {
    stop: 'ALL public sites go offline until you start it again or this machine restarts.',
    restart: 'All public sites go offline for a few seconds.',
  };
  assert.deepEqual(viewOf(st({ type: 'tunnel', hasBuild: false })).confirm, tunnel);
  assert.deepEqual(viewOf(st({ hasBuild: true })).confirm, { stop, restart: rebuildRestart, build });
  assert.deepEqual(viewOf(st({ hasBuild: false })).confirm, { stop, restart: 'Offline for a few seconds.' });
  assert.deepEqual(viewOf(bot()).confirm, { stop, restart: 'Offline for a few seconds.' });
  assert.deepEqual(viewOf(st(down('backoff'))).confirm, { stop, restart: rebuildRestart });
});

test('build confirm is absent when the service is not running', () => {
  const view = viewOf(st(down('stopped')));
  assert.deepEqual(view.offers, ['start', 'build']);
  assert.deepEqual(view.confirm, {});
});

// ---- summarize --------------------------------------------------------

test('summary', () => {
  const site = overrides => viewOf(st(overrides), 'popular.fyi');
  const popbot = overrides => viewOf(bot(overrides));
  const fine = n => Array.from({ length: n }, (_, i) => viewOf(st({ id: 's' + i })));

  assert.deepEqual(summarize(fine(7)), { healthy: 7, total: 7, tone: 'ok', text: 'The daemon is online.' });
  assert.deepEqual(summarize([...fine(5), site(down('failed')), popbot(down('backoff'))]),
    { healthy: 5, total: 7, tone: 'bad', text: 'popular.fyi failed. popbot crashed and is retrying.' });
  assert.deepEqual(summarize([...fine(1), popbot(down('stopped'))]),
    { healthy: 1, total: 2, tone: 'warn', text: 'popbot is stopped.' });
  assert.deepEqual(summarize([site({ state: 'degraded' }), popbot({ pid: null })]),
    { healthy: 0, total: 2, tone: 'warn', text: 'popular.fyi is degraded. popbot is not running.' });
});

test('summary leaves disabled services out, whatever their state', () => {
  for (const state of ['stopped', 'healthy', 'failed']) {
    assert.deepEqual(summarize([viewOf(st()), viewOf(bot({ state, enabled: false }))]),
      { healthy: 1, total: 1, tone: 'ok', text: 'The daemon is online.' }, state);
  }
});

test('summary says that all public sites are offline when no tunnel is running', () => {
  const site = viewOf(st(), 'popular.fyi');
  const popbot = viewOf(bot());
  const tunnel = overrides => viewOf(st({ id: 'cf', name: 'cf', type: 'tunnel', port: null, hasBuild: false, ...overrides }));
  for (const [status, tone, text] of [
    [down('failed'), 'bad', 'Tunnel failed, so all public sites are offline.'],
    [down('stopped'), 'warn', 'Tunnel is stopped, so all public sites are offline.'],
    [{ state: 'stopping' }, 'warn', 'Tunnel is stopping, so all public sites are offline.'],
    [down('backoff'), 'warn', 'Tunnel crashed and is retrying, so all public sites are offline.'],
    [{ pid: null }, 'warn', 'Tunnel is not running, so all public sites are offline.'],
    // The daemon does not know whether these work.
    [down('external'), 'warn', 'Tunnel is external.'],
    [{ state: 'starting' }, 'warn', 'Tunnel is starting.'],
  ]) {
    assert.deepEqual(summarize([tunnel(status), site, popbot]), { healthy: 2, total: 3, tone, text }, text);
  }
  // A disabled one is not counted, but the sites are offline all the same.
  const off = tunnel(down('stopped', { enabled: false }));
  assert.deepEqual(summarize([off, site]),
    { healthy: 1, total: 1, tone: 'warn', text: 'Tunnel is disabled, so all public sites are offline.' });
  // Without sites, or with another tunnel that is running, that is not so.
  assert.equal(summarize([tunnel(down('failed')), popbot]).text, 'Tunnel failed.');
  assert.equal(summarize([off, popbot]).text, 'The daemon is online.');
  assert.equal(summarize([tunnel(down('failed')), tunnel(), site]).text, 'Tunnel failed.');
});

// ---- checkAction ------------------------------------------------------

const ACTIONS = ['start', 'stop', 'restart', 'build'];
const PENDING = 'Another action on it is still running';
const BUILDING = 'A build is running for it';

const same = action => ({ ok: true, cmd: action });
const start = { ok: true, cmd: 'restart' };
const RULES = {
  healthy: { stop: same('stop'), restart: same('restart'), build: same('build') },
  degraded: { stop: same('stop'), restart: same('restart'), build: same('build') },
  starting: { stop: same('stop') },
  'crashed, retrying': { stop: same('stop'), restart: same('restart') },
  stopped: { start, build: same('build') },
  disabled: { start, build: same('build') },
  failed: { start },
  external: { start },
  'not running': { start },
  building: {},
  stopping: {},
};

for (const { label, status } of SITUATIONS) {
  test(`actions: ${label}`, () => {
    const no = { ok: false, reason: `Not possible while its state is "${label}"` };
    for (const action of ACTIONS) {
      assert.deepEqual(checkAction(status, action, false), RULES[label][action] || no, action);
      assert.deepEqual(checkAction({ ...status, buildState: 'building' }, action, false), { ok: false, reason: BUILDING }, action);
      assert.deepEqual(checkAction(status, action, true), { ok: false, reason: PENDING }, action);
    }
    assert.deepEqual(viewOf(status).offers, ACTIONS.filter(a => RULES[label][a]));
    assert.deepEqual(viewOf({ ...status, buildState: 'building' }).offers, []);
  });
}

test('build without a build step is refused', () => {
  const status = st({ hasBuild: false });
  assert.deepEqual(checkAction(status, 'build', false), { ok: false, reason: 'It has no build step' });
  assert.deepEqual(viewOf(status).offers, ['stop', 'restart']);
});

test('an unknown action is refused', () => {
  for (const action of ['shutdown-all', 'constructor', '__proto__', '', undefined]) {
    assert.deepEqual(checkAction(st(), action, false), { ok: false, reason: 'Unknown action' });
  }
});

test('a state this version does not know is shown as it is, and allows nothing', () => {
  for (const state of ['paused', 'constructor', '__proto__', undefined]) {
    const status = st({ state, note: 'by hand' });
    const view = viewOf(status);
    assert.equal(view.label, String(state));
    assert.equal(view.tone, 'warn');
    assert.equal(view.healthy, false);
    assert.equal(view.upSince, null);
    assert.deepEqual(view.offers, []);
    assert.deepEqual(view.notes, [{ text: 'by hand', tone: 'warn' }]);
    assert.match(view.tooltip, /does not know this state.*logs/);
    for (const action of ACTIONS) {
      assert.deepEqual(checkAction(status, action, false),
        { ok: false, reason: `Not possible while its state is "${state}"` });
    }
    assert.equal(summarize([view]).tone, 'warn');
  }
});

// ---- judging the outcome ----------------------------------------------

const ok = data => ({ ok: true, data });
const err = error => ({ ok: false, error });
const REPLIES = [
  ['restart', ok({ result: 'starting' }), true, 'watch'],
  ['start', ok({ result: 'starting' }), false, 'watch'],
  ['restart', ok({ result: 'build failed' }), true, { failed: 'The build failed' }],
  ['start', ok({ result: 'build failed' }), false, { failed: 'The build failed' }],
  ['restart', ok({ result: 'external' }), false, { failed: 'Something else is using its port' }],
  ['restart', ok({ result: 'already building' }), true, { failed: 'already building' }],
  ['restart', ok({ result: 'stopped during build' }), true, { failed: 'stopped during build' }],
  ['build', ok({ built: false }), true, { failed: 'The build failed' }],
  ['build', ok({ built: false }), false, { failed: 'The build failed' }],
  ['build', ok({ built: true }), true, 'watch'],
  ['build', ok({ built: true }), false, 'done'],
  ['stop', ok({ result: 'stopped' }), true, 'done'],
  ['stop', err('boom'), true, { failed: 'boom' }],
  ['stop', err('disconnected'), true, 'unknown'],
  ['build', err('request timed out'), true, 'unknown'],
  ['restart', err('not connected'), true, 'unknown'],
];

for (const [action, reply, wasRunning, expected] of REPLIES) {
  test(`reply: ${action} ${JSON.stringify(reply.data || reply.error)}, was running: ${wasRunning}`, () => {
    assert.deepEqual(judgeReply(action, reply, wasRunning), expected);
  });
}

test('state after a start or restart', () => {
  const expected = {
    healthy: 'done',
    'not running': 'failed',
    'crashed, retrying': 'failed',
    failed: 'failed',
    external: 'failed',
    stopped: 'failed',
    disabled: 'failed',
    building: null,
    starting: null,
    stopping: null,
    degraded: null,
  };
  for (const { label, status } of SITUATIONS) assert.equal(judgeState(status), expected[label], label);
});
