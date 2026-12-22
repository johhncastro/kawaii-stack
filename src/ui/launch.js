// `stack ui`: finds the UI server or starts it in the background, gets a
// sign-in ticket over its pipe and opens the window. Also makes the Start menu
// shortcut for it. Only runUi() knows the real port and pipe.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { writeMsg, makeLineParser } from '../protocol.js';
import { HOSTNAME, PORT, UI_PIPE } from './server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOG_FILE = path.join(ROOT, 'logs', 'ui.log');
// With only a name, Windows would first look in the current folder.
const SYSTEM32 = path.join(process.env.SystemRoot, 'System32');
const POWERSHELL = path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const ASK_EVERY_MS = 100;
const ANSWER_MS = 5000;
const STOP_MS = 5000;
const LOST_RACE_MS = 1000;
const LOG_MAX = 1024 * 1024;
const LOG_LINES_SHOWN = 20;
const POWERSHELL_MS = 30000;

const USAGE = `usage:
  stack ui                  open the web UI in its own window
  stack ui stop             stop the web UI's server (never affects services)
  stack ui --install        add a shortcut for it to the Start menu`;

// The server's reply, or null when there is no server. The log file is only for
// the error message.
export function askUi(pipe, cmd, logFile) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(pipe);
    const timer = setTimeout(() => {
      reject(Object.assign(new Error(`The UI server is running but does not answer. Its log is ${logFile}`), { code: 'NO_ANSWER' }));
      sock.destroy();
    }, ANSWER_MS);
    sock.setEncoding('utf8');
    sock.on('connect', () => writeMsg(sock, { cmd }));
    sock.on('data', makeLineParser(reply => {
      resolve(reply);
      sock.destroy();
    }));
    sock.on('error', e => {
      if (e.code === 'EPERM' || e.code === 'EACCES') {
        reject(new Error('The UI server was started from an admin terminal. Run "stack ui stop" there, then try again.'));
      }
    });
    sock.on('close', () => {
      clearTimeout(timer);
      resolve(null); // no effect if it was settled above
    });
  });
}

export async function openUi({ pipe, port, serverArgs, logFile, openWindow, timeoutMs = 8000 }) {
  const reply = await askUi(pipe, 'ticket', logFile) ?? await startServer({ pipe, serverArgs, logFile, timeoutMs });
  // It becomes part of a command line.
  if (!/^[0-9a-f]{64}$/.test(reply.ticket)) throw new Error('The UI server gave an invalid ticket.');
  await openWindow(`http://${HOSTNAME}:${port}/open?ticket=${reply.ticket}`);
}

// Starts a server that outlives this process. Gives the first ticket reply.
async function startServer({ pipe, serverArgs, logFile, timeoutMs }) {
  const logDir = path.dirname(logFile);
  fs.mkdirSync(logDir, { recursive: true });
  let logStart = fs.statSync(logFile, { throwIfNoEntry: false })?.size ?? 0;
  if (logStart > LOG_MAX) {
    fs.truncateSync(logFile);
    logStart = 0;
  }

  let giveUpAt = Date.now() + timeoutMs;
  let child;
  const log = fs.openSync(logFile, 'a');
  try {
    child = spawn(process.execPath, serverArgs, {
      cwd: logDir, // Windows would lock the folder this command was run in
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log, log],
    });
    child.unref();
    // Another launch may have won the port, and its server is about to answer.
    child.once('exit', () => { giveUpAt = Math.min(giveUpAt, Date.now() + LOST_RACE_MS); });
    await once(child, 'spawn');
  } finally {
    fs.closeSync(log);
  }

  // It is never ended from here: it can get ready at the last moment, and
  // another launch may be using it by then.
  const isRunning = () => child.exitCode === null && child.signalCode === null;
  while (Date.now() < giveUpAt) {
    await sleep(ASK_EVERY_MS);
    const reply = await askUi(pipe, 'ticket', logFile).catch(e => {
      if (e.code === 'NO_ANSWER' && isRunning()) e.message += `\nThis command started process ${child.pid}, which is still running.`;
      throw e;
    });
    if (reply) return reply;
  }
  const what = isRunning()
    ? `The UI server did not start in time. It is still running, as process ${child.pid}. Try again in a moment, or end that process.`
    : 'The UI server did not start.';
  const lines = fs.readFileSync(logFile).subarray(logStart).toString().trimEnd().split(/\r?\n/);
  throw new Error(`${what} The end of its log, ${logFile}:\n${lines.slice(-LOG_LINES_SHOWN).join('\n')}`);
}

