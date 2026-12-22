// Draws the page. What to show was decided by the server (see ../state.js);
// what a click does is up to the handlers from app.js.

import { cat } from './cats.js';

const COLORS = ['#ffafd7', '#f49bf0', '#c49bff', '#93b7ff', '#6fdcff', '#6fffdc', '#87ffaf'];
const FAILED = '#ff8f9f';
const RETRYING = '#ffcf7a';

const VERBS = { start: 'Start', stop: 'Stop', restart: 'Restart', build: 'Build', logs: 'Logs' };

const BLINK_EVERY_MS = 4000;
const BLINK_MS = 160;

export const serviceHash = id => `#/${encodeURIComponent(id)}`;

const colorAt = index => COLORS[index % COLORS.length];

function make(tag, className, ...children) {
  const el = document.createElement(tag);
  el.className = className;
  el.append(...children);
  return el;
}

function makeButton(className, onClick, text = '') {
  const button = make('button', className, text);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

// Leaves an unchanged text alone, so that a selection in it survives.
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

// Whether the focus was in there and is no longer on something that works.
const lostFocus = (hadFocus, el) => {
  const active = document.activeElement;
  return hadFocus && !(el.contains(active) && !active.disabled && active.checkVisibility());
};

function fmtUptime(since) {
  let s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const d = Math.floor(s / 86400); s %= 86400;
  const h = Math.floor(s / 3600); s %= 3600;
  const m = Math.floor(s / 60); s %= 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

function catColor(view, color) {
  if (view.tone === 'bad') return FAILED;
  return view.label === 'crashed, retrying' ? RETRYING : color;
}

const isWorking = (state, id) => state.actions.some(a => a.id === id && a.phase === 'working');

// Each action has a button of its own, so that a focused one never turns into
// another. `names` is their order; update() gets the ones to show.
function makeActs(names, onClick) {
  const buttons = new Map(names.map(name =>
    [name, makeButton({ start: 'main', stop: 'stop' }[name] ?? '', () => onClick(name), VERBS[name])]));
  const el = make('div', 'acts');
  return {
    el,
    update(shown, isOff) {
      let next = null;
      for (const name of [...names].reverse()) {
        const button = buttons.get(name);
        if (!shown.includes(name)) {
          button.remove();
          continue;
        }
        if (button.parentNode !== el) el.insertBefore(button, next);
        button.disabled = isOff(name);
        next = button;
      }
    },
    focus(name) {
      buttons.get(name)?.focus();
    },
  };
}

// ---- prompt and message -----------------------------------------------

// There is one prompt, which moves to the row it asks about.
function makePrompt(handlers) {
  const title = make('b', '');
  title.id = 'ask-title';
  const text = make('span', '');
  text.id = 'ask-text';
  const confirm = makeButton('main', () => handlers.confirm());
  const cancel = makeButton('', () => handlers.cancel(), 'Cancel');
  const el = make('div', 'ask', make('p', '', title, text), make('div', 'choices', confirm, cancel));
  el.setAttribute('role', 'group');
  el.setAttribute('aria-labelledby', title.id);
  el.setAttribute('aria-describedby', text.id);
  let asked = null;

  return {
    el,
    show(parent, view, prompt, working) {
      const verb = VERBS[prompt.action];
      const isTunnel = view.type === 'tunnel';
      setText(title, `${verb} ${isTunnel ? 'the tunnel' : view.title}?`);
      setText(text, view.confirm[prompt.action]);
      setText(confirm, `${verb} ${isTunnel ? 'tunnel' : view.title}`);
      if (working && confirm === document.activeElement) cancel.focus();
      confirm.disabled = working;
      if (el.parentNode !== parent) parent.prepend(el);
      // Only when it opens. Cancel is the safe one for a second key press.
      if (prompt !== asked) cancel.focus();
      asked = prompt;
    },
    // Calls focusBack(id) if the focus was in it.
    hide(focusBack) {
      if (!asked) return;
      const { id } = asked;
      const hadFocus = el.contains(document.activeElement);
      el.remove();
      asked = null;
      if (hadFocus) focusBack(id);
    },
  };
}

// Why an action was refused, and why the latest one did not work. Either can be
// null. They can be about different actions, so neither hides the other.
function messagesOf(state, ui, id) {
  const refused = ui.refused.has(id) ? { text: ui.refused.get(id), tone: 'bad' } : null;
  const action = state.actions.find(a => a.id === id);
  const tone = { failed: 'bad', unknown: 'warn' }[action?.phase];
  if (!tone || ui.dismissed.has(action.n)) return [refused, null];
  return [refused, { text: action.message, tone, n: action.n }];
}

function makeMessage(onDismiss) {
  const text = make('p', '');
  let shown = null;
  const el = make('div', 'message', text, makeButton('', () => onDismiss(shown.n), 'Dismiss'));
  return {
    el,
    update(message) {
      shown = message;
      el.hidden = !message;
      if (!message) return;
      setText(text, message.text);
      text.className = message.tone;
    },
  };
}

// ---- rows -------------------------------------------------------------

// The other actions are on the service page. Logs is there always: it is how
// the keyboard gets to that page, and the safe place for the focus.
function rowActions(view) {
  if (view.label === 'crashed, retrying') return ['restart', 'stop', 'logs'];
  return [view.offers.includes('start') ? 'start' : 'restart', 'logs'];
}

function makeRow(kind, id, handlers) {
  const name = make('div', 'name');
  const facts = make('span', '');
  const notes = make('span', 'notes');
  const logsNote = make('a', '');
  logsNote.href = serviceHash(id);
  const state = make('span', 'state');
  const up = make('span', 'up');
  const acts = makeActs(['start', 'restart', 'stop', 'logs'], action => {
    if (action === 'logs') handlers.open(id);
    else handlers.ask(id, action);
  });
  const line = make('div', 'line', make('div', 'cols',
    make('div', '', name, make('div', 'id', facts, notes, logsNote)),
    state, up, acts.el));
  let pressedAt = '';
  const placeOf = e => `${e.clientX} ${e.clientY}`;
  line.addEventListener('mousedown', e => { pressedAt = placeOf(e); });
  line.addEventListener('click', e => {
    const selecting = !getSelection().isCollapsed && (e.shiftKey || placeOf(e) !== pressedAt);
    if (!selecting && !e.target.closest('a, button')) handlers.open(id);
  });
  const messages = [0, 1].map(() => makeMessage(n => handlers.dismiss(id, n)));
  const below = make('div', 'below', ...messages.map(message => message.el));
  const el = make('div', `row ${kind}`, line, below);
  el.dataset.id = id;
  el.setAttribute('role', 'group');

  let shownName = null;
  let shownCat = null;
  let shownNotes = null;

  function updateName({ title, url }) {
    if (shownName === `${title} ${url}`) return;
    shownName = `${title} ${url}`;
    el.setAttribute('aria-label', title);
    if (!url) {
      name.replaceChildren(title);
      return;
    }
    const link = make('a', '', title);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    name.replaceChildren(link);
  }

  function updateNotes(all) {
    const plain = all.filter(note => !note.logs);
    const key = JSON.stringify(plain);
    if (shownNotes !== key) {
      shownNotes = key;
      notes.replaceChildren(...plain.flatMap(({ text, tone }, i) => [
        ...(i ? [make('span', 'unseen', ', ')] : []),
        make('span', tone, text),
      ]));
    }
    const withLogs = all.find(note => note.logs);
    logsNote.hidden = !withLogs;
    setText(logsNote, withLogs?.text ?? '');
    logsNote.className = withLogs?.tone ?? '';
  }

  function updateCat(color, face) {
    if (shownCat === `${color} ${face}`) return;
    shownCat = `${color} ${face}`;
    line.querySelector('.cat')?.remove();
    line.prepend(cat(color, face));
  }

  return {
    el,
    below,
    update(view, { working, messages: shown, color }) {
      const hadFocus = el.contains(document.activeElement);
      updateName(view);
      setText(facts, [view.title !== view.id && view.id, view.port && `port ${view.port}`].filter(Boolean).join(', '));
      updateNotes(view.notes);
      if (color) updateCat(catColor(view, color), view.face);
      setText(state, view.label);
      state.className = `state ${view.tone}`;
      state.title = view.tooltip;
      setText(up, view.upSince ? `up ${fmtUptime(view.upSince)}` : '');

      messages.forEach((message, i) => message.update(shown[i]));
      acts.update(rowActions(view), action => action !== 'logs' && (working || !view.offers.includes(action)));
      if (lostFocus(hadFocus, el)) acts.focus('logs');
    },
    focus: acts.focus,
  };
}

// A list of rows that is updated in place, so that focus stays where it is.
function makeRows(kind, handlers, ...heading) {
  const list = make('div', '');
  const el = make('section', `${kind}s`, ...heading, list);
  const rows = new Map(); // id -> row
  return {
    el,
    get: id => rows.get(id),
    update(views, details) {
      const ids = new Set(views.map(view => view.id));
      for (const [id, row] of rows) {
        if (ids.has(id)) continue;
        row.el.remove();
        rows.delete(id);
      }
      const active = document.activeElement;
      const hadFocus = list.contains(active);
      views.forEach((view, i) => {
        if (!rows.has(view.id)) rows.set(view.id, makeRow(kind, view.id, handlers));
        const { el: row } = rows.get(view.id);
        if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null);
      });
      // Moving a row takes the focus out of it.
      if (hadFocus && document.activeElement !== active) active.focus({ preventScroll: true });
      views.forEach((view, i) => rows.get(view.id).update(view, details(view, i)));
      el.hidden = !views.length;
    },
  };
}

// ---- main page --------------------------------------------------------

function makeSitter() {
  const eyes = make('span', '');
  const el = make('pre', 'sitter', ' /\\_/\\\n( ', eyes, ' )\n > ^ <~');
  el.setAttribute('aria-hidden', 'true');
  let open = 'o.o';
  let closed = false;
  const draw = () => setText(eyes, closed ? '-.-' : open);
  setInterval(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    closed = true;
    draw();
    setTimeout(() => {
      closed = false;
      draw();
    }, BLINK_MS);
  }, BLINK_EVERY_MS);
  return {
    el,
    update(tone) {
      open = tone === 'ok' ? '^.^' : 'o.o';
      draw();
    },
  };
}

