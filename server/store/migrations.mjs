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

  // 2. Layer 2: chains (loop limits), deliveries (mentions waiting for someone), proposal decisions.
  // Existing messages get chains by following their replies; their mentions are history and get no deliveries.
  `
  CREATE TABLE chains (
    id         INTEGER PRIMARY KEY,
    room_id    TEXT NOT NULL REFERENCES rooms (id),
    hops       INTEGER NOT NULL DEFAULT 0,
    max_hops   INTEGER NOT NULL,
    state      TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'waiting', 'stopped')),
    created_at INTEGER NOT NULL
  );
  CREATE INDEX chains_waiting ON chains (room_id) WHERE state = 'waiting';

  ALTER TABLE messages ADD COLUMN chain_id INTEGER REFERENCES chains (id);
  ALTER TABLE messages ADD COLUMN decision TEXT CHECK (decision IN ('pending', 'approved', 'rejected'));

  INSERT INTO chains (id, room_id, hops, max_hops, state, created_at)
    SELECT m.id, m.room_id, 0, coalesce(json_extract(r.settings, '$.maxChainHops'), 8), 'open', m.created_at
    FROM messages m JOIN rooms r ON r.id = m.room_id WHERE m.reply_to IS NULL;
  WITH RECURSIVE tree (id, root) AS (
    SELECT id, id FROM messages WHERE reply_to IS NULL
    UNION ALL
    SELECT m.id, tree.root FROM messages m JOIN tree ON m.reply_to = tree.id
  )
  UPDATE messages SET chain_id = (SELECT root FROM tree WHERE tree.id = messages.id);
  CREATE INDEX messages_chain ON messages (chain_id, id);

  CREATE TABLE deliveries (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id        TEXT NOT NULL REFERENCES rooms (id),
    participant_id INTEGER NOT NULL REFERENCES participants (id),
    message_id     INTEGER NOT NULL REFERENCES messages (id),
    state          TEXT NOT NULL CHECK (state IN ('pending', 'held', 'claimed', 'done', 'cancelled', 'failed')),
    lease_until    INTEGER,
    attempts       INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    UNIQUE (participant_id, message_id)
  );
  CREATE INDEX deliveries_queue ON deliveries (participant_id, state, id);
  CREATE INDEX deliveries_message ON deliveries (message_id);
  CREATE INDEX deliveries_claims ON deliveries (lease_until) WHERE state = 'claimed';
  `,

  // 3. Threads: named subjects inside a room (ADR-011). Each room gets a General thread, which holds every existing
  // message. thread_id is set on every message from here on (the service enforces it; SQLite can't add NOT NULL).
  `
  CREATE TABLE threads (
    id         INTEGER PRIMARY KEY,
    room_id    TEXT NOT NULL REFERENCES rooms (id),
    title      TEXT NOT NULL,
    task       TEXT,
    state      TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
    general    INTEGER NOT NULL DEFAULT 0 CHECK (general IN (0, 1)),
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX threads_general ON threads (room_id) WHERE general = 1;
  CREATE INDEX threads_room ON threads (room_id, id);

  ALTER TABLE messages ADD COLUMN thread_id INTEGER REFERENCES threads (id);
  INSERT INTO threads (room_id, title, general, created_at) SELECT id, 'General', 1, created_at FROM rooms ORDER BY created_at, id;
  UPDATE messages SET thread_id = (SELECT t.id FROM threads t WHERE t.room_id = messages.room_id AND t.general = 1);
  CREATE INDEX messages_thread ON messages (thread_id, id);
  `,

  // 4. Removing a message (ADR-014): the owner withdraws it; its body and meta are wiped and a placeholder stays.
  `
  ALTER TABLE messages ADD COLUMN removed_at INTEGER;
  CREATE INDEX messages_removed ON messages (room_id) WHERE removed_at IS NOT NULL;
  `,
];
