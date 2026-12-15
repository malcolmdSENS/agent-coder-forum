import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startForum } from '../helpers/forum.mjs';

async function setup(t) {
  const f = await startForum(t);
  const fe = await f.participant('frontend');
  await f.room('sc', { members: ['frontend'] });
  return { ...f, fe };
}

test('wait returns at once when there are newer messages', async (t) => {
  const { owner, fe } = await setup(t);
  const first = await owner.post('/api/rooms/sc/messages', { body: 'one' });
  await owner.post('/api/rooms/sc/messages', { body: 'two' });
  const res = await fe.get(`/api/rooms/sc/wait?after=${first.body.message.id}&timeout=5`);
  assert.deepEqual(res.body.messages.map((m) => m.body), ['two']);
  assert.equal(res.body.after, first.body.message.id + 1);
  assert.equal(res.body.room.state, 'open');
});

test('wait holds until a message arrives', async (t) => {
  const { owner, fe } = await setup(t);
  const waiting = fe.get('/api/rooms/sc/wait?timeout=10');
  await new Promise((r) => setTimeout(r, 50));
  await owner.post('/api/rooms/sc/messages', { body: 'hello' });
  const res = await waiting;
  assert.deepEqual(res.body.messages.map((m) => m.body), ['hello']);
});

test('wait times out with no messages and the same cursor', async (t) => {
  const { owner, fe } = await setup(t);
  const m = await owner.post('/api/rooms/sc/messages', { body: 'old' });
  const res = await fe.get('/api/rooms/sc/wait?timeout=0.1');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.messages, []);
  assert.equal(res.body.after, m.body.message.id, 'defaults to "now"');
  assert.equal((await fe.get('/api/rooms/sc/wait?timeout=61')).status, 400);
});

test('wait returns early when the room is paused, showing the new state', async (t) => {
  const { owner, fe } = await setup(t);
  const waiting = fe.get('/api/rooms/sc/wait?timeout=10');
  await new Promise((r) => setTimeout(r, 50));
  await owner.patch('/api/rooms/sc', { state: 'paused' });
  const res = await waiting;
  assert.deepEqual(res.body.messages, []);
  assert.equal(res.body.room.state, 'paused');
});

/** Reads SSE events from a stream until `count` events (excluding comments) have arrived. */
async function readEvents(url, token, count, headers = {}) {
  const controller = new AbortController();
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, ...headers }, signal: controller.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  const next = async () => {
    while (events.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let i;
      while ((i = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const fields = Object.fromEntries(block.split('\n').filter((l) => /^(event|id|data):/.test(l)).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
        if (fields.event) events.push({ ...fields, data: JSON.parse(fields.data) });
      }
    }
    controller.abort();
    return events;
  };
  return { events: next() };
}

test('the stream replays after Last-Event-ID, then sends live messages, room, member and attention events', async (t) => {
  const { url, owner, fe } = await setup(t);
  const first = await owner.post('/api/rooms/sc/messages', { body: 'one' });
  await owner.post('/api/rooms/sc/messages', { body: 'two' });
  const stream = await readEvents(`${url}/api/rooms/sc/stream`, fe.token, 5, { 'last-event-id': String(first.body.message.id) });
  await new Promise((r) => setTimeout(r, 50));
  await owner.post('/api/rooms/sc/messages', { body: 'three' });
  await owner.patch('/api/rooms/sc', { state: 'paused' });
  await owner.patch('/api/rooms/sc/members/frontend', { status: 'muted' });
  const events = await stream.events;
  assert.deepEqual(events.map((e) => e.event), ['message', 'message', 'room', 'members', 'attention']);
  assert.deepEqual(events.slice(0, 2).map((e) => e.data.body), ['two', 'three']);
  assert.equal(events[1].id, String(first.body.message.id + 2));
  assert.equal(events[2].data.state, 'paused');
  assert.equal(events[3].data.find((m) => m.handle === 'frontend').status, 'muted');
});

test('the stream closes when the member is removed', async (t) => {
  const { url, owner, fe } = await setup(t);
  const stream = await readEvents(`${url}/api/rooms/sc/stream`, fe.token, 1);
  await new Promise((r) => setTimeout(r, 50));
  await owner.del('/api/rooms/sc/members/frontend');
  const [event] = await stream.events;
  assert.equal(event.event, 'closed');
});
