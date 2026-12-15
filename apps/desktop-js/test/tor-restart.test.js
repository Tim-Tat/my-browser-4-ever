const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { TorManager } = require('../src/main/darkweb/tor');

const FAKE_TOR = path.join(__dirname, 'fixtures', 'fake-tor.js'); // meldet sofort "Bootstrapped 100%"
const SILENT_TOR = path.join(__dirname, 'fixtures', 'silent-tor.js'); // meldet nie etwas
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Ergebnis sofort abholen (wie die Aufrufer in darkweb.js), später nur nachsehen, ob es schon da ist.
const settledResult = (p) => p.then((s) => `ok:${s.state}`, (e) => `fehler:${e.message}`);
const soonOrOpen = (result) => Promise.race([result, sleep(150).then(() => 'offen')]);

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('Zeitüberschreitung im Test');
    await sleep(10);
  }
}

test('Stopp während des Starts: der alte Zeitablauf beendet die neue Verbindung nicht', async () => {
  const tor = new TorManager({ command: process.execPath, prefixArgs: [SILENT_TOR], startupTimeoutMs: 400 });
  try {
    const first = settledResult(tor.start('x'));
    await waitFor(() => tor.proc);
    await tor.stop(); // Nutzer schließt das Fenster, bevor Tor verbunden ist
    assert.match(await soonOrOpen(first), /^fehler:.*abgebrochen/, 'der abgebrochene Start ist erledigt, nicht offen');

    tor.prefixArgs = [FAKE_TOR];
    const status = await tor.start('x');
    assert.strictEqual(status.state, 'ready');
    const { dataDir, proc } = tor;

    await sleep(600); // länger als das Zeitlimit des ersten Starts
    assert.strictEqual(tor.status().state, 'ready', 'Verbindung steht noch');
    assert.strictEqual(tor.proc, proc, 'der neue Prozess läuft noch');
    assert.ok(fs.existsSync(dataDir), 'sein Datenordner ist noch da');
  } finally {
    await tor.stop();
  }
});

test('Spätes Ende eines schon ersetzten Prozesses räumt den neuen nicht ab', async () => {
  const tor = new TorManager({ command: process.execPath, prefixArgs: [FAKE_TOR] });
  try {
    await tor.start('x');
    const old = tor.proc;
    await tor.stop();
    await tor.start('x');
    const { dataDir, proc } = tor;

    old.emit('exit', 1); // wie ein alter Prozess, der länger als die Wartezeit von stop() brauchte
    assert.strictEqual(tor.status().state, 'ready');
    assert.strictEqual(tor.proc, proc);
    assert.ok(fs.existsSync(dataDir));
  } finally {
    await tor.stop();
  }
});

test('Stopp, bevor der Prozess überhaupt gestartet ist: es wird keiner mehr gestartet', async () => {
  const tor = new TorManager({ command: process.execPath, prefixArgs: [FAKE_TOR] });
  try {
    const starting = tor.start('x'); // wartet noch auf einen freien Port
    await tor.stop();
    await assert.rejects(starting, /abgebrochen/);
    assert.strictEqual(tor.proc, null);
    assert.strictEqual(tor.status().state, 'stopped');
  } finally {
    await tor.stop();
  }
});

test('Zeitablauf ohne Stopp: Start scheitert wie bisher und räumt seinen Ordner auf', async () => {
  const tor = new TorManager({ command: process.execPath, prefixArgs: [SILENT_TOR], startupTimeoutMs: 300 });
  const starting = tor.start('x');
  await waitFor(() => tor.proc);
  const { dataDir } = tor;
  await assert.rejects(starting, /nicht rechtzeitig/);
  assert.strictEqual(tor.status().state, 'failed');
  assert.ok(!fs.existsSync(dataDir));
  await tor.stop();
});
