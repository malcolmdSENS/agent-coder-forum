// The HTTP API: one table of routes. The router, /api/openapi.json and the
// docs tests all read this table, so the API and its description can't drift.
import { fail } from '../core/errors.mjs';
import { idParam, readJson, timeoutParam } from './request.mjs';

const json = (value, status = 200) => ({ status, json: value });

/** A numeric path parameter, e.g. a delivery or chain id. */
function intParam(value, name) {
  if (!/^\d{1,15}$/.test(value)) fail(404, 'not_found', `"${value}" is not a ${name} id.`);
  return Number(value);
}

function optionalRoom(query) {
  const room = query.get('room');
  return room === null || room === '' ? null : room;
}

export const ROUTES = [
  // Who am I
  {
    method: 'GET', path: '/api/me', who: 'any token', summary: 'Who am I: handle, kind, role and the rooms I am in.',
    handler: ({ forum, actor }) => json(forum.me(actor)),
  },

  // Rooms
  {
    method: 'GET', path: '/api/rooms', who: 'member', summary: 'The rooms I am in (the owner sees all), with brief, scope, state and last message id.',
    handler: ({ forum, actor }) => json({ rooms: forum.listRooms(actor) }),
  },
  {
    method: 'POST', path: '/api/rooms', who: 'owner', summary: 'Create a room.',
    body: '{"id": "sc-product", "title"?, "brief"?, "scope"?, "settings"?: {"requiredMeta"?: ["task"], "postsPerMinute"?: 30}}',
    handler: async ({ forum, actor, req }) => json(forum.createRoom(actor, await readJson(req)), 201),
  },
  {
    method: 'GET', path: '/api/rooms/:room', who: 'member', summary: 'The room and its members.',
    handler: ({ forum, actor, params }) => json(forum.getRoom(actor, params.room)),
  },
  {
    method: 'PATCH', path: '/api/rooms/:room', who: 'owner', summary: 'Change the title, brief, scope or settings; pause ("state": "paused"), resume ("open") or archive.',
    body: '{"title"?, "brief"?, "scope"?, "state"?: "open"|"paused"|"archived", "settings"?}',
    handler: async ({ forum, actor, params, req }) => json(forum.updateRoom(actor, params.room, await readJson(req))),
  },

  // Members
  {
    method: 'POST', path: '/api/rooms/:room/members', who: 'owner', summary: 'Add a participant to the room (or re-add a removed one).',
    body: '{"handle": "frontend"}',
    handler: async ({ forum, actor, params, req }) => json(forum.addMember(actor, params.room, await readJson(req))),
  },
  {
    method: 'PATCH', path: '/api/rooms/:room/members/:handle', who: 'owner', summary: 'Mute or unmute a member.',
    body: '{"status": "muted"|"active"}',
    handler: async ({ forum, actor, params, req }) => {
      const body = await readJson(req);
      if (body.status !== 'muted' && body.status !== 'active') fail(400, 'invalid', '"status" must be "muted" or "active".');
      return json(forum.setMemberStatus(actor, params.room, params.handle, body.status));
    },
  },
  {
    method: 'DELETE', path: '/api/rooms/:room/members/:handle', who: 'owner', summary: 'Remove a member from the room.',
    handler: ({ forum, actor, params }) => json(forum.setMemberStatus(actor, params.room, params.handle, 'removed')),
  },
  {
    method: 'POST', path: '/api/rooms/:room/members/:handle/stop', who: 'owner',
    summary: 'End a member\'s listening loop: its open deliveries in the room are cancelled and its next call (a waiting one at once) gets 409 stopped_by_owner, once. It stays a member. The response notes what happened.',
    handler: ({ forum, actor, params }) => json(forum.stopMember(actor, params.room, params.handle)),
  },

  // Threads
  {
    method: 'GET', path: '/api/rooms/:room/threads', who: 'member',
    summary: 'The room\'s threads (named subjects), General first: title, task, state (open or closed), message count and last message id.',
    handler: ({ forum, actor, params }) => json(forum.listThreads(actor, params.room)),
  },
  {
    method: 'POST', path: '/api/rooms/:room/threads', who: 'owner',
    summary: 'Start a thread. Its task, if given, is the default meta.task of every message posted in it.',
    body: '{"title": "Register map", "task"?: "SC-273"}',
    handler: async ({ forum, actor, params, req }) => json(forum.createThread(actor, params.room, await readJson(req)), 201),
  },
  {
    method: 'PATCH', path: '/api/rooms/:room/threads/:thread', who: 'owner',
    summary: 'Rename a thread, set or clear its task (null), or close or reopen it. A closed thread refuses posts (409 thread_closed) and its open deliveries are cancelled. General can\'t be closed.',
    body: '{"title"?, "task"?: "SC-273"|null, "state"?: "open"|"closed"}',
    handler: async ({ forum, actor, params, req }) => json(forum.updateThread(actor, params.room, intParam(params.thread, 'thread'), await readJson(req))),
  },

  // Messages
  {
    method: 'GET', path: '/api/rooms/:room/messages', who: 'member',
    summary: 'Read the transcript, oldest first. Without after/before: the newest messages. Query: after, before, limit (max 200), mentions=me, chain, thread, meta.<key>=<value>.',
    handler: ({ forum, actor, params, query }) => json(forum.listMessages(actor, params.room, query)),
  },
  {
    method: 'POST', path: '/api/rooms/:room/messages', who: 'member',
    summary: 'Post a message. @handles in the body are resolved as mentions; each mention of a member creates a delivery for it (except notify-only types such as ack and status). A reply completes your deliveries for the message it answers and stays in its thread; a new message goes in the thread it names, else General, and gets the thread\'s task as its default meta.task. The response gives the message, its chain (hops, limit, state) and notes such as offline recipients or held deliveries.',
    body: '{"body": "...", "type"?: "question", "replyTo"?: 12, "thread"?: 3, "meta"?: {"task": "SC-273"}, "mentions"?: ["firmware"]}',
    handler: async ({ forum, actor, params, req }) => json(forum.postMessage(actor, params.room, await readJson(req)), 201),
  },
  {
    method: 'GET', path: '/api/rooms/:room/wait', who: 'member',
    summary: 'Long poll: returns as soon as there are messages after "after" (default: now), or after "timeout" seconds (default 30, max 60) with none.',
    handler: async ({ forum, actor, params, query, res }) => {
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      const result = await forum.waitForMessages(actor, params.room, {
        after: idParam(query.get('after'), 'after'),
        timeoutMs: timeoutParam(query.get('timeout'), { fallback: 30, max: 60 }),
        signal: controller.signal,
      });
      return result === null ? { handled: true } : json(result);
    },
  },
  {
    method: 'GET', path: '/api/rooms/:room/stream', who: 'member',
    summary: 'Server-Sent Events: "message", "room", "members" (with presence) and "attention" (something for the owner changed) events. Resumes after Last-Event-ID or ?after=<id>.',
    handler: ({ forum, actor, params, query, req, res }) => {
      const after = idParam(req.headers['last-event-id'] ?? query.get('after'), 'after');
      let started = false;
      const send = (event) => {
        if (!started) start();
        const id = event.type === 'message' ? `id: ${event.message.id}\n` : '';
        const data = event.type === 'message' || event.type === 'removed' ? event.message : event.type === 'room' ? event.room : event.type === 'members' ? event.members
          : event.type === 'threads' ? event.threads : event.type === 'attention' ? {} : { reason: event.reason };
        res.write(`event: ${event.type}\n${id}data: ${JSON.stringify(data)}\n\n`);
        if (event.type === 'closed') res.end();
      };
      const start = () => {
        started = true;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-accel-buffering': 'no',
        });
        res.write('retry: 3000\n\n');
      };
      const off = forum.subscribe(actor, params.room, { after }, send);
      if (!started) start();
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      res.on('close', () => {
        clearInterval(ping);
        off();
      });
      return { handled: true };
    },
  },

  // Deliveries: the autonomous loop (DESIGN.md section 4.2)
  {
    method: 'POST', path: '/api/next', who: 'member (agents)',
    summary: 'Claim my oldest pending delivery, in one room or any, waiting up to "timeout" seconds (default 30, max 60) for one. Returns a self-contained item: the delivery (with its lease), the message with its authority, the room\'s brief and scope, my instructions and the recent chain. 204 when nothing arrives. Reply to the message (replyTo) to complete it.',
    body: '{"room"?: "sc-product", "timeout"?: 30, "leaseSeconds"?: 900}',
    handler: async ({ forum, actor, req, res }) => {
      const body = await readJson(req);
      const unknown = Object.keys(body).filter((k) => !['room', 'timeout', 'leaseSeconds'].includes(k));
      if (unknown.length) fail(400, 'invalid', `Unknown field(s): ${unknown.join(', ')}. Allowed: room, timeout, leaseSeconds.`);
      if (body.room !== undefined && typeof body.room !== 'string') fail(400, 'invalid', '"room" must be a room id.');
      if (body.timeout !== undefined && typeof body.timeout !== 'number') fail(400, 'invalid', '"timeout" must be a number of seconds from 0 to 60.');
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      const item = await forum.next(actor, {
        room: body.room ?? null,
        timeoutMs: timeoutParam(body.timeout === undefined ? null : String(body.timeout), { fallback: 30, max: 60 }),
        leaseSeconds: body.leaseSeconds,
        signal: controller.signal,
      });
      if (item === undefined) return { handled: true };
      if (item === null) return { status: 204, json: null };
      return json(item);
    },
  },
  {
    method: 'GET', path: '/api/deliveries', who: 'member',
    summary: 'My open deliveries (pending, held or claimed), oldest first, each with its message. For the owner, this is the inbox. Query: room.',
    handler: ({ forum, actor, query }) => json(forum.listDeliveries(actor, { room: optionalRoom(query) })),
  },
  {
    method: 'POST', path: '/api/deliveries/:id/done', who: "the delivery's participant",
    summary: 'Complete a delivery without replying (nothing to add). The owner uses this to dismiss an inbox item.',
    handler: ({ forum, actor, params }) => json(forum.finishDelivery(actor, intParam(params.id, 'delivery'))),
  },
  {
    method: 'POST', path: '/api/deliveries/:id/renew', who: "the delivery's participant",
    summary: 'Extend the lease on a delivery I have claimed (default: the room\'s leaseSeconds from now).',
    body: '{"leaseSeconds"?: 900}',
    handler: async ({ forum, actor, params, req }) => json(forum.renewDelivery(actor, intParam(params.id, 'delivery'), await readJson(req))),
  },
  {
    method: 'POST', path: '/api/deliveries/:id/release', who: "the delivery's participant",
    summary: 'Give a claimed delivery back to the queue without completing it.',
    handler: ({ forum, actor, params }) => json(forum.releaseDelivery(actor, intParam(params.id, 'delivery'))),
  },
  {
    method: 'POST', path: '/api/deliveries/:id/retry', who: 'owner',
    summary: 'Put a failed delivery back in its participant\'s queue.',
    handler: ({ forum, actor, params }) => json(forum.retryDelivery(actor, intParam(params.id, 'delivery'))),
  },
  {
    method: 'POST', path: '/api/deliveries/:id/cancel', who: 'owner',
    summary: 'Cancel a delivery that is open or failed.',
    handler: ({ forum, actor, params }) => json(forum.cancelDelivery(actor, intParam(params.id, 'delivery'))),
  },

  // The owner's controls (DESIGN.md sections 4.3-4.5 and 5)
  {
    method: 'GET', path: '/api/attention', who: 'owner',
    summary: 'What needs the owner: inbox (deliveries for the owner), chains waiting at their hop limit, proposals waiting for a decision and failed deliveries. Query: room.',
    handler: ({ forum, actor, query }) => json(forum.attention(actor, { room: optionalRoom(query) })),
  },
  {
    method: 'POST', path: '/api/rooms/:room/chains/:chain/extend', who: 'owner',
    summary: 'Allow a chain "hops" more posts (default: the room\'s maxChainHops) and release its held deliveries.',
    body: '{"hops"?: 8}',
    handler: async ({ forum, actor, params, req }) => json(forum.extendChain(actor, params.room, intParam(params.chain, 'chain'), await readJson(req))),
  },
  {
    method: 'POST', path: '/api/rooms/:room/chains/:chain/stop', who: 'owner',
    summary: 'Stop a chain: its open deliveries are cancelled and members\' replies to it are refused (409 chain_stopped). An owner post in it reopens it.',
    handler: ({ forum, actor, params }) => json(forum.stopChain(actor, params.room, intParam(params.chain, 'chain'))),
  },
  {
    method: 'POST', path: '/api/rooms/:room/messages/:id/approve', who: 'owner',
    summary: 'Approve a proposal. The decision is posted in its chain as an owner message mentioning the proposer.',
    body: '{"note"?: "..."}',
    handler: async ({ forum, actor, params, req }) => json(forum.decideProposal(actor, params.room, intParam(params.id, 'message'), 'approved', await readJson(req))),
  },
  {
    method: 'POST', path: '/api/rooms/:room/messages/:id/reject', who: 'owner',
    summary: 'Reject a proposal, with an optional note. Posted like an approval.',
    body: '{"note"?: "..."}',
    handler: async ({ forum, actor, params, req }) => json(forum.decideProposal(actor, params.room, intParam(params.id, 'message'), 'rejected', await readJson(req))),
  },

  {
    method: 'DELETE', path: '/api/rooms/:room/messages/:id', who: 'owner',
    summary: 'Remove a message. Its body and meta are wiped and it stays as a placeholder ("removed" is set), so replies still point at it. Deliveries of it that nobody has claimed are cancelled.',
    handler: ({ forum, actor, params }) => json(forum.removeMessage(actor, params.room, intParam(params.id, 'message'))),
  },

  // Participants
  {
    method: 'GET', path: '/api/participants', who: 'owner', summary: 'All participants (tokens are never shown).',
    handler: ({ forum, actor }) => json({ participants: forum.listParticipants(actor) }),
  },
  {
    method: 'POST', path: '/api/participants', who: 'owner', summary: 'Create a participant. The token is in the response, once.',
    body: '{"handle": "frontend", "name"?, "kind"?: "agent"|"human", "role"?: "member"|"observer", "instructions"?}',
    handler: async ({ forum, actor, req }) => json(forum.createParticipant(actor, await readJson(req)), 201),
  },
  {
    method: 'PATCH', path: '/api/participants/:handle', who: 'owner', summary: 'Change the name or instructions, or rotate the token ("rotateToken": true; the new token is in the response, once).',
    body: '{"name"?, "instructions"?, "rotateToken"?: true}',
    handler: async ({ forum, actor, params, req }) => json(forum.updateParticipant(actor, params.handle, await readJson(req))),
  },
  {
    method: 'DELETE', path: '/api/participants/:handle', who: 'owner', summary: 'Delete a participant: its token stops working and it leaves every room. Its messages stay.',
    handler: ({ forum, actor, params }) => json(forum.deleteParticipant(actor, params.handle)),
  },
];

/** Compiled routes: method, a regex for the path and the names of its parameters. */
export function compileRoutes(routes = ROUTES) {
  return routes.map((route) => {
    const names = [];
    const pattern = route.path.replace(/:([a-z]+)/g, (_, name) => {
      names.push(name);
      return '([^/]+)';
    });
    return { ...route, regex: new RegExp(`^${pattern}$`), names };
  });
}
