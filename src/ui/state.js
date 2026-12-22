// Pure decision layer of the web UI: daemon status -> what a row shows, which
// actions are allowed, and whether an action worked. No I/O here.

const ACTIONS = ['start', 'stop', 'restart', 'build'];

// Everything that follows from the label. `allows` is the action rule table:
// the daemon does not guard against overlapping restarts and builds itself.
// `down` means that it has no process, or is about to lose it.
const LABELS = {
  healthy: {
    tone: 'ok', face: 'happy', allows: ['stop', 'restart', 'build'],
    tooltip: 'It started and is still running. The daemon cannot tell whether it is doing its job, so check the logs if in doubt.',
  },
  'not running': {
    tone: 'bad', face: 'out', down: true, allows: ['start'],
    tooltip: 'The daemon calls it healthy but has no process for it. The logs may say why.',
  },
  building: {
    tone: 'warn', face: 'open', down: true, allows: [],
    tooltip: 'It is offline while it builds. The logs show the progress.',
  },
  starting: {
    tone: 'warn', face: 'open', allows: ['stop'],
    tooltip: 'It was just started and is not confirmed to be up yet. The logs show how far it got.',
  },
  stopping: {
    tone: 'warn', face: 'asleep', down: true, allows: [],
    tooltip: 'The daemon is ending its process. The logs show when that is done.',
  },
  degraded: {
    tone: 'warn', face: 'ouch', allows: ['stop', 'restart', 'build'],
    tooltip: 'It did not answer the latest health check on its local port. The logs may say why.',
  },
  'crashed, retrying': {
    tone: 'warn', face: 'ouch', down: true, allows: ['stop', 'restart'],
    tooltip: 'It exited or stopped answering, and the daemon will start it again. The logs may say why.',
  },
  failed: {
    tone: 'bad', face: 'out', down: true, allows: ['start'],
    tooltip: 'It is not running, and the daemon will not retry by itself. The logs may say why.',
  },
  external: {
    tone: 'warn', face: 'open', allows: ['start'],
    tooltip: 'Something else answered on its port, so the daemon did not start it. The logs only cover what the daemon started.',
  },
  stopped: {
    tone: 'idle', face: 'asleep', down: true, allows: ['start', 'build'],
    tooltip: 'The daemon is not running it. The logs show earlier runs.',
  },
  disabled: {
    tone: 'idle', face: 'asleep', down: true, allows: ['start', 'build'],
    tooltip: 'It is turned off in services.json, so the daemon does not start it by itself. The logs show earlier runs.',
  },
};

// For a state from a newer daemon. Allowing nothing is the safe choice.
const UNKNOWN = {
  tone: 'warn', face: 'open', allows: [],
  tooltip: 'This page does not know this state. The logs may say more.',
};

const lookOf = label => (Object.hasOwn(LABELS, label) ? LABELS[label] : UNKNOWN);

const WEB_HEALTHY_TOOLTIP = 'It answered on its local port. Any answer counts, even an error page, and the public address is not checked. The logs may show more.';

// The daemon's notes about a failed build. They can outlive a later successful
// build, so buildState decides what is said about it instead.
const BUILD_NOTES = ['build failed — old build untouched', 'stale (build failed) — serving previous build'];
const TERMINAL_HINT = / — (press r to retry|stop it, then restart)$/;

function labelOf({ state, pid, enabled }) {
  if (state === 'healthy' && !pid) return 'not running';
  if (state === 'backoff') return 'crashed, retrying';
  if (state === 'stopped' && !enabled) return 'disabled';
  return String(state);
}

function daemonNote({ state, note, port }) {
  if (state === 'external') return `Something else was using port ${port} when this last started`;
  // 'disabled' is already the label; on a healthy service any note is a leftover.
  if (state === 'healthy' || note === 'disabled' || BUILD_NOTES.includes(note)) return '';
  return note.replace(TERMINAL_HINT, '');
}

function notesOf(status, tone) {
  const { state, buildState, restarts } = status;
  const notes = [];
  const text = daemonNote(status);
  if (text) notes.push({ text, tone });
  if (buildState === 'building' && state !== 'building') {
    notes.push({ text: 'building a new version...', tone: 'warn' });
  }
  if (restarts > 0) {
    notes.push({ text: `restarted ${restarts} ${restarts === 1 ? 'time' : 'times'} since the daemon started`, tone: 'idle' });
  }
  if (buildState === 'build-failed') {
    notes.push({ text: 'Last build failed. Your latest code is not live', tone: 'warn', logs: true });
  }
  return notes;
}

