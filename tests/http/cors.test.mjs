// Cross-site reads from the browser (ADR-013): off by default; listed origins
// may GET with a bearer token; no origin may write cross-site.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startForum } from '../helpers/forum.mjs';

const DASH = 'http://dash.localhost';

async function setup(t, corsOrigins = [DASH]) {
  const f = await startForum(t, { corsOrigins });
  const watcher = await f.participant('watcher', { role: 'observer' });
  await f.room('sc', { members: ['watcher'] });
  await f.owner.post('/api/rooms/sc/messages', { body: 'hello', meta: { task: 'SC-1' } });
  return { ...f, watcher };
}

function preflight(url, origin, method, headers = 'authorization') {
  return fetch(url, {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': method, ...(headers ? { 'access-control-request-headers': headers } : {}) },
  });
}

test('with no origins listed, the forum sends no CORS headers', async (t) => {
  const { url, watcher } = await setup(t, []);
  const res = await watcher.get('/api/rooms/sc/messages', { origin: DASH });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const pre = await preflight(`${url}/api/rooms/sc/messages`, DASH, 'GET');
  assert.equal(pre.status, 403);
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
  assert.equal((await pre.json()).error, 'cors_refused');
});

test('a listed origin may read with a token, errors included', async (t) => {
  const { url, watcher, as } = await setup(t);
  const pre = await preflight(`${url}/api/rooms/sc/messages`, DASH, 'GET');
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), DASH);
  assert.equal(pre.headers.get('access-control-allow-methods'), 'GET, HEAD');
  assert.equal(pre.headers.get('access-control-allow-headers'), 'Authorization');
  assert.equal(pre.headers.get('access-control-allow-credentials'), null);

  const res = await watcher.get('/api/rooms/sc/messages?meta.task=SC-1', { origin: DASH });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), DASH);
  assert.match(res.headers.get('vary'), /Origin/);
  assert.equal(res.headers.get('access-control-allow-credentials'), null);
  assert.equal(res.body.messages.length, 1);

  // The page can read why it failed, too.
  const bad = await as('not-a-token').get('/api/rooms/sc/messages', { origin: DASH });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('access-control-allow-origin'), DASH);
});

test('an origin that is not listed gets nothing', async (t) => {
  const { url, watcher } = await setup(t);
  for (const origin of ['http://evil.localhost', 'null', 'http://dash.localhost:8080', 'https://dash.localhost']) {
    const res = await watcher.get('/api/rooms/sc/messages', { origin });
    assert.equal(res.headers.get('access-control-allow-origin'), null, origin);
    const pre = await preflight(`${url}/api/rooms/sc/messages`, origin, 'GET');
    assert.equal(pre.status, 403, origin);
    assert.equal(pre.headers.get('access-control-allow-origin'), null, origin);
  }
});

test('no write is allowed cross-site, even from a listed origin', async (t) => {
  const { url, db, owner } = await setup(t);
  for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
    const pre = await preflight(`${url}/api/rooms/sc/messages`, DASH, method, 'authorization,content-type');
    assert.equal(pre.status, 403, method);
    assert.equal(pre.headers.get('access-control-allow-origin'), null, method);
  }
  // A GET that asks to send other headers (e.g. the owner UI's CSRF header) is refused too.
  const extra = await preflight(`${url}/api/rooms/sc/messages`, DASH, 'GET', 'authorization,x-forum-csrf');
  assert.equal(extra.status, 403);

  // A write that arrives anyway (no browser) is answered without CORS headers, so a page could not read it.
  const count = () => db.prepare('SELECT count(*) AS n FROM messages').get().n;
  const before = count();
  const res = await owner.post('/api/rooms/sc/messages', { body: 'x' }, { origin: DASH });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.equal(count(), before + 1, 'negative control: the request itself was valid');
});

test('pages and other paths are not opened up', async (t) => {
  const { owner } = await setup(t);
  for (const path of ['/', '/health', '/llms.txt']) {
    const res = await owner.get(path, { origin: DASH });
    assert.equal(res.headers.get('access-control-allow-origin'), null, path);
  }
});
