// This window's side of things: the event stream, the address, and what the
// buttons do. The drawing is in render.js.

import { mark } from './cats.js';
import { renderMain, serviceHash } from './render.js';

const root = document.getElementById('page');
const announcer = document.getElementById('announce');

const ui = { prompt: null, returnTo: 'logs', dismissed: new Set(), refused: new Map() };
let state = null; // the server's latest

const viewOf = id => state.services.find(view => view.id === id);
const actionOf = (from, id) => from?.actions.find(action => action.id === id);

function render() {
  renderMain(root, state, ui, handlers);
}

// ---- events -----------------------------------------------------------

function onState(next) {
  if (!next.online) return; // there is nothing true to show yet
  const results = next.actions
    .filter(({ id, phase }) => phase !== 'working' && actionOf(state, id)?.phase === 'working')
    .map(({ id, action, phase, message }) => [id, phase === 'done' ? `${action} done` : message]);
  state = next;
  if (ui.prompt && !viewOf(ui.prompt.id)?.confirm[ui.prompt.action]) closePrompt();
  render();
  if (results.length) announce(results);
}

function announce(results) {
  announcer.textContent = results.map(([id, text]) => `${viewOf(id)?.title ?? id}: ${text}`).join('. ');
}

// The focus goes to Logs, because it is always there and does nothing by itself.
function closePrompt(returnTo = 'logs') {
  ui.prompt = null;
  ui.returnTo = returnTo;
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
};

// The outcome of an accepted action arrives with a later state.
async function send(id, action) {
  ui.refused.delete(id);
  const reason = await post(`/api/services/${encodeURIComponent(id)}/${action}`);
  if (!reason) return;
  ui.refused.set(id, reason);
  render();
  announce([[id, reason]]);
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
    return 'Disconnected. Open kawaii-stack again from the Start menu.';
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
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && ui.prompt) handlers.cancel();
});
new EventSource('/api/events').addEventListener('state', e => onState(JSON.parse(e.data)));
