const test = require('node:test');
const assert = require('node:assert');
const { startServer, call, registrationBody } = require('./helpers');
const { createApp } = require('../src/app');

test('Neustart mitten in einem Export: der Auftrag wird neu eingereiht und fertig', async () => {
  const s = await startServer();
  let app2 = null;
  try {
    const body = registrationBody('normal', 'neustart@example.org');
    const reg = await call(s.base, 'POST', '/v1/register', body);
    assert.strictEqual(reg.status, 201, reg.text);
    const token = reg.body.token;
    await call(s.base, 'PUT', '/v1/sync', { records: [{ collection: 'bookmarks', id: 'b', blob: 'CIPHER', updatedAt: 1 }] }, token);
    const job = await call(s.base, 'POST', '/v1/export', { authKey: body.authKey }, token);
    assert.strictEqual(job.status, 202);

    // Der Server stirbt, während der Auftrag läuft: "processing" ohne Ergebnis bleibt in der Datenbank.
    s.app.db.prepare("UPDATE exports SET status = 'processing' WHERE id = ?").run(job.body.id);
    s.close();

    app2 = createApp(s.config, { now: () => s.clock.now });
    await new Promise((resolve) => app2.server.listen(0, '127.0.0.1', resolve));
    const base2 = `http://127.0.0.1:${app2.server.address().port}`;

    const after = await call(base2, 'GET', `/v1/export/${job.body.id}`, null, token);
    assert.strictEqual(after.body.status, 'queued', 'nach dem Neustart wieder in der Warteschlange');

    await app2.processExports();
    const done = await call(base2, 'GET', `/v1/export/${job.body.id}`, null, token);
    assert.strictEqual(done.body.status, 'ready');
    const file = await call(base2, 'GET', `/v1/export/${job.body.id}/download`, null, token);
    assert.strictEqual(file.body.records[0].blob, 'CIPHER');
  } finally {
    if (app2) app2.close();
    else s.close();
  }
});
