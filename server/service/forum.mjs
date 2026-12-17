// The forum's operations. Each takes the acting participant first, checks it
// may do this, applies the core rules and uses the store. The HTTP API, the
// MCP server and the CLI are all layers over these (DESIGN.md section 8).
import { EventEmitter } from 'node:events';
import {
  AUTONOMY, chainAfterExtend, chainAfterPost, checkLeaseSeconds, deliveryStateFor, leaseExpiry, presenceOf,
} from '../core/autonomy.mjs';
import { fail } from '../core/errors.mjs';
import {
  DEFAULT_SETTINGS, LIMITS, authorityOf, checkHandle, checkKeys, checkMeta, checkPost, checkRoomId, checkText,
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

  const roomInfo = (r) => ({ id: r.id, title: r.title, brief: r.brief, scope: r.scope, state: r.state });

  const roomView = (r) => ({
    id: r.id, title: r.title, brief: r.brief, scope: r.scope, state: r.state,
    settings: { ...DEFAULT_SETTINGS, ...JSON.parse(r.settings) },
    lastMessageId: store.lastMessageId(r.id), removedMessages: store.removedCount(r.id), createdAt: iso(r.created_at),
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
      thread: m.thread_id,
      chain: m.chain_id,
      meta: JSON.parse(m.meta),
      decision: m.decision,
      removed: m.removed_at === null || m.removed_at === undefined ? null : iso(m.removed_at),
      createdAt: iso(m.created_at),
    };
  }

  const threadView = (t) => ({
    id: t.id, room: t.room_id, title: t.title, task: t.task, state: t.state, general: t.general === 1,
    messages: t.message_count, lastMessageId: t.last_message_id, createdAt: iso(t.created_at),
  });

  const chainView = (c) => ({ id: c.id, room: c.room_id, hops: c.hops, maxHops: c.max_hops, state: c.state });
  const toChain = (c) => ({ hops: c.hops, maxHops: c.max_hops, state: c.state });

  const deliveryView = (d) => ({
    id: d.id, room: d.room_id, participant: store.participantById(d.participant_id)?.handle ?? null, message: d.message_id,
    state: d.state, leaseUntil: d.lease_until === null ? null : iso(d.lease_until), attempts: d.attempts, createdAt: iso(d.created_at),
  });

  // Presence is kept in memory (ADR-009): open next/wait calls and when the last one ended, per participant.
  const polls = new Map();
  const pollState = (id) => polls.get(id) ?? { open: 0, lastAt: null };

  function presence(m, roomId) {
    if (m.role === 'owner') return null;
    const { open, lastAt } = pollState(m.id);
    return presenceOf({
      status: m.status, polls: open, lastPollAt: lastAt, now: clock.now(),
      claimed: store.liveClaims(m.id, roomId, clock.now()),
    });
  }

  const memberView = (m, roomId) => ({
    handle: m.handle, name: m.name, kind: m.kind, role: m.role, status: m.status, presence: presence(m, roomId),
  });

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
  const emitMembers = (roomId) => emit(roomId, { type: 'members', members: store.members(roomId).map((m) => memberView(m, roomId)) });
  const emitAttention = (roomId) => emit(roomId, { type: 'attention' });
  const emitThreads = (roomId) => emit(roomId, { type: 'threads', threads: store.threads(roomId).map(threadView) });

  /** A thread's task, from a request: a short string, or null for none ("" clears it too). */
  function checkTask(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') fail(400, 'invalid', '"task" must be a string such as "SC-273", or null for none.');
    const task = value.trim();
    if (task.length > LIMITS.metaValueChars) fail(400, 'invalid', `"task" is ${task.length} characters; the limit is ${LIMITS.metaValueChars}.`);
    return task || null;
  }

  function roomThread(roomId, threadId) {
    const t = store.thread(threadId);
    if (!t || t.room_id !== roomId) fail(404, 'not_found', `There is no thread ${threadId} in room "${roomId}".`);
    return t;
  }

  /** The thread a post goes in: its parent's (a reply never changes thread), the one it names, or General. */
  function threadFor(roomId, parent, named) {
    if (parent) {
      if (named !== null && named !== parent.thread_id) {
        fail(400, 'invalid', `#${parent.id} is in thread ${parent.thread_id}: a reply stays in the thread of the message it answers. Leave out "thread".`);
      }
      return store.thread(parent.thread_id);
    }
    if (named === null) return store.generalThread(roomId);
    const t = store.thread(named);
    if (!t || t.room_id !== roomId) {
      fail(400, 'invalid', `"thread" ${named} is not a thread in room "${roomId}". GET /api/rooms/${roomId}/threads lists them.`);
    }
    return t;
  }

  const inOpenThread = (m) => store.thread(m.thread_id)?.state !== 'closed';
  /** Wakes the participants' open `next` calls so they look again. */
  const wake = (ids) => {
    for (const id of new Set(ids)) events.emit(`participant:${id}`);
  };

  /** Resolves after `ms`, on the event `key`, or when `signal` aborts, whichever is first. */
  function waitFor(key, ms, signal) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        events.off(key, done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      events.on(key, done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  function pollStart(actor) {
    const before = pollState(actor.id);
    polls.set(actor.id, { open: before.open + 1, lastAt: clock.now() });
    const wasListening = before.open > 0 || (before.lastAt !== null && clock.now() - before.lastAt < AUTONOMY.presenceWindowMs);
    if (!wasListening) for (const r of store.roomsOf(actor.id)) emitMembers(r.id);
  }

  // The owner's "Stop" on a member (ADR-010), also in memory: participant id -> Map(room id -> lapses at).
  const stops = new Map();

  /** Uses up a stop the owner asked for in this room (or any, for a next across rooms) and refuses the call. */
  function takeStop(actor, roomId) {
    const mine = stops.get(actor.id);
    if (!mine) return;
    const now = clock.now();
    const live = [...mine].filter(([r, until]) => until > now && (roomId === null || r === roomId)).map(([r]) => r);
    for (const [r, until] of [...mine]) if (until <= now || live.includes(r)) mine.delete(r);
    if (!mine.size) stops.delete(actor.id);
    if (live.length) {
      fail(409, 'stopped_by_owner', `The owner stopped you in room ${live.map((r) => `"${r}"`).join(', ')}. End your loop, tell your user, ` +
        "and don't run next again until they ask you to.");
    }
  }

  function pollEnd(actor) {
    const s = pollState(actor.id);
    polls.set(actor.id, { open: Math.max(0, s.open - 1), lastAt: clock.now() });
  }

  /** Posts a system notice in a chain. System notices count no hops and notify nobody. */
  function postSystem(roomId, chainId, replyTo, body) {
    const id = store.insertMessage({
      roomId, threadId: store.message(replyTo).thread_id, chainId, authorId: null, authority: 'system', body, type: 'notice', mentions: '[]', replyTo, meta: '{}', createdAt: clock.now(),
    });
    emit(roomId, { type: 'message', message: messageView(store.message(id)) });
  }

  function ownDelivery(actor, id) {
    const d = store.delivery(id);
    if (!d || d.participant_id !== actor.id) fail(404, 'not_found', `You have no delivery ${id}.`);
    return d;
  }

  function anyDelivery(id) {
    const d = store.delivery(id);
    if (!d) fail(404, 'not_found', `There is no delivery ${id}.`);
    return d;
  }

  const GONE = {
    done: 'This delivery is already done.',
    cancelled: 'This delivery was cancelled: the owner stopped its chain, or muted or removed you. Call next for the next one.',
    failed: 'This delivery failed after too many expired leases. The owner can retry it.',
    pending: 'Your lease on this delivery ran out, so it went back in the queue. Call next to claim it again.',
    held: 'This delivery is held until the owner extends its chain.',
  };

  /** A claimed delivery as a self-contained item for an agent: message, room, instructions and recent chain. */
  function itemView(d) {
    const m = store.message(d.message_id);
    const chain = store.chain(m.chain_id);
    const p = store.participantById(d.participant_id);
    return {
      delivery: deliveryView(d),
      message: messageView(m),
      room: roomInfo(store.room(d.room_id)),
      thread: threadView(store.thread(m.thread_id)),
      instructions: p.instructions,
      chain: { ...chainView(chain), context: store.chainBefore(m.chain_id, m.id, AUTONOMY.chainContext).map(messageView) },
    };
  }

  const openItem = (d) => ({ delivery: deliveryView(d), message: messageView(store.message(d.message_id)) });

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
        deliveries: {
          pending: store.countDeliveries(actor.id, null, 'pending'),
          claimed: store.countDeliveries(actor.id, null, 'claimed'),
          held: store.countDeliveries(actor.id, null, 'held'),
        },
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
        store.cancelFor(p.id, null, clock.now());
      });
      wake([p.id]);
      for (const r of rooms) {
        emitMembers(r.id);
        emitAttention(r.id);
      }
      return { deleted: p.handle };
    },

    // Rooms ---------------------------------------------------------------------

    listRooms(actor) {
      const rows = actor.role === 'owner' ? store.rooms() : store.roomsOf(actor.id);
      return rows.map((r) => ({
        ...roomView(r),
        membership: store.membership(r.id, actor.id)?.status ?? null,
        deliveries: { pending: store.countDeliveries(actor.id, r.id, 'pending'), claimed: store.countDeliveries(actor.id, r.id, 'claimed') },
      }));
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
        store.insertThread({ roomId: id, title: 'General', task: null, general: true, createdAt: clock.now() });
        store.setMembership(id, actor.id, 'active');
      });
      return api.getRoom(actor, id);
    },

    getRoom(actor, roomId) {
      const { room } = access(actor, roomId);
      return { ...room, members: store.members(roomId).map((m) => memberView(m, roomId)), threads: store.threads(roomId).map(threadView) };
    },

    // Threads (section 4.6) ------------------------------------------------------

    listThreads(actor, roomId) {
      access(actor, roomId);
      return { threads: store.threads(roomId).map(threadView) };
    },

    createThread(actor, roomId, input) {
      requireOwner(actor);
      access(actor, roomId);
      checkKeys(input, ['title', 'task'], '{"title": "...", "task"?: "SC-273"}');
      const title = checkText(input.title, 'title', LIMITS.titleChars, { required: true }).trim();
      const id = store.insertThread({ roomId, title, task: checkTask(input.task), general: false, createdAt: clock.now() });
      emitThreads(roomId);
      return { thread: threadView(store.thread(id)) };
    },

    /** Rename, set or clear the task, close or reopen. Closing cancels the open deliveries of the thread's messages. */
    updateThread(actor, roomId, threadId, input) {
      requireOwner(actor);
      access(actor, roomId);
      checkKeys(input, ['title', 'task', 'state'], '{"title"?, "task"?: "SC-273"|null, "state"?: "open"|"closed"}');
      const t = roomThread(roomId, threadId);
      const title = input.title === undefined ? t.title : checkText(input.title, 'title', LIMITS.titleChars, { required: true }).trim();
      const task = input.task === undefined ? t.task : checkTask(input.task);
      const state = input.state ?? t.state;
      if (state !== 'open' && state !== 'closed') fail(400, 'invalid', '"state" must be "open" or "closed".');
      if (state === 'closed' && t.general) fail(400, 'invalid', "The General thread can't be closed: posts that name no thread go there.");
      const cancelled = store.transaction(() => {
        store.updateThread(t.id, { title, task, state });
        return state === 'closed' && t.state !== 'closed' ? store.cancelThread(t.id, clock.now()) : [];
      });
      wake(cancelled.map((r) => r.participant_id));
      if (cancelled.length) emitMembers(roomId);
      if (state !== t.state) emitAttention(roomId);
      emitThreads(roomId);
      return { thread: threadView(store.thread(t.id)), cancelled: cancelled.length };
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
      if (input.state !== undefined) wake(store.members(roomId).map((m) => m.id));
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
      store.transaction(() => {
        store.setMembership(roomId, p.id, status);
        if (status !== 'active') store.cancelFor(p.id, roomId, clock.now());
      });
      wake([p.id]);
      emitMembers(roomId);
      emitAttention(roomId);
      return api.getRoom(actor, roomId);
    },

    /**
     * Ends a member's listening loop (ADR-010): its open deliveries here are cancelled, and its next call (a waiting
     * one at once) is refused with 409 stopped_by_owner, once. Membership is unchanged. A member that is not listening
     * has no loop to end, and a stop nobody picks up within a lease lapses.
     */
    stopMember(actor, roomId, handle) {
      requireOwner(actor);
      const { room } = access(actor, roomId);
      const p = participantOrFail(handle);
      if (p.role === 'owner') fail(400, 'invalid', 'The owner cannot be stopped.');
      const m = store.members(roomId).find((x) => x.id === p.id);
      if (!m) fail(404, 'not_found', `@${handle} is not a member of room "${roomId}".`);
      const now = clock.now();
      const before = presence(m, roomId);
      const cancelled = store.cancelFor(p.id, roomId, now);
      const counted = `${cancelled} open message${cancelled === 1 ? '' : 's'} cancelled`;
      let note;
      if (before === 'listening' || before === 'working') {
        if (!stops.has(p.id)) stops.set(p.id, new Map());
        stops.get(p.id).set(roomId, now + room.settings.leaseSeconds * 1000 + AUTONOMY.presenceWindowMs);
        note = `@${p.handle}: ${counted}. Its next call ends its loop.`;
      } else {
        note = `@${p.handle}: ${counted}. It was not listening, so there was no loop to end.`;
      }
      wake([p.id]);
      emitMembers(roomId);
      emitAttention(roomId);
      return { ...api.getRoom(actor, roomId), notes: [note] };
    },

    // Messages ------------------------------------------------------------------

    listMessages(actor, roomId, params) {
      access(actor, roomId);
      const q = parseMessageQuery(params);
      const { rows, hasMore } = store.messages(roomId, {
        after: q.after, before: q.before, limit: q.limit, mentionsOf: q.mentionsMe ? actor.id : null, chainId: q.chain, threadId: q.thread,
        meta: q.meta,
      });
      return { messages: rows.map(messageView), hasMore };
    },

    postMessage(actor, roomId, input) {
      api.sweep();
      const { room, membership } = access(actor, roomId);
      const refusal = postRefusal(room, actor, membership);
      if (refusal) throw refusal;
      const post = checkPost(input, { ...room.settings, requiredMeta: [] }); // required meta: once the thread's task is known
      const authority = authorityOf(actor);
      const now = clock.now();
      const notes = [];

      // A reply joins the chain of the message it answers. An agent that holds a claim here and forgets replyTo
      // is taken to be answering the message it claimed most recently: the one next last showed it (section 4.2),
      // unless the post names another thread.
      let replyTo = post.replyTo;
      if (replyTo !== null && store.message(replyTo)?.room_id !== roomId) {
        fail(400, 'invalid', `"replyTo" ${replyTo} is not a message in room "${roomId}".`);
      }
      if (replyTo === null && actor.role !== 'owner') {
        const claim = store.latestClaim(actor.id, roomId);
        if (claim && (post.thread === null || store.message(claim.message_id).thread_id === post.thread)) {
          replyTo = claim.message_id;
          notes.push(`No replyTo was given, so this was posted as a reply to #${replyTo}, the message you claimed most recently.`);
        }
      }
      const parent = replyTo === null ? null : store.message(replyTo);
      const thread = threadFor(roomId, parent, post.thread);
      if (thread.state === 'closed') {
        fail(409, 'thread_closed', `Thread "${thread.title}" is closed, so nobody can post in it. The owner can reopen it.`);
      }
      // A thread's task is the default meta.task of what is posted in it (ADR-011).
      post.meta = checkMeta(thread.task && post.meta.task === undefined ? { task: thread.task, ...post.meta } : post.meta,
        room.settings.requiredMeta);
      const chainRow = parent?.chain_id ? store.chain(parent.chain_id) : null;
      const chain = chainAfterPost(
        chainRow ? toChain(chainRow) : { hops: 0, maxHops: room.settings.maxChainHops, state: 'open' }, authority,
      );

      const members = store.members(roomId);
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

      const { id, chainId, released, delivered, completed } = store.transaction(() => {
        const chainId = chainRow ? chainRow.id : store.insertChain({ roomId, maxHops: room.settings.maxChainHops, createdAt: now });
        store.updateChain(chainId, chain);
        const id = store.insertMessage({
          roomId, threadId: thread.id, chainId, authorId: actor.id, authority, body: post.body, type: post.type, mentions: JSON.stringify(mentionIds),
          replyTo, meta: JSON.stringify(post.meta), decision: post.type === 'proposal' && authority === 'member' ? 'pending' : null,
          createdAt: now,
        });
        const completed = replyTo === null ? 0 : store.completeFor(actor.id, replyTo, now);
        const released = chain.released ? store.releaseHeld(chainId, now).map((r) => r.participant_id) : [];
        const delivered = [];
        for (const pid of mentionIds) {
          const m = members.find((x) => x.id === pid);
          const state = deliveryStateFor(m, { type: post.type, hold: chain.hold, settings: room.settings });
          if (state) {
            store.insertDelivery({ roomId, participantId: pid, messageId: id, state, now });
            delivered.push({ m, state });
          }
        }
        return { id, chainId, released, delivered, completed };
      });

      const held = delivered.filter((d) => d.state === 'held').map((d) => `@${d.m.handle}`);
      if (held.length) {
        notes.push(`This reply chain has reached its limit of ${chain.maxHops} posts without the owner, so ${held.join(', ')} ` +
          'will get this when the owner extends it. Wait for the owner; don\'t repost.');
      }
      for (const { m, state } of delivered) {
        if (state === 'pending' && m.kind === 'agent' && presence(m, roomId) === 'offline') {
          notes.push(`@${m.handle} is offline; it will see this when it next checks.`);
        }
      }

      const message = messageView(store.message(id));
      emit(roomId, { type: 'message', message });
      wake([...released, ...delivered.filter((d) => d.state === 'pending').map((d) => d.m.id)]);
      if (completed || delivered.length || released.length || chain.state !== 'open' || message.decision) emitAttention(roomId);
      if (completed) emitMembers(roomId);
      return { message, chain: chainView(store.chain(chainId)), notes };
    },

    // Deliveries (sections 4.2 and 4.5) -------------------------------------------

    /** Expired leases go back in the queue, or fail after too many attempts (with a notice in the chain). */
    sweep() {
      const now = clock.now();
      const expired = store.expiredClaims(now);
      if (!expired.length) return;
      for (const d of expired) {
        const state = leaseExpiry(d);
        store.setDeliveryState(d.id, state, now);
        if (state === 'failed') {
          const m = store.message(d.message_id);
          const who = store.participantById(d.participant_id)?.handle;
          postSystem(d.room_id, m.chain_id, m.id,
            `@${who} claimed #${m.id} ${d.attempts} times without finishing it, so it is marked failed. The owner can retry or cancel it.`);
        } else {
          wake([d.participant_id]);
        }
        emitMembers(d.room_id);
        emitAttention(d.room_id);
      }
    },

    /**
     * Claims the actor's oldest pending delivery (in one room, or any), waiting up to timeoutMs for one. Resolves to
     * the item, to null when none arrived in time, or to undefined if `signal` aborted.
     */
    async next(actor, { room: roomId = null, timeoutMs, leaseSeconds, signal }) {
      if (actor.role === 'observer') fail(403, 'read_only', 'Your token is read-only (observer): it gets no deliveries.');
      if (actor.role === 'owner') fail(400, 'invalid', "The owner's deliveries are the inbox in the web UI (GET /api/deliveries); next is for agents.");
      if (leaseSeconds !== undefined) checkLeaseSeconds(leaseSeconds, 0);
      if (roomId !== null) access(actor, roomId);
      const deadline = Date.now() + timeoutMs;
      pollStart(actor);
      try {
        for (;;) {
          if (signal?.aborted) return undefined;
          api.sweep();
          const self = store.participantById(actor.id);
          if (!self || self.deleted_at !== null) fail(401, 'unauthorized', 'This participant was deleted.');
          if (roomId !== null) {
            const { room, membership } = access(self, roomId);
            const refusal = postRefusal(room, self, membership);
            if (refusal) throw refusal;
          }
          takeStop(actor, roomId);
          const d = store.nextPending(actor.id, roomId);
          if (d) {
            const settings = roomView(store.room(d.room_id)).settings;
            const lease = checkLeaseSeconds(leaseSeconds, settings.leaseSeconds);
            const now = clock.now();
            store.claim(d.id, now + lease * 1000, now);
            emitMembers(d.room_id);
            emitAttention(d.room_id);
            return itemView(store.delivery(d.id));
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) return null;
          await waitFor(`participant:${actor.id}`, remaining, signal);
        }
      } finally {
        pollEnd(actor);
      }
    },

    /** The actor's open deliveries (for the owner: its inbox), oldest first. */
    listDeliveries(actor, { room = null } = {}) {
      if (room !== null) access(actor, room);
      return { deliveries: store.openDeliveries(actor.id, room).map(openItem) };
    },

    /** Completes one of the actor's deliveries without replying ("nothing to add", or the owner dismissing it). */
    finishDelivery(actor, id) {
      api.sweep();
      const d = ownDelivery(actor, id);
      if (d.state === 'done') return { delivery: deliveryView(d) };
      if (!['pending', 'held', 'claimed'].includes(d.state)) fail(409, 'not_open', GONE[d.state]);
      store.setDeliveryState(d.id, 'done', clock.now());
      emitMembers(d.room_id);
      emitAttention(d.room_id);
      return { delivery: deliveryView(store.delivery(id)) };
    },

    renewDelivery(actor, id, input = {}) {
      api.sweep();
      checkKeys(input, ['leaseSeconds'], '{"leaseSeconds"?: 900}');
      const d = ownDelivery(actor, id);
      if (d.state !== 'claimed') fail(409, 'not_claimed', GONE[d.state]);
      const lease = checkLeaseSeconds(input.leaseSeconds, roomView(store.room(d.room_id)).settings.leaseSeconds);
      store.renew(d.id, clock.now() + lease * 1000, clock.now());
      return { delivery: deliveryView(store.delivery(id)) };
    },

    releaseDelivery(actor, id) {
      api.sweep();
      const d = ownDelivery(actor, id);
      if (d.state !== 'claimed') fail(409, 'not_claimed', GONE[d.state]);
      store.release(d.id, clock.now());
      wake([actor.id]);
      emitMembers(d.room_id);
      emitAttention(d.room_id);
      return { delivery: deliveryView(store.delivery(id)) };
    },

    /** Owner: put a failed delivery back in the queue, with its attempts reset. */
    retryDelivery(actor, id) {
      requireOwner(actor);
      const d = anyDelivery(id);
      if (d.state !== 'failed') fail(409, 'not_failed', 'Only a failed delivery can be retried.');
      store.retry(d.id, clock.now());
      wake([d.participant_id]);
      emitAttention(d.room_id);
      return { delivery: deliveryView(store.delivery(id)) };
    },

    /** Owner: cancel any delivery that is still open or failed. */
    cancelDelivery(actor, id) {
      requireOwner(actor);
      const d = anyDelivery(id);
      if (!['pending', 'held', 'claimed', 'failed'].includes(d.state)) fail(409, 'not_open', GONE[d.state]);
      store.setDeliveryState(d.id, 'cancelled', clock.now());
      emitMembers(d.room_id);
      emitAttention(d.room_id);
      return { delivery: deliveryView(store.delivery(id)) };
    },

    // The owner's controls (sections 4.3, 4.4 and 5) ------------------------------

    /** What needs the owner: its inbox, chains waiting at their hop limit, proposals and failed deliveries. */
    attention(actor, { room = null } = {}) {
      requireOwner(actor);
      if (room !== null) access(actor, room);
      const inRoom = (roomId) => room === null || roomId === room;
      return {
        inbox: store.openDeliveries(actor.id, room).map(openItem),
        chains: store.waitingChains().filter((c) => inRoom(c.room_id) && inOpenThread(store.lastInChain(c.id))).map((c) => ({
          ...chainView(c), held: store.heldCount(c.id), last: messageView(store.lastInChain(c.id)),
        })),
        proposals: store.pendingProposals().filter((m) => inRoom(m.room_id) && inOpenThread(m)).map(messageView),
        failed: store.failedDeliveries().filter((d) => inRoom(d.room_id) && inOpenThread(store.message(d.message_id))).map(openItem),
      };
    },

    extendChain(actor, roomId, chainId, input = {}) {
      requireOwner(actor);
      const { room } = access(actor, roomId);
      checkKeys(input, ['hops'], '{"hops"?: 8}');
      const c = store.chain(chainId);
      if (!c || c.room_id !== roomId) fail(404, 'not_found', `There is no chain ${chainId} in room "${roomId}".`);
      const more = input.hops ?? room.settings.maxChainHops;
      const next = chainAfterExtend(toChain(c), more);
      const released = store.transaction(() => {
        store.updateChain(c.id, next);
        return store.releaseHeld(c.id, clock.now()).map((r) => r.participant_id);
      });
      postSystem(roomId, c.id, store.lastInChain(c.id).id, `The owner allowed ${more} more posts in this reply chain.`);
      wake(released);
      emitAttention(roomId);
      return { chain: chainView(store.chain(c.id)), released: released.length };
    },

    stopChain(actor, roomId, chainId) {
      requireOwner(actor);
      access(actor, roomId);
      const c = store.chain(chainId);
      if (!c || c.room_id !== roomId) fail(404, 'not_found', `There is no chain ${chainId} in room "${roomId}".`);
      const cancelled = store.transaction(() => {
        store.updateChain(c.id, { ...toChain(c), state: 'stopped' });
        return store.cancelChain(c.id, clock.now()).length;
      });
      postSystem(roomId, c.id, store.lastInChain(c.id).id, 'The owner stopped this reply chain. Replies to it are refused.');
      emitMembers(roomId);
      emitAttention(roomId);
      return { chain: chainView(store.chain(c.id)), cancelled };
    },

    /**
     * Owner: remove a message (ADR-014). Its body and meta are wiped and it stays as a placeholder ("removed"), so
     * replies and numbering hold. Deliveries of it that nobody has claimed are cancelled; claimed ones are left to
     * finish. Removing it again changes nothing.
     */
    removeMessage(actor, roomId, messageId) {
      requireOwner(actor);
      access(actor, roomId);
      const m = store.message(messageId);
      if (!m || m.room_id !== roomId) fail(404, 'not_found', `There is no message ${messageId} in room "${roomId}".`);
      if (m.removed_at) return { message: messageView(m), cancelled: 0 };
      const cancelled = store.transaction(() => {
        store.removeMessage(m.id, clock.now());
        return store.cancelMessage(m.id, clock.now());
      });
      const view = messageView(store.message(m.id));
      wake(cancelled.map((r) => r.participant_id));
      emit(roomId, { type: 'removed', message: view });
      if (cancelled.length) emitMembers(roomId);
      emitAttention(roomId);
      return { message: view, cancelled: cancelled.length };
    },

    /**
     * Approve or reject a proposal. The decision is posted in its chain as an owner message mentioning the proposer,
     * so it reaches the proposer through next with owner authority (section 5).
     */
    decideProposal(actor, roomId, messageId, decision, input = {}) {
      requireOwner(actor);
      access(actor, roomId);
      checkKeys(input, ['note'], '{"note"?: "..."}');
      const note = checkText(input.note ?? '', 'note', LIMITS.textChars);
      const m = store.message(messageId);
      if (!m || m.room_id !== roomId) fail(404, 'not_found', `There is no message ${messageId} in room "${roomId}".`);
      if (m.removed_at) fail(409, 'message_removed', `Message #${messageId} was removed by the owner.`);
      if (m.decision !== 'pending') fail(409, 'not_pending', `Message #${messageId} is not a proposal waiting for a decision.`);
      const proposer = store.participantById(m.author_id);
      const verdict = decision === 'approved' ? 'approved your proposal' : 'rejected your proposal; don\'t go ahead with it';
      const body = `@${proposer.handle} The owner ${verdict} (#${m.id}).${note.trim() ? `\n\n${note.trim()}` : ''}`;
      store.setDecision(m.id, decision);
      let posted;
      try {
        posted = api.postMessage(actor, roomId, {
          body, type: 'decision', replyTo: m.id, meta: { ...JSON.parse(m.meta), decision },
        });
      } catch (err) {
        store.setDecision(m.id, 'pending');
        throw err;
      }
      emitAttention(roomId);
      return { proposal: messageView(store.message(m.id)), decision: posted.message, notes: posted.notes };
    },

    /**
     * Messages after `after` (default: now). Resolves at once if there are some, else on the room's next event
     * or after timeoutMs, whichever is first. Resolves to null if `signal` aborts first.
     */
    async waitForMessages(actor, roomId, { after = null, timeoutMs, signal }) {
      access(actor, roomId);
      if (actor.role === 'owner') return api.waitForMessagesNow(actor, roomId, { after, timeoutMs, signal });
      pollStart(actor);
      try {
        return await api.waitForMessagesNow(actor, roomId, { after, timeoutMs, signal });
      } finally {
        pollEnd(actor);
      }
    },

    waitForMessagesNow(actor, roomId, { after, timeoutMs, signal }) {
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
        const onEvent = (event) => {
          if (event?.type !== 'attention') done(collect());
        };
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
