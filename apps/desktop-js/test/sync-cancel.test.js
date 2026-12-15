const test = require('node:test');
const assert = require('node:assert');
const k = require('../src/main/account/keys');
const { SyncEngine, guardLocal } = require('../src/main/account/sync');

// Wie main.js: Die Notfallaktion zählt die Epoche hoch, ein laufender Sync prüft sie.
function panicSwitch() {
  let epoch = 0;
  return { panic: () => { epoch += 1; }, guard: (local) => { const start = epoch; return guardLocal(local, () => start === epoch); } };
}

test('Notfallaktion, während ein neu eingeschalteter Bereich nachlädt: keine Löschmarken, Lauf bricht ab', async () => {
  const dek = k.newDek();
  const sw = panicSwitch();
  const pushed = [];
  const api = {
    push: async (batch) => { pushed.push(...batch); return { rejected: [] }; },
    pull: async () => { sw.panic(); return { records: [], more: false }; }, // Notfall, während die Antwort aussteht
  };
  // Die Notfallaktion hat lokal schon geleert; abgeglichen war bisher ein Lesezeichen.
  const real = { collect: () => ({ bookmarks: [] }), apply: () => assert.fail('nach der Notfallaktion wird lokal nichts befüllt') };
  const state = { cursor: 5, map: { 'bookmarks/b1': { hash: 'x', updatedAt: 1 } }, replay: ['history'], pending: [] };

  await assert.rejects(new SyncEngine({ api, dek, local: sw.guard(real), state }).sync({ bookmarks: true, history: true }), { code: 'sync_cancelled' });
  assert.deepStrictEqual(pushed, [], 'kein Upload, vor allem keine Löschmarke für bookmarks/b1');
});

test('Notfallaktion beim ersten Sync eines Geräts: keine Löschmarken für die eben geholten Einträge', async () => {
  const dek = k.newDek();
  const sw = panicSwitch();
  const pushed = [];
  const blob = k.encrypt(dek, Buffer.from(JSON.stringify({ url: 'https://b.example' })), 'bookmarks/b1');
  let calls = 0;
  const api = {
    push: async (batch) => { pushed.push(...batch); return { rejected: [] }; },
    pull: async () => {
      calls += 1;
      if (calls === 2) sw.panic();
      return calls === 1 ? { records: [{ seq: 1, collection: 'bookmarks', id: 'b1', updatedAt: 1000, blob }], more: true } : { records: [], more: false };
    },
  };
  const applied = new Map();
  const real = {
    collect: () => ({ bookmarks: [...applied].map(([id, data]) => ({ id, data })) }),
    apply: (c, id, data) => { applied.set(id, data); },
  };
  const state = { cursor: 0, map: {}, replay: [], pending: [] };

  await assert.rejects(new SyncEngine({ api, dek, local: sw.guard(real), state }).sync({ bookmarks: true }), { code: 'sync_cancelled' });
  assert.deepStrictEqual(pushed, []);
});

test('Antwort nach der Notfallaktion: nichts wird übernommen oder für später zurückgestellt', async () => {
  const dek = k.newDek();
  const sw = panicSwitch();
  const blob = k.encrypt(dek, Buffer.from(JSON.stringify({ url: 'https://h.example' })), 'history/h1');
  const api = {
    push: async () => ({ rejected: [] }),
    pull: async () => { sw.panic(); return { records: [{ seq: 6, collection: 'history', id: 'h1', updatedAt: 2000, blob }], more: false }; },
  };
  const applied = [];
  const real = { collect: () => ({ history: [] }), apply: (c, id) => { applied.push(`${c}/${id}`); } };
  // Kein erster Sync, kein Nachladen: Push vor Pull, der Pull bringt die späte Antwort.
  const state = { cursor: 5, map: {}, replay: [], pending: [] };

  await assert.rejects(new SyncEngine({ api, dek, local: sw.guard(real), state }).sync({ history: true }), { code: 'sync_cancelled' });
  assert.deepStrictEqual(applied, [], 'nichts übernommen');
  assert.deepStrictEqual(state.pending, [], 'nichts zurückgestellt, das ein späterer Lauf wiederherstellen würde');
});

