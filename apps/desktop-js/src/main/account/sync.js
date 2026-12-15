const crypto = require('crypto');
const { encrypt, decrypt } = require('./keys');

const COLLECTIONS = ['spaces', 'tabs', 'archive', 'history', 'bookmarks', 'settings'];
const BATCH = 200;

// Rückgabewert von local.apply(): Der Datensatz kann noch nicht übernommen werden (z. B. ein Tab,
// dessen Space erst später im Strom kommt). Er gilt dann nicht als übernommen und wird nicht gelöscht.
const DEFER = Symbol('defer');

// Gleiche Daten ergeben immer den gleichen Text, unabhängig von der Schlüsselreihenfolge.
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const hashOf = (data) => crypto.createHash('sha256').update(stableStringify(data)).digest('hex');

// Bricht einen laufenden Abgleich ab, sobald isCurrent() false liefert (z. B. nach der Notfallaktion
// oder nach dem Abmelden). Abbrechen statt leer melden: Ein leeres collect() läse push() als „lokal
// alles gelöscht“ und lüde Löschmarken hoch; ein zurückgestelltes apply() würde ein späterer Lauf
// wiederherstellen. Lässt sich verschachteln: Jede Hülle prüft ihre eigene Bedingung und die innere.
function guardLocal(local, isCurrent, reason = 'Sync wegen der Notfallaktion abgebrochen') {
  const check = () => {
    if (!isCurrent()) throw Object.assign(new Error(reason), { code: 'sync_cancelled' });
  };
  return {
    collect: (...args) => { check(); return local.collect(...args); },
    apply: (...args) => { check(); return local.apply(...args); },
    // Für die SyncEngine selbst: vor jeder Serveranfrage, denn zwischen zwei Upload-Stapeln oder
    // Pull-Seiten läuft weder collect() noch apply().
    ensureCurrent: () => { check(); local.ensureCurrent?.(); },
  };
}

// Gleicht lokale Daten mit dem Server ab. Der Server sieht nur Chiffretext.
//   local.collect()                  -> { sammlung: [{ id, data }] }
//   local.apply(sammlung, id, data)  -> übernimmt einen Eintrag oder löscht ihn (data = null)
// `state` ({ cursor, map }) wird vom Aufrufer gespeichert.
class SyncEngine {
  constructor({ api, dek, local, state, now = Date.now }) {
    this.api = api;
    this.dek = dek;
    this.local = local;
    this.state = state;
    this.now = now;
    this.state.cursor ||= 0;
    this.state.map ||= {};
    this.state.replay ||= []; // Kategorien, die seit dem Einschalten noch ab Anfang nachgeladen werden müssen
    this.state.pending ||= []; // zurückgestellte Datensätze (verschlüsselt), z. B. Tabs vor ihrem Space
  }

  dropPending(key) {
    this.state.pending = this.state.pending.filter((r) => `${r.collection}/${r.id}` !== key);
  }

  addPending(rec) {
    this.dropPending(`${rec.collection}/${rec.id}`);
    this.state.pending.push(rec);
  }

  // Versucht alle zurückgestellten Datensätze noch einmal, auch aus früheren Läufen. Was weiter nicht
  // geht (Space fehlt oder ist aus), bleibt gespeichert und wird nie als gelöscht gemeldet.
  retryPending(collections, summary) {
    for (const rec of [...this.state.pending]) {
      if (!collections.includes(rec.collection)) continue;
      const key = `${rec.collection}/${rec.id}`;
      let data;
      try {
        data = JSON.parse(decrypt(this.dek, rec.blob, key).toString('utf8'));
      } catch {
        this.dropPending(key);
        summary.failed += 1;
        continue;
      }
      if (this.applyRecord(rec, key, data, summary)) this.dropPending(key);
    }
    if (this.state.pending.length) summary.deferred = this.state.pending.length;
  }

  async sync(enabled) {
    const on = COLLECTIONS.filter((c) => enabled[c]);
    const summary = { pushed: 0, pulled: 0, deleted: 0, failed: 0, rejected: 0 };
    // Erst den Kontostand holen, dann hochladen. Sonst überschreiben lokale Standardwerte
    // (z. B. Verlauf aus, Aufbewahrungsfristen) die vorhandenen Einträge im Konto.
    // Neues Gerät (noch nie abgeglichen): alles ab Anfang, das schliesst nachzuladende Kategorien ein.
    // Sonst: neu eingeschaltete Kategorien ab Anfang nachladen, ohne den gemeinsamen Cursor zu verschieben.
    const firstSync = this.state.cursor === 0;
    const replay = this.state.replay.filter((c) => on.includes(c));
    if (firstSync) await this.pull(on, summary);
    else if (replay.length) await this.pull(replay, summary, 0);
    if (replay.length) this.state.replay = this.state.replay.filter((c) => !replay.includes(c));
    await this.push(on, summary);
    if (!firstSync) await this.pull(on, summary);
    this.retryPending(on, summary);
    return summary;
  }

