import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startForum } from '../helpers/forum.mjs';
import { DEFAULT_SETTINGS } from '../../server/core/rules.mjs';

test('the owner creates a room and is its first member', async (t) => {
  const { owner } = await startForum(t);
  const res = await owner.post('/api/rooms', {
    id: 'sc-product', title: 'SC product', brief: 'Frontend and firmware coordinate.', scope: 'Read code only.',
    settings: { requiredMeta: ['task'] },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.state, 'open');
  assert.deepEqual(res.body.settings, { ...DEFAULT_SETTINGS, requiredMeta: ['task'] });
  assert.deepEqual(res.body.members, [{ handle: 'malcolm', name: 'Owner', kind: 'human', role: 'owner', status: 'active', presence: null }]);
  assert.equal((await owner.post('/api/rooms', { id: 'sc-product' })).status, 409);
  assert.equal((await owner.post('/api/rooms', { id: 'Bad Id' })).status, 400);
  assert.equal((await owner.post('/api/rooms', { id: 'x', settings: { floor: 'open' } })).status, 400);
});

test('members see only their rooms; others get 403', async (t) => {
  const { participant, room } = await startForum(t);
  const fe = await participant('frontend');
  const fw = await participant('firmware');
  await room('a', { members: ['frontend'] });
  await room('b', { members: ['firmware'] });
  assert.deepEqual((await fe.get('/api/rooms')).body.rooms.map((r) => r.id), ['a']);
  assert.deepEqual((await fe.get('/api/me')).body.rooms.map((r) => r.id), ['a']);
  const denied = await fw.get('/api/rooms/a');
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, 'not_a_member');
  assert.equal((await fw.get('/api/rooms/nope')).status, 404);
});

test('the owner changes the brief, scope, settings and state', async (t) => {
  const { owner, room } = await startForum(t);
  await room('r');
  const res = await owner.patch('/api/rooms/r', { brief: 'New brief', scope: 'Docs only', state: 'paused', settings: { postsPerMinute: 5 } });
  assert.equal(res.status, 200);
  assert.equal(res.body.brief, 'New brief');
  assert.equal(res.body.scope, 'Docs only');
  assert.equal(res.body.state, 'paused');
  assert.deepEqual(res.body.settings, { ...DEFAULT_SETTINGS, postsPerMinute: 5 });
  assert.equal((await owner.patch('/api/rooms/r', { state: 'closed' })).status, 400);
  assert.equal((await owner.patch('/api/rooms/r', { title: '' })).status, 400);
});

test('members are added, muted, unmuted and removed', async (t) => {
  const { owner, participant, room } = await startForum(t);
  await participant('frontend');
  await room('r', { members: ['frontend'] });
  const status = async () => (await owner.get('/api/rooms/r')).body.members.find((m) => m.handle === 'frontend')?.status;
  assert.equal(await status(), 'active');
  assert.equal((await owner.patch('/api/rooms/r/members/frontend', { status: 'muted' })).status, 200);
  assert.equal(await status(), 'muted');
  await owner.patch('/api/rooms/r/members/frontend', { status: 'active' });
  assert.equal(await status(), 'active');
  assert.equal((await owner.del('/api/rooms/r/members/frontend')).status, 200);
  assert.equal(await status(), undefined);
  assert.equal((await owner.del('/api/rooms/r/members/frontend')).status, 404);
  assert.equal((await owner.post('/api/rooms/r/members', { handle: '@frontend' })).status, 200, 'can be re-added');
  assert.equal((await owner.patch('/api/rooms/r/members/malcolm', { status: 'muted' })).status, 400, 'not the owner');
  assert.equal((await owner.post('/api/rooms/r/members', { handle: 'ghost' })).status, 404);
});
