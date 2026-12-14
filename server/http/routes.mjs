// The HTTP API: one table of routes. The router, /api/openapi.json and the
// docs tests all read this table, so the API and its description can't drift.
import { fail } from '../core/errors.mjs';
import { idParam, readJson, timeoutParam } from './request.mjs';

const json = (value, status = 200) => ({ status, json: value });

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

  // Messages
  {
    method: 'GET', path: '/api/rooms/:room/messages', who: 'member',
    summary: 'Read the transcript, oldest first. Without after/before: the newest messages. Query: after, before, limit (max 200), mentions=me, meta.<key>=<value>.',
    handler: ({ forum, actor, params, query }) => json(forum.listMessages(actor, params.room, query)),
  },
  {
    method: 'POST', path: '/api/rooms/:room/messages', who: 'member',
    summary: 'Post a message. @handles in the body are resolved as mentions. The response gives notes such as mentions that reached nobody.',
    body: '{"body": "...", "type"?: "question", "replyTo"?: 12, "meta"?: {"task": "SC-273"}, "mentions"?: ["firmware"]}',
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
    summary: 'Server-Sent Events: "message", "room" and "members" events. Resumes after Last-Event-ID or ?after=<id>.',
    handler: ({ forum, actor, params, query, req, res }) => {
      const after = idParam(req.headers['last-event-id'] ?? query.get('after'), 'after');
      let started = false;
      const send = (event) => {
        if (!started) start();
        const id = event.type === 'message' ? `id: ${event.message.id}\n` : '';
        const data = event.type === 'message' ? event.message : event.type === 'room' ? event.room : event.type === 'members' ? event.members : { reason: event.reason };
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
