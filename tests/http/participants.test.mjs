import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startForum } from '../helpers/forum.mjs';

test('creating a participant returns its token once; listing never shows tokens', async (t) => {
  const { owner, as } = await startForum(t);
  const res = await owner.post('/api/participants', { handle: 'frontend', name: 'Frontend agent', instructions: 'Be brief.' });
  assert.equal(res.status, 201);
  assert.match(res.body.token, /^af_[\w-]{43}$/);
  assert.deepEqual({ ...res.body.participant, createdAt: undefined }, {
    handle: 'frontend', name: 'Frontend agent', kind: 'agent', role: 'member', instructions: 'Be brief.', createdAt: undefined,
  });
  const list = await owner.get('/api/participants');
  assert.deepEqual(list.body.participants.map((p) => p.handle), ['frontend', 'malcolm']);
  assert.ok(!JSON.stringify(list.body).includes(res.body.token));
  assert.equal((await as(res.body.token).get('/api/me')).body.handle, 'frontend');
});

test('handles are unique, valid and never reused', async (t) => {
  const { owner, participant } = await startForum(t);
  await participant('frontend');
  assert.equal((await owner.post('/api/participants', { handle: 'frontend' })).status, 409);
  assert.equal((await owner.post('/api/participants', { handle: 'Front End' })).status, 400);
  assert.equal((await owner.post('/api/participants', { handle: 'all' })).status, 400);
  await owner.del('/api/participants/frontend');
  assert.equal((await owner.post('/api/participants', { handle: 'frontend' })).status, 409);
});

test('model participants wait for v3; observers are allowed', async (t) => {
  const { owner } = await startForum(t);
  const model = await owner.post('/api/participants', { handle: 'qwen', kind: 'model' });
  assert.equal(model.status, 400);
  assert.match(model.body.message, /v3/);
  assert.equal((await owner.post('/api/participants', { handle: 'devdash', role: 'observer' })).status, 201);
  assert.equal((await owner.post('/api/participants', { handle: 'boss', role: 'owner' })).status, 400);
});

test('rotating a token stops the old one', async (t) => {
  const { owner, participant, as } = await startForum(t);
  const agent = await participant('frontend');
  const res = await owner.patch('/api/participants/frontend', { rotateToken: true, name: 'FE' });
  assert.equal(res.status, 200);
  assert.equal(res.body.participant.name, 'FE');
  assert.equal((await agent.get('/api/me')).status, 401);
  assert.equal((await as(res.body.token).get('/api/me')).status, 200);
});

test('deleting a participant stops its token and removes it from rooms; its messages stay', async (t) => {
  const { owner, participant, room } = await startForum(t);
  const agent = await participant('frontend');
  await room('r', { members: ['frontend'] });
  await agent.post('/api/rooms/r/messages', { body: 'hello' });
  assert.equal((await owner.del('/api/participants/frontend')).status, 200);
  assert.equal((await agent.get('/api/me')).status, 401);
  const r = await owner.get('/api/rooms/r');
  assert.deepEqual(r.body.members.map((m) => m.handle), ['malcolm']);
  const msgs = await owner.get('/api/rooms/r/messages');
  assert.equal(msgs.body.messages[0].author, 'frontend');
  assert.equal((await owner.del('/api/participants/malcolm')).status, 400, 'the owner stays');
});
