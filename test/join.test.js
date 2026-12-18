// Welcome-screen and join-link tests.
//
// How a player gets into a room: the room-code box, the invite link
// (?room=K7PQ), the "Back to room" offer for a room this browser was last in,
// and the lobby keeping each player's seat number right. Like client.test.js
// this loads the REAL client/src/main.js under jsdom with a stubbed
// socket.io-client — but a fresh copy per scenario, because what the welcome
// screen shows depends on the address and localStorage the page loads with.
//
// Run with: node test/join.test.js

import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert';
import { fileURLToPath, pathToFileURL } from 'url';

let JSDOM;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  console.log('join.test.js: jsdom is not installed — skipping (npm install)');
  process.exit(0);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const db = JSON.parse(fs.readFileSync(path.join(root, 'assets', 'card_database.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stub answers every emit through globalThis.__ack(event, payload), so
// each scenario decides what the server says. It lives in the system temp
// dir, not the repo, so the test leaves nothing behind in the project.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-join-test-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
fs.mkdirSync(path.join(tmp, 'node_modules', 'socket.io-client'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'node_modules', 'socket.io-client', 'package.json'),
  JSON.stringify({ name: 'socket.io-client', version: '0.0.0', type: 'module', main: 'index.js' }));
fs.writeFileSync(path.join(tmp, 'node_modules', 'socket.io-client', 'index.js'), `
export function io() {
  const handlers = new Map();
  const s = {
    sent: [],
    on(ev, fn) { handlers.set(ev, fn); },
    emit(ev, payload, cb) {
      s.sent.push([ev, payload]);
      const res = globalThis.__ack ? globalThis.__ack(ev, payload) : {};
      if (typeof cb === 'function') cb(res || {});
    },
    __fire(ev, payload) { const h = handlers.get(ev); if (h) h(payload); },
  };
  globalThis.__socket = s;
  return s;
}
`);
fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'join-test', type: 'module' }));

let loads = 0;
async function loadPage(url, { remembered = null, ack = () => ({}) } = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="app"></div><div id="toast"></div></body></html>',
    { url, pretendToBeVisual: true }
  );
  const w = dom.window;
  if (remembered) w.localStorage.setItem('midnight-theatre:last', JSON.stringify(remembered));
  Object.assign(globalThis, {
    window: w,
    document: w.document,
    localStorage: w.localStorage,
    location: w.location,
    history: w.history,
    fetch: async () => ({ json: async () => ({ ...db, assetVersion: 'test' }) }),
    __ack: ack,
  });
  const copy = path.join(tmp, `main-${++loads}.js`);
  fs.copyFileSync(path.join(root, 'client', 'src', 'main.js'), copy);
  await import(pathToFileURL(copy).href);
  await sleep(30);
  const app = w.document.getElementById('app');
  return {
    w,
    app,
    socket: globalThis.__socket,
    $: (sel) => app.querySelector(sel),
    // What a keystroke or a paste does to an <input>: the browser changes the
    // value first, then fires 'input' describing what was inserted.
    type(sel, value, inputType = 'insertText', data = null) {
      const el = app.querySelector(sel);
      assert.ok(el, `no element matching ${sel}`);
      el.value = value;
      el.dispatchEvent(new w.InputEvent('input', { bubbles: true, inputType, data }));
      return el.value;
    },
    click(sel) {
      const el = app.querySelector(sel);
      assert.ok(el, `no element matching ${sel}`);
      el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    },
    sent: (ev) => globalThis.__socket.sent.filter(([e]) => e === ev).map(([, p]) => p),
  };
}

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log('  ok  ' + name); }
  catch (e) { failures++; console.log('  FAIL ' + name + '\n        ' + e.message); }
}

// ---------------------------------------------------------------------------

await test('a returning player gets an empty code box, not the last code they used', async () => {
  const p = await loadPage('http://localhost/', {
    remembered: { name: 'Holly', code: 'OLD1' },
    ack: (ev) => (ev === 'roomInfo' ? { error: 'No room with that code.' } : {}),
  });
  assert.equal(p.$('#nameInput').value, 'Holly', 'the name is still remembered');
  assert.equal(p.$('#codeInput').value, '', 'the box opened holding an old code it would not let you type over');
  assert.ok(!p.$('#resumeBtn'), 'a room the server says is gone is not offered');
});

// The reported bug. The Enter-to-join handler was an on-property returning
// `e.key === 'Enter' && doJoin()`, i.e. false for every other key — and an
// on-handler returning false cancels the keystroke. Pasting still worked;
// typing a single letter did not.
await test('a keystroke in the code box is not cancelled, and Enter joins', async () => {
  const p = await loadPage('http://localhost/');
  const box = p.$('#codeInput');
  for (const key of ['k', '7', 'Backspace']) {
    const ev = new p.w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    box.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, false, `pressing ${key} in the code box was cancelled — nothing can be typed`);
  }
  p.type('#codeInput', 'K7PQ', 'insertFromPaste');
  box.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.equal(p.sent('joinRoom').at(-1)?.code, 'K7PQ', 'Enter did not join');
});

