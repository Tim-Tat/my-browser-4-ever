const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isAllowedUrl } = require('./urls');

// Übernimmt Spaces, angeheftete und offene Tabs, Favoriten und Archiv aus Arc (The Browser Company).
// Arc legt seinen Zustand als JSON im eigenen Datenordner ab. Gelesen wird nur, Arc bleibt unverändert.
// Die Feldnamen stammen aus Arcs eigenen Dateien; kein Code von Arc wird verwendet.

const SIDEBAR_FILE = 'StorableSidebar.json';
const ARCHIVE_FILE = 'StorableArchiveItems.json';
const MAX_FILE_BYTES = 50 * 1024 * 1024;
// Arc speichert Zeitpunkte als Sekunden seit dem 1. Januar 2001 (Apple-Zeitrechnung), nicht seit 1970.
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
const NAME_MAX = 30;
const TITLE_MAX = 500;
const URL_MAX = 8192;
const MAX_DEPTH = 32;
const SYNC_ID_MAX = 64;

class ArcImportError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// ---------- Ordner finden und Dateien lesen ----------

// Mögliche Datenordner von Arc: unter Windows im Paketordner der Store-App, unter macOS im Benutzerordner.
function candidateDirs({ env = process.env, platform = process.platform, readdir = fs.readdirSync } = {}) {
  if (platform === 'win32' && env.LOCALAPPDATA) {
    const packages = path.join(env.LOCALAPPDATA, 'Packages');
    let names = [];
    try { names = readdir(packages); } catch { /* kein Paketordner */ }
    return names
      .filter((name) => /^TheBrowserCompany\.Arc_/i.test(name))
      .map((name) => path.join(packages, name, 'LocalCache', 'Local', 'Arc'));
  }
  if (platform === 'darwin' && env.HOME) return [path.join(env.HOME, 'Library', 'Application Support', 'Arc')];
  return [];
}

const hasSidebar = (dir, exists = fs.existsSync) => exists(path.join(dir, SIDEBAR_FILE));

function findArcDir(options = {}) {
  return candidateDirs(options).find((dir) => hasSidebar(dir, options.exists)) || null;
}

function readJson(file, { optional = false } = {}) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    if (optional) return null;
    throw new ArcImportError('arc_not_found');
  }
  if (size > MAX_FILE_BYTES) throw new ArcImportError('arc_too_large');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // Arc ersetzt die Dateien beim Speichern. Trifft das Lesen genau diesen Moment, hilft ein zweiter Versuch.
    throw new ArcImportError('arc_unreadable');
  }
}

function readArcData(dir) {
  return {
    sidebar: readJson(path.join(dir, SIDEBAR_FILE)),
    archive: readJson(path.join(dir, ARCHIVE_FILE), { optional: true }),
  };
}

// ---------- Hilfen ----------

const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

function appleDateToMs(seconds) {
  return typeof seconds === 'number' && Number.isFinite(seconds) ? Math.round(APPLE_EPOCH_MS + seconds * 1000) : null;
}

// Arc-IDs sind UUIDs oder feste Namen wie "thebrowser.company.default…". Der Sync-Server nimmt nur
// /^[A-Za-z0-9_-]{1,64}$/ an und verwirft sonst den ganzen Stapel. Passt eine ID nicht, ersetzt sie ein
// fester Hash: Ein zweiter Import ergibt dieselbe ID. "arc_" statt "arc-" hält beide Formen getrennt.
function avenId(raw) {
  const text = String(raw ?? '');
  if (!text) return null;
  if (/^[A-Za-z0-9_-]+$/.test(text) && text.length + 4 <= SYNC_ID_MAX) return `arc-${text}`;
  return `arc_${crypto.createHash('sha256').update(text).digest('hex').slice(0, 40)}`;
}

function cleanText(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Nur Adressen, die Aven selbst öffnet (Web und lokale Dateien). Arc-, Chrome- oder Erweiterungsseiten nicht.
function cleanUrl(value) {
  if (typeof value !== 'string' || value.length > URL_MAX) return null;
  return isAllowedUrl(value) ? value : null;
}

function colorToHex(c) {
  if (!isObject(c) || ![c.red, c.green, c.blue].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  // extendedSRGB kann Werte ausserhalb von 0 bis 1 enthalten.
  const byte = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  return `#${byte(c.red)}${byte(c.green)}${byte(c.blue)}`;
}

// Der Mittelton der Space-Palette entspricht am ehesten Avens Space-Farben.
function spaceColor(space) {
  const theme = space.customInfo?.windowTheme;
  const background = theme?.background?.single?._0?.style?.color?._0?.blendedSingleColor?._0?.color;
  return colorToHex(theme?.primaryColorPalette?.midTone) || colorToHex(background);
}

function spaceEmoji(space) {
  const icon = space.customInfo?.iconType;
  const emoji = typeof icon?.emoji_v2 === 'string' ? icon.emoji_v2 : '';
  return emoji.length <= 16 ? cleanText(emoji, 16) : '';
}

// Collections stehen in Arc als [id, Objekt, id, Objekt, …]. Jedes Objekt trägt seine id zusätzlich selbst.
function byId(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const entry of list) if (isObject(entry) && typeof entry.id === 'string') map.set(entry.id, entry);
  return map;
}

// containerIDs: ["pinned", id, "unpinned", id]; ältere Stände nur newContainerIDs: [{pinned:{}}, id, …].
function spaceContainers(space) {
  const roles = {};
  const read = (list, roleOf) => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i + 1 < list.length; i += 2) {
      const role = roleOf(list[i]);
      if ((role === 'pinned' || role === 'unpinned') && typeof list[i + 1] === 'string' && !roles[role]) roles[role] = list[i + 1];
    }
  };
  read(space.containerIDs, (x) => (typeof x === 'string' ? x : null));
  read(space.newContainerIDs, (x) => (isObject(x) ? Object.keys(x)[0] : null));
  return roles;
}

