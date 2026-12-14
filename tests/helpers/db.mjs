// A fresh database file in a temporary directory, removed when the test ends.
// A real file (not :memory:) so WAL mode and reopening behave as in production.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../server/store/db.mjs';

export function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'forum-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function tempDb(t, options) {
  const file = path.join(tempDir(t), 'forum.db');
  const db = openDatabase(file, options);
  t.after(() => {
    if (db.isOpen) db.close();
  });
  return { db, file };
}
