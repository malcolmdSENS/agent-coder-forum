import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startForum } from '../helpers/forum.mjs';

test('API calls need a token, and an unknown token is refused', async (t) => {
  const { as } = await startForum(t);
  const none = await as(null).get('/api/me');
  assert.equal(none.status, 401);
  assert.match(none.body.message, /Bearer/);
  assert.equal((await as('af_nope').get('/api/me')).status, 401);
  assert.equal((await as(null).get('/api/me', { authorization: 'Basic abc' })).status, 401);
});

test('/llms.txt, /api/openapi.json and /health need no token', async (t) => {
  const { url } = await startForum(t);
  for (const path of ['/llms.txt', '/api/openapi.json', '/health']) {
    assert.equal((await fetch(url + path)).status, 200, path);
  }
});

test('cookie-signed writes need the CSRF header; bearer writes do not', async (t) => {
  const { url, owner } = await startForum(t);
  const cookie = `forum_owner=${owner.token}`;
  const post = (headers) =>
    fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ id: `r${Math.random().toString(36).slice(2, 8)}` }),
    });
  const refused = await post({});
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error, 'csrf');
  assert.equal((await post({ 'x-forum-csrf': '1' })).status, 201);
  assert.equal((await fetch(`${url}/api/rooms`, { headers: { cookie } })).status, 200, 'reads need no header');
});

test('owner-only calls are refused to members', async (t) => {
  const { participant } = await startForum(t);
  const agent = await participant('frontend');
  const res = await agent.post('/api/rooms', { id: 'x' });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'owner_only');
  assert.equal((await agent.get('/api/participants')).status, 403);
});

test('unknown API paths are 404 and wrong methods 405 with Allow', async (t) => {
  const { owner } = await startForum(t);
  assert.equal((await owner.get('/api/nothing')).status, 404);
  const wrong = await owner.del('/api/rooms');
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'GET, POST');
});

test('JSON bodies must be JSON, and not too large', async (t) => {
  const { url, owner } = await startForum(t);
  const send = (body, type = 'application/json') =>
    fetch(`${url}/api/rooms`, { method: 'POST', headers: { authorization: `Bearer ${owner.token}`, 'content-type': type }, body });
  assert.equal((await send('{nope')).status, 400);
  assert.equal((await send('{"id":"a"}', 'text/plain')).status, 415);
  assert.equal((await send(JSON.stringify({ id: 'a', brief: 'x'.repeat(70_000) }))).status, 413);
});
