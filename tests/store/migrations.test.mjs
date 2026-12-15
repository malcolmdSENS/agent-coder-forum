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

  const db = openDatabase(file);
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
