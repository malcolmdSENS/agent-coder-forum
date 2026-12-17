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
  // A thread with its message count and last message id.
  const THREAD = `SELECT t.*, (SELECT count(*) FROM messages WHERE thread_id = t.id) AS message_count,
    (SELECT coalesce(max(id), 0) FROM messages WHERE thread_id = t.id) AS last_message_id FROM threads t`;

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
        sql(`INSERT INTO messages (room_id, thread_id, chain_id, author_id, authority, body, type, mentions, reply_to, meta, decision, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          m.roomId, m.threadId, m.chainId, m.authorId, m.authority, m.body, m.type, m.mentions, m.replyTo, m.meta, m.decision ?? null, m.createdAt,
        ).lastInsertRowid,
      ),
    setDecision: (id, decision) => sql('UPDATE messages SET decision = ? WHERE id = ?').run(decision, id),
    pendingProposals: () => sql(`SELECT * FROM messages WHERE decision = 'pending' AND removed_at IS NULL ORDER BY id`).all(),
    /** Withdraws a message: wipes its body and meta, keeps the row (author, time, thread, chain) as a placeholder. */
    removeMessage: (id, now) => sql(`UPDATE messages SET body = '', meta = '{}', removed_at = ? WHERE id = ? AND removed_at IS NULL`).run(now, id).changes,
    removedCount: (roomId) => sql('SELECT count(*) AS n FROM messages WHERE room_id = ? AND removed_at IS NOT NULL').get(roomId).n,
    /** The last `limit` messages of a chain before message `beforeId`, oldest first. */
    chainBefore: (chainId, beforeId, limit) =>
      sql('SELECT * FROM messages WHERE chain_id = ? AND id < ? ORDER BY id DESC LIMIT ?').all(chainId, beforeId, limit).reverse(),
    message: (id) => sql('SELECT * FROM messages WHERE id = ?').get(id),
    lastMessageId: (roomId) => sql('SELECT coalesce(max(id), 0) AS id FROM messages WHERE room_id = ?').get(roomId).id,
    /** A page of a room's messages, oldest first. Forward from `after`, else the newest before `before` (or overall). */
    messages(roomId, { after = null, before = null, limit, mentionsOf = null, chainId = null, threadId = null, meta = {} }) {
      const where = ['room_id = ?'];
      const params = [roomId];
      if (chainId !== null) where.push('chain_id = ?'), params.push(chainId);
      if (threadId !== null) where.push('thread_id = ?'), params.push(threadId);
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

    // Threads
    thread: (id) => sql(`${THREAD} WHERE t.id = ?`).get(id),
    threads: (roomId) => sql(`${THREAD} WHERE t.room_id = ? ORDER BY t.general DESC, t.id`).all(roomId),
    generalThread: (roomId) => sql(`${THREAD} WHERE t.room_id = ? AND t.general = 1`).get(roomId),
    insertThread: (t) =>
      Number(sql('INSERT INTO threads (room_id, title, task, general, created_at) VALUES (?, ?, ?, ?, ?)').run(
        t.roomId, t.title, t.task, t.general ? 1 : 0, t.createdAt,
      ).lastInsertRowid),
    updateThread: (id, t) => sql('UPDATE threads SET title = ?, task = ?, state = ? WHERE id = ?').run(t.title, t.task, t.state, id),
    /** Cancels the open deliveries of a thread's messages; returns who held them. */
    cancelThread: (threadId, now) =>
      sql(`UPDATE deliveries SET state = 'cancelled', lease_until = NULL, updated_at = ?
           WHERE state IN ('pending', 'held', 'claimed') AND message_id IN (SELECT id FROM messages WHERE thread_id = ?)
           RETURNING participant_id, room_id`).all(now, threadId),

    // Chains
    chain: (id) => sql('SELECT * FROM chains WHERE id = ?').get(id),
    insertChain: (c) =>
      Number(sql('INSERT INTO chains (room_id, hops, max_hops, state, created_at) VALUES (?, 0, ?, ?, ?)').run(c.roomId, c.maxHops, 'open', c.createdAt).lastInsertRowid),
    updateChain: (id, c) => sql('UPDATE chains SET hops = ?, max_hops = ?, state = ? WHERE id = ?').run(c.hops, c.maxHops, c.state, id),
    waitingChains: () => sql(`SELECT * FROM chains WHERE state = 'waiting' ORDER BY id`).all(),
    lastInChain: (chainId) => sql('SELECT * FROM messages WHERE chain_id = ? ORDER BY id DESC LIMIT 1').get(chainId),

    // Deliveries
    insertDelivery: (d) =>
      sql(`INSERT INTO deliveries (room_id, participant_id, message_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (participant_id, message_id) DO NOTHING`).run(d.roomId, d.participantId, d.messageId, d.state, d.now, d.now),
    delivery: (id) => sql('SELECT * FROM deliveries WHERE id = ?').get(id),
    /** The participant's oldest pending delivery in open rooms where it is an active member (optionally one room). */
    nextPending: (participantId, roomId) =>
      sql(`SELECT d.* FROM deliveries d
           JOIN rooms r ON r.id = d.room_id AND r.state = 'open'
           JOIN memberships m ON m.room_id = d.room_id AND m.participant_id = d.participant_id AND m.status = 'active'
           WHERE d.participant_id = ? AND d.state = 'pending' AND (? IS NULL OR d.room_id = ?)
           ORDER BY d.id LIMIT 1`).get(participantId, roomId, roomId),
    claim: (id, leaseUntil, now) =>
      sql(`UPDATE deliveries SET state = 'claimed', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?`).run(leaseUntil, now, id),
    renew: (id, leaseUntil, now) => sql('UPDATE deliveries SET lease_until = ?, updated_at = ? WHERE id = ?').run(leaseUntil, now, id),
    setDeliveryState: (id, state, now) =>
      sql(`UPDATE deliveries SET state = ?, lease_until = NULL, updated_at = ? WHERE id = ?`).run(state, now, id),
    release: (id, now) =>
      sql(`UPDATE deliveries SET state = 'pending', lease_until = NULL, attempts = max(attempts - 1, 0), updated_at = ? WHERE id = ?`).run(now, id),
    retry: (id, now) => sql(`UPDATE deliveries SET state = 'pending', lease_until = NULL, attempts = 0, updated_at = ? WHERE id = ?`).run(now, id),
    /** Completes the participant's open deliveries for a message (it replied to it). Returns how many. */
    completeFor: (participantId, messageId, now) =>
      sql(`UPDATE deliveries SET state = 'done', lease_until = NULL, updated_at = ?
           WHERE participant_id = ? AND message_id = ? AND state IN ('pending', 'held', 'claimed')`).run(now, participantId, messageId).changes,
    /** The participant's most recent claim in a room: the message next last showed it. */
    latestClaim: (participantId, roomId) =>
      sql(`SELECT * FROM deliveries WHERE participant_id = ? AND room_id = ? AND state = 'claimed'
           ORDER BY updated_at DESC, id DESC LIMIT 1`).get(participantId, roomId),
    releaseHeld: (chainId, now) =>
      sql(`UPDATE deliveries SET state = 'pending', updated_at = ?
           WHERE state = 'held' AND message_id IN (SELECT id FROM messages WHERE chain_id = ?) RETURNING participant_id`).all(now, chainId),
    /** Cancels a message's deliveries that nobody is working on (claimed ones are left to finish). */
    cancelMessage: (messageId, now) =>
      sql(`UPDATE deliveries SET state = 'cancelled', lease_until = NULL, updated_at = ?
           WHERE message_id = ? AND state IN ('pending', 'held', 'failed') RETURNING participant_id`).all(now, messageId),
    cancelChain: (chainId, now) =>
      sql(`UPDATE deliveries SET state = 'cancelled', lease_until = NULL, updated_at = ?
           WHERE state IN ('pending', 'held', 'claimed') AND message_id IN (SELECT id FROM messages WHERE chain_id = ?) RETURNING participant_id`).all(now, chainId),
    /** Cancels a participant's open deliveries, in one room or (roomId null) everywhere. */
    cancelFor: (participantId, roomId, now) =>
      sql(`UPDATE deliveries SET state = 'cancelled', lease_until = NULL, updated_at = ?
           WHERE participant_id = ? AND state IN ('pending', 'held', 'claimed') AND (? IS NULL OR room_id = ?)`).run(now, participantId, roomId, roomId).changes,
    expiredClaims: (now) => sql(`SELECT * FROM deliveries WHERE state = 'claimed' AND lease_until <= ? ORDER BY id`).all(now),
    /** A participant's open deliveries (pending, held, claimed), oldest first, optionally in one room. */
    openDeliveries: (participantId, roomId) =>
      sql(`SELECT * FROM deliveries WHERE participant_id = ? AND state IN ('pending', 'held', 'claimed')
           AND (? IS NULL OR room_id = ?) ORDER BY id`).all(participantId, roomId, roomId),
    countDeliveries: (participantId, roomId, state) =>
      sql('SELECT count(*) AS n FROM deliveries WHERE participant_id = ? AND (? IS NULL OR room_id = ?) AND state = ?').get(participantId, roomId, roomId, state).n,
    /** Claims whose lease has not run out (expired ones are swept on the next write; GETs change nothing). */
    liveClaims: (participantId, roomId, now) =>
      sql(`SELECT count(*) AS n FROM deliveries WHERE participant_id = ? AND (? IS NULL OR room_id = ?)
           AND state = 'claimed' AND lease_until > ?`).get(participantId, roomId, roomId, now).n,
    failedDeliveries: () => sql(`SELECT * FROM deliveries WHERE state = 'failed' ORDER BY id`).all(),
    heldCount: (chainId) =>
      sql(`SELECT count(*) AS n FROM deliveries WHERE state = 'held' AND message_id IN (SELECT id FROM messages WHERE chain_id = ?)`).get(chainId).n,

    // Owner setup codes
    insertSetupCode: (hash, expiresAt) => sql('INSERT INTO setup_codes (code_hash, expires_at) VALUES (?, ?)').run(hash, expiresAt),
    takeSetupCode(hash, now) {
      sql('DELETE FROM setup_codes WHERE expires_at <= ?').run(now);
      return sql('DELETE FROM setup_codes WHERE code_hash = ?').run(hash).changes === 1;
    },
  };
}
