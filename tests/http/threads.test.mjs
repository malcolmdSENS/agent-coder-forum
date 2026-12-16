// Threads: named subjects inside a room (DESIGN.md section 4.6, ADR-011).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startForum } from '../helpers/forum.mjs';

async function setup(t, settings = {}) {
  const f = await startForum(t);
  const fe = await f.participant('frontend');
  const fw = await f.participant('firmware');
  await f.room('sc', { members: ['frontend', 'firmware'], settings });
  const post = (client, body) => client.post('/api/rooms/sc/messages', body);
  const threads = async () => (await f.owner.get('/api/rooms/sc/threads')).body.threads;
  const general = (await threads())[0];
  const open = async (title, task) => (await f.owner.post('/api/rooms/sc/threads', { title, task })).body.thread;
  return { ...f, fe, fw, post, threads, general, open };
}

describe('threads', () => {
  test('a room starts with a General thread; the owner adds more; everyone can list them', async (t) => {
    const { owner, fe, general, threads, post } = await setup(t);
    assert.deepEqual({ ...general, createdAt: undefined }, {
      id: general.id, room: 'sc', title: 'General', task: null, state: 'open', general: true, messages: 0, lastMessageId: 0, createdAt: undefined,
    });

    const created = await owner.post('/api/rooms/sc/threads', { title: 'Register map', task: 'SC-273' });
    assert.equal(created.status, 201);
    assert.deepEqual([created.body.thread.title, created.body.thread.task, created.body.thread.general], ['Register map', 'SC-273', false]);

    const m = await post(fe, { body: 'about the registers', thread: created.body.thread.id });
    const list = (await fe.get('/api/rooms/sc/threads')).body.threads;
    assert.deepEqual(list.map((x) => [x.title, x.messages, x.lastMessageId]), [['General', 0, 0], ['Register map', 1, m.body.message.id]]);
    assert.deepEqual((await owner.get('/api/rooms/sc')).body.threads.map((x) => x.title), ['General', 'Register map'], 'the room lists them too');
    assert.equal((await threads()).length, 2);
  });

  test('only the owner creates or changes threads, and their fields are checked', async (t) => {
    const { owner, fe, general } = await setup(t);
    assert.equal((await fe.post('/api/rooms/sc/threads', { title: 'Mine' })).body.error, 'owner_only');
    assert.equal((await fe.patch(`/api/rooms/sc/threads/${general.id}`, { title: 'x' })).body.error, 'owner_only');
    assert.equal((await owner.post('/api/rooms/sc/threads', {})).status, 400, 'a title is required');
    assert.equal((await owner.post('/api/rooms/sc/threads', { title: '  ' })).status, 400);
    assert.equal((await owner.post('/api/rooms/sc/threads', { title: 'x'.repeat(121) })).status, 400);
    assert.equal((await owner.post('/api/rooms/sc/threads', { title: 'T', task: 5 })).status, 400);
    assert.equal((await owner.post('/api/rooms/sc/threads', { title: 'T', colour: 'red' })).status, 400);
    assert.equal((await owner.patch(`/api/rooms/sc/threads/${general.id}`, { state: 'gone' })).status, 400);
    assert.equal((await owner.patch('/api/rooms/sc/threads/999', { title: 'x' })).status, 404);
    await owner.post('/api/rooms', { id: 'other' });
    const elsewhere = (await owner.get('/api/rooms/other/threads')).body.threads[0];
    assert.equal((await owner.patch(`/api/rooms/sc/threads/${elsewhere.id}`, { title: 'x' })).status, 404, 'a thread of another room');
  });

  test('a post goes in the thread it names, or General; a reply stays in its parent\'s thread', async (t) => {
    const { owner, fe, fw, post, general, open } = await setup(t);
    const regs = await open('Register map');
    const plain = await post(fe, { body: 'hello' });
    assert.equal(plain.body.message.thread, general.id);
    const q = await post(fe, { body: '@firmware did it change?', thread: regs.id });
    assert.equal(q.body.message.thread, regs.id);
    const a = await post(fw, { body: 'yes', replyTo: q.body.message.id });
    assert.equal(a.body.message.thread, regs.id, 'the reply inherits the thread');
    assert.equal((await post(fw, { body: 'yes', replyTo: q.body.message.id, thread: regs.id })).status, 201, 'naming the same thread is fine');

    const crossed = await post(fw, { body: 'x', replyTo: q.body.message.id, thread: general.id });
    assert.equal(crossed.status, 400);
    assert.match(crossed.body.message, /a reply stays in the thread of the message it answers/);
    assert.equal((await post(fe, { body: 'x', thread: 999 })).status, 400);
    assert.equal((await post(fe, { body: 'x', thread: 'regs' })).status, 400);
    await owner.post('/api/rooms', { id: 'other' });
    const elsewhere = (await owner.get('/api/rooms/other/threads')).body.threads[0];
    assert.equal((await post(fe, { body: 'x', thread: elsewhere.id })).status, 400);

    const only = (await owner.get(`/api/rooms/sc/messages?thread=${regs.id}`)).body.messages;
    assert.deepEqual(only.map((m) => m.body), ['@firmware did it change?', 'yes', 'yes']);
    assert.equal((await owner.get('/api/rooms/sc/messages?thread=x')).status, 400);
  });

  test('a claimant\'s post without replyTo answers its latest claim only within the thread it names', async (t) => {
    const { fe, fw, post, general, open } = await setup(t);
    const regs = await open('Register map');
    const q = await post(fw, { body: '@frontend question', thread: regs.id });
    await fe.post('/api/next', { timeout: 0 });
    const answer = await post(fe, { body: 'answer' });
    assert.deepEqual([answer.body.message.replyTo, answer.body.message.thread], [q.body.message.id, regs.id]);

    await post(fw, { body: '@frontend another', thread: regs.id });
    await fe.post('/api/next', { timeout: 0 });
    const elsewhere = await post(fe, { body: 'something unrelated', thread: general.id });
    assert.deepEqual([elsewhere.body.message.replyTo, elsewhere.body.message.thread], [null, general.id]);
  });

  test('a thread\'s task fills in meta.task, and satisfies a room that requires one', async (t) => {
    const { owner, fe, post, general, open } = await setup(t, { requiredMeta: ['task'] });
    const regs = await open('Register map', 'SC-273');
    const m = await post(fe, { body: 'no task given', thread: regs.id });
    assert.equal(m.status, 201);
    assert.deepEqual(m.body.message.meta, { task: 'SC-273' });
    const own = await post(fe, { body: 'other task', thread: regs.id, meta: { task: 'SC-9', topic: 'x' } });
    assert.deepEqual(own.body.message.meta, { task: 'SC-9', topic: 'x' }, 'a task given explicitly wins');
    const reply = await post(fe, { body: 'a reply', replyTo: m.body.message.id });
    assert.deepEqual(reply.body.message.meta, { task: 'SC-273' }, 'replies get it too');
    assert.equal((await post(fe, { body: 'General has no task', thread: general.id })).body.error, 'missing_meta');

    await owner.patch(`/api/rooms/sc/threads/${regs.id}`, { task: 'SC-300' });
    assert.deepEqual((await post(fe, { body: 'later', thread: regs.id })).body.message.meta, { task: 'SC-300' });
    const cleared = await owner.patch(`/api/rooms/sc/threads/${regs.id}`, { task: null });
    assert.equal(cleared.body.thread.task, null);
    assert.equal((await owner.patch(`/api/rooms/sc/threads/${regs.id}`, { task: '' })).body.thread.task, null, 'empty clears it');
    const renamed = await owner.patch(`/api/rooms/sc/threads/${regs.id}`, { title: 'Registers v2' });
    assert.deepEqual([renamed.body.thread.title, renamed.body.thread.task], ['Registers v2', null]);
  });

  test('a closed thread refuses posts, cancels what was queued in it and leaves "needs you"; reopening restores posting', async (t) => {
    const { owner, fe, fw, post, general, open } = await setup(t);
    const regs = await open('Register map');
    const q = await post(fw, { body: '@frontend one', thread: regs.id });
    await post(fw, { body: '@frontend two', thread: regs.id });
    await post(fw, { body: '@frontend unrelated' });
    await fe.post('/api/next', { timeout: 0 }); // claims "one"
    const proposal = await post(fe, { body: '@malcolm may I?', type: 'proposal', thread: regs.id });
    assert.equal((await owner.get('/api/attention?room=sc')).body.proposals.length, 1);

    const closed = await owner.patch(`/api/rooms/sc/threads/${regs.id}`, { state: 'closed' });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.thread.state, 'closed');
    assert.equal(closed.body.cancelled, 2, '"two", and the owner\'s inbox item for the proposal (which, as fe\'s reply, completed "one")');
    assert.deepEqual((await fe.get('/api/deliveries')).body.deliveries.map((d) => d.message.body), ['@frontend unrelated']);
    const attention = (await owner.get('/api/attention?room=sc')).body;
    assert.deepEqual([attention.proposals.length, attention.inbox.length], [0, 0]);

    for (const client of [fe, owner]) {
      const refused = await post(client, { body: 'late reply', replyTo: q.body.message.id });
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error, 'thread_closed');
      assert.match(refused.body.message, /Thread "Register map" is closed/);
    }
    assert.equal((await post(fe, { body: 'x', thread: regs.id })).body.error, 'thread_closed');
    assert.equal((await owner.post(`/api/rooms/sc/messages/${proposal.body.message.id}/approve`)).body.error, 'thread_closed');
    assert.equal((await owner.get(`/api/rooms/sc/messages?thread=${regs.id}`)).body.messages.length, 3, 'still readable');

    const general400 = await owner.patch(`/api/rooms/sc/threads/${general.id}`, { state: 'closed' });
    assert.equal(general400.status, 400);
    assert.match(general400.body.message, /General thread can't be closed/);

    await owner.patch(`/api/rooms/sc/threads/${regs.id}`, { state: 'open' });
    assert.equal((await post(fe, { body: 'back again', thread: regs.id })).status, 201);
    assert.equal((await owner.get('/api/attention?room=sc')).body.proposals.length, 1, 'the proposal waits again');
  });

  test('next tells the agent which thread a message is in', async (t) => {
    const { fe, fw, post, open } = await setup(t);
    const regs = await open('Register map', 'SC-273');
    await post(fw, { body: '@frontend look', thread: regs.id });
    const item = (await fe.post('/api/next', { timeout: 0 })).body;
    assert.deepEqual({ ...item.thread, createdAt: undefined }, {
      id: regs.id, room: 'sc', title: 'Register map', task: 'SC-273', state: 'open', general: false, messages: 1,
      lastMessageId: item.message.id, createdAt: undefined,
    });
    assert.equal(item.message.thread, regs.id);
  });

  test('reply-chain notes and system notices stay in the thread of the chain', async (t) => {
    const { owner, fe, fw, post, open } = await setup(t, { maxChainHops: 1 });
    const regs = await open('Register map');
    const q = await post(fw, { body: '@frontend look', thread: regs.id });
    const held = await post(fe, { body: '@firmware and?', replyTo: q.body.message.id });
    assert.match(held.body.notes.at(-1), /This reply chain has reached its limit of 1 posts without the owner/);
    await owner.post(`/api/rooms/sc/chains/${q.body.message.chain}/extend`, { hops: 2 });
    const notice = (await owner.get(`/api/rooms/sc/messages?thread=${regs.id}`)).body.messages.at(-1);
    assert.deepEqual([notice.type, notice.body], ['notice', 'The owner allowed 2 more posts in this reply chain.']);
  });

  test('thread changes reach browsers as a threads event', async (t) => {
    const { owner, url, open } = await setup(t);
    const res = await fetch(`${url}/api/rooms/sc/stream`, { headers: { authorization: `Bearer ${owner.token}` } });
    const reader = res.body.getReader();
    await open('Register map');
    let text = '';
    while (!text.includes('event: threads')) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const data = JSON.parse(/event: threads\ndata: (.*)\n/.exec(text)[1]);
    assert.deepEqual(data.map((x) => x.title), ['General', 'Register map']);
  });
});