  async push(collections, summary) {
    const collected = this.local.collect(collections);
    const t = this.now();
    const outgoing = [];
    const seen = new Set();

    for (const collection of collections) {
      for (const { id, data } of collected[collection] || []) {
        const key = `${collection}/${id}`;
        seen.add(key);
        const hash = hashOf(data);
        const entry = this.state.map[key];
        if (entry && !entry.deleted && entry.hash === hash) continue;
        outgoing.push({
          key, hash, updatedAt: t,
          record: { collection, id, updatedAt: t, blob: encrypt(this.dek, Buffer.from(JSON.stringify(data)), key) },
        });
      }
    }
    for (const [key, entry] of Object.entries(this.state.map)) {
      const collection = key.split('/')[0];
      if (!collections.includes(collection) || seen.has(key) || entry.deleted) continue;
      outgoing.push({ key, deleted: true, updatedAt: t, record: { collection, id: key.slice(collection.length + 1), updatedAt: t, deleted: true } });
    }

    const rejected = new Set();
    for (let i = 0; i < outgoing.length; i += BATCH) {
      // Jeder Stapel wartet auf den Server. Ist der Lauf inzwischen ungültig (Notfallaktion), geht kein
      // weiterer hinaus. Ein schon angenommener Stapel bleibt in state.map vermerkt, damit ein späterer
      // Lauf ihn wie alles andere löschen kann.
      this.local.ensureCurrent?.();
      const batch = outgoing.slice(i, i + BATCH);
      const res = await this.api.push(batch.map((o) => o.record));
      for (const r of res.rejected || []) rejected.add(`${r.collection}/${r.id}`);
      for (const o of batch) {
        if (rejected.has(o.key)) { summary.rejected += 1; continue; }
        this.state.map[o.key] = o.deleted ? { deleted: true, updatedAt: o.updatedAt } : { hash: o.hash, updatedAt: o.updatedAt };
        summary.pushed += 1;
      }
    }
    return rejected;
  }

  // `from` gesetzt: Nachladen ab dieser Stelle mit eigenem Cursor, der gemeinsame bleibt unberührt.
  async pull(collections, summary, from = null) {
    const replay = from !== null;
    let cursor = replay ? from : this.state.cursor;
    for (;;) {
      this.local.ensureCurrent?.(); // ein abgebrochener Lauf fragt keine weitere Seite mehr an
      const res = await this.api.pull(cursor);
      for (const rec of res.records) {
        cursor = Math.max(cursor, rec.seq);
        if (!replay) this.state.cursor = cursor;
        if (!collections.includes(rec.collection)) continue;
        const key = `${rec.collection}/${rec.id}`;
        this.dropPending(key); // eine neuere Fassung ersetzt die zurückgestellte
        const known = this.state.map[key];
        if (known && known.updatedAt === rec.updatedAt) continue; // eigener Eintrag
        if (rec.deleted) {
          this.local.apply(rec.collection, rec.id, null);
          this.state.map[key] = { deleted: true, updatedAt: rec.updatedAt };
          summary.deleted += 1;
          continue;
        }
        let data;
        try {
          data = JSON.parse(decrypt(this.dek, rec.blob, key).toString('utf8'));
        } catch {
          summary.failed += 1; // falscher Schlüssel oder manipulierter Datensatz
          continue;
        }
        // Nicht übernehmbar (z. B. Space fehlt noch): speichern und in diesem oder einem späteren Lauf nachholen.
        if (!this.applyRecord(rec, key, data, summary)) this.addPending(rec);
      }
      if (!res.more) break;
    }
  }

  // Übernimmt einen Datensatz. false = zurückgestellt: nicht als übernommen merken, damit er nicht
  // später als fehlender Eintrag gelöscht wird.
  applyRecord(rec, key, data, summary) {
    // apply() darf den lokal tatsächlich geltenden Stand zurückgeben (z. B. Tab behält seine URL).
    const kept = this.local.apply(rec.collection, rec.id, data);
    if (kept === DEFER) return false;
    this.state.map[key] = { hash: hashOf(kept ?? data), updatedAt: rec.updatedAt };
    summary.pulled += 1;
    return true;
  }
}

module.exports = { SyncEngine, COLLECTIONS, DEFER, stableStringify, hashOf, guardLocal };
