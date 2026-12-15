const test = require('node:test');
const assert = require('node:assert');
const k = require('../src/main/account/keys');
const { Api } = require('../src/main/account/api');
const { ApiError } = require('../src/main/account/api');
const { AccountManager } = require('../src/main/account/account');

const memoryStore = () => ({ saved: null, load() { return this.saved && JSON.parse(this.saved); }, save(d) { this.saved = JSON.stringify(d); } });
const manager = () => new AccountManager({ store: memoryStore(), deviceName: 'Test' });

// Ersetzt eine Api-Methode für die Dauer eines Tests.
async function withApi(methods, fn) {
  const saved = {};
  for (const [name, impl] of Object.entries(methods)) { saved[name] = Api.prototype[name]; Api.prototype[name] = impl; }
  try { await fn(); } finally { for (const [name, impl] of Object.entries(saved)) Api.prototype[name] = impl; }
}

test('Notfall-Löschung: ein 401 gilt nicht als Erfolg, der Auftrag bleibt offen', async () => {
  const m = manager();
  Object.assign(m.data, { serverUrl: 'https://sync.example', token: 'abgelaufen', dek: k.b64(k.newDek()) });
  await withApi({ emergencyDelete: async () => { throw new ApiError(401, 'unauthorized'); } }, async () => {
    const res = await m.emergencyDelete();
    assert.strictEqual(res.ok, false);
    assert.match(res.detail, /unbestätigt/);
    assert.ok(m.data.pendingCloudDelete, 'Löschauftrag bleibt gespeichert');
    assert.strictEqual(m.signedIn, false, 'lokale Schlüssel sind trotzdem verworfen');
  });
});

test('Sync: nach einer Abmeldung während des Laufs wird nichts mehr zurückgeschrieben', async () => {
  const m = manager();
  const dek = k.newDek();
  Object.assign(m.data, { serverUrl: 'https://sync.example', token: 'tok', dek: k.b64(dek) });
  const key = 'bookmarks/b1';
  const rec = { seq: 1, collection: 'bookmarks', id: 'b1', updatedAt: 1000, blob: k.encrypt(dek, Buffer.from(JSON.stringify({ url: 'https://a.example' })), key) };
  m.api = () => ({ push: async () => ({ rejected: [] }), pull: async () => ({ records: [rec], more: false }) });
  const local = {
    collect: () => ({}),
    apply: () => { m.discardLocal(); }, // Notfall: Abmeldung, während die Antwort verarbeitet wird
  };
  await m.sync(local);
  assert.strictEqual(m.signedIn, false);
  for (const field of ['cursor', 'map', 'replay', 'pending']) assert.strictEqual(m.data[field], undefined, `${field} wurde nicht wieder angelegt`);
});

// Hält eine Serverantwort zurück, bis der Test sie freigibt.
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('Sync: eine verspätete 401 von Konto A meldet das inzwischen angemeldete Konto B nicht ab', async () => {
  const m = manager();
  Object.assign(m.data, { serverUrl: 'https://sync.example', token: 'tok-a', dek: k.b64(k.newDek()) });
  const pull = deferred();
  m.api = () => ({ push: async () => ({ rejected: [] }), pull: () => pull.promise });
  const running = m.sync({ collect: () => ({}), apply: () => {} });

  // Während A noch auf den Server wartet: abmelden und mit B anmelden.
  m.discardLocal();
  const dekB = k.newDek();
  m.adopt({ token: 'tok-b', accountId: 'b', mode: 'normal', dek: dekB, kdfSalt: 'salz', email: 'b@example.org', authKey: 'auth-b' });
  pull.reject(new ApiError(401, 'unauthorized')); // A's Sitzung gilt am Server nicht mehr
  await running.catch(() => {});

  assert.strictEqual(m.signedIn, true, 'B bleibt angemeldet');
  assert.strictEqual(m.data.token, 'tok-b');
  assert.strictEqual(m.data.dek, k.b64(dekB), 'B behält seinen Schlüssel');
  assert.strictEqual(m.status().lastError, null, 'A\'s Fehler erscheint nicht bei B');
});

test('Sync: Abmelden beendet einen laufenden Sync, auch wenn die Abmeldung am Server scheitert', async () => {
  const m = manager();
  const dek = k.newDek();
  Object.assign(m.data, { serverUrl: 'https://sync.example', token: 'tok-a', dek: k.b64(dek) });
  const rec = { seq: 1, collection: 'bookmarks', id: 'b1', updatedAt: 1000, blob: k.encrypt(dek, Buffer.from(JSON.stringify({ url: 'https://a.example' })), 'bookmarks/b1') };
  const pull = deferred();
  let pulls = 0;
  const pushed = [];
  m.api = () => ({
    pull: () => { pulls += 1; return pulls === 1 ? pull.promise : Promise.resolve({ records: [], more: false }); },
    push: async (batch) => { pushed.push(...batch); return { rejected: [] }; },
    logout: async () => { throw new ApiError(0, 'offline'); },
  });
  const bookmarks = [];
  const applied = [];
  const local = {
    collect: () => ({ bookmarks: bookmarks.map((b) => ({ id: b.id, data: b })) }),
    apply: (c, id) => { applied.push(`${c}/${id}`); },
  };
  const running = m.sync(local); // erster Sync: holt zuerst den Kontostand

  await m.logout(); // der Server ist nicht erreichbar, lokal wird trotzdem abgemeldet
  bookmarks.push({ id: 'b2', url: 'https://nach-dem-abmelden.example' });
  pull.resolve({ records: [rec], more: true });

  assert.strictEqual(await running, null, 'der Lauf endet still, ohne Fehler für die nächste Sitzung');
  assert.deepStrictEqual(applied, [], 'die späte Antwort wird nicht übernommen');
  assert.deepStrictEqual(pushed, [], 'nichts geht mit der alten Sitzung hinaus');
  assert.strictEqual(pulls, 1, 'keine weitere Seite angefragt');
  assert.strictEqual(m.signedIn, false);
  assert.strictEqual(m.data.lastError ?? null, null);
});

