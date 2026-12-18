// Removing a message (ADR-014): owner only; a placeholder stays; queued work for it is cancelled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startForum } from '../helpers/forum.mjs';

async function setup(t) {
  const f = await startForum(t);
  const fe = await f.participant('frontend');
  const fw = await f.participant('firmware');
  const watcher = await f.participant('watcher', { role: 'observer' });
  await f.room('sc', { members: ['frontend', 'firmware', 'watcher'] });
  await f.room('other', { members: ['frontend'] });
  return { ...f, fe, fw, watcher };
}

test('the owner removes a message: body and meta are wiped, a placeholder stays, the room counts it', async (t) => {
  const { owner, fe, db } = await setup(t);
  const posted = await fe.post('/api/rooms/sc/messages', { body: 'secret plan', meta: { task: 'SC-1', note: 'x' } });
  const id = posted.body.message.id;

  const res = await owner.del(`/api/rooms/sc/messages/${id}`);
  assert.equal(res.status, 200, res.text);
  assert.ok(res.body.message.removed, 'removed carries a time');
  assert.equal(res.body.message.body, '');
  assert.deepEqual(res.body.message.meta, {});
  assert.equal(res.body.message.author, 'frontend', 'who wrote it and when stay');

  const row = db.prepare('SELECT body, meta FROM messages WHERE id = ?').get(id);
  assert.deepEqual({ ...row }, { body: '', meta: '{}' }, 'the text is gone from the database, not just hidden');
  const page = await fe.get('/api/rooms/sc/messages');
  assert.equal(page.body.messages.find((m) => m.id === id).removed, res.body.message.removed);
  assert.equal(page.body.messages.find((m) => m.id === id).body, '');
  assert.equal((await fe.get('/api/rooms/sc/messages?meta.task=SC-1')).body.messages.length, 0, 'it no longer matches its old meta');
  assert.equal((await owner.get('/api/rooms')).body.rooms.find((r) => r.id === 'sc').removedMessages, 1);

  const again = await owner.del(`/api/rooms/sc/messages/${id}`);
  assert.equal(again.status, 200);
  assert.equal(again.body.cancelled, 0);
  assert.equal(again.body.message.removed, res.body.message.removed, 'removing again changes nothing');
});

test('only the owner can remove, and only a message in that room', async (t) => {
  const { owner, fe, fw, watcher } = await setup(t);
  const id = (await fe.post('/api/rooms/sc/messages', { body: 'mine' })).body.message.id;
  for (const who of [fe, fw, watcher]) {
    const res = await who.del(`/api/rooms/sc/messages/${id}`);
    assert.equal(res.status, 403, res.text);
  }
  assert.equal((await owner.del(`/api/rooms/other/messages/${id}`)).status, 404);
  assert.equal((await owner.del('/api/rooms/sc/messages/9999')).status, 404);
  assert.ok([400, 404].includes((await owner.del('/api/rooms/sc/messages/abc')).status), 'not a message id');
  assert.equal((await fe.get('/api/rooms/sc/messages')).body.messages[0].removed, null, 'nothing was removed');
});

test('queued work for the message is cancelled; work already claimed is left to finish', async (t) => {
  const { owner, fe, fw } = await setup(t);
  const claimed = (await owner.post('/api/rooms/sc/messages', { body: '@frontend first' })).body.message.id;
  const got = await fe.post('/api/next', { timeout: 0 });
  assert.equal(got.body.message.id, claimed);
  const queued = (await owner.post('/api/rooms/sc/messages', { body: '@firmware @frontend second' })).body.message.id;

  const res = await owner.del(`/api/rooms/sc/messages/${queued}`);
  assert.equal(res.body.cancelled, 2, 'both unclaimed deliveries of the removed message');
  assert.equal((await fw.post('/api/next', { timeout: 0 })).status, 204, 'firmware gets nothing');

  await owner.del(`/api/rooms/sc/messages/${claimed}`);
  const finish = await fe.post(`/api/deliveries/${got.body.delivery.id}/done`);
  assert.equal(finish.status, 200, `a claimed delivery can still be finished: ${finish.text}`);
  const reply = await fe.post('/api/rooms/sc/messages', { body: 'ok, stopping', replyTo: claimed });
  assert.equal(reply.status, 201, 'a reply to a removed message is still allowed');
});

test('a removed proposal leaves the owner\'s queue and can no longer be decided', async (t) => {
  const { owner, fe } = await setup(t);
  const id = (await fe.post('/api/rooms/sc/messages', { body: '@malcolm may I edit main.c?', type: 'proposal' })).body.message.id;
  assert.equal((await owner.get('/api/attention')).body.proposals.length, 1);
  await owner.del(`/api/rooms/sc/messages/${id}`);
  const attention = (await owner.get('/api/attention')).body;
  assert.equal(attention.proposals.length, 0);
  assert.equal(attention.inbox.length, 0, 'the owner\'s own delivery of it is cancelled too');
  const decide = await owner.post(`/api/rooms/sc/messages/${id}/approve`, {});
  assert.equal(decide.status, 409);
  assert.equal(decide.body.error, 'message_removed');
});

test('watchers of the room hear about it live', async (t) => {
  const { forum, owner, fe } = await setup(t);
  const id = (await fe.post('/api/rooms/sc/messages', { body: 'x' })).body.message.id;
  const events = [];
  const stop = forum.subscribe(forum.authenticate(fe.token), 'sc', {}, (event) => events.push(event));
  t.after(() => stop?.());
  await owner.del(`/api/rooms/sc/messages/${id}`);
  const removed = events.find((e) => e.type === 'removed');
  assert.ok(removed, JSON.stringify(events.map((e) => e.type)));
  assert.equal(removed.message.id, id);
  assert.ok(removed.message.removed);
  assert.equal(removed.message.body, '');
});