function confirmText(action, { type, hasBuild, state }) {
  if (action === 'stop') {
    return type === 'tunnel'
      ? 'ALL public sites go offline until you start it again or this machine restarts.'
      : 'Stays stopped until you start it again or this machine restarts.';
  }
  if (action === 'restart') {
    if (type === 'tunnel') return 'All public sites go offline for a few seconds.';
    return hasBuild
      ? 'Offline while it restarts. If its code changed since the last build, it rebuilds first and stays offline until that finishes. If that build fails, it may stay offline.'
      : 'Offline for a few seconds.';
  }
  if (action === 'build' && state !== 'stopped') {
    return "Rebuilds, then restarts if the build works. A site may show errors while it builds. If the build fails, don't restart it until a build succeeds.";
  }
  return null;
}

export function viewOf(status, domain = null) {
  const { id, name, type, state, restarts, hasBuild, enabled } = status;
  const pid = status.pid ?? null; // a program that never launched has none
  const label = labelOf(status);
  const { tone, face, down = false, tooltip } = lookOf(label);
  const healthy = label === 'healthy';
  const offers = ACTIONS.filter(action => checkAction(status, action, false).ok);
  const confirm = {};
  for (const action of offers) {
    const text = confirmText(action, status);
    if (text) confirm[action] = text;
  }
  return {
    id,
    name,
    type,
    port: status.port,
    pid,
    restarts,
    lastExit: status.lastExit,
    hasBuild,
    enabled,
    title: type === 'tunnel' ? 'Tunnel' : domain || name,
    url: domain ? `https://${domain}` : null,
    label,
    tone,
    face: healthy && status.buildState === 'building' ? 'open' : face,
    healthy,
    down,
    // the daemon keeps startedAt after a service stops
    upSince: pid && ['starting', 'healthy', 'degraded'].includes(state) ? status.startedAt : null,
    notes: notesOf(status, tone),
    tooltip: healthy && type === 'web' ? WEB_HEALTHY_TOOLTIP : tooltip,
    offers,
    confirm,
  };
}

function troubleText({ title, label }) {
  if (label === 'failed') return `${title} failed`;
  if (label === 'crashed, retrying') return `${title} crashed and is retrying`;
  return `${title} is ${label}`;
}

// The public sites are reached through a tunnel. One that works is enough.
function sitesAreOffline(views) {
  const tunnels = views.filter(v => v.type === 'tunnel');
  return tunnels.length > 0 && tunnels.every(v => v.down) && views.some(v => v.type === 'web');
}

export function summarize(views) {
  const counted = views.filter(v => v.enabled);
  const trouble = counted.filter(v => !v.healthy);
  const offline = sitesAreOffline(views);
  // Then a disabled tunnel is named too, though it does not count.
  const causes = v => offline && v.type === 'tunnel';
  const named = views.filter(v => trouble.includes(v) || causes(v));
  let tone = 'ok';
  if (named.length) tone = trouble.some(v => v.label === 'failed') ? 'bad' : 'warn';
  return {
    healthy: counted.length - trouble.length,
    total: counted.length,
    tone,
    text: named.map(v => `${troubleText(v)}${causes(v) ? ', so all public sites are offline' : ''}.`).join(' ') || 'The daemon is online.',
  };
}

export function checkAction(status, action, pending) {
  const refuse = reason => ({ ok: false, reason });
  if (!ACTIONS.includes(action)) return refuse('Unknown action');
  if (pending) return refuse('Another action on it is still running');
  if (status.buildState === 'building') return refuse('A build is running for it');
  if (action === 'build' && !status.hasBuild) return refuse('It has no build step');
  const label = labelOf(status);
  if (!lookOf(label).allows.includes(action)) return refuse(`Not possible while its state is "${label}"`);
  // The daemon's own start does not reset its crash counter; restart does.
  return { ok: true, cmd: action === 'start' ? 'restart' : action };
}

// The daemon replies ok to some failures, so the content decides.
// 'watch' means the states that follow decide, see judgeState.
export function judgeReply(action, reply, wasRunning) {
  if (!reply.ok) {
    const lost = ['disconnected', 'request timed out', 'not connected'].includes(reply.error);
    return lost ? 'unknown' : { failed: reply.error };
  }
  if (action === 'stop') return 'done';
  if (action === 'build') {
    if (!reply.data.built) return { failed: 'The build failed' };
    return wasRunning ? 'watch' : 'done';
  }
  const { result } = reply.data;
  if (result === 'starting') return 'watch';
  if (result === 'build failed') return { failed: 'The build failed' };
  if (result === 'external') return { failed: 'Something else is using its port' };
  return { failed: result };
}

export function judgeState({ state, pid }) {
  if (state === 'healthy') return pid ? 'done' : 'failed';
  return ['backoff', 'failed', 'external', 'stopped'].includes(state) ? 'failed' : null;
}