test('Sync: Abmelden während eines Uploads: kein weiterer Stapel', async () => {
  const m = manager();
  Object.assign(m.data, { serverUrl: 'https://sync.example', token: 'tok-a', dek: k.b64(k.newDek()), cursor: 5 });
  const sent = [];
  m.api = () => ({
    pull: async () => ({ records: [], more: false }),
    push: async (batch) => { sent.push(batch.length); m.discardLocal(); return { rejected: [] }; }, // Abmeldung, während die Antwort aussteht
  });
  const history = Array.from({ length: 201 }, (_, i) => ({ id: `h${i}`, data: { url: `https://h${i}.example` } }));
  m.data.categories.history = true;
  assert.strictEqual(await m.sync({ collect: () => ({ history }), apply: () => {} }), null);
  assert.deepStrictEqual(sent, [200], 'nur der Stapel, der schon unterwegs war');
});

test('Sync: eine 401 der eigenen Sitzung verwirft die Zugangsdaten weiterhin', async () => {
  const m = manager();
  Object.assign(m.data, { serverUrl: 'https://sync.example', token: 'tok-a', dek: k.b64(k.newDek()) });
  m.api = () => ({ push: async () => ({ rejected: [] }), pull: async () => { throw new ApiError(401, 'unauthorized'); } });
  await assert.rejects(m.sync({ collect: () => ({}), apply: () => {} }), { status: 401 });
  assert.strictEqual(m.signedIn, false);
  assert.strictEqual(m.data.lastError, 'unauthorized');
});

test('Wiederherstellung: der Server stellt eine neue Sitzung aus, kein erneuter Login nötig', async () => {
  const m = manager();
  m.data.serverUrl = 'https://sync.example';
  await withApi({
    recoverFinish: async () => ({ ok: true, reset: false, token: 'neue-sitzung', accountId: 'a1', mode: 'normal' }),
    prelogin: async () => { throw new Error('Login darf nicht nötig sein'); },
  }, async () => {
    const res = await m.recoverFinish({
      email: 'a@example.org', verified: { ticket: 'x', mode: 'normal', dek: k.b64(k.newDek()) }, newPassword: 'ein-langes-passwort-123',
    });
    assert.strictEqual(res.signedIn, true);
    assert.strictEqual(m.data.token, 'neue-sitzung');
    assert.strictEqual(m.signedIn, true);
  });
});

test('Sync: eine während des Laufs eingeschaltete Kategorie bleibt zum Nachladen vorgemerkt', async () => {
  const m = manager();
  const dek = k.newDek();
  // Gerät hat schon abgeglichen; Lesezeichen wurden eben eingeschaltet, Verlauf ist aus.
  Object.assign(m.data, { serverUrl: 'https://sync.example', token: 'tok', dek: k.b64(dek), cursor: 1, map: {}, replay: ['bookmarks'] });
  const enc = (collection, id, data) => k.encrypt(dek, Buffer.from(JSON.stringify(data)), `${collection}/${id}`);
  const records = [
    { seq: 1, collection: 'bookmarks', id: 'b1', updatedAt: 1000, blob: enc('bookmarks', 'b1', { url: 'https://b.example' }) },
    { seq: 2, collection: 'history', id: 'h1', updatedAt: 1001, blob: enc('history', 'h1', { url: 'https://h.example' }) },
  ];
  let toggled = false;
  m.api = () => ({
    push: async () => ({ rejected: [] }),
    pull: async (cursor) => {
      // Während der Sync auf den Server wartet, schaltet der Nutzer den Verlauf ein.
      if (!toggled) { toggled = true; m.setCategories({ history: true }); }
      return { records: records.filter((r) => r.seq > cursor), more: false };
    },
  });
  const applied = {};
  const local = {
    collect: (cols) => Object.fromEntries(cols.map((c) => [c, Object.entries(applied)
      .filter(([key]) => key.startsWith(`${c}/`)).map(([key, data]) => ({ id: key.slice(c.length + 1), data }))])),
    apply: (c, id, data) => { applied[`${c}/${id}`] = data; },
  };

  await m.sync(local);
  assert.strictEqual(m.data.cursor, 2, 'der gemeinsame Cursor ist über den Verlaufseintrag hinweg');
  assert.strictEqual(applied['history/h1'], undefined, 'Verlauf war bei Laufbeginn aus');
  assert.deepStrictEqual(m.data.replay, ['history'], 'Lesezeichen sind nachgeladen, Verlauf bleibt vorgemerkt');

  await m.sync(local);
  assert.deepStrictEqual(applied['history/h1'], { url: 'https://h.example' }, 'der übersprungene Verlaufseintrag kommt nach');
  assert.deepStrictEqual(m.data.replay, []);
});
