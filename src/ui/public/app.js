// This window's side of things: the event stream, the address, and what the
// buttons do. The drawing is in render.js.

import { mark } from './cats.js';
import { addLogLine, colorOf, focusPage, renderMain, renderService, resetLog, serviceHash } from './render.js';

const STALE_MS = 10000;
const FIRST_STATE_MS = 2000;
const RETRY_MS = 3000;
const FULL_RETRY_MS = 1000;

const DAEMON_GONE = { text: "Can't reach the kawaii-stack daemon. If this lasts more than a minute, start the KawaiiStack scheduled task." };
const SERVER_GONE = { text: 'Disconnected. Open kawaii-stack again from the Start menu.' };
const TOO_MANY = { text: 'Too many kawaii-stack windows are open. Close one of them, then try again.', retry: true };

const root = document.getElementById('page');
const announcer = document.getElementById('announce');

const ui = { problem: null, prompt: null, returnTo: 'logs', dismissed: new Set(), refused: new Map() };
let latest = { online: false, services: [], actions: [] }; // from the server
let trouble = null; // why `latest` can no longer be trusted, or null
let state = null;   // what the page shows, once there is something to show
let pageId;         // whose page is shown, or null for the main page
let mainScroll = 0;

const viewOf = id => state.services.find(view => view.id === id);
const actionOf = (from, id) => from.actions.find(action => action.id === id);

// All that is still true about a service when there is no news about it.
const unknown = view => ({
  ...view,
  label: 'unknown',
  tone: 'idle',
  face: 'open',
  tooltip: 'There is no news about it at the moment.',
  healthy: false,
  down: false,
  upSince: null,
  pid: null,
  restarts: null,
  lastExit: null,
  notes: view.notes.filter(note => note.logs), // a failed build stays failed
  offers: [],
  confirm: {},
});

// ---- what is shown ----------------------------------------------------

// After every change of `latest` or `trouble`. `results` are to be announced too.
function update(results = []) {
  const before = ui.problem;
  ui.problem = trouble ?? (latest.online ? null : DAEMON_GONE);
  state = ui.problem ? { ...latest, services: latest.services.map(unknown) } : latest;
  if (ui.prompt && !viewOf(ui.prompt.id)?.confirm[ui.prompt.action]) closePrompt();
  route();
  render();
  if (ui.problem && ui.problem !== before) announce([`status unknown. ${ui.problem.text}`, ...results]);
  else if (results.length) announce(results);
}

function render() {
  if (!state) return;
  if (pageId === null) {
    renderMain(root, state, ui, handlers);
    return;
  }
  // It is only not listed while there is a problem, see route().
  const view = viewOf(pageId) ?? unknown({ id: pageId, title: pageId, type: null, port: null, hasBuild: false, notes: [] });
  renderService(root, { ...view, color: colorOf(state.services, pageId), action: actionOf(state, pageId) }, ui, handlers);
}

function idIn(hash) {
  if (!hash.startsWith('#/')) return null;
  try { return decodeURIComponent(hash.slice(2)) || null; } catch { return null; }
}

// Goes to the page that the address asks for, or to the main page if that
// service does not exist.
function route() {
  let id = idIn(location.hash);
  if (id !== null && state && !ui.problem && !viewOf(id)) id = null;
  if (id === null && location.hash) history.replaceState(null, '', '/');
  if (id === pageId) return;

  const from = pageId;
  if (from === null) mainScroll = scrollY;
  pageId = id;
  closePrompt();
  triedFull = false;
  connect();
  render();
  if (from === undefined || !state) return;
  focusPage(from);
  scrollTo(0, id === null ? mainScroll : 0);
}

// The focus goes to Logs, because it is always there and does nothing by itself.
function closePrompt(returnTo = 'logs') {
  ui.prompt = null;
  ui.returnTo = returnTo;
}

const resultText = (id, text) => `${latest.services.find(view => view.id === id)?.title ?? id}: ${text}`;

function announce(texts) {
  announcer.textContent = texts.join('\n');
}

// ---- events -----------------------------------------------------------

let source = null;
let staleTimer = null;
let fullTimer = null;
let triedFull = false;
let polling = false;
let quiet = true; // too early to say that something is wrong

