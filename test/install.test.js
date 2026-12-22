import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { installShortcut, programsFolder, runUi } from '../src/ui/launch.js';
import { test } from './helpers.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI = path.join(ROOT, 'src', 'cli.js');
const ICON = path.join(ROOT, 'src', 'ui', 'kawaii-stack.ico');

// ---- helpers ----------------------------------------------------------

// A name that would break, or run, if it became part of a script or command.
function tempFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kawaii-stack-test-it's $(1+1) & `co` "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

// Every shortcut is made here, so none can get into the real Start menu, which
// is what installShortcut() would use without a folder.
function install(folder) {
  assert.ok(folder.startsWith(os.tmpdir() + path.sep), 'not a temporary folder');
  return installShortcut({ folder });
}

// The same for the command. It gives the exit code and what was printed.
async function runInstall(t, installShortcut) {
  assert.equal(typeof installShortcut, 'function');
  const lines = [];
  for (const name of ['log', 'error']) t.mock.method(console, name, text => { lines.push(text); });
  const never = async () => assert.fail('should not be called');
  const code = await runUi(['--install'], { installShortcut, openUi: never, askUi: never });
  return { code, lines };
}

// Reads a shortcut without opening it. Windows gives only properties here.
async function readShortcut(file) {
  const script = `
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_LINK)
    $link | Select-Object TargetPath, Arguments, WorkingDirectory, IconLocation, Description, Hotkey, WindowStyle | ConvertTo-Json`;
  const env = { ...process.env, TEST_LINK: file, PSModulePath: undefined };
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env, windowsHide: true });
  return JSON.parse(stdout);
}

// What is in the real Start menu under the shortcut's name. Only looks.
const REAL = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'kawaii-stack.lnk');
const realShortcut = () => {
  const stat = fs.statSync(REAL, { throwIfNoEntry: false, bigint: true });
  return stat && [stat.ino, stat.size, stat.mtimeNs];
};
const realBefore = realShortcut();

// ---- tests ------------------------------------------------------------

test('install makes a shortcut that runs `stack ui --from-shortcut` from this checkout', async t => {
  const folder = tempFolder(t);
  const file = await install(folder);
  assert.equal(file, path.join(folder, 'kawaii-stack.lnk'));
  assert.deepEqual(fs.readdirSync(folder), ['kawaii-stack.lnk']);
  assert.deepEqual(await readShortcut(file), {
    TargetPath: process.execPath,
    Arguments: `"${CLI}" ui --from-shortcut`,
    WorkingDirectory: ROOT,
    IconLocation: `${ICON},0`,
    Description: 'See and control what this machine hosts',
    Hotkey: '',
    WindowStyle: 1, // a normal window, so that the reason of a failure can be read
  });
  for (const used of [CLI, ICON]) assert.ok(fs.existsSync(used), used);
});

test('an existing shortcut is replaced, with nothing left of it', async t => {
  const folder = tempFolder(t);
  const file = await install(folder);
  const fresh = await readShortcut(file);
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_LINK)
    $link.TargetPath = 'C:\\Windows\\notepad.exe'; $link.Hotkey = 'Ctrl+Alt+K'; $link.WindowStyle = 7; $link.Save()`],
  { env: { ...process.env, TEST_LINK: file, PSModulePath: undefined }, windowsHide: true });
  assert.equal((await readShortcut(file)).WindowStyle, 7);
  assert.equal(await install(folder), file);
  assert.deepEqual(await readShortcut(file), fresh);
});

test('a shortcut that cannot be made gives the reason in one plain line', async t => {
  const missing = path.join(tempFolder(t), 'nope');
  await assert.rejects(install(missing), e => {
    assert.ok(e.message.startsWith('The shortcut could not be made. '), e.message);
    assert.ok(e.message.includes(missing), e.message);
    assert.doesNotMatch(e.message, /\n|CategoryInfo|At line|Exception|powershell/i);
    return true;
  });
  assert.equal(fs.existsSync(missing), false);
});

test('the default folder is the Programs folder of the Start menu', async () => {
  assert.equal((await programsFolder()).toLowerCase(), path.dirname(REAL).toLowerCase());
});

test('--install prints the shortcut and what it opens, and returns 0', async t => {
  const calls = [];
  const { code, lines } = await runInstall(t, async (...args) => {
    calls.push(args);
    return 'C:\\somewhere\\kawaii-stack.lnk';
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [[]]); // so it uses the default folder
  assert.deepEqual(lines, ['Made the shortcut C:\\somewhere\\kawaii-stack.lnk', `It opens kawaii-stack from ${ROOT}`]);
});

test('--install prints only the reason when it fails, and returns 1', async t => {
  const { code, lines } = await runInstall(t, async () => { throw new Error('the reason'); });
  assert.equal(code, 1);
  assert.deepEqual(lines, ['the reason']);
});

test('the icon has real art at 16, 32, 48 and 256 px', () => {
  const ico = fs.readFileSync(ICON);
  assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2)], [0, 1]);
  const sizes = [];
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i;
    const png = ico.subarray(ico.readUInt32LE(entry + 12)).subarray(0, ico.readUInt32LE(entry + 8));
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
    assert.deepEqual([ico[entry] || 256, ico[entry + 1] || 256], [width, height]);
    assert.equal(png[25], 6); // colour with transparency
    sizes.push(width);
  }
  assert.deepEqual(sizes, [16, 32, 48, 256]);
});

test('the real Start menu is as it was', () => {
  assert.deepEqual(realShortcut(), realBefore);
});
