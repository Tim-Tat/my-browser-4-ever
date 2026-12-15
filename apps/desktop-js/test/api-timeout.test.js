const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { Api } = require('../src/main/account/api');

// Lokaler Server: schickt die Kopfzeilen sofort, den Inhalt erst nach `bodyDelayMs`.
async function stallingServer(bodyDelayMs) {
  const timers = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.flushHeaders();
    const t = setTimeout(() => res.end('{"ok":true}'), bodyDelayMs);
    timers.add(t);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => { for (const t of timers) clearTimeout(t); server.closeAllConnections(); return new Promise((r) => server.close(r)); };
  return { url: `http://127.0.0.1:${server.address().port}`, close };
}

test('Zeitlimit gilt bis die Antwort ganz gelesen ist, nicht nur bis zu den Kopfzeilen', async () => {
  const srv = await stallingServer(2000);
  try {
    const api = new Api(srv.url, null, { timeoutMs: 80 });
    const started = Date.now();
    await assert.rejects(api.health(), { code: 'timeout' });
    assert.ok(Date.now() - started < 1500, 'bricht nach dem Zeitlimit ab, wartet nicht auf den Inhalt');
  } finally {
    await srv.close();
  }
});

test('Antwort innerhalb des Zeitlimits kommt normal an', async () => {
  const srv = await stallingServer(10);
  try {
    const api = new Api(srv.url, null, { timeoutMs: 2000 });
    assert.deepStrictEqual(await api.health(), { ok: true });
  } finally {
    await srv.close();
  }
});

test('Export-Download hat ein eigenes, längeres Zeitlimit', async () => {
  const srv = await stallingServer(300);
  try {
    // Das allgemeine Zeitlimit ist kürzer als die Übertragung; der Download darf trotzdem fertig werden.
    const api = new Api(srv.url, 'tok', { timeoutMs: 80, downloadTimeoutMs: 2000 });
    assert.deepStrictEqual(await api.exportDownload('e1'), { ok: true });
  } finally {
    await srv.close();
  }
});
