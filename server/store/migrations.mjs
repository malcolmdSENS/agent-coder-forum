// The schema, as an ordered list of migrations. Each entry is SQL run once, in
// its own transaction; the database's user_version counts how many have run.
// Never edit or reorder an entry once it has shipped: add a new one.
export const MIGRATIONS = [
  // 1. Layer 1: participants, rooms, memberships, messages, owner setup codes.
  `
  CREATE TABLE participants (
    id           INTEGER PRIMARY KEY,
    handle       TEXT NOT NULL UNIQUE,
    name         TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK (kind IN ('human', 'agent', 'model')),
    role         TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member', 'observer')),
    token_hash   TEXT UNIQUE,
    instructions TEXT NOT NULL DEFAULT '',
    created_at   INTEGER NOT NULL,
    deleted_at   INTEGER
  );
  CREATE UNIQUE INDEX participants_one_owner ON participants (role) WHERE role = 'owner';

  CREATE TABLE rooms (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    brief      TEXT NOT NULL DEFAULT '',
    scope      TEXT NOT NULL DEFAULT '',
    state      TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'paused', 'archived')),
    settings   TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE memberships (
    room_id        TEXT NOT NULL REFERENCES rooms (id),
    participant_id INTEGER NOT NULL REFERENCES participants (id),
    status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'muted', 'removed')),
    PRIMARY KEY (room_id, participant_id)
  );

  -- AUTOINCREMENT: ids never go backwards, so after=<id> is a safe cursor (ADR-005).
  CREATE TABLE messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id    TEXT NOT NULL REFERENCES rooms (id),
    author_id  INTEGER REFERENCES participants (id),
    authority  TEXT NOT NULL CHECK (authority IN ('owner', 'member', 'system')),
    body       TEXT NOT NULL,
    type       TEXT,
    mentions   TEXT NOT NULL DEFAULT '[]',
    reply_to   INTEGER REFERENCES messages (id),
    meta       TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX messages_room ON messages (room_id, id);

  CREATE TABLE setup_codes (
    code_hash  TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  `,
];
