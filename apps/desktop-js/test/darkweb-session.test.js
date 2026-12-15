const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDarkweb } = require('../src/main/darkweb/darkweb');

// Electron-Attrappen: nur was open() und endSession() brauchen.
function fakeSession(name) {
  return {
    name, cleared: false,
    setSpellCheckerEnabled() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    webRequest: { onBeforeRequest() {} }, on() {},
    async setProxy() {}, async closeAllConnections() {},
    async clearStorageData() { this.cleared = true; }, async clearCache() {},
  };
}

class FakeWindow {
  constructor() {
    this.destroyed = false;
    this.handlers = {};
    this.webContents = { setWindowOpenHandler() {}, on() {}, once() {}, send() {} };
  }
  setMenuBarVisibility() {}
  loadFile() {}
  on(evt, fn) { this.handlers[evt] = fn; }
  focus() {}
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aven-darkweb-'));
  fs.writeFileSync(path.join(dir, 'aven-darkweb-config.json'), JSON.stringify({ acknowledged: true }));
  const sessions = [];
  let releaseStop = null;
  const tor = {
    on() {}, off() {},
    status: () => ({ state: 'stopped' }),
    stop: () => new Promise((resolve) => { releaseStop = resolve; }), // Tor braucht zum Beenden einen Moment
  };
  const dw = createDarkweb({
    BrowserWindow: FakeWindow, WebContentsView: class {},
    session: { fromPartition: (name) => { const s = fakeSession(name); sessions.push(s); return s; } },
    ipcMain: { handle() {} }, dialog: {}, userDataDir: dir, uiDir: dir, tor,
  });
  return { dw, sessions, releaseStop: () => releaseStop && releaseStop(), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('Fenster während des Beendens neu geöffnet: das Aufräumen trifft nur die alte Sitzung', async () => {
  const { dw, sessions, releaseStop, cleanup } = setup();
  try {
    await dw.open();
    const ending = dw.endSession(); // wartet auf tor.stop()
    const reopening = dw.open(); // Nutzer öffnet das Fenster sofort wieder
    await new Promise((r) => setImmediate(r));
    releaseStop();
    await ending;
    await reopening;

    const [alt, neu] = sessions;
    assert.ok(alt.cleared, 'die beendete Sitzung ist geleert');
    assert.ok(neu, 'das neue Fenster hat eine eigene Sitzung');
    assert.strictEqual(neu.cleared, false, 'die neue Sitzung bleibt unberührt');
    assert.strictEqual(dw.getSession(), neu, 'das neue Fenster behält seine Sitzung');
    assert.strictEqual(dw.isOpen(), true);
  } finally {
    cleanup();
  }
});

test('Beenden ohne Neuöffnen: Sitzung geleert und verworfen', async () => {
  const { dw, sessions, releaseStop, cleanup } = setup();
  try {
    await dw.open();
    const ending = dw.endSession();
    await new Promise((r) => setImmediate(r));
    releaseStop();
    await ending;
    assert.ok(sessions[0].cleared);
    assert.strictEqual(dw.getSession(), null);
    assert.strictEqual(dw.isOpen(), false);
  } finally {
    cleanup();
  }
});