// Edge and Chrome can show a page as an app: no tabs and no address bar.
export function browserCommand(url, exists = fs.existsSync) {
  const folders = ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].map(name => process.env[name]).filter(Boolean);
  const file = ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe']
    .flatMap(program => folders.map(folder => path.join(folder, program)))
    .find(candidate => exists(candidate));
  if (file) return { file, args: [`--app=${url}`] };
  return { file: path.join(SYSTEM32, 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', url] };
}

async function openWindow(url) {
  const { file, args } = browserCommand(url);
  const child = spawn(file, args, { detached: true, stdio: 'ignore' });
  child.unref();
  await once(child, 'spawn');
}

// Gives what the script prints. It gets its values as environment variables, so
// that no path can turn into code.
function runPowerShell(script, values = {}) {
  const command = `
    try {
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      ${script}
    } catch {
      [Console]::Error.Write($_.Exception.GetBaseException().Message)
      exit 1
    }`;
  // The module path of a newer PowerShell would break this one.
  const env = { ...process.env, PSModulePath: undefined, ...values };
  return new Promise((resolve, reject) => {
    execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', command],
      { env, windowsHide: true, timeout: POWERSHELL_MS }, (e, stdout, stderr) => {
        if (!e) {
          resolve(stdout.trim());
          return;
        }
        const reason = stderr.trim() || (e.killed ? 'PowerShell took too long.' : `PowerShell did not run (${e.code}).`);
        reject(new Error(`The shortcut could not be made. ${reason}`));
      });
  });
}

// The user's part of the Start menu.
export const programsFolder = () => runPowerShell(`
      $folder = [Environment]::GetFolderPath('Programs')
      if (-not $folder) { throw 'Windows does not say where the Start menu is.' }
      [Console]::Write($folder)`);

// Makes the shortcut, or replaces it, and gives its path.
export async function installShortcut({ folder } = {}) {
  const programs = folder ?? await programsFolder();
  const file = path.join(programs, 'kawaii-stack.lnk');
  // It is made under another name first. So an old one stays if that fails, and
  // none of its other settings stay if it works.
  await runPowerShell(`
      [IO.File]::Delete($env:LINK_NEW)
      $link = (New-Object -ComObject WScript.Shell).CreateShortcut($env:LINK_NEW)
      $link.TargetPath = $env:LINK_TARGET
      $link.Arguments = $env:LINK_ARGUMENTS
      $link.WorkingDirectory = $env:LINK_FOLDER
      $link.IconLocation = $env:LINK_ICON
      $link.Description = 'See and control what this machine hosts'
      $link.Save()
      try {
        if ([IO.File]::Exists($env:LINK_FILE)) {
          [IO.File]::Replace($env:LINK_NEW, $env:LINK_FILE, [NullString]::Value)
        } else {
          [IO.File]::Move($env:LINK_NEW, $env:LINK_FILE)
        }
      } finally {
        [IO.File]::Delete($env:LINK_NEW)
      }`, {
    LINK_FILE: file,
    LINK_NEW: path.join(programs, 'kawaii-stack (new).lnk'),
    LINK_TARGET: process.execPath,
    LINK_ARGUMENTS: `"${path.join(ROOT, 'src', 'cli.js')}" ui --from-shortcut`,
    LINK_FOLDER: ROOT,
    LINK_ICON: `${path.join(ROOT, 'src', 'ui', 'kawaii-stack.ico')},0`,
  });
  return file;
}

async function stopUi(ask) {
  if (!await ask(UI_PIPE, 'stop', LOG_FILE)) {
    console.log('The UI server is not running.');
    return;
  }
  const giveUpAt = Date.now() + STOP_MS;
  while (await ask(UI_PIPE, 'stop', LOG_FILE)) {
    if (Date.now() > giveUpAt) throw new Error('The UI server did not stop.');
    await sleep(ASK_EVERY_MS);
  }
  console.log('The UI server has stopped.');
}

async function waitForKey() {
  const { stdin } = process;
  console.error('\nPress any key to close this window.');
  if (stdin.isTTY) stdin.setRawMode(true); // or it would wait for Enter
  stdin.resume();
  await Promise.race([once(stdin, 'data'), once(stdin, 'end')]);
  stdin.pause();
}

// Gives the exit code. Tests replace what would touch the real server.
export async function runUi(args, deps = {}) {
  const use = { askUi, openUi, installShortcut, ...deps };
  const command = args.join(' ');
  try {
    if (command === 'stop') {
      await stopUi(use.askUi);
    } else if (command === '--install') {
      console.log(`Made the shortcut ${await use.installShortcut()}`);
      console.log(`It opens kawaii-stack from ${ROOT}`);
    } else if (!args.length || command === '--from-shortcut') {
      await use.openUi({
        pipe: UI_PIPE,
        port: PORT,
        serverArgs: [path.join(ROOT, 'src', 'ui', 'main.js')],
        logFile: LOG_FILE,
        openWindow,
      });
    } else {
      console.error(USAGE);
      return 1;
    }
    return 0;
  } catch (e) {
    console.error(e.message);
    if (command === '--from-shortcut') await waitForKey();
    return 1;
  }
}
