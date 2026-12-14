import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../server/http/app.mjs';
import { MIGRATIONS } from '../../server/store/migrations.mjs';
import { tempDb } from '../helpers/db.mjs';
import { serve } from '../helpers/server.mjs';
import { fakeClock } from '../helpers/clock.mjs';

async function start(t) {
  const { db } = tempDb(t);
  const app = createApp({ db, clock: fakeClock(), version: '9.9.9', log: () => {} });
  return { db, ...(await serve(t, app)) };
}

test('GET /health reports the version and schema, with no auth', async (t) => {
  const { url } = await start(t);
  const res = await fetch(`${url}/health`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await res.json(), { ok: true, version: '9.9.9', schema: MIGRATIONS.length });
});

test('HEAD /health answers without a body', async (t) => {
  const { url } = await start(t);
  const res = await fetch(`${url}/health`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '');
});

test('/health refuses other methods with 405 and says which are allowed', async (t) => {
  const { url } = await start(t);
  const res = await fetch(`${url}/health`, { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, HEAD');
  const body = await res.json();
  assert.equal(body.error, 'method_not_allowed');
  assert.match(body.message, /GET/);
});

test('/health says 503 when the database cannot be read', async (t) => {
  const { db, url } = await start(t);
  db.close();
  const res = await fetch(`${url}/health`);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'unavailable');
});

test('unknown paths get a JSON 404 in the standard error shape', async (t) => {
  const { url } = await start(t);
  const res = await fetch(`${url}/nope`);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ['error', 'message']);
  assert.equal(body.error, 'not_found');
  assert.match(body.message, /\/nope/);
});
