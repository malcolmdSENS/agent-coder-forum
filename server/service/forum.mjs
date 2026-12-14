// The forum's operations. Each takes the acting participant first, checks it
// may do this, applies the core rules and uses the store. The HTTP API, the
// MCP server and the CLI are all layers over these (DESIGN.md section 8).
import { EventEmitter } from 'node:events';
import { fail } from '../core/errors.mjs';
import {
  DEFAULT_SETTINGS, LIMITS, authorityOf, checkHandle, checkKeys, checkPost, checkRoomId, checkText,
  createRateLimiter, mergeSettings, parseMessageQuery, postRefusal,
} from '../core/rules.mjs';
import { createStore } from '../store/forum-store.mjs';
import { hashSecret, newSetupCode, newToken } from './tokens.mjs';

const SETUP_CODE_TTL_MS = 24 * 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

export function createForum({ db, clock }) {
  const store = createStore(db);
  const limiter = createRateLimiter(clock);
  const events = new EventEmitter();
  events.setMaxListeners(0);

  // ---- Presenting rows ------------------------------------------------------

  const participantView = (p) => ({
    handle: p.handle, name: p.name, kind: p.kind, role: p.role, instructions: p.instructions, createdAt: iso(p.created_at),
  });

  const roomView = (r) => ({
    id: r.id, title: r.title, brief: r.brief, scope: r.scope, state: r.state,
    settings: { ...DEFAULT_SETTINGS, ...JSON.parse(r.settings) },
    lastMessageId: store.lastMessageId(r.id), createdAt: iso(r.created_at),
  });

  function messageView(m) {
    const author = m.author_id === null ? null : store.participantById(m.author_id);
    return {
      id: m.id,
      room: m.room_id,
      author: author?.handle ?? null,
      authorName: author?.name ?? 'system',
      authority: m.authority,
      body: m.body,
      type: m.type,
      mentions: JSON.parse(m.mentions).map((id) => store.participantById(id)?.handle).filter(Boolean),
      replyTo: m.reply_to,
      meta: JSON.parse(m.meta),
      createdAt: iso(m.created_at),
    };
  }

  const memberView = (m) => ({ handle: m.handle, name: m.name, kind: m.kind, role: m.role, status: m.status });

  // ---- Access ---------------------------------------------------------------

  function requireOwner(actor) {
    if (actor.role !== 'owner') fail(403, 'owner_only', 'Only the owner can do this.');
  }

  /** The room and the actor's membership, if the actor may see the room. */
  function access(actor, roomId) {
    const row = store.room(roomId);
    if (!row) fail(404, 'not_found', `There is no room "${roomId}".`);
    const membership = store.membership(roomId, actor.id);
    if (actor.role !== 'owner' && (!membership || membership.status === 'removed')) {
      fail(403, 'not_a_member', `You are not a member of room "${roomId}". Ask the owner to add you.`);
    }
    return { row, room: roomView(row), membership };
  }

  function participantOrFail(handle) {
    const p = store.participantByHandle(handle);
    if (!p) fail(404, 'not_found', `There is no participant "@${handle}".`);
    return p;
  }

  const emit = (roomId, event) => events.emit(`room:${roomId}`, event);
  const emitMembers = (roomId) => emit(roomId, { type: 'members', members: store.members(roomId).map(memberView) });

  // ---- Operations -------------------------------------------------------------

  const api = {
    authenticate(token) {
      if (typeof token !== 'string' || token === '') return null;
      return store.participantByTokenHash(hashSecret(token)) ?? null;
    },

    me(actor) {
      const rooms = actor.role === 'owner' ? store.rooms() : store.roomsOf(actor.id);
      return {
        ...participantView(actor),
        rooms: rooms.map((r) => ({
          id: r.id, title: r.title, state: r.state,
          membership: store.membership(r.id, actor.id)?.status ?? null,
        })),
      };
    },

    // Owner setup ---------------------------------------------------------------

    ownerExists: () => store.owner() !== undefined,

    createSetupCode() {
      const code = newSetupCode();
      store.insertSetupCode(hashSecret(code), clock.now() + SETUP_CODE_TTL_MS);
      return code;
    },

    /** Use a setup code: create the owner, or give the existing owner a new token. */
    claimSetup(code, { handle, name } = {}) {
      return store.transaction(() => {
        if (typeof code !== 'string' || !store.takeSetupCode(hashSecret(code), clock.now())) {
          fail(403, 'invalid_code',
            'This setup link is invalid, used or expired. For a new one run: docker compose exec forum node server/admin.mjs owner-setup');
        }
        const token = newToken();
        const existing = store.owner();
        if (existing) {
          store.updateParticipant(existing.id, { tokenHash: hashSecret(token) });
          return { owner: participantView(existing), token, created: false };
        }
        checkHandle(handle);
        checkText(name, 'name', LIMITS.nameChars, { required: true });
        if (store.handleTaken(handle)) fail(409, 'conflict', `The handle "@${handle}" is taken.`);
        const id = store.insertParticipant({
          handle, name, kind: 'human', role: 'owner', tokenHash: hashSecret(token), instructions: '', createdAt: clock.now(),
        });
        return { owner: participantView(store.participantById(id)), token, created: true };
      });
    },

    // Participants --------------------------------------------------------------

    listParticipants(actor) {
      requireOwner(actor);
      return store.participants().map(participantView);
    },

    createParticipant(actor, input) {
      requireOwner(actor);
      checkKeys(input, ['handle', 'name', 'kind', 'role', 'instructions'], 'a participant');
      const handle = checkHandle(input.handle);
      const name = checkText(input.name ?? handle, 'name', LIMITS.nameChars, { required: true });
      const kind = input.kind ?? 'agent';
      if (kind === 'model') fail(400, 'invalid', 'Model participants (the forum calling a model API) arrive in v3. Create an agent instead.');
      if (kind !== 'agent' && kind !== 'human') fail(400, 'invalid', '"kind" must be "agent" or "human".');
      const role = input.role ?? 'member';
      if (role !== 'member' && role !== 'observer') fail(400, 'invalid', '"role" must be "member" or "observer".');
      const instructions = checkText(input.instructions ?? '', 'instructions', LIMITS.textChars);
      if (store.handleTaken(handle)) fail(409, 'conflict', `The handle "@${handle}" is taken (handles are never reused).`);
      const token = newToken();
      const id = store.insertParticipant({ handle, name, kind, role, tokenHash: hashSecret(token), instructions, createdAt: clock.now() });
      return { participant: participantView(store.participantById(id)), token };
    },

    updateParticipant(actor, handle, input) {
      requireOwner(actor);
      checkKeys(input, ['name', 'instructions', 'rotateToken'], 'participant changes');
      const p = participantOrFail(handle);
      const name = checkText(input.name, 'name', LIMITS.nameChars, { required: input.name !== undefined });
      const instructions = checkText(input.instructions, 'instructions', LIMITS.textChars);
      if (input.rotateToken !== undefined && typeof input.rotateToken !== 'boolean') fail(400, 'invalid', '"rotateToken" must be true or false.');
      const token = input.rotateToken ? newToken() : undefined;
      store.updateParticipant(p.id, { name, instructions, tokenHash: token && hashSecret(token) });
      const result = { participant: participantView(store.participantById(p.id)) };
      if (token) result.token = token;
      return result;
    },

    deleteParticipant(actor, handle) {
      requireOwner(actor);
      const p = participantOrFail(handle);
      if (p.role === 'owner') fail(400, 'invalid', 'The owner cannot be deleted.');
      const rooms = store.roomsOf(p.id);
      store.transaction(() => {
        store.updateParticipant(p.id, { tokenHash: null, deletedAt: clock.now() });
        store.removeFromAllRooms(p.id);
      });
      for (const r of rooms) emitMembers(r.id);
      return { deleted: p.handle };
    },

    // Rooms ---------------------------------------------------------------------

    listRooms(actor) {
      const rows = actor.role === 'owner' ? store.rooms() : store.roomsOf(actor.id);
      return rows.map((r) => ({ ...roomView(r), membership: store.membership(r.id, actor.id)?.status ?? null }));
    },

    createRoom(actor, input) {
      requireOwner(actor);
      checkKeys(input, ['id', 'title', 'brief', 'scope', 'settings'], 'a room');
      const id = checkRoomId(input.id);
      const title = checkText(input.title ?? id, 'title', LIMITS.titleChars, { required: true });
      const brief = checkText(input.brief ?? '', 'brief', LIMITS.textChars);
      const scope = checkText(input.scope ?? '', 'scope', LIMITS.textChars);
      const settings = mergeSettings(DEFAULT_SETTINGS, input.settings ?? {});
      if (store.room(id)) fail(409, 'conflict', `A room "${id}" already exists.`);
      store.transaction(() => {
        store.insertRoom({ id, title, brief, scope, settings: JSON.stringify(settings), createdAt: clock.now() });
        store.setMembership(id, actor.id, 'active');
      });
      return api.getRoom(actor, id);
    },

    getRoom(actor, roomId) {
      const { room } = access(actor, roomId);
      return { ...room, members: store.members(roomId).map(memberView) };
    },

    updateRoom(actor, roomId, input) {
      requireOwner(actor);
      const { room } = access(actor, roomId);
      checkKeys(input, ['title', 'brief', 'scope', 'state', 'settings'], 'room changes');
      const title = checkText(input.title, 'title', LIMITS.titleChars, { required: input.title !== undefined });
      const brief = checkText(input.brief, 'brief', LIMITS.textChars);
      const scope = checkText(input.scope, 'scope', LIMITS.textChars);
      if (input.state !== undefined && !['open', 'paused', 'archived'].includes(input.state)) {
        fail(400, 'invalid', '"state" must be "open", "paused" or "archived".');
      }
      const settings = input.settings === undefined ? undefined : JSON.stringify(mergeSettings(room.settings, input.settings));
      store.updateRoom(roomId, { title, brief, scope, state: input.state, settings });
      const updated = roomView(store.room(roomId));
      emit(roomId, { type: 'room', room: updated });
      return api.getRoom(actor, roomId);
    },

    addMember(actor, roomId, input) {
      requireOwner(actor);
      access(actor, roomId);
      checkKeys(input, ['handle'], '{"handle": "..."}');
      const p = participantOrFail(String(input.handle ?? '').replace(/^@/, ''));
      store.setMembership(roomId, p.id, 'active');
      emitMembers(roomId);
      return api.getRoom(actor, roomId);
    },

    setMemberStatus(actor, roomId, handle, status) {
      requireOwner(actor);
      access(actor, roomId);
      if (!['active', 'muted', 'removed'].includes(status)) fail(400, 'invalid', '"status" must be "active" or "muted".');
      const p = participantOrFail(handle);
      if (p.role === 'owner') fail(400, 'invalid', 'The owner cannot be muted or removed.');
      const current = store.membership(roomId, p.id);
      if (!current || current.status === 'removed') fail(404, 'not_found', `@${handle} is not a member of room "${roomId}".`);
      store.setMembership(roomId, p.id, status);
      emitMembers(roomId);
      return api.getRoom(actor, roomId);
    },

    // Messages ------------------------------------------------------------------

    listMessages(actor, roomId, params) {
      access(actor, roomId);
      const q = parseMessageQuery(params);
      const { rows, hasMore } = store.messages(roomId, {
        after: q.after, before: q.before, limit: q.limit, mentionsOf: q.mentionsMe ? actor.id : null, meta: q.meta,
      });
      return { messages: rows.map(messageView), hasMore };
    },

    postMessage(actor, roomId, input) {
      const { room, membership } = access(actor, roomId);
      const refusal = postRefusal(room, actor, membership);
      if (refusal) throw refusal;
      const post = checkPost(input, room.settings);

      if (post.replyTo !== null && store.message(post.replyTo)?.room_id !== roomId) {
        fail(400, 'invalid', `"replyTo" ${post.replyTo} is not a message in room "${roomId}".`);
      }

      const members = store.members(roomId);
      const notes = [];
      const mentionIds = [];
      const add = (m) => {
        if (m.id !== actor.id && !mentionIds.includes(m.id)) mentionIds.push(m.id);
      };
      for (const handle of post.mentions) {
        if (handle === 'all') {
          if (actor.role !== 'owner') fail(403, 'owner_only', 'Only the owner can mention @all. Mention the participants you need by handle.');
          members.filter((m) => m.status === 'active' && m.role !== 'observer').forEach(add);
          continue;
        }
        const m = members.find((x) => x.handle === handle);
        if (!m) notes.push(`@${handle} is not a member of this room, so it was not notified.`);
        else if (m.role === 'observer') notes.push(`@${handle} is a read-only observer, so it was not notified.`);
        else {
          if (m.status === 'muted') notes.push(`@${handle} is muted in this room.`);
          add(m);
        }
      }

      if (actor.role !== 'owner') {
        const wait = limiter.take(`${roomId}:${actor.id}`, room.settings.postsPerMinute);
        if (wait) {
          fail(429, 'slow_down',
            `You have reached this room's limit of ${room.settings.postsPerMinute} posts a minute. Wait ${wait} s before posting again.`,
            { retryAfter: wait });
        }
      }

      const id = store.insertMessage({
        roomId, authorId: actor.id, authority: authorityOf(actor), body: post.body, type: post.type,
        mentions: JSON.stringify(mentionIds), replyTo: post.replyTo, meta: JSON.stringify(post.meta), createdAt: clock.now(),
      });
      const message = messageView(store.message(id));
      emit(roomId, { type: 'message', message });
      return { message, notes };
    },

    /**
     * Messages after `after` (default: now). Resolves at once if there are some, else on the room's next event
     * or after timeoutMs, whichever is first. Resolves to null if `signal` aborts first.
     */
    waitForMessages(actor, roomId, { after = null, timeoutMs, signal }) {
      access(actor, roomId);
      const start = after ?? store.lastMessageId(roomId);
      const collect = () => {
        const { rows, hasMore } = store.messages(roomId, { after: start, limit: LIMITS.pageSize });
        const messages = rows.map(messageView);
        return {
          messages, hasMore,
          after: messages.length ? messages.at(-1).id : start,
          room: { state: roomView(store.room(roomId)).state },
        };
      };
      const now = collect();
      if (now.messages.length || timeoutMs <= 0) return Promise.resolve(now);
      return new Promise((resolve) => {
        const key = `room:${roomId}`;
        const done = (value) => {
          clearTimeout(timer);
          events.off(key, onEvent);
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onEvent = () => done(collect());
        const onAbort = () => done(null);
        const timer = setTimeout(onEvent, timeoutMs);
        events.on(key, onEvent);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },

    /**
     * Live events for a room: first the messages after `after` (if given), then each event as it happens.
     * Stops by itself if the actor loses access. Returns a function that unsubscribes.
     */
    subscribe(actor, roomId, { after = null }, send) {
      access(actor, roomId);
      if (after !== null) {
        let cursor = after;
        for (;;) {
          const { rows, hasMore } = store.messages(roomId, { after: cursor, limit: LIMITS.pageSize });
          for (const row of rows) send({ type: 'message', message: messageView(row) });
          if (rows.length) cursor = rows.at(-1).id;
          if (!hasMore) break;
        }
      }
      const key = `room:${roomId}`;
      const listener = (event) => {
        if (event.type === 'members' || event.type === 'room') {
          try {
            access(store.participantById(actor.id), roomId);
          } catch {
            send({ type: 'closed', reason: 'You no longer have access to this room.' });
            return off();
          }
        }
        send(event);
      };
      const off = () => events.off(key, listener);
      events.on(key, listener);
      return off;
    },
  };
  return api;
}