await test('the code box takes typing, pastes and type-over without refusing anything', async () => {
  const p = await loadPage('http://localhost/');
  assert.ok(!p.$('#codeInput').hasAttribute('maxlength'), 'a maxlength silently swallows keystrokes');
  assert.equal(p.type('#codeInput', 'k7', 'insertText', '7'), 'K7', 'lower case is upper-cased');
  assert.equal(p.type('#codeInput', ' k7 pq\n', 'insertFromPaste'), 'K7PQ', 'a messy paste is cleaned up');
  assert.equal(p.type('#codeInput', 'K7PQA', 'insertText', 'A'), 'A', 'typing into a full box starts a new code');
  p.type('#codeInput', 'AB2C', 'insertFromPaste');
  p.$('#nameInput').value = 'Holly';
  p.click('#joinBtn');
  const [join] = p.sent('joinRoom');
  assert.ok(join, 'Join sent nothing');
  assert.equal(join.code, 'AB2C');
  assert.equal(join.name, 'Holly');
});

await test('a room this browser was last in is offered back, once the server says it still exists', async () => {
  const p = await loadPage('http://localhost/', {
    remembered: { name: 'Travis', code: 'LIVE' },
    ack: (ev, payload) => (ev === 'roomInfo' && payload.code === 'LIVE'
      ? { ok: true, code: 'LIVE', started: true, seats: [{ seat: 0, name: 'Travis', playedByAi: true }] }
      : {}),
  });
  assert.equal(p.$('#codeInput').value, '', 'the box itself still starts empty');
  assert.ok(p.$('#resumeBtn'), 'no "Back to room" button for a room that is still running');
  assert.match(p.$('#resumeBtn').textContent, /LIVE/);
  p.click('#resumeBtn');
  assert.equal(p.sent('joinRoom').at(-1)?.code, 'LIVE');
});

await test('an invite link opens with the room code filled in and Join as the main button', async () => {
  const p = await loadPage('http://localhost/?room=k7pq', { remembered: { name: 'Ann', code: 'OLD1' } });
  assert.equal(p.$('#codeInput').value, 'K7PQ', 'the code from the link is not in the box');
  assert.match(p.app.querySelector('.tag').innerHTML, /invited to room/);
  assert.ok(p.$('#joinBtn').classList.contains('primary'), 'Join should be the obvious button');
  assert.ok(!p.$('#createBtn').classList.contains('primary'), 'and Create a room should not compete with it');
  assert.equal(p.sent('roomInfo').length, 0, 'no "Back to room" offer competes with the invitation');
});

await test('once in a room, the address bar is the invite link and the lobby shows it', async () => {
  const p = await loadPage('http://localhost/', {
    ack: (ev) => (ev === 'joinRoom' ? { ok: true, code: 'K7PQ', seat: 1 } : {}),
  });
  p.type('#codeInput', 'K7PQ', 'insertFromPaste');
  p.$('#nameInput').value = 'Holly';
  p.click('#joinBtn');
  assert.equal(p.w.location.search, '?room=K7PQ', 'the page address does not carry the room');

  p.socket.__fire('room', {
    lobby: { code: 'K7PQ', started: false, seats: [
      { seat: 0, name: 'Travis', humanName: 'Travis', isHost: true, connected: true },
      { seat: 1, name: 'Holly', humanName: 'Holly', isHost: false, connected: true },
    ] },
    state: null,
    you: 1,
  });
  assert.equal(p.$('#inviteLink')?.value, 'http://localhost/?room=K7PQ', 'the lobby does not show the link');
  assert.ok(p.$('#shareInvite'), 'no button to copy or share it');
  assert.ok(!p.$('#startBtn'), 'a non-host was given the start button');
});

await test("the lobby follows the seat the server says is yours, not the one you joined with", async () => {
  const p = await loadPage('http://localhost/', {
    ack: (ev) => (ev === 'joinRoom' ? { ok: true, code: 'K7PQ', seat: 1 } : {}),
  });
  p.type('#codeInput', 'K7PQ', 'insertFromPaste');
  p.$('#nameInput').value = 'Holly';
  p.click('#joinBtn');
  // Travis left and the host role passed to Holly, who is now seat 0.
  p.socket.__fire('room', {
    lobby: { code: 'K7PQ', started: false, seats: [
      { seat: 0, name: 'Holly', humanName: 'Holly', isHost: true, connected: true },
      { seat: 1, name: 'Zoltar (AI)', humanName: null, isBot: true, connected: true },
    ] },
    state: null,
    you: 0,
  });
  assert.ok(p.$('#startBtn'), 'still acting as seat 1 — the new host has no start button');
});

await test('a code that matches no room leaves you on the welcome screen with it still in the box', async () => {
  const p = await loadPage('http://localhost/?room=GONE', {
    ack: (ev) => (ev === 'joinRoom' ? { error: 'No room with that code.' } : {}),
  });
  p.$('#nameInput').value = 'Ann';
  p.click('#joinBtn');
  assert.ok(p.$('#codeInput'), 'not back on the welcome screen');
  assert.equal(p.$('#codeInput').value, 'GONE', 'the code to fix was thrown away');
  assert.equal(p.w.location.search, '', 'the dead link was left in the address bar');
});

console.log(failures ? `\njoin.test.js: ${failures} FAILED` : '\nALL JOIN TESTS PASSED');
process.exit(failures ? 1 : 0);