// Neben dem Hauptfenster speichert Arc jedes Little-Arc-Fenster als eigenen Container,
// markiert durch einen vorangehenden Eintrag { littleBrowser }. Diese Fenster gehören nicht dazu.
function mainContainers(sidebar) {
  const containers = sidebar?.sidebar?.containers;
  if (!Array.isArray(containers)) throw new ArcImportError('arc_format');
  const main = [];
  let littleArc = 0;
  containers.forEach((c, i) => {
    if (!isObject(c) || !Array.isArray(c.spaces)) return;
    if (isObject(containers[i - 1]) && 'littleBrowser' in containers[i - 1]) littleArc += 1;
    else main.push(c);
  });
  return { main, littleArc };
}

// Sammelt die Tabs unter einem Container in Arcs Reihenfolge. Ordner und Split Views werden aufgelöst,
// weil Aven beides noch nicht kennt. Live-Ordner füllt Arc selbst aus einer Quelle; sie bleiben aussen vor.
function collectTabs(items, rootId, stats) {
  const out = [];
  const seen = new Set();
  const walk = (id, depth) => {
    const item = items.get(id);
    if (!item || seen.has(id) || depth > MAX_DEPTH) return;
    seen.add(id);
    const data = isObject(item.data) ? item.data : {};
    if (isObject(data.tab)) {
      const url = cleanUrl(data.tab.savedURL);
      if (!url) { stats.skippedUrls += 1; return; }
      out.push({
        arcId: item.id,
        url,
        title: cleanText(item.title || data.tab.savedTitle, TITLE_MAX) || url,
        createdAt: appleDateToMs(item.createdAt),
      });
      return;
    }
    if (depth > 0 && isObject(data.list)) {
      if (data.list.automaticLiveFolderData) { stats.liveFolders += 1; return; }
      stats.folders += 1;
    } else if (depth > 0 && isObject(data.splitView)) {
      stats.splitViews += 1;
    }
    for (const child of Array.isArray(item.childrenIds) ? item.childrenIds : []) walk(child, depth + 1);
  };
  walk(rootId, 0);
  return out;
}

// ---------- Arc-Daten lesen ----------

function parseArc({ sidebar, archive }) {
  const stats = { folders: 0, liveFolders: 0, splitViews: 0, skippedUrls: 0, littleArc: 0, separateLogins: 0 };
  const { main, littleArc } = mainContainers(sidebar);
  stats.littleArc = littleArc;

  const spaces = [];
  const favorites = [];
  for (const container of main) {
    const items = byId(container.items);
    for (const space of byId(container.spaces).values()) {
      const { pinned, unpinned } = spaceContainers(space);
      const emoji = spaceEmoji(space);
      const title = cleanText(space.title, NAME_MAX);
      const separateLogin = isObject(space.profile) && 'custom' in space.profile;
      if (separateLogin) stats.separateLogins += 1;
      spaces.push({
        arcId: space.id,
        title,
        emoji,
        color: spaceColor(space),
        separateLogin,
        pinned: pinned ? collectTabs(items, pinned, stats) : [],
        open: unpinned ? collectTabs(items, unpinned, stats) : [],
      });
    }
    // Favoriten gehören in Arc zum Profil, nicht zum Space: [{default:{}}, id, {custom:{…}}, id, …].
    const topApps = Array.isArray(container.topAppsContainerIDs) ? container.topAppsContainerIDs : [];
    for (const id of topApps) if (typeof id === 'string') favorites.push(...collectTabs(items, id, stats));
  }

  const archived = [];
  const archiveItems = Array.isArray(archive?.items) ? archive.items : [];
  for (const entry of archiveItems) {
    if (!isObject(entry) || !isObject(entry.sidebarItem)) continue;
    const item = entry.sidebarItem;
    const tab = item.data?.tab;
    if (!isObject(tab)) continue;
    const url = cleanUrl(tab.savedURL);
    if (!url) { stats.skippedUrls += 1; continue; }
    archived.push({
      arcId: item.id,
      url,
      title: cleanText(item.title || tab.savedTitle, TITLE_MAX) || url,
      archivedAt: appleDateToMs(entry.archivedAt),
      spaceArcId: typeof entry.source?.space?._0 === 'string' ? entry.source.space._0 : null,
    });
  }

  // Unbenannte Spaces (etwa Arcs erster Standard-Space) bekommen eine Nummer.
  let untitled = 0;
  for (const space of spaces) {
    const title = space.title || `Arc-Space ${++untitled}`;
    space.name = cleanText(space.emoji ? `${space.emoji} ${title}` : title, NAME_MAX);
  }
  return { spaces, favorites, archive: archived, stats };
}