function makeMain(handlers) {
  const headline = make('h1', '');
  const summaryText = make('p', '');
  const sitter = makeSitter();
  const top = make('div', 'top', make('div', '', headline, summaryText), sitter.el);
  const tunnels = makeRows('tunnel', handlers);
  const sites = makeRows('site', handlers);
  const bots = makeRows('bot', handlers, make('h2', '', 'Bots', make('span', '', 'These don’t use the tunnel')));
  const others = makeRows('other', handlers, make('h2', '', 'Other'));
  const network = make('div', '', tunnels.el, sites.el);
  const prompt = makePrompt(handlers);
  const lists = [tunnels, sites, bots, others];

  const rowOf = id => lists.map(list => list.get(id)).find(Boolean);

  function update(state, ui) {
    const { summary, services } = state;
    const tunnel = services.find(view => view.type === 'tunnel');
    const rest = services.filter(view => view !== tunnel);
    const siteViews = rest.filter(view => view.type === 'web');
    const botViews = rest.filter(view => view.type === 'bot');
    const otherViews = rest.filter(view => !['web', 'bot'].includes(view.type));

    top.className = `top ${summary.tone}`;
    setText(headline, `${summary.healthy} of ${summary.total} healthy`);
    setText(summaryText, summary.text);
    sitter.update(summary.tone);

    // Before the rows, because it can give the focus back to one of them.
    const asking = ui.prompt;
    if (!asking) prompt.hide(id => rowOf(id)?.focus(ui.returnTo));

    const details = first => (view, i) => ({
      working: isWorking(state, view.id),
      messages: messagesOf(state, ui, view.id),
      color: colorAt(first + i),
    });
    tunnels.update(tunnel ? [tunnel] : [], view => ({ ...details(0)(view, 0), color: null }));
    sites.update(siteViews, details(0));
    bots.update(botViews, details(siteViews.length));
    others.update(otherViews, details(siteViews.length + botViews.length));

    network.classList.toggle('piped', !!tunnel && siteViews.length > 0);
    siteViews.forEach((view, i) => {
      const { el } = sites.get(view.id);
      el.classList.toggle('cut', view.label === 'failed');
      el.classList.toggle('dimmed', !!tunnel && asking?.id === tunnel.id);
      el.style.setProperty('--c', colorAt(i));
      el.style.setProperty('--d', colorAt(i + 1));
    });

    if (asking) {
      const view = services.find(({ id }) => id === asking.id);
      prompt.show(rowOf(asking.id).below, view, asking, isWorking(state, asking.id));
    }
  }

  return { el: make('div', '', top, network, bots.el, others.el), update };
}

let main = null;

// `state` is the server's latest. `ui` belongs to this window: `prompt`
// ({ id, action } or null, its action possible in this state), `returnTo` (the
// button that gets the focus when the prompt closes), `dismissed` (a Set of
// action numbers) and `refused` (a Map of id -> reason).
export function renderMain(root, state, ui, handlers) {
  main ??= makeMain(handlers);
  if (root.firstChild !== main.el) root.replaceChildren(main.el);
  main.update(state, ui);
}
