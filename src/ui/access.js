// Who may use the web UI. It can stop every site, so other websites open in
// the browser and other accounts on this machine must be kept out. No I/O here.

import { randomBytes, timingSafeEqual } from 'node:crypto';

export const HOSTNAME = 'kawaii-stack.localhost';
const COOKIE_NAME = 'kawaii_session';
const TICKET_MS = 60 * 1000;

const newSecret = () => randomBytes(32).toString('hex');

function sameSecret(given, secret) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

// One session per server run, shared by every window that brings a ticket.
export function createAccess({ port, now = Date.now }) {
  const host = `${HOSTNAME}:${port}`;
  const origin = `http://${host}`;
  const cookie = `${COOKIE_NAME}=${newSecret()}`;
  const tickets = new Map(); // ticket -> when it expires

  function dropExpired() {
    for (const [ticket, expiresAt] of tickets) {
      if (now() >= expiresAt) tickets.delete(ticket);
    }
  }

  function issueTicket() {
    dropExpired();
    const ticket = newSecret();
    tickets.set(ticket, now() + TICKET_MS);
    return ticket;
  }

  // The Set-Cookie value for a valid ticket, which is then used up.
  function redeem(given) {
    dropExpired();
    const ticket = [...tickets.keys()].find(t => sameSecret(given, t));
    if (!ticket) return null;
    tickets.delete(ticket);
    return `${cookie}; HttpOnly; SameSite=Strict; Path=/`;
  }

  // Any cookie of that name may match: pages on other local ports can add
  // their own, and that must not lock the user out.
  function hasSession(header = '') {
    return header.split(';').some(pair => sameSecret(pair.trim(), cookie));
  }

  // null lets the request through. /open passes for any method, because its
  // ticket is the check.
  function check({ method, url, headers }) {
    if (headers.host !== host) return { status: 421, reason: 'Wrong host' };
    if (url.split('?')[0] === '/open') return null;
    if (!hasSession(headers.cookie)) {
      return { status: 401, reason: 'Not signed in. Open kawaii-stack again from the Start menu.' };
    }
    if (method !== 'GET' && headers.origin !== origin) return { status: 403, reason: 'Wrong origin' };
    return null;
  }

  return { origin, issueTicket, redeem, check };
}
