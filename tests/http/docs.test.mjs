// The API's descriptions match the route table, and the UI is served safely.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ROUTES } from '../../server/http/routes.mjs';
import { startForum } from '../helpers/forum.mjs';

test('/api/openapi.json describes every route', async (t) => {
  const { url } = await startForum(t);
  const doc = await (await fetch(`${url}/api/openapi.json`)).json();
  assert.equal(doc.openapi, '3.1.0');
  for (const r of ROUTES) {
    const path = r.path.replace(/:([a-z]+)/g, '{$1}');
    assert.ok(doc.paths[path]?.[r.method.toLowerCase()], `${r.method} ${path} missing`);
  }
});

test('/llms.txt mentions every route', () => {
  const text = readFileSync(new URL('../../server/http/llms.txt', import.meta.url), 'utf8');
  for (const r of ROUTES) {
    assert.ok(text.includes(r.path), `llms.txt does not mention ${r.path}`);
  }
});

test('the web UI is served with a strict content security policy, and nothing outside it', async (t) => {
  const { url } = await startForum(t);
  const page = await fetch(`${url}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(`${url}/app.js`)).status, 200);
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/nope.html', '/js/']) {
    assert.equal((await fetch(url + path)).status, 404, path);
  }
  assert.equal((await fetch(`${url}/`, { method: 'POST' })).status, 405);
});
