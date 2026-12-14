// No GET changes anything (DESIGN.md section 9), with a negative control that
// proves the check would notice a change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROUTES } from '../../server/http/routes.mjs';
import { startForum } from '../helpers/forum.mjs';

function snapshot(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  return JSON.stringify(tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

test('no GET route changes the database', async (t) => {
  const { db, clock, owner, participant, room } = await startForum(t);
  const fe = await participant('frontend');
  await room('sc', { members: ['frontend'] });
  await owner.post('/api/rooms/sc/messages', { body: 'hello @frontend' });
  await owner.post('/api/rooms/sc/messages', { body: 'and again @frontend' });
  await fe.post('/api/next', { timeout: 0 });
  clock.advance(60 * 60 * 1000); // an expired claim: reading must not be what processes it

  const fill = (path) => path.replace(':room', 'sc').replace(':handle', 'frontend');
  const readers = [owner, fe];
  const gets = ROUTES.filter((r) => r.method === 'GET').map((r) => fill(r.path));
  assert.ok(gets.length >= 7, 'there are GET routes to check');

  const before = snapshot(db);
  for (const path of gets) {
    const url = path.endsWith('/wait') ? `${path}?timeout=0` : path;
    if (path.endsWith('/stream')) continue; // a stream never ends; it only reads (covered in live.test.mjs)
    for (const who of readers) {
      const res = await who.get(url);
      if (who === owner || !['/api/participants', '/api/attention'].includes(path)) assert.ok(res.status < 400, `${url}: ${res.status} ${res.text}`);
    }
  }
  for (const path of ['/', '/health', '/llms.txt', '/api/openapi.json', '/setup?code=whatever']) await owner.get(path);
  assert.equal(snapshot(db), before, 'a GET changed the database');

  // Negative control: the snapshot does see a change.
  await owner.post('/api/rooms/sc/messages', { body: 'a change' });
  assert.notEqual(snapshot(db), before);
});
