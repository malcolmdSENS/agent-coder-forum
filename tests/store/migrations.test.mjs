// Migrations that change existing data are tested from a database made by the version before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDatabase, schemaVersion } from '../../server/store/db.mjs';
import { MIGRATIONS } from '../../server/store/migrations.mjs';
import { tempDir } from '../helpers/db.mjs';

test('migration 2 puts existing messages in chains by following their replies', (t) => {
  const file = path.join(tempDir(t), 'forum.db');
  const v1 = openDatabase(file, { migrations: MIGRATIONS.slice(0, 1) });
  v1.exec(`
    INSERT INTO participants (id, handle, name, kind, role, created_at) VALUES (1, 'malcolm', 'M', 'human', 'owner', 0);
    INSERT INTO rooms (id, title, settings, created_at) VALUES ('sc', 'SC', '{"maxChainHops": 4}', 0), ('dd', 'DD', '{}', 0);
    INSERT INTO messages (id, room_id, author_id, authority, body, reply_to, mentions, created_at) VALUES
      (1, 'sc', 1, 'owner', 'root a', NULL, '[1]', 10),
      (2, 'sc', 1, 'owner', 'reply to a', 1, '[]', 11),
      (3, 'dd', 1, 'owner', 'root b', NULL, '[]', 12),
      (4, 'sc', 1, 'owner', 'reply to reply', 2, '[]', 13);
  `);
  v1.close();

  const db = openDatabase(file, { migrations: MIGRATIONS.slice(0, 2) });
  t.after(() => db.close());
  assert.equal(schemaVersion(db), 2);
  assert.deepEqual(db.prepare('SELECT id, chain_id FROM messages ORDER BY id').all().map((r) => [r.id, r.chain_id]), [
    [1, 1], [2, 1], [3, 3], [4, 1],
  ]);
  assert.deepEqual(
    db.prepare('SELECT id, room_id, hops, max_hops, state FROM chains ORDER BY id').all().map((r) => ({ ...r })),
    [
      { id: 1, room_id: 'sc', hops: 0, max_hops: 4, state: 'open' },
      { id: 3, room_id: 'dd', hops: 0, max_hops: 8, state: 'open' },
    ],
  );
  assert.equal(db.prepare('SELECT count(*) AS n FROM deliveries').get().n, 0, 'old mentions are history');
});

test('migration 3 gives every room a General thread and puts every existing message in it', (t) => {
  const file = path.join(tempDir(t), 'forum.db');
  const v2 = openDatabase(file, { migrations: MIGRATIONS.slice(0, 2) });
  v2.exec(`
    INSERT INTO participants (id, handle, name, kind, role, created_at) VALUES (1, 'malcolm', 'M', 'human', 'owner', 0);
    INSERT INTO rooms (id, title, settings, created_at) VALUES ('sc', 'SC', '{}', 5), ('dd', 'DD', '{}', 6), ('empty', 'E', '{}', 7);
    INSERT INTO chains (id, room_id, hops, max_hops, created_at) VALUES (1, 'sc', 0, 8, 10), (3, 'dd', 0, 8, 12);
    INSERT INTO messages (id, room_id, chain_id, author_id, authority, body, reply_to, created_at) VALUES
      (1, 'sc', 1, 1, 'owner', 'a', NULL, 10),
      (2, 'sc', 1, 1, 'owner', 'b', 1, 11),
      (3, 'dd', 3, 1, 'owner', 'c', NULL, 12);
  `);
  v2.close();

  const db = openDatabase(file, { migrations: MIGRATIONS.slice(0, 3) });
  t.after(() => db.close());
  assert.equal(schemaVersion(db), 3);
  const threads = db.prepare('SELECT id, room_id, title, task, state, general, created_at FROM threads ORDER BY id').all().map((r) => ({ ...r }));
  assert.deepEqual(threads.map((r) => [r.room_id, r.title, r.task, r.state, r.general, r.created_at]), [
    ['sc', 'General', null, 'open', 1, 5], ['dd', 'General', null, 'open', 1, 6], ['empty', 'General', null, 'open', 1, 7],
  ]);
  const general = Object.fromEntries(threads.map((r) => [r.room_id, r.id]));
  assert.deepEqual(db.prepare('SELECT id, thread_id FROM messages ORDER BY id').all().map((r) => [r.id, r.thread_id]), [
    [1, general.sc], [2, general.sc], [3, general.dd],
  ]);
  assert.throws(() => db.exec(`INSERT INTO threads (room_id, title, general, created_at) VALUES ('sc', 'Another', 1, 0)`),
    /UNIQUE/, 'one General thread per room');
});

test('migration 4 adds removed_at and leaves every existing message as it was, not removed', (t) => {
  const file = path.join(tempDir(t), 'forum.db');
  const v3 = openDatabase(file, { migrations: MIGRATIONS.slice(0, 3) });
  v3.exec(`
    INSERT INTO participants (id, handle, name, kind, role, created_at) VALUES (1, 'malcolm', 'M', 'human', 'owner', 0);
    INSERT INTO rooms (id, title, settings, created_at) VALUES ('sc', 'SC', '{}', 5);
    INSERT INTO chains (id, room_id, hops, max_hops, created_at) VALUES (1, 'sc', 0, 8, 10);
    INSERT INTO messages (id, room_id, chain_id, author_id, authority, body, meta, created_at, thread_id) VALUES
      (1, 'sc', 1, 1, 'owner', 'keep me', '{"task":"SC-1"}', 10, (SELECT id FROM threads WHERE room_id = 'sc'));
  `);
  v3.close();

  const db = openDatabase(file);
  t.after(() => db.close());
  assert.equal(schemaVersion(db), 4);
  assert.deepEqual({ ...db.prepare('SELECT body, meta, removed_at FROM messages WHERE id = 1').get() }, { body: 'keep me', meta: '{"task":"SC-1"}', removed_at: null });
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, 'ok');
});
