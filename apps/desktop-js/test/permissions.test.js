const test = require('node:test');
const assert = require('node:assert');
const { createPermissionRequestHandler, permissionOrigin } = require('../src/main/permissions');

// Baut den Handler wie main.js, mit Attrappen für Dialog und gespeicherte Entscheidungen.
function setup({ saved = {}, dialog = async () => ({ response: 1, checkboxChecked: false }) } = {}) {
  const dialogs = [];
  const remembered = [];
  const handler = createPermissionRequestHandler({
    allowed: new Set(['fullscreen']),
    asked: { geolocation: 'Ihren Standort', media: 'Kamera oder Mikrofon' },
    savedDecision: (origin, permission) => saved[origin]?.[permission],
    remember: (origin, permission, allow) => remembered.push({ origin, permission, allow }),
    showMessageBox: (options) => { dialogs.push(options); return dialog(options); },
  });
  // Liefert die Entscheidung; scheitert, wenn der Callback nie aufgerufen wird.
  const decide = (permission, requestingUrl) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('keine Entscheidung')), 1000);
    handler(null, permission, (allow) => { clearTimeout(timer); resolve(allow); }, { requestingUrl });
  });
  return { decide, dialogs, remembered };
}

test('Lokale Datei fragt nach dem Standort: abgelehnt, ohne Dialog und ohne Absturz', async () => {
  const { decide, dialogs } = setup();
  assert.strictEqual(await decide('geolocation', 'file:///C:/Users/test/seite.html'), false);
  assert.deepStrictEqual(dialogs, [], 'für eine opake Herkunft wird nicht gefragt');
});

test('Opake und ungültige Herkünfte bekommen immer eine Entscheidung', async () => {
  const { decide, dialogs } = setup();
  for (const url of ['data:text/html,<p>x</p>', 'about:blank', '', 'kein url']) {
    assert.strictEqual(await decide('media', url), false, url);
  }
  assert.deepStrictEqual(dialogs, []);
});

test('Webseite: Rückfrage mit dem Host, gemerkte Zustimmung', async () => {
  const { decide, dialogs, remembered } = setup({ dialog: async () => ({ response: 0, checkboxChecked: true }) });
  assert.strictEqual(await decide('geolocation', 'https://karte.example/pfad?x=1'), true);
  assert.match(dialogs[0].message, /^karte\.example möchte auf Ihren Standort zugreifen\.$/);
  assert.deepStrictEqual(remembered, [{ origin: 'https://karte.example', permission: 'geolocation', allow: true }]);
});

test('Gemerkte Entscheidung gilt ohne Rückfrage', async () => {
  const { decide, dialogs } = setup({ saved: { 'https://karte.example': { geolocation: false } } });
  assert.strictEqual(await decide('geolocation', 'https://karte.example/'), false);
  assert.deepStrictEqual(dialogs, []);
});

test('Scheitert der Dialog, wird abgelehnt statt die Anfrage hängen zu lassen', async () => {
  const rejected = setup({ dialog: async () => { throw new Error('Fenster schon zu'); } });
  assert.strictEqual(await rejected.decide('media', 'https://video.example/'), false);
  const thrown = setup({ dialog: () => { throw new Error('Object has been destroyed'); } });
  assert.strictEqual(await thrown.decide('media', 'https://video.example/'), false);
});

test('Freie Berechtigungen gelten sofort, unbekannte werden abgelehnt', async () => {
  const { decide } = setup();
  assert.strictEqual(await decide('fullscreen', 'file:///C:/seite.html'), true);
  assert.strictEqual(await decide('midi', 'https://a.example/'), false);
});

test('permissionOrigin: nur Herkünfte, die eine Website eindeutig benennen', () => {
  assert.strictEqual(permissionOrigin('https://a.example:8443/x'), 'https://a.example:8443');
  assert.strictEqual(permissionOrigin('http://localhost:3000/'), 'http://localhost:3000');
  assert.strictEqual(permissionOrigin('file:///C:/x.html'), null);
  assert.strictEqual(permissionOrigin('data:text/plain,x'), null);
  assert.strictEqual(permissionOrigin(''), null);
});
