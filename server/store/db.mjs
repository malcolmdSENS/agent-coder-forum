// Opening the database and keeping its schema current. This directory is the
// only place that imports node:sqlite (tests/architecture.test.mjs).
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.mjs';

export function openDatabase(file, { migrations = MIGRATIONS } = {}) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    migrate(db, migrations);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

export function schemaVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version;
}

export function migrate(db, migrations = MIGRATIONS) {
  const current = schemaVersion(db);
  if (current > migrations.length) {
    throw new Error(
      `The database's schema version ${current} is newer than this server (${migrations.length}). ` +
        'Run a newer server, or restore a backup made by this version.',
    );
  }
  for (let version = current; version < migrations.length; version++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migrations[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
