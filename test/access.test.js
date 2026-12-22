import assert from 'node:assert/strict';
import { createAccess } from '../src/ui/access.js';
import { test } from './helpers.js';

const HOST = 'kawaii-stack.localhost:7700';
const ORIGIN = 'http://kawaii-stack.localhost:7700';
const COOKIE = /^kawaii_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/$/;

const setup = options => createAccess({ port: 7700, ...options });
// What the browser sends back: the Set-Cookie value without its attributes.
const signIn = access => access.redeem(access.issueTicket()).split(';')[0];
const req = ({ method = 'GET', url = '/', ...headers } = {}) => ({ method, url, headers: { host: HOST, ...headers } });
const statusOf = (access, request) => access.check(request)?.status ?? null;

// ---- tickets ----------------------------------------------------------

test('ticket works once', () => {
  const access = setup();
  const ticket = access.issueTicket();
  assert.match(ticket, /^[0-9a-f]{64}$/);
  assert.match(access.redeem(ticket), COOKIE);
  assert.equal(access.redeem(ticket), null);
});

test('tickets of two launches both work, in any order', () => {
  const access = setup();
  const [first, second] = [access.issueTicket(), access.issueTicket()];
  assert.notEqual(first, second);
  assert.match(access.redeem(second), COOKIE);
  assert.match(access.redeem(first), COOKIE);
});

test('ticket expires after 60 seconds', () => {
  let time = 1_000_000;
  const access = setup({ now: () => time });
  const [inTime, late] = [access.issueTicket(), access.issueTicket()];
  time += 59_999;
  assert.match(access.redeem(inTime), COOKIE);
  time += 1;
  assert.equal(access.redeem(late), null);
});

test('wrong, empty, over-long and non-string tickets are refused', () => {
  const access = setup();
  const ticket = access.issueTicket();
  const wrong = [
    '0'.repeat(64), '', ticket.slice(1), `${ticket}0`, ticket.repeat(1000),
    '\u00e9'.repeat(32), '\u00e9'.repeat(64), undefined, null, 7, {}, [ticket], Buffer.from(ticket),
  ];
  for (const value of wrong) assert.equal(access.redeem(value), null);
  assert.match(access.redeem(ticket), COOKIE); // a wrong guess does not use it up
});

// ---- requests ---------------------------------------------------------

test('host must match exactly', () => {
  const access = setup();
  const cookie = signIn(access);
  for (const host of ['localhost:7700', '127.0.0.1:7700', 'evil.com', 'kawaii-stack.localhost', undefined]) {
    assert.equal(statusOf(access, req({ host, cookie })), 421, String(host));
  }
  assert.equal(access.check(req({ cookie })), null);
});

test('host and origin follow the port', () => {
  const access = setup({ port: 7811 });
  const cookie = signIn(access);
  assert.equal(access.origin, 'http://kawaii-stack.localhost:7811');
  assert.equal(access.check(req({ method: 'POST', host: 'kawaii-stack.localhost:7811', origin: access.origin, cookie })), null);
  assert.equal(statusOf(access, req({ cookie })), 421);
});

test('no cookie and wrong cookie give 401; right cookie among others passes', () => {
  const access = setup();
  const cookie = signIn(access);
  const value = cookie.split('=')[1];
  const wrong = [
    undefined, '', 'kawaii_session', 'kawaii_session=', `kawaii_session=${'0'.repeat(64)}`, `${cookie}0`,
    `other=${value}`, `x${cookie}`, value, signIn(setup()), `kawaii_session=${access.issueTicket()}`,
  ];
  for (const header of wrong) assert.equal(statusOf(access, req({ cookie: header })), 401, String(header));
  assert.equal(access.check(req({ cookie })), null);
  assert.equal(access.check(req({ cookie: `a=1; ${cookie}; b=2` })), null);
  // another local page could set a cookie of the same name; it must not lock the user out
  assert.equal(access.check(req({ cookie: `kawaii_session=old; ${cookie}` })), null);
});

test('a second sign-in keeps the first window signed in', () => {
  const access = setup();
  const first = signIn(access);
  const second = signIn(access);
  assert.equal(access.check(req({ cookie: first })), null);
  assert.equal(access.check(req({ cookie: second })), null);
});

test('POST without Origin, with "null", or from another port gives 403', () => {
  const access = setup();
  const cookie = signIn(access);
  const wrong = [undefined, 'null', 'http://kawaii-stack.localhost:3000', 'http://kawaii-stack.localhost',
    'https://kawaii-stack.localhost:7700', `${ORIGIN}/`, 'http://evil.com'];
  for (const origin of wrong) {
    assert.equal(statusOf(access, req({ method: 'POST', origin, cookie })), 403, String(origin));
  }
  assert.equal(access.check(req({ method: 'POST', origin: ORIGIN, cookie })), null);
});

test('every method other than GET needs the Origin', () => {
  const access = setup();
  const cookie = signIn(access);
  for (const method of ['HEAD', 'PUT', 'DELETE', 'OPTIONS', 'get']) {
    assert.equal(statusOf(access, req({ method, cookie })), 403, method);
  }
});

test('checks run in order: host, cookie, origin', () => {
  const access = setup();
  assert.equal(statusOf(access, req({ method: 'POST', host: 'evil.com' })), 421);
  assert.equal(statusOf(access, req({ method: 'POST' })), 401);
});

test('/open passes without a cookie but still needs the right host', () => {
  const access = setup();
  for (const url of ['/open', '/open?ticket=abc', '/open?a=/?b']) {
    assert.equal(access.check(req({ url })), null, url);
    assert.equal(statusOf(access, req({ url, host: 'evil.com' })), 421, url);
  }
  for (const url of ['/', '/?/open', '/opening', '/open/', '/open/../api/events', '//open', '/api/events?x=/open']) {
    assert.equal(statusOf(access, req({ url })), 401, url);
  }
});

test('every refusal says why', () => {
  const access = setup();
  const cookie = signIn(access);
  for (const request of [req({ host: 'evil.com' }), req(), req({ method: 'POST', cookie })]) {
    assert.match(access.check(request).reason, /\S/);
  }
});
