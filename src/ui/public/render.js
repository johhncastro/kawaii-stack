// Draws the page. What to show was decided by the server (see ../state.js);
// what a click does is up to the handlers from app.js.

import { cat } from './cats.js';

const COLORS = ['#ffafd7', '#f49bf0', '#c49bff', '#93b7ff', '#6fdcff', '#6fffdc', '#87ffaf'];
const FAILED = '#ff8f9f';
const RETRYING = '#ffcf7a';
const LOG_LINES_MAX = 2000;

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

// In this machine's time zone.
function dayOf(date) {
  const parts = [date.getFullYear(), date.getMonth() + 1, date.getDate()];
  return parts.map(part => String(part).padStart(2, '0')).join('-');
}
const clockOf = date => date.toTimeString().slice(0, 8);

function catColor(view, color) {
  if (view.tone === 'bad') return FAILED;
  return view.label === 'crashed, retrying' ? RETRYING : color;
}

// Whether an action on this service cannot be asked for now. While something
// that was started from here is still starting, it can be stopped.
const isOff = (view, action, name) =>
  !view.offers.includes(name) || (action?.phase === 'working' && view.label !== 'starting');

// A cat that is drawn again only when it changes.
function makeCat() {
  const el = make('span', '');
  let shown = null;
  return {
    el,
    update(color, face) {
      if (shown === `${color} ${face}`) return;
      shown = `${color} ${face}`;
      el.replaceChildren(cat(color, face));
    },
  };
}

