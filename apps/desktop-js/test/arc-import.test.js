const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  candidateDirs, findArcDir, readArcData, parseArc, summarize, planImport, appleDateToMs, colorToHex, cleanUrl, avenId,
} = require('../src/main/arc-import');
const { Profile } = require('../src/main/profile');

// Erfundene Arc-Daten mit allen Sonderfällen; keine echten Nutzerdaten.
const FIXTURE = path.join(__dirname, 'fixtures', 'arc');
const COLORS = ['#5b7cff', '#b57cff'];
const NOW = Date.UTC(2026, 11, 15, 12);
const memoryStore = () => ({ load: () => null, save() {}, flush() {}, remove() {} });
const none = () => ({ spaceIds: [], tabIds: [], bookmarkIds: [], bookmarkUrls: [], archiveIds: [] });
const parsed = () => parseArc(readArcData(FIXTURE));

test('Arc-Zeit: Sekunden seit 2001 werden zu Millisekunden seit 1970', () => {
  assert.strictEqual(appleDateToMs(0), Date.UTC(2001, 0, 1));
  assert.strictEqual(new Date(appleDateToMs(819017435.25)).toISOString(), '2026-12-15T08:50:35.250Z');
  assert.strictEqual(appleDateToMs('x'), null);
  assert.strictEqual(appleDateToMs(Infinity), null);
});

test('Farben: extendedSRGB wird auf 0 bis 255 begrenzt', () => {
  assert.strictEqual(colorToHex({ red: 0, green: 0.659, blue: 0.635 }), '#00a8a2');
  assert.strictEqual(colorToHex({ red: 1.2, green: -0.1, blue: 0.5 }), '#ff0080');
  assert.strictEqual(colorToHex({ red: 'x', green: 0, blue: 0 }), null);
  assert.strictEqual(colorToHex(null), null);
});

test('Adressen: nur was Aven selbst öffnet (http, https, lokale Dateien)', () => {
  assert.strictEqual(cleanUrl('https://a.ch/'), 'https://a.ch/');
  assert.strictEqual(cleanUrl('http://a.ch/'), 'http://a.ch/');
  assert.strictEqual(cleanUrl('file:///C:/Users/u/Skript.pdf'), 'file:///C:/Users/u/Skript.pdf');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'chrome-extension://abc/p.html', 'arc://settings', 'about:blank', 'blob:https://a.ch/1', 'bitcoin:abc', 'kein url', 42, null]) {
    assert.strictEqual(cleanUrl(bad), null, String(bad));
  }
  assert.strictEqual(cleanUrl(`https://a.ch/${'x'.repeat(9000)}`), null);
});

// Dieselbe Regel, die der Sync-Server für Datensatz-IDs anwendet, direkt aus seinem Code gelesen.
const SERVER_ID = new RegExp(fs.readFileSync(path.join(__dirname, '..', 'server', 'src', 'app.js'), 'utf8').match(/const ID_RE = \/(.+)\/;/)[1]);

test('IDs: einfache Arc-IDs behalten ihren Namen, alle anderen bekommen einen festen Hash', () => {
  assert.strictEqual(avenId('4F2A-11'), 'arc-4F2A-11');
  assert.strictEqual(avenId('x'.repeat(60)), `arc-${'x'.repeat(60)}`);
  const dotted = avenId('thebrowser.company.defaultSpace');
  assert.match(dotted, /^arc_[0-9a-f]{40}$/);
  assert.strictEqual(avenId('thebrowser.company.defaultSpace'), dotted);
  assert.notStrictEqual(avenId('thebrowser.company.otherSpace'), dotted);
  assert.match(avenId('a"><img>'), /^arc_[0-9a-f]{40}$/);
  assert.match(avenId('x'.repeat(61)), /^arc_[0-9a-f]{40}$/);
  for (const raw of ['4F2A-11', 'x'.repeat(60), 'x'.repeat(200), 'thebrowser.company.defaultSpace', 'ä ö/ü']) assert.match(avenId(raw), SERVER_ID, raw);
  assert.strictEqual(avenId(''), null);
  assert.strictEqual(avenId(null), null);
});

