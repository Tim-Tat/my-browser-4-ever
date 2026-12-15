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

// Merkt sich jeden Prozess, den der Manager startet, auch einen, den er gleich wieder aus den Augen verliert.
function recordProcesses(tor) {
  const spawned = [];
  let current = tor.proc;
  Object.defineProperty(tor, 'proc', {
    configurable: true,
    get: () => current,
    set: (proc) => { if (proc && !spawned.includes(proc)) spawned.push(proc); current = proc; },
  });
  // Räumt auch einen verwaisten Prozess ab, damit ein fehlschlagender Test nichts weiterlaufen lässt.
  const killAll = () => { for (const proc of spawned) { try { proc.kill(); } catch { /* schon beendet */ } } };
  return { spawned, killAll };
}

test('Zwei Verbindungsversuche kurz nacheinander: nur ein Tor-Prozess, beide bekommen denselben Start', async () => {
  // Kurzes Zeitlimit nur, damit ein hängender Start den Testlauf nicht zwei Minuten aufhält.
  const tor = new TorManager({ command: process.execPath, prefixArgs: [FAKE_TOR], startupTimeoutMs: 5000 });
  const { spawned, killAll } = recordProcesses(tor);
  try {
    const first = tor.start('x'); // z. B. did-finish-load des Fensters
    const second = tor.start('x'); // und der Verbinden-Knopf, bevor der erste Start einen Port hat
    const results = await Promise.race([Promise.all([first, second]), sleep(3000).then(() => null)]);

    assert.strictEqual(spawned.length, 1, 'es läuft genau ein Tor-Prozess');
    assert.ok(results, 'beide Aufrufe sind erledigt, keiner hängt');
    const [a, b] = results;
    assert.strictEqual(a.state, 'ready');
    assert.deepStrictEqual(b, a, 'der zweite Aufruf bekommt das Ergebnis des ersten Starts');
    assert.strictEqual(tor.proc, spawned[0]);
  } finally {
    await tor.stop();
    killAll();
  }
});

test('Zweiter Aufruf, während der Prozess schon bootet: er wartet auf denselben Start', async () => {
  const tor = new TorManager({ command: process.execPath, prefixArgs: [SILENT_TOR], startupTimeoutMs: 400 });
  const { spawned, killAll } = recordProcesses(tor);
  try {
    const first = settledResult(tor.start('x'));
    await waitFor(() => tor.proc);
    const second = settledResult(tor.start('x'));

    assert.strictEqual(await first, 'fehler:Tor hat sich nicht rechtzeitig verbunden.');
    assert.strictEqual(await second, 'fehler:Tor hat sich nicht rechtzeitig verbunden.', 'kein „starting“ als Erfolg');
    assert.strictEqual(spawned.length, 1);
  } finally {
    await tor.stop();
    killAll();
  }
});

test('Stopp bricht einen gemeinsamen Start für beide Aufrufer ab; der nächste Start beginnt neu', async () => {
  const tor = new TorManager({ command: process.execPath, prefixArgs: [FAKE_TOR] });
  const { spawned, killAll } = recordProcesses(tor);
  try {
    const first = tor.start('x');
    const second = tor.start('x');
    await tor.stop(); // Fenster zu, bevor Tor einen Port hat
    await assert.rejects(first, /abgebrochen/);
    await assert.rejects(second, /abgebrochen/);
    assert.strictEqual(spawned.length, 0, 'abgebrochen, bevor ein Prozess lief');

    const status = await tor.start('x'); // hängt nicht am abgebrochenen Start
    assert.strictEqual(status.state, 'ready');
    assert.strictEqual(spawned.length, 1);
  } finally {
    await tor.stop();
    killAll();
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
