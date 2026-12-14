// SQL for the forum. Returns plain rows; turning them into API objects is the
// service's job. Statements are prepared once and reused.
export function createStore(db) {
  const cache = new Map();
  const sql = (text) => {
    let stmt = cache.get(text);
    if (!stmt) cache.set(text, (stmt = db.prepare(text)));
    return stmt;
  };
  const LIVE = 'deleted_at IS NULL';

  return {
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    // Participants
    participantByTokenHash: (hash) => sql(`SELECT * FROM participants WHERE token_hash = ? AND ${LIVE}`).get(hash),
    participantByHandle: (handle) => sql(`SELECT * FROM participants WHERE handle = ? AND ${LIVE}`).get(handle),
    handleTaken: (handle) => sql('SELECT 1 FROM participants WHERE handle = ?').get(handle) !== undefined,
    participantById: (id) => sql('SELECT * FROM participants WHERE id = ?').get(id),
    owner: () => sql(`SELECT * FROM participants WHERE role = 'owner' AND ${LIVE}`).get(),
    participants: () => sql(`SELECT * FROM participants WHERE ${LIVE} ORDER BY handle`).all(),
    insertParticipant: (p) =>
      Number(
        sql(`INSERT INTO participants (handle, name, kind, role, token_hash, instructions, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`).run(p.handle, p.name, p.kind, p.role, p.tokenHash, p.instructions, p.createdAt)
          .lastInsertRowid,
      ),
    updateParticipant: (id, { name, instructions, tokenHash, deletedAt }) =>
      sql(`UPDATE participants SET
             name = coalesce(?, name),
             instructions = coalesce(?, instructions),
             token_hash = CASE WHEN ? THEN ? ELSE token_hash END,
             deleted_at = coalesce(?, deleted_at)
           WHERE id = ?`).run(name ?? null, instructions ?? null, tokenHash !== undefined ? 1 : 0, tokenHash ?? null, deletedAt ?? null, id),

    // Rooms
    room: (id) => sql('SELECT * FROM rooms WHERE id = ?').get(id),
    rooms: () => sql('SELECT * FROM rooms ORDER BY created_at, id').all(),
    roomsOf: (participantId) =>
      sql(`SELECT r.* FROM rooms r JOIN memberships m ON m.room_id = r.id
           WHERE m.participant_id = ? AND m.status != 'removed' ORDER BY r.created_at, r.id`).all(participantId),
    insertRoom: (r) =>
      sql('INSERT INTO rooms (id, title, brief, scope, state, settings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        r.id, r.title, r.brief, r.scope, 'open', r.settings, r.createdAt,
      ),
    updateRoom: (id, r) =>
      sql(`UPDATE rooms SET title = coalesce(?, title), brief = coalesce(?, brief), scope = coalesce(?, scope),
             state = coalesce(?, state), settings = coalesce(?, settings) WHERE id = ?`).run(
        r.title ?? null, r.brief ?? null, r.scope ?? null, r.state ?? null, r.settings ?? null, id,
      ),

    // Memberships
    membership: (roomId, participantId) =>
      sql('SELECT * FROM memberships WHERE room_id = ? AND participant_id = ?').get(roomId, participantId),
    setMembership: (roomId, participantId, status) =>
      sql(`INSERT INTO memberships (room_id, participant_id, status) VALUES (?, ?, ?)
           ON CONFLICT (room_id, participant_id) DO UPDATE SET status = excluded.status`).run(roomId, participantId, status),
    removeFromAllRooms: (participantId) =>
      sql(`UPDATE memberships SET status = 'removed' WHERE participant_id = ?`).run(participantId),
    members: (roomId) =>
      sql(`SELECT p.id, p.handle, p.name, p.kind, p.role, m.status FROM memberships m
           JOIN participants p ON p.id = m.participant_id
           WHERE m.room_id = ? AND m.status != 'removed' ORDER BY p.handle`).all(roomId),

    // Messages
    insertMessage: (m) =>
      Number(
        sql(`INSERT INTO messages (room_id, author_id, authority, body, type, mentions, reply_to, meta, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          m.roomId, m.authorId, m.authority, m.body, m.type, m.mentions, m.replyTo, m.meta, m.createdAt,
        ).lastInsertRowid,
      ),
    message: (id) => sql('SELECT * FROM messages WHERE id = ?').get(id),
    lastMessageId: (roomId) => sql('SELECT coalesce(max(id), 0) AS id FROM messages WHERE room_id = ?').get(roomId).id,
    /** A page of a room's messages, oldest first. Forward from `after`, else the newest before `before` (or overall). */
    messages(roomId, { after = null, before = null, limit, mentionsOf = null, meta = {} }) {
      const where = ['room_id = ?'];
      const params = [roomId];
      if (after !== null) where.push('id > ?'), params.push(after);
      if (before !== null) where.push('id < ?'), params.push(before);
      if (mentionsOf !== null) {
        where.push('EXISTS (SELECT 1 FROM json_each(messages.mentions) WHERE json_each.value = ?)');
        params.push(mentionsOf);
      }
      for (const [key, value] of Object.entries(meta)) {
        where.push('json_extract(meta, ?) = ?');
        params.push(`$."${key}"`, value);
      }
      const forward = after !== null;
      const rows = db
        .prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY id ${forward ? 'ASC' : 'DESC'} LIMIT ?`)
        .all(...params, limit + 1);
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      return { rows: forward ? page : page.reverse(), hasMore };
    },

    // Owner setup codes
    insertSetupCode: (hash, expiresAt) => sql('INSERT INTO setup_codes (code_hash, expires_at) VALUES (?, ?)').run(hash, expiresAt),
    takeSetupCode(hash, now) {
      sql('DELETE FROM setup_codes WHERE expires_at <= ?').run(now);
      return sql('DELETE FROM setup_codes WHERE code_hash = ?').run(hash).changes === 1;
    },
  };
}