test('IDs: der ganze Import passt zur Regel des Sync-Servers, auch mit Arcs Namen mit Punkten', () => {
  const p = parsed();
  p.spaces[0].arcId = 'thebrowser.company.defaultPersonalSpace';
  p.spaces[0].pinned[0].arcId = 'x'.repeat(70);
  p.archive[0].spaceArcId = 'thebrowser.company.defaultPersonalSpace';
  const opts = { spaces: true, openTabs: true, favorites: true, archive: true };
  const plan = planImport(p, { existing: none(), options: opts, fallbackColors: COLORS, now: NOW });
  const ids = [...plan.spaces, ...plan.tabs, ...plan.bookmarks, ...plan.archive].map((x) => x.id);
  for (const id of ids) assert.match(id, SERVER_ID);
  assert.strictEqual(new Set(ids).size, ids.length);
  assert.strictEqual(plan.archive[0].spaceId, plan.spaces[0].id);
  assert.ok(plan.tabs.filter((t) => t.spaceId === plan.spaces[0].id).length > 0);
  // Gleiche Eingabe, gleiche IDs: ein zweiter Lauf findet alles wieder.
  const existing = {
    spaceIds: plan.spaces.map((s) => s.id), tabIds: plan.tabs.map((t) => t.id),
    bookmarkIds: plan.bookmarks.map((b) => b.id), bookmarkUrls: [], archiveIds: plan.archive.map((a) => a.id),
  };
  const again = planImport(p, { existing, options: opts, fallbackColors: COLORS, now: NOW });
  assert.strictEqual(again.counts.alreadyPresent, ids.length);
});

test('Spaces: Little-Arc-Fenster fallen weg, Namen, Emoji und Farben werden übernommen', () => {
  const p = parsed();
  assert.deepStrictEqual(p.spaces.map((s) => s.name), ['Arc-Space 1', '💼 Arbeit']);
  assert.deepStrictEqual(p.spaces.map((s) => s.color), ['#00a8a2', '#ff0080']);
  assert.deepStrictEqual(p.spaces.map((s) => s.separateLogin), [false, true]);
  assert.strictEqual(p.stats.littleArc, 1);
  assert.strictEqual(p.stats.separateLogins, 1);
});

test('Angeheftete Tabs: Ordner und Split Views werden in Arcs Reihenfolge aufgelöst', () => {
  const [personal, work] = parsed().spaces;
  assert.deepStrictEqual(personal.pinned.map((t) => t.url), [
    'https://docs.example.ch/', 'https://mail.example.ch/inbox', 'https://deep.example.ch/', 'https://left.example.ch/', 'http://right.example.ch/',
  ]);
  // Eigener Name in Arc geht vor dem Seitentitel; Zeilenumbrüche werden zu Leerzeichen; leerer Titel wird zur Adresse.
  assert.deepStrictEqual(personal.pinned.map((t) => t.title), ['Meine Doku', 'Posteingang', 'Tief verschachtelt', 'Links', 'http://right.example.ch/']);
  assert.deepStrictEqual(personal.open.map((t) => t.url), ['https://news.example.ch/']);
  assert.deepStrictEqual(work.pinned.map((t) => t.title), ['CRM']);
  assert.deepStrictEqual(work.open, []);
});

test('Sonderfälle werden gezählt: Ordner, Live-Ordner, Split Views, keine Webadressen', () => {
  const { stats } = parsed();
  assert.strictEqual(stats.folders, 2);
  assert.strictEqual(stats.liveFolders, 1);
  assert.strictEqual(stats.splitViews, 1);
  assert.strictEqual(stats.skippedUrls, 3); // Erweiterungsseite, javascript:, arc:// im Archiv
});

test('Favoriten und Archiv', () => {
  const p = parsed();
  assert.deepStrictEqual(p.favorites.map((f) => f.url), ['https://calendar.example.ch/', 'https://docs.example.ch/']);
  assert.strictEqual(p.favorites[0].createdAt, appleDateToMs(800000000));
  assert.deepStrictEqual(p.archive.map((a) => [a.title, a.spaceArcId]), [['Alt', 'space-work'], ['Umbenannt', null]]);
  assert.strictEqual(p.archive[1].archivedAt, appleDateToMs(819017435.25));
});