// There is one stream per window. It also carries the log of a service page.
function connect() {
  clearTimeout(fullTimer);
  source?.close();
  source = new EventSource(pageId === null ? '/api/events' : `/api/events?logs=${encodeURIComponent(pageId)}`);
  source.addEventListener('state', e => onState(JSON.parse(e.data)));
  source.addEventListener('log-reset', e => resetLog(JSON.parse(e.data).lines));
  source.addEventListener('log', e => addLogLine(JSON.parse(e.data).line));
  source.addEventListener('full', onFull);
  source.addEventListener('error', () => {
    onSilence();
    // Otherwise the browser connects again by itself.
    if (source.readyState === EventSource.CLOSED) reloadWhenAccepted();
  });
}

function onState(next) {
  // This is another server than before. What was dismissed says nothing about
  // its actions, and its page may be a newer one.
  if (latest.run && next.run !== latest.run) {
    source.close();
    location.reload();
    return;
  }
  const results = next.actions
    .filter(({ id, phase }) => phase !== 'working' && actionOf(latest, id)?.phase === 'working')
    .map(({ id, action, phase, message }) => resultText(id, phase === 'done' ? `${action} done` : message));
  latest = next;
  quiet = false;
  triedFull = false;
  clearTimeout(staleTimer);
  // The UI server just answered, so if this is old news the daemon is silent.
  trouble = next.age < STALE_MS ? null : DAEMON_GONE;
  if (!trouble) staleTimer = setTimeout(onSilence, STALE_MS - next.age);
  update(results);
}

function onSilence() {
  if (quiet) return;
  trouble = SERVER_GONE;
  update();
}

// A page change can briefly take two of the places, so the first time is no reason to worry.
function onFull() {
  source.close();
  if (!triedFull) {
    triedFull = true;
    fullTimer = setTimeout(connect, FULL_RETRY_MS);
    return;
  }
  clearTimeout(staleTimer);
  trouble = TOO_MANY;
  update();
}

// The server that is there now does not know this window. That changes when
// kawaii-stack is opened again in this browser.
async function reloadWhenAccepted() {
  if (polling) return;
  polling = true;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, RETRY_MS));
    const accepted = await fetch('/').then(response => response.ok, () => false);
    if (accepted) break;
  }
  location.reload();
}

// ---- actions ----------------------------------------------------------

const handlers = {
  ask(id, action) {
    if (viewOf(id).confirm[action]) ui.prompt = { id, action };
    else send(id, action);
    render();
  },
  confirm() {
    const { id, action } = ui.prompt;
    closePrompt();
    send(id, action);
    render();
  },
  cancel() {
    closePrompt(ui.prompt.action);
    render();
  },
  dismiss(id, n) {
    if (n) ui.dismissed.add(n);
    else ui.refused.delete(id);
    render();
  },
  open(id) {
    location.hash = serviceHash(id);
  },
  tryAgain: connect,
};

// The outcome of an accepted action arrives with a later state.
async function send(id, action) {
  ui.refused.delete(id);
  const reason = await post(`/api/services/${encodeURIComponent(id)}/${action}`);
  if (!reason) return;
  ui.refused.set(id, reason);
  render();
  announce([resultText(id, reason)]);
}

// Gives the reason why it was refused, or null.
async function post(path) {
  try {
    const response = await fetch(path, { method: 'POST' });
    if (response.ok) return null;
    const body = await response.text();
    const isJson = response.headers.get('Content-Type').startsWith('application/json');
    return isJson ? JSON.parse(body).reason : body;
  } catch {
    return SERVER_GONE.text;
  }
}

// ---- start ------------------------------------------------------------

document.querySelector('main').prepend(mark());
// The first click of a double-click can move something else under the pointer,
// such as another service's button. The rest of it must not act on that.
root.addEventListener('click', e => {
  if (e.detail < 2) return;
  e.preventDefault();
  e.stopPropagation();
}, { capture: true });
// After a mouse click, a page that opens needs no ring to show where the focus is.
document.addEventListener('pointerdown', () => document.body.classList.add('pointing'), { capture: true });
document.addEventListener('keydown', () => document.body.classList.remove('pointing'), { capture: true });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && ui.prompt) handlers.cancel();
});
history.scrollRestoration = 'manual'; // the browser would do it before the page is drawn
window.addEventListener('hashchange', route);

setTimeout(() => {
  quiet = false;
  if (!state) onSilence();
}, FIRST_STATE_MS);
route();