// Kurzfassung für die Vorschau: keine Adressen, nur Namen der Spaces und Zahlen.
function summarize(parsed) {
  return {
    spaces: parsed.spaces.map((s) => ({ name: s.name, color: s.color, pinned: s.pinned.length, open: s.open.length, separateLogin: s.separateLogin })),
    pinned: parsed.spaces.reduce((n, s) => n + s.pinned.length, 0),
    open: parsed.spaces.reduce((n, s) => n + s.open.length, 0),
    favorites: parsed.favorites.length,
    archive: parsed.archive.length,
    stats: parsed.stats,
  };
}

// ---------- Auf Aven abbilden ----------

// Plant die Übernahme. Bereits übernommene Einträge (gleiche Arc-ID) werden übersprungen,
// sodass ein zweiter Import nichts verdoppelt.
function planImport(parsed, { existing, options = {}, fallbackColors, now = Date.now() }) {
  const opts = {
    spaces: options.spaces !== false,
    openTabs: options.spaces !== false && options.openTabs === true,
    favorites: options.favorites !== false,
    archive: options.archive === true,
  };
  const plan = { spaces: [], tabs: [], bookmarks: [], archive: [] };
  const counts = { spaces: 0, pinned: 0, open: 0, favorites: 0, archive: 0, alreadyPresent: 0 };
  const spaceIds = new Set(existing.spaceIds);
  const tabIds = new Set(existing.tabIds);

  if (opts.spaces) {
    parsed.spaces.forEach((space, i) => {
      const id = avenId(space.arcId);
      if (!id) return;
      if (!spaceIds.has(id)) {
        plan.spaces.push({ id, name: space.name, color: space.color || fallbackColors[i % fallbackColors.length], lastTabId: null });
        spaceIds.add(id);
        counts.spaces += 1;
      } else {
        counts.alreadyPresent += 1;
      }
      const addTabs = (tabs, pinned) => {
        for (const tab of tabs) {
          const tabId = avenId(tab.arcId);
          if (!tabId) continue;
          if (tabIds.has(tabId)) { counts.alreadyPresent += 1; continue; }
          tabIds.add(tabId);
          // lastActive = jetzt: sonst archivierte Aven alte offene Tabs sofort nach dem Import.
          plan.tabs.push({ id: tabId, spaceId: id, pinned, url: tab.url, title: tab.title, favicon: '', lastActive: now });
          counts[pinned ? 'pinned' : 'open'] += 1;
        }
      };
      addTabs(space.pinned, true);
      if (opts.openTabs) addTabs(space.open, false);
    });
  }

  if (opts.favorites) {
    const ids = new Set(existing.bookmarkIds);
    const urls = new Set(existing.bookmarkUrls);
    for (const fav of parsed.favorites) {
      const id = avenId(fav.arcId);
      if (!id) continue;
      if (ids.has(id) || urls.has(fav.url)) { counts.alreadyPresent += 1; continue; }
      ids.add(id);
      urls.add(fav.url);
      plan.bookmarks.push({ id, url: fav.url, title: fav.title, addedAt: fav.createdAt || now });
      counts.favorites += 1;
    }
  }

  if (opts.archive) {
    const ids = new Set(existing.archiveIds);
    for (const entry of parsed.archive) {
      const id = avenId(entry.arcId);
      if (!id) continue;
      if (ids.has(id)) { counts.alreadyPresent += 1; continue; }
      ids.add(id);
      const spaceId = avenId(entry.spaceArcId);
      plan.archive.push({
        id, url: entry.url, title: entry.title, favicon: '',
        spaceId: spaceId && spaceIds.has(spaceId) ? spaceId : null,
        archivedAt: entry.archivedAt || now,
      });
      counts.archive += 1;
    }
  }

  return { ...plan, counts };
}

module.exports = {
  ArcImportError, candidateDirs, findArcDir, hasSidebar, readArcData, parseArc, summarize, planImport,
  appleDateToMs, colorToHex, avenId, cleanUrl, SIDEBAR_FILE, ARCHIVE_FILE,
};