test('Vorschau enthält keine Adressen', () => {
  const s = summarize(parsed());
  assert.strictEqual(s.pinned, 6);
  assert.strictEqual(s.open, 1);
  assert.strictEqual(s.favorites, 2);
  assert.strictEqual(s.archive, 2);
  assert.ok(!JSON.stringify(s).includes('example.ch'));
});

test('Import: Standard übernimmt Spaces, angeheftete Tabs und Favoriten', () => {
  const plan = planImport(parsed(), { existing: none(), options: { spaces: true, favorites: true }, fallbackColors: COLORS, now: NOW });
  assert.deepStrictEqual(plan.spaces.map((s) => s.id), ['arc-space-default', 'arc-space-work']);
  assert.ok(plan.spaces.every((s) => s.lastTabId === null));
  assert.strictEqual(plan.tabs.length, 6);
  assert.ok(plan.tabs.every((t) => t.pinned && t.lastActive === NOW && t.favicon === '' && t.id.startsWith('arc-')));
  assert.strictEqual(plan.tabs.find((t) => t.title === 'CRM').spaceId, 'arc-space-work');
  assert.strictEqual(plan.bookmarks.length, 2);
  assert.strictEqual(plan.archive.length, 0);
  assert.deepStrictEqual(plan.counts, { spaces: 2, pinned: 6, open: 0, favorites: 2, archive: 0, alreadyPresent: 0 });
});

test('Import: offene Tabs und Archiv nur auf Wunsch, Archiv behält seinen Space', () => {
  const plan = planImport(parsed(), { existing: none(), options: { spaces: true, openTabs: true, favorites: false, archive: true }, fallbackColors: COLORS, now: NOW });
  const open = plan.tabs.filter((t) => !t.pinned);
  assert.deepStrictEqual(open.map((t) => t.url), ['https://news.example.ch/']);
  assert.strictEqual(plan.bookmarks.length, 0);
  assert.deepStrictEqual(plan.archive.map((a) => a.spaceId), ['arc-space-work', null]);
  assert.strictEqual(plan.counts.open, 1);
  assert.strictEqual(plan.counts.archive, 2);
});

test('Import: ohne Spaces keine Tabs, auch keine offenen', () => {
  const plan = planImport(parsed(), { existing: none(), options: { spaces: false, openTabs: true, favorites: true }, fallbackColors: COLORS, now: NOW });
  assert.strictEqual(plan.spaces.length, 0);
  assert.strictEqual(plan.tabs.length, 0);
  assert.strictEqual(plan.bookmarks.length, 2);
});

test('Import: Space ohne Arc-Farbe bekommt eine Aven-Farbe', () => {
  const p = parsed();
  p.spaces[1].color = null;
  const plan = planImport(p, { existing: none(), options: { spaces: true }, fallbackColors: COLORS, now: NOW });
  assert.strictEqual(plan.spaces[1].color, COLORS[1]);
});

test('Import: ein zweiter Lauf verdoppelt nichts, vorhandene Lesezeichen-Adressen auch nicht', () => {
  const opts = { spaces: true, openTabs: true, favorites: true, archive: true };
  const first = planImport(parsed(), { existing: { ...none(), bookmarkUrls: ['https://docs.example.ch/'] }, options: opts, fallbackColors: COLORS, now: NOW });
  assert.deepStrictEqual(first.bookmarks.map((b) => b.url), ['https://calendar.example.ch/']);
  const existing = {
    spaceIds: first.spaces.map((s) => s.id),
    tabIds: first.tabs.map((t) => t.id),
    bookmarkIds: first.bookmarks.map((b) => b.id),
    bookmarkUrls: ['https://docs.example.ch/', ...first.bookmarks.map((b) => b.url)],
    archiveIds: first.archive.map((a) => a.id),
  };
  const second = planImport(parsed(), { existing, options: opts, fallbackColors: COLORS, now: NOW });
  assert.deepStrictEqual([second.spaces, second.tabs, second.bookmarks, second.archive], [[], [], [], []]);
  assert.strictEqual(second.counts.alreadyPresent, 2 + 7 + 2 + 2);
});

