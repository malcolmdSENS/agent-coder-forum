import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDatabase, migrate, schemaVersion } from '../../server/store/db.mjs';
import { MIGRATIONS } from '../../server/store/migrations.mjs';
import { tempDb, tempDir } from '../helpers/db.mjs';

test('a new database is brought up to the current schema', (t) => {
  const { db } = tempDb(t);
  assert.equal(schemaVersion(db), MIGRATIONS.length);
});

test('a file database uses WAL and enforces foreign keys', (t) => {
  const { db } = tempDb(t);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
});

test('migrations run in order, once each', (t) => {
  const steps = ['CREATE TABLE a (x INTEGER)', 'INSERT INTO a VALUES (1)', 'INSERT INTO a VALUES (2)'];
  const { db, file } = tempDb(t, { migrations: steps.slice(0, 2) });
  assert.equal(schemaVersion(db), 2);
  db.close();

  // Reopening with one more migration applies only the new one.
  const again = openDatabase(file, { migrations: steps });
  t.after(() => again.close());
  assert.equal(schemaVersion(again), 3);
  assert.deepEqual(again.prepare('SELECT x FROM a ORDER BY x').all().map((r) => r.x), [1, 2]);
});

test('a failing migration is rolled back and leaves the version where it was', (t) => {
  const { db } = tempDb(t, { migrations: ['CREATE TABLE a (x INTEGER)'] });
  assert.throws(
    () => migrate(db, ['CREATE TABLE a (x INTEGER)', 'CREATE TABLE b (y INTEGER); SELECT * FROM missing']),
    /missing/,
  );
  assert.equal(schemaVersion(db), 1);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'b'").get().n, 0);
});

test('a database from a newer server is refused rather than used', (t) => {
  const file = path.join(tempDir(t), 'newer.db');
  const newer = openDatabase(file, { migrations: ['SELECT 1', 'SELECT 1'] });
  newer.close();
  assert.throws(() => openDatabase(file, { migrations: ['SELECT 1'] }), /schema version 2 is newer than this server \(1\)/);
});