test('Ohne Notfallaktion verhält sich der abgesicherte Zugriff wie der direkte', async () => {
  const dek = k.newDek();
  const sw = panicSwitch();
  const pushed = [];
  const api = { push: async (batch) => { pushed.push(...batch); return { rejected: [] }; }, pull: async () => ({ records: [], more: false }) };
  const real = { collect: () => ({ bookmarks: [{ id: 'b1', data: { url: 'https://b.example' } }] }), apply: () => {} };
  const state = { cursor: 5, map: {}, replay: [], pending: [] };

  await new SyncEngine({ api, dek, local: sw.guard(real), state }).sync({ bookmarks: true });
  assert.deepStrictEqual(pushed.map((r) => `${r.collection}/${r.id}`), ['bookmarks/b1']);
});

const manyEntries = (n) => Array.from({ length: n }, (_, i) => ({ id: `h${i}`, data: { url: `https://h${i}.example` } }));

test('Notfallaktion während eines Uploads: kein weiterer Stapel, der angenommene bleibt vermerkt', async () => {
  const dek = k.newDek();
  const sw = panicSwitch();
  const sent = [];
  const api = {
    push: async (batch) => { sent.push(batch.length); sw.panic(); return { rejected: [] }; }, // Notfall, während die Antwort aussteht
    pull: async () => ({ records: [], more: false }),
  };
  const real = { collect: () => ({ history: manyEntries(201) }), apply: () => {} };
  const state = { cursor: 5, map: {}, replay: [], pending: [] };

  await assert.rejects(new SyncEngine({ api, dek, local: sw.guard(real), state }).sync({ history: true }), { code: 'sync_cancelled' });
  assert.deepStrictEqual(sent, [200], 'nur der Stapel, der schon unterwegs war');
  // Der Server hat ihn angenommen. Vermerkt kann ein späterer Lauf ihn wie alles andere löschen.
  assert.strictEqual(Object.keys(state.map).length, 200);
});

test('Verschachtelte Hüllen (Konto und Notfallaktion): die innere Bedingung gilt auch zwischen Stapeln', async () => {
  const dek = k.newDek();
  const sw = panicSwitch();
  const sent = [];
  const api = {
    push: async (batch) => { sent.push(batch.length); sw.panic(); return { rejected: [] }; },
    pull: async () => ({ records: [], more: false }),
  };
  const real = { collect: () => ({ history: manyEntries(201) }), apply: () => {} };
  const state = { cursor: 5, map: {}, replay: [], pending: [] };
  // Wie AccountManager.sync(): die von main.js abgesicherte Quelle noch einmal gegen Kontowechsel abgesichert.
  const local = guardLocal(sw.guard(real), () => true, 'Konto gewechselt');

  await assert.rejects(new SyncEngine({ api, dek, local, state }).sync({ history: true }), { code: 'sync_cancelled' });
  assert.deepStrictEqual(sent, [200]);
});

test('Abbruch zwischen zwei Pull-Seiten: keine weitere Seite wird angefragt', async () => {
  const dek = k.newDek();
  let current = true;
  const cursors = [];
  const api = {
    push: async () => ({ rejected: [] }),
    pull: async (cursor) => {
      cursors.push(cursor);
      current = false; // abgemeldet, während die erste Seite unterwegs ist
      return { records: [{ seq: cursor + 1, collection: 'history', id: 'x', deleted: true, updatedAt: 1 }], more: cursors.length === 1 };
    },
  };
  const real = { collect: () => ({ history: [] }), apply: () => {} };
  const state = { cursor: 0, map: {}, replay: [], pending: [] };
  // Der Datensatz gehört zu einer ausgeschalteten Kategorie: apply() läuft nicht, nur die Seitenprüfung greift.
  const local = guardLocal(real, () => current, 'abgemeldet');

  await assert.rejects(new SyncEngine({ api, dek, local, state }).sync({ bookmarks: true }), { code: 'sync_cancelled' });
  assert.deepStrictEqual(cursors, [0]);
});

test('Ohne Notfallaktion gehen alle Stapel hinaus', async () => {
  const dek = k.newDek();
  const sw = panicSwitch();
  const sent = [];
  const api = { push: async (batch) => { sent.push(batch.length); return { rejected: [] }; }, pull: async () => ({ records: [], more: false }) };
  const real = { collect: () => ({ history: manyEntries(401) }), apply: () => {} };
  const state = { cursor: 5, map: {}, replay: [], pending: [] };

  await new SyncEngine({ api, dek, local: sw.guard(real), state }).sync({ history: true });
  assert.deepStrictEqual(sent, [200, 200, 1]);
});