test('Import: ein gelöschter Tab kommt beim zweiten Lauf zurück, sein Space nicht doppelt', () => {
  const first = planImport(parsed(), { existing: none(), options: { spaces: true }, fallbackColors: COLORS, now: NOW });
  const existing = { ...none(), spaceIds: first.spaces.map((s) => s.id), tabIds: first.tabs.slice(1).map((t) => t.id) };
  const second = planImport(parsed(), { existing, options: { spaces: true }, fallbackColors: COLORS, now: NOW });
  assert.strictEqual(second.spaces.length, 0);
  assert.deepStrictEqual(second.tabs.map((t) => t.id), [first.tabs[0].id]);
});

test('Profil: importEntries ergänzt nur fehlende IDs und sortiert neu', () => {
  const p = new Profile(memoryStore());
  p.importEntries({ bookmarks: [{ id: 'b1', url: 'https://a.ch/', title: 'A', addedAt: 1 }], archive: [{ id: 'x1', url: 'https://x.ch/', title: 'X', archivedAt: 5 }] });
  const r = p.importEntries({
    bookmarks: [{ id: 'b1', url: 'https://changed.ch/', title: 'B', addedAt: 9 }, { id: 'b2', url: 'https://b.ch/', title: 'B', addedAt: 3 }],
    archive: [{ id: 'x2', url: 'https://y.ch/', title: 'Y', archivedAt: 9 }],
  });
  assert.deepStrictEqual(r, { bookmarks: 1, archive: 1 });
  assert.deepStrictEqual(p.bookmarks.map((b) => b.id), ['b2', 'b1']);
  assert.strictEqual(p.bookmarks[1].url, 'https://a.ch/');
  assert.deepStrictEqual(p.archive.map((a) => a.id), ['x2', 'x1']);
});

test('Ordner finden: Windows-Paketordner und macOS', () => {
  const win = candidateDirs({
    platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    readdir: () => ['Microsoft.Foo_1', 'TheBrowserCompany.Arc_ttt1ap7aakyb4', 'TheBrowserCompany.Dia_ttt1ap7aakyb4'],
  });
  assert.deepStrictEqual(win, [path.join('C:\\Users\\u\\AppData\\Local', 'Packages', 'TheBrowserCompany.Arc_ttt1ap7aakyb4', 'LocalCache', 'Local', 'Arc')]);
  assert.deepStrictEqual(candidateDirs({ platform: 'darwin', env: { HOME: '/Users/u' } }), [path.join('/Users/u', 'Library', 'Application Support', 'Arc')]);
  assert.deepStrictEqual(candidateDirs({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\x' }, readdir: () => { throw new Error('ENOENT'); } }), []);
  assert.deepStrictEqual(candidateDirs({ platform: 'linux', env: {} }), []);
  assert.strictEqual(findArcDir({ platform: 'darwin', env: { HOME: '/Users/u' }, exists: () => false }), null);
  assert.strictEqual(findArcDir({ platform: 'darwin', env: { HOME: '/Users/u' }, exists: () => true }), path.join('/Users/u', 'Library', 'Application Support', 'Arc'));
});

test('Lesen: fehlende, kaputte und unbekannte Dateien geben verständliche Fehler', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aven-arc-'));
  try {
    assert.throws(() => readArcData(dir), { code: 'arc_not_found' });
    fs.writeFileSync(path.join(dir, 'StorableSidebar.json'), '{"sidebar":');
    assert.throws(() => readArcData(dir), { code: 'arc_unreadable' });
    fs.writeFileSync(path.join(dir, 'StorableSidebar.json'), '{"sidebar":{}}');
    const data = readArcData(dir);
    assert.strictEqual(data.archive, null); // Archivdatei ist freiwillig
    assert.throws(() => parseArc(data), { code: 'arc_format' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
