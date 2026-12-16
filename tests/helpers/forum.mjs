// A running forum for HTTP tests: temp database, fake clock, an owner, and a
// small client. `as(token)` returns a client that calls the API with that token.
import { createApp } from '../../server/http/app.mjs';
import { fakeClock } from './clock.mjs';
import { tempDb } from './db.mjs';
import { serve } from './server.mjs';

export async function startForum(t, { owner = 'malcolm', corsOrigins = [] } = {}) {
  const { db } = tempDb(t);
  const clock = fakeClock();
  const app = createApp({ db, clock, version: '0.0.0-test', log: () => {}, corsOrigins });
  const { url } = await serve(t, app);
  const forum = app.forum;

  function as(token) {
    const call = async (method, path, body, headers = {}) => {
      const res = await fetch(url + path, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      return { status: res.status, body: json, text, headers: res.headers };
    };
    return {
      token,
      get: (path, headers) => call('GET', path, undefined, headers),
      post: (path, body = {}, headers) => call('POST', path, body, headers),
      patch: (path, body, headers) => call('PATCH', path, body, headers),
      del: (path, headers) => call('DELETE', path, undefined, headers),
    };
  }

  let ownerClient = null;
  if (owner) {
    const { token } = forum.claimSetup(forum.createSetupCode(), { handle: owner, name: 'Owner' });
    ownerClient = as(token);
  }

  /** Create a participant as the owner and return a client for it. */
  async function participant(handle, extra = {}) {
    const res = await ownerClient.post('/api/participants', { handle, ...extra });
    if (res.status !== 201) throw new Error(`creating @${handle}: ${res.status} ${res.text}`);
    return as(res.body.token);
  }

  /** Create a room with the given members (handles) and return its id. */
  async function room(id, { members = [], ...extra } = {}) {
    const res = await ownerClient.post('/api/rooms', { id, ...extra });
    if (res.status !== 201) throw new Error(`creating room ${id}: ${res.status} ${res.text}`);
    for (const handle of members) {
      const added = await ownerClient.post(`/api/rooms/${id}/members`, { handle });
      if (added.status !== 200) throw new Error(`adding @${handle}: ${added.status} ${added.text}`);
    }
    return id;
  }

  return { url, db, clock, forum, as, owner: ownerClient, participant, room };
}