// Built again only when they change, so that a selection in them survives.
function makeNotes() {
  const el = make('span', 'notes');
  let shown = null;
  return {
    el,
    update(notes) {
      const key = JSON.stringify(notes);
      if (shown === key) return;
      shown = key;
      el.replaceChildren(...notes.flatMap(({ text, tone }, i) => [
        ...(i ? [make('span', 'unseen', ', ')] : []),
        make('span', tone, text),
      ]));
    },
  };
}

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
    show(parent, view, prompt, off) {
      const verb = VERBS[prompt.action];
      const isTunnel = view.type === 'tunnel';
      setText(title, `${verb} ${isTunnel ? 'the tunnel' : view.title}?`);
      setText(text, view.confirm[prompt.action]);
      setText(confirm, `${verb} ${isTunnel ? 'tunnel' : view.title}`);
      if (off && confirm === document.activeElement) cancel.focus();
      confirm.disabled = off;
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

// Such as "Restart at 14:02". It can be from a while ago.
function askedOf({ action, at }) {
  const time = new Date(at);
  const day = dayOf(time) === dayOf(new Date()) ? '' : ` on ${dayOf(time)}`;
  return `${VERBS[action]}${day} at ${clockOf(time).slice(0, 5)}`;
}

// Why an action was refused, and why the latest one did not work. Either can be
// null. They can be about different actions, so neither hides the other.
function messagesOf(action, ui, id) {
  const refused = ui.refused.has(id) ? { text: ui.refused.get(id), tone: 'bad' } : null;
  const tone = { failed: 'bad', unknown: 'warn' }[action?.phase];
  if (!tone || ui.dismissed.has(action.n)) return [refused, null];
  return [refused, { text: `${askedOf(action)}. ${action.message}`, tone, n: action.n }];
}

function makeMessages(id, handlers) {
  const messages = [0, 1].map(() => {
    let shown = null;
    const text = make('p', '');
    const el = make('div', 'message', text, makeButton('', () => handlers.dismiss(id, shown.n), 'Dismiss'));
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
  });
  return {
    els: messages.map(message => message.el),
    update(action, ui) {
      messagesOf(action, ui, id).forEach((message, i) => messages[i].update(message));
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
  const notes = makeNotes();
  const logsNote = make('a', '');
  logsNote.href = serviceHash(id);
  const state = make('span', 'state');
  const up = make('span', 'up');
  const acts = makeActs(['start', 'restart', 'stop', 'logs'], action => {
    if (action === 'logs') handlers.open(id);
    else handlers.ask(id, action);
  });
  const face = makeCat();
  const line = make('div', 'line', face.el, make('div', 'cols',
    make('div', '', name, make('div', 'id', facts, notes.el, logsNote)),
    state, up, acts.el));
  let pressedAt = '';
  const placeOf = e => `${e.clientX} ${e.clientY}`;
  line.addEventListener('mousedown', e => { pressedAt = placeOf(e); });
  line.addEventListener('click', e => {
    const selecting = !getSelection().isCollapsed && (e.shiftKey || placeOf(e) !== pressedAt);
    if (!selecting && !e.target.closest('a, button')) handlers.open(id);
  });
  const messages = makeMessages(id, handlers);
  const below = make('div', 'below', ...messages.els);
  const el = make('div', `row ${kind}`, line, below);
  el.dataset.id = id;
  el.setAttribute('role', 'group');

  let shownName = null;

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

  return {
    el,
    below,
    update(view, { action, color }, ui) {
      const hadFocus = el.contains(document.activeElement);
      updateName(view);
      setText(facts, [view.title !== view.id && view.id, view.port && `port ${view.port}`].filter(Boolean).join(', '));
      notes.update(view.notes.filter(note => !note.logs));
      const withLogs = view.notes.find(note => note.logs);
      logsNote.hidden = !withLogs;
      setText(logsNote, withLogs?.text ?? '');
      logsNote.className = withLogs?.tone ?? '';
      if (color) face.update(catColor(view, color), view.face);
      setText(state, view.label);
      state.className = `state ${view.tone}`;
      state.title = view.tooltip;
      setText(up, view.upSince ? `up ${fmtUptime(view.upSince)}` : '');

      messages.update(action, ui);
      acts.update(rowActions(view), name => name !== 'logs' && isOff(view, action, name));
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
    update(views, details, ui) {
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
      views.forEach((view, i) => rows.get(view.id).update(view, details(view, i), ui));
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

// The services by their place on the page. A second tunnel is among the others.
function groupsOf(services) {
  const tunnel = services.find(view => view.type === 'tunnel');
  const rest = services.filter(view => view !== tunnel);
  return {
    tunnel,
    sites: rest.filter(view => view.type === 'web'),
    bots: rest.filter(view => view.type === 'bot'),
    others: rest.filter(view => !['web', 'bot'].includes(view.type)),
  };
}

// By its place on the main page. The tunnel has the first one too.
export function colorOf(services, id) {
  const { sites, bots, others } = groupsOf(services);
  return colorAt(Math.max(0, [...sites, ...bots, ...others].findIndex(view => view.id === id)));
}

function makeMain(handlers) {
  const headline = make('h1', '');
  const summaryText = make('p', '');
  const tryAgain = makeButton('main', () => handlers.tryAgain(), 'Try again');
  const sitter = makeSitter();
  const top = make('div', 'top', make('div', '', headline, summaryText, tryAgain), sitter.el);
  const tunnels = makeRows('tunnel', handlers);
  const sites = makeRows('site', handlers);
  const bots = makeRows('bot', handlers, make('h2', '', 'Bots', make('span', '', 'These don’t use the tunnel')));
  const others = makeRows('other', handlers, make('h2', '', 'Other'));
  const network = make('div', '', tunnels.el, sites.el);
  const el = make('div', '', top, network, bots.el, others.el);
  const prompt = makePrompt(handlers);
  const lists = [tunnels, sites, bots, others];

  const rowOf = id => lists.map(list => list.get(id)).find(Boolean);

  function update(state, ui) {
    const { problem, prompt: asking } = ui;
    const { services } = state;
    const groups = groupsOf(services);
    const { tunnel } = groups;

    const { healthy, total, tone, text } = problem ? { tone: 'warn', text: problem.text } : state.summary;
    el.className = problem ? 'unknown' : tunnel?.down ? 'down' : '';
    top.className = `top ${tone}`;
    setText(headline, problem ? 'status unknown' : `${healthy} of ${total} healthy`);
    setText(summaryText, text);
    tryAgain.hidden = !problem?.retry;
    sitter.update(tone);

    // Before the rows, because it can give the focus back to one of them.
    if (!asking) prompt.hide(id => rowOf(id)?.focus(ui.returnTo));

    const actionOf = id => state.actions.find(action => action.id === id);
    const details = view => ({ action: actionOf(view.id), color: view === tunnel ? null : colorOf(services, view.id) });
    tunnels.update(tunnel ? [tunnel] : [], details, ui);
    sites.update(groups.sites, details, ui);
    bots.update(groups.bots, details, ui);
    others.update(groups.others, details, ui);

    network.classList.toggle('piped', !!tunnel && groups.sites.length > 0);
    groups.sites.forEach((view, i) => {
      const { el: row } = sites.get(view.id);
      row.classList.toggle('cut', view.label === 'failed');
      row.classList.toggle('dimmed', !!tunnel && !tunnel.down && asking?.id === tunnel.id);
      row.style.setProperty('--c', colorAt(i));
      row.style.setProperty('--d', colorAt(i + 1));
    });

    if (asking) {
      const view = services.find(({ id }) => id === asking.id);
      prompt.show(rowOf(asking.id).below, view, asking, isOff(view, actionOf(asking.id), asking.action));
    }
  }

  return { el, update, focusRow: id => rowOf(id)?.focus('logs') };
}

// ---- service page -----------------------------------------------------

// A log line from the daemon starts with its time. Gives that and the rest.
function splitLine(line) {
  const iso = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] /.exec(line)?.[1];
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return [null, line];
  return [time, line.slice(iso.length + 3)];
}

function makeLog() {
  const area = make('div', 'log');
  area.tabIndex = 0; // so that the keyboard can scroll it
  area.setAttribute('role', 'region');
  area.setAttribute('aria-label', 'Logs');
  const status = make('span', '');
  const jump = makeButton('', () => {
    following = true;
    toEnd();
    showStatus();
  }, 'Jump to latest');
  let waiting = []; // the lines for the next frame
  let startOver = false;
  let scheduled = false;
  let following = true;
  let stale = false;
  let today = dayOf(new Date());

  const toEnd = () => { area.scrollTop = area.scrollHeight; };
  const focus = () => area.focus({ preventScroll: true });

  function showStatus() {
    setText(status, stale ? 'Not up to date.' : following ? 'Following live. Scroll up to pause.' : 'Paused.');
    if (following && jump === document.activeElement) focus();
    jump.hidden = following;
  }

  area.addEventListener('scroll', () => {
    following = area.scrollHeight - area.scrollTop - area.clientHeight < 2;
    showStatus();
  });
  new ResizeObserver(() => { if (following) toEnd(); }).observe(area);

  // The date is shown when it is not today's. The title has it always.
  function makeLine(line) {
    const [time, text] = splitLine(line);
    const cell = make('span', '');
    const el = make('div', '', cell, make('span', '', text));
    if (time) {
      cell.title = `${dayOf(time)} ${clockOf(time)}`;
      showTime(el);
    }
    return el;
  }

  function showTime(el) {
    const cell = el.firstChild;
    const [day, clock] = cell.title.split(' ');
    const isOld = !!day && day !== today;
    el.className = isOld ? 'old' : '';
    setText(cell, isOld ? cell.title : clock ?? '');
  }

  // For a page that is still open after midnight.
  function checkDay() {
    const day = dayOf(new Date());
    if (day === today) return;
    today = day;
    for (const el of area.children) showTime(el);
    if (following) toEnd();
  }

  // A busy log can have many lines per frame. They are added together.
  function schedule() {
    if (waiting.length > LOG_LINES_MAX) waiting.shift();
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(draw);
  }

  function draw() {
    scheduled = false;
    if (startOver) {
      area.replaceChildren();
      following = true;
      showStatus();
    }
    startOver = false;
    checkDay();
    area.append(...waiting.map(makeLine));
    waiting = [];
    while (area.childElementCount > LOG_LINES_MAX) area.firstChild.remove();
    if (following) toEnd();
  }

  return {
    area,
    live: make('div', 'live', status, jump),
    focus,
    add(line) {
      waiting.push(line);
      schedule();
    },
    reset(lines) {
      waiting = [...lines];
      startOver = true;
      schedule();
    },
    update(isStale) {
      stale = isStale;
      showStatus();
      checkDay();
    },
  };
}

// Only the facts that there are.
function makeFacts() {
  const el = make('dl', '');
  const values = new Map(); // name -> { row, value }
  return {
    el,
    update(facts) {
      for (const [name, text] of Object.entries(facts)) {
        if (!values.has(name)) {
          const value = make('dd', '');
          const row = make('div', '', make('dt', '', name), value);
          values.set(name, { row, value });
          el.append(row);
        }
        const { row, value } = values.get(name);
        row.hidden = text === null;
        setText(value, `${text}`);
      }
    },
  };
}

function makeService(id, handlers) {
  const back = make('a', '', 'Back to all services');
  back.href = '#';
  const title = make('h1', '');
  title.tabIndex = -1; // gets the focus when the page opens
  const state = make('p', 'state');
  const notes = makeNotes();
  const face = makeCat();
  const acts = makeActs(['build', 'start', 'restart', 'stop'], name => handlers.ask(id, name));
  const problemText = make('span', '');
  const tryAgain = makeButton('main', () => handlers.tryAgain(), 'Try again');
  const notice = make('div', 'notice', make('p', '', make('b', '', 'status unknown'), problemText), tryAgain);
  const messages = makeMessages(id, handlers);
  const below = make('div', 'below', notice, ...messages.els);
  const log = makeLog();
  const facts = makeFacts();
  const el = make('div', '',
    back,
    make('div', 'svc', face.el, make('div', '', title, state, make('p', 'id', notes.el)), acts.el),
    below,
    make('div', 'split', make('div', '', log.area, log.live), facts.el));
  const prompt = makePrompt(handlers);
  const focus = name => (name === 'logs' ? log.focus() : acts.focus(name));

  function update(view, ui) {
    const { problem, prompt: asking } = ui;
    const hadFocus = el.contains(document.activeElement);
    el.className = problem ? 'service unknown' : 'service';
    setText(title, view.title);
    setText(state, view.label);
    state.className = `state ${view.tone}`;
    state.title = view.tooltip;
    notes.update(view.notes);
    face.update(catColor(view, view.color), view.face);
    notice.hidden = !problem;
    setText(problemText, problem?.text ?? '');
    tryAgain.hidden = !problem?.retry;
    messages.update(view.action, ui);
    log.update(!!problem);
    facts.update({
      'Up for': view.upSince && fmtUptime(view.upSince),
      Port: view.port,
      'Process id': view.pid,
      'Automatic restarts': view.restarts,
      'Last crash exit code': view.lastExit,
      'Name in commands': id,
    });

    const toggle = view.offers.includes('start') ? ['start'] : ['restart', 'stop'];
    acts.update(view.hasBuild ? ['build', ...toggle] : toggle, name => isOff(view, view.action, name));
    if (asking) prompt.show(below, view, asking, isOff(view, view.action, asking.action));
    else prompt.hide(() => focus(ui.returnTo));
    if (lostFocus(hadFocus, el)) log.focus();
  }

  return { id, el, log, update, focusTitle: () => title.focus() };
}

// ---- what app.js uses -------------------------------------------------

let main = null;
let service = null;

// `state` is what is shown of the server's latest. `ui` belongs to this window:
// `problem` ({ text, retry } while the status is unknown, else null), `prompt`
// ({ id, action } or null, its action possible in this state), `returnTo` (the
// button that gets the focus when the prompt closes), `dismissed` (a Set of
// action numbers) and `refused` (a Map of id -> reason).
export function renderMain(root, state, ui, handlers) {
  main ??= makeMain(handlers);
  service = null;
  if (root.firstChild !== main.el) root.replaceChildren(main.el);
  main.update(state, ui);
}

// `view` is the service's view, with its `color` and its latest `action`.
export function renderService(root, view, ui, handlers) {
  if (service?.id !== view.id) {
    service = makeService(view.id, handlers);
    root.replaceChildren(service.el);
  }
  service.update(view, ui);
}

// For the log of the service page that is shown.
export const resetLog = lines => service?.log.reset(lines);
export const addLogLine = line => service?.log.add(line);

// After a change of page. `from` is the service whose page was left, or null.
export function focusPage(from) {
  if (service) service.focusTitle();
  else main.focusRow(from);
}
