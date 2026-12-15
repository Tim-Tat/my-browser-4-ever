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

// Wie setup(), aber mit einem Tor-Programm auf der Platte und einem Tor, das Starts und Stopps zählt.
function setupWithTor() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aven-darkweb-'));
  const binary = path.join(dir, 'tor.exe');
  fs.writeFileSync(binary, 'kein echtes Tor');
  const configFile = path.join(dir, 'aven-darkweb-config.json');
  fs.writeFileSync(configFile, JSON.stringify({ acknowledged: true, torPath: binary }));
  const calls = { start: 0, stop: 0 };
  const tor = {
    on() {}, off() {},
    status: () => ({ state: 'stopped' }),
    start: async () => { calls.start += 1; },
    stop: async () => { calls.stop += 1; },
  };
  const windows = [];
  class RecordedWindow extends FakeWindow {
    constructor(...args) { super(...args); windows.push(this); }
  }
  const dw = createDarkweb({
    BrowserWindow: RecordedWindow, WebContentsView: class {},
    session: { fromPartition: (name) => fakeSession(name) },
    ipcMain: { handle() {} }, dialog: {}, userDataDir: dir, uiDir: dir, tor,
  });
  const config = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
  return { dw, calls, windows, config, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('Fenster zu, während das Tor-Programm noch gehasht wird: Tor startet danach nicht', async () => {
  const { dw, calls, config, cleanup } = setupWithTor();
  try {
    await dw.open();
    const connecting = dw.actions.connect(); // hasht das Programm
    await dw.endSession(); // Fenster zu oder Notfallaktion, bevor der Hash fertig ist

    assert.deepStrictEqual(await connecting, { __error: 'session_ended' });
    assert.strictEqual(calls.start, 0, 'kein Tor ohne Fenster');
    assert.strictEqual(config().torSha256, undefined, 'auch die Konfiguration bleibt unberührt');
  } finally {
    cleanup();
  }
});

test('Ohne Beenden startet Tor nach dem Hash wie bisher', async () => {
  const { dw, calls, config, cleanup } = setupWithTor();
  try {
    await dw.open();
    assert.deepStrictEqual(await dw.actions.connect(), { ok: true });
    assert.strictEqual(calls.start, 1);
    assert.match(config().torSha256, /^[0-9a-f]{64}$/, 'beim ersten Mal wird das Programm gemerkt');
  } finally {
    cleanup();
  }
});

test('Neu geöffnet, während die alte Vorbereitung noch hasht: nur die neue Sitzung startet Tor', async () => {
  const { dw, calls, cleanup } = setupWithTor();
  try {
    await dw.open();
    const alt = dw.actions.connect();
    await dw.endSession();
    await dw.open();
    const neu = dw.actions.connect();

    assert.deepStrictEqual(await alt, { __error: 'session_ended' });
    assert.deepStrictEqual(await neu, { ok: true });
    assert.strictEqual(calls.start, 1);
  } finally {
    cleanup();
  }
});

test('Nach dem Beenden nimmt endSession() wieder Aufträge an: eine spätere Notfallaktion stoppt Tor', async () => {
  const { dw, calls, cleanup } = setupWithTor();
  try {
    await dw.open();
    await dw.endSession();
    assert.strictEqual(calls.stop, 1);
    await dw.endSession(); // z. B. die Notfallaktion, nachdem das Fenster schon zu ist
    assert.strictEqual(calls.stop, 2, 'Tor wird erneut gestoppt, statt dass der Auftrag still verfällt');
  } finally {
    cleanup();
  }
});

test('Ein verspätetes „closed“ des alten Fensters beendet die neu geöffnete Sitzung nicht', async () => {
  const { dw, calls, windows, cleanup } = setupWithTor();
  try {
    await dw.open();
    await dw.endSession();
    await dw.open();
    windows[0].handlers.closed(); // das alte Fenster meldet sich erst jetzt als geschlossen

    assert.strictEqual(dw.isOpen(), true, 'das neue Fenster bleibt offen');
    assert.notStrictEqual(dw.getSession(), null);
    assert.strictEqual(calls.stop, 1, 'Tor der neuen Sitzung läuft weiter');
  } finally {
    cleanup();
  }
});

// Wie setup(), aber open() lässt sich an einem seiner awaits anhalten: am Hinweisdialog, an setProxy()
// oder an closeAllConnections(). Tor merkt sich seine Zuhörer, damit Reste einer Sitzung sichtbar werden.
function setupInterruptibleOpen({ acknowledged = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aven-darkweb-'));
  fs.writeFileSync(path.join(dir, 'aven-darkweb-config.json'), JSON.stringify({ acknowledged }));
  const pauses = {};
  const pauseAt = (step) => {
    const pause = {};
    pause.arrived = new Promise((resolve) => { pause.arrive = resolve; });
    pause.gate = new Promise((resolve) => { pause.release = resolve; });
    pauses[step] = pause;
    return pause;
  };
  const checkpoint = async (step) => {
    const pause = pauses[step];
    if (!pause) return;
    delete pauses[step];
    pause.arrive();
    await pause.gate;
  };
  const sessions = [];
  const listeners = new Set();
  const tor = {
    on(_evt, fn) { listeners.add(fn); }, off(_evt, fn) { listeners.delete(fn); },
    status: () => ({ state: 'stopped' }),
    stop: async () => {},
  };
  const windows = [];
  class RecordedWindow extends FakeWindow {
    constructor(...args) { super(...args); windows.push(this); }
  }
  const dw = createDarkweb({
    BrowserWindow: RecordedWindow, WebContentsView: class {},
    session: {
      fromPartition: (name) => {
        const s = fakeSession(name);
        s.setProxy = () => checkpoint('setProxy');
        s.closeAllConnections = () => checkpoint('closeAllConnections');
        sessions.push(s);
        return s;
      },
    },
    ipcMain: { handle() {} },
    dialog: { showMessageBox: async () => { await checkpoint('dialog'); return { response: 0, checkboxChecked: false }; } },
    userDataDir: dir, uiDir: dir, tor,
  });
  return { dw, sessions, windows, listeners, pauseAt, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const outcome = (p) => p.then(() => 'ok', (err) => `fehler:${err.message}`);

for (const step of ['setProxy', 'closeAllConnections']) {
  test(`Notfallaktion, während open() auf ${step}() wartet: kein Fenster, keine Reste, danach geht es normal weiter`, async () => {
    const { dw, sessions, windows, listeners, pauseAt, cleanup } = setupInterruptibleOpen();
    try {
      const pause = pauseAt(step);
      const opening = outcome(dw.open());
      await pause.arrived;
      const ending = dw.endSession(); // Notfallaktion, während open() den Proxy der neuen Sitzung setzt
      pause.release();

      assert.strictEqual(await opening, 'ok', 'open() bricht ohne Fehler ab');
      await ending;
      assert.strictEqual(windows.length, 0, 'kein Fenster ohne Sitzung');
      assert.strictEqual(dw.isOpen(), false);
      assert.strictEqual(dw.getSession(), null);
      assert.ok(sessions[0].cleared, 'die angefangene Sitzung ist geleert');
      assert.strictEqual(listeners.size, 0, 'kein Tor-Zuhörer bleibt zurück');

      await dw.open(); // ein späteres Öffnen baut wieder eine vollständige Sitzung
      assert.strictEqual(dw.isOpen(), true);
      assert.strictEqual(windows.length, 1);
      assert.strictEqual(dw.getSession(), sessions[1]);
      assert.strictEqual(sessions[1].cleared, false);
      assert.strictEqual(listeners.size, 1);
    } finally {
      cleanup();
    }
  });
}

test('Notfallaktion, während der Hinweis vor dem Onion-Modus offen ist: open() legt danach nichts mehr an', async () => {
  const { dw, sessions, windows, listeners, pauseAt, cleanup } = setupInterruptibleOpen({ acknowledged: false });
  try {
    const pause = pauseAt('dialog');
    const opening = outcome(dw.open());
    await pause.arrived;
    await dw.endSession();
    pause.release(); // Nutzer klickt danach noch „Verstanden, fortfahren“

    assert.strictEqual(await opening, 'ok');
    assert.strictEqual(sessions.length, 0, 'keine Sitzung angelegt');
    assert.strictEqual(windows.length, 0, 'kein Fenster');
    assert.strictEqual(listeners.size, 0, 'kein Tor-Zuhörer');
  } finally {
    cleanup();
  }
});
