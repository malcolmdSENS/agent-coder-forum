import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startForum } from '../helpers/forum.mjs';

const form = (fields) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
  redirect: 'manual',
});

test('the setup link creates the owner, signs the browser in and shows the token once', async (t) => {
  const { url, forum } = await startForum(t, { owner: null });
  assert.equal(forum.ownerExists(), false);
  const code = forum.createSetupCode();

  const page = await fetch(`${url}/setup?code=${code}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /name="handle"/);
  assert.equal(forum.ownerExists(), false, 'opening the link changes nothing');

  const res = await fetch(`${url}/setup`, form({ code, handle: 'malcolm', name: 'Malcolm' }));
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /^forum_owner=af_[\w-]+;/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const token = /<pre class="token">(af_[\w-]+)<\/pre>/.exec(await res.text())[1];

  const me = await fetch(`${url}/api/me`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await me.json()).role, 'owner');
  const byCookie = await fetch(`${url}/api/me`, { headers: { cookie: cookie.split(';')[0] } });
  assert.equal((await byCookie.json()).handle, 'malcolm');
});

test('a setup code works once', async (t) => {
  const { url, forum } = await startForum(t, { owner: null });
  const code = forum.createSetupCode();
  assert.equal((await fetch(`${url}/setup`, form({ code, handle: 'malcolm', name: 'M' }))).status, 200);
  const again = await fetch(`${url}/setup`, form({ code, handle: 'other', name: 'O' }));
  assert.equal(again.status, 403);
  assert.match(await again.text(), /invalid, used or expired/);
});

test('a setup code expires after a day', async (t) => {
  const { url, forum, clock } = await startForum(t, { owner: null });
  const code = forum.createSetupCode();
  clock.advance(24 * 60 * 60 * 1000);
  assert.equal((await fetch(`${url}/setup`, form({ code, handle: 'malcolm', name: 'M' }))).status, 403);
});

test('with an owner, a new setup code rotates the owner token', async (t) => {
  const { url, forum, owner, as } = await startForum(t);
  const res = await fetch(`${url}/setup`, form({ code: forum.createSetupCode() }));
  assert.equal(res.status, 200);
  const token = /<pre class="token">(af_[\w-]+)<\/pre>/.exec(await res.text())[1];
  assert.equal((await owner.get('/api/me')).status, 401, 'the old token stops working');
  assert.equal((await as(token).get('/api/me')).body.handle, 'malcolm');
});

test('a bad handle is reported on the form and the code can be used again', async (t) => {
  const { url, forum } = await startForum(t, { owner: null });
  const code = forum.createSetupCode();
  const bad = await fetch(`${url}/setup`, form({ code, handle: 'Not Valid', name: 'M' }));
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /class="error"/);
  assert.equal(forum.ownerExists(), false);
  // The failed claim rolled back, so the code was not used up.
  assert.equal((await fetch(`${url}/setup`, form({ code, handle: 'malcolm', name: 'M' }))).status, 200);
});

test('setup HTML escapes what it echoes', async (t) => {
  const { url } = await startForum(t, { owner: null });
  const res = await fetch(`${url}/setup?code=${encodeURIComponent('"><script>x</script>')}`);
  const html = await res.text();
  assert.ok(!html.includes('<script>x'), 'the code is escaped');
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
});
