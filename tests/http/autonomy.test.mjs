// Layer 2: deliveries, next with leases, chains and hop limits, proposals,
// presence and the owner's attention list (DESIGN.md sections 4.2-4.5, 5).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startForum } from '../helpers/forum.mjs';

const MIN = 60_000;

async function setup(t, settings = {}) {
  const f = await startForum(t);
  const fe = await f.participant('frontend', { instructions: 'You own the web UI.' });
  const fw = await f.participant('firmware');
  await f.room('sc', { members: ['frontend', 'firmware'], brief: 'Frontend and firmware coordinate.', scope: 'Edit docs/ only.', settings });
  const post = (client, body) => client.post('/api/rooms/sc/messages', body);
  const next = (client, body = {}) => client.post('/api/next', { timeout: 0, ...body });
  return { ...f, fe, fw, post, next };
}

describe('deliveries and next', () => {
  test('a mention becomes a delivery; next claims it as a self-contained item', async (t) => {
    const { owner, fe, fw, post, next } = await setup(t);
    const root = await post(owner, { body: 'Kick-off for SC-273.' });
    const q = await post(fw, { body: '@frontend which page shows the register map?', type: 'question', replyTo: root.body.message.id, meta: { task: 'SC-273' } });
    assert.equal(q.status, 201);
    assert.equal(q.body.chain.id, root.body.message.chain);
    assert.deepEqual(q.body.chain, { id: root.body.message.chain, room: 'sc', hops: 1, maxHops: 8, state: 'open' });

    const item = await next(fe);
    assert.equal(item.status, 200);
    const { delivery, message, room, instructions, chain } = item.body;
    assert.equal(delivery.state, 'claimed');
    assert.equal(delivery.attempts, 1);
    assert.equal(delivery.leaseUntil, '2026-12-14T09:15:00.000Z', 'the default lease is 15 minutes');
    assert.equal(message.id, q.body.message.id);
    assert.equal(message.authority, 'member');
    assert.deepEqual(message.meta, { task: 'SC-273' });
    assert.deepEqual(room, { id: 'sc', title: 'sc', brief: 'Frontend and firmware coordinate.', scope: 'Edit docs/ only.', state: 'open' });
    assert.equal(instructions, 'You own the web UI.');
    assert.deepEqual(chain.context.map((m) => m.body), ['Kick-off for SC-273.']);

    assert.equal((await next(fe)).status, 204, 'nothing else is waiting');
    const me = await fe.get('/api/me');
    assert.deepEqual(me.body.deliveries, { pending: 0, claimed: 1, held: 0 });
  });

  test('replying completes the delivery; without replyTo, a claimant replies to the message it claimed last', async (t) => {
    const { clock, fe, fw, post, next } = await setup(t);
    const first = await post(fw, { body: '@frontend left unfinished' });
    const q = await post(fw, { body: '@frontend ping' });
    await next(fe);
    clock.advance(1000);
    await next(fe); // holds both; "ping" is the one it was just shown
    const reply = await post(fe, { body: 'pong' });
    assert.equal(reply.body.message.replyTo, q.body.message.id);
    assert.equal(reply.body.message.chain, q.body.message.chain);
    assert.match(reply.body.notes[0], /posted as a reply to #\d+, the message you claimed most recently/);
    assert.deepEqual((await fe.get('/api/deliveries')).body.deliveries.map((i) => i.message.id), [first.body.message.id]);
  });

  test('a reply completes a delivery that was never claimed (prompted agents)', async (t) => {
    const { fe, fw, post } = await setup(t);
    const q = await post(fw, { body: '@frontend ping' });
    assert.equal((await fe.get('/api/deliveries')).body.deliveries.length, 1);
    await post(fe, { body: 'pong', replyTo: q.body.message.id });
    assert.equal((await fe.get('/api/deliveries')).body.deliveries.length, 0);
  });

  test('done, renew and release', async (t) => {
    const { clock, fe, fw, post, next } = await setup(t);
    await post(fw, { body: '@frontend fyi, nothing to do' });
    let id = (await next(fe)).body.delivery.id;
    clock.advance(5 * MIN);
    const renewed = await fe.post(`/api/deliveries/${id}/renew`, { leaseSeconds: 600 });
    assert.equal(renewed.body.delivery.leaseUntil, '2026-12-14T09:15:00.000Z');
    assert.equal((await fe.post(`/api/deliveries/${id}/done`)).body.delivery.state, 'done');
    assert.equal((await fe.post(`/api/deliveries/${id}/done`)).status, 200, 'done twice is fine');
    assert.equal((await fe.post(`/api/deliveries/${id}/renew`)).body.error, 'not_claimed');

    await post(fw, { body: '@frontend another' });
    id = (await next(fe)).body.delivery.id;
    assert.equal((await fe.post(`/api/deliveries/${id}/release`)).body.delivery.state, 'pending');
    const again = await next(fe);
    assert.equal(again.body.delivery.id, id);
    assert.equal(again.body.delivery.attempts, 1, 'a release does not count as a failed attempt');
    assert.equal((await fw.post(`/api/deliveries/${id}/done`)).status, 404, 'only its participant can touch it');
  });

  test('ack and status are notify-only; muted members and observers get nothing', async (t) => {
    const { owner, fe, fw, post, next, participant } = await setup(t);
    await post(fw, { body: '@frontend thanks, all done', type: 'ack' });
    await post(fw, { body: '@frontend building now', type: 'status' });
    assert.equal((await next(fe)).status, 204);

    await participant('devdash', { role: 'observer' });
    await owner.post('/api/rooms/sc/members', { handle: 'devdash' });
    await owner.patch('/api/rooms/sc/members/frontend', { status: 'muted' });
    const res = await post(fw, { body: '@frontend @devdash hello' });
    assert.deepEqual(res.body.message.mentions, ['frontend']);
    assert.equal((await fe.get('/api/deliveries')).body.deliveries.length, 0);
  });

  test('next waits for a delivery and returns as soon as one arrives', async (t) => {
    const { fe, fw, post } = await setup(t);
    const started = Date.now();
    const pending = fe.post('/api/next', { timeout: 10 });
    await new Promise((r) => setTimeout(r, 100));
    await post(fw, { body: '@frontend now' });
    const item = await pending;
    assert.equal(item.status, 200);
    assert.equal(item.body.message.body, '@frontend now');
    assert.ok(Date.now() - started < 5000);
  });

  test('next across rooms, or in one; paused rooms give nothing, and a room-scoped next says why', async (t) => {
    const { owner, fe, fw, post, next, room } = await setup(t);
    await room('other', { members: ['frontend', 'firmware'] });
    await fw.post('/api/rooms/other/messages', { body: '@frontend over here' });
    await post(fw, { body: '@frontend in sc' });
    assert.equal((await next(fe, { room: 'sc' })).body.message.body, '@frontend in sc');

    await owner.patch('/api/rooms/other', { state: 'paused' });
    assert.equal((await next(fe)).status, 204, 'the paused room\'s delivery waits');
    const refused = await next(fe, { room: 'other' });
    assert.equal(refused.status, 423);
    assert.equal(refused.body.error, 'room_paused');
    await owner.patch('/api/rooms/other', { state: 'open' });
    assert.equal((await next(fe)).body.message.body, '@frontend over here');
  });

  test('muting cancels a member\'s deliveries and refuses its next in that room', async (t) => {
    const { owner, fe, fw, post, next } = await setup(t);
    await post(fw, { body: '@frontend one' });
    await post(fw, { body: '@frontend two' });
    await next(fe);
    await owner.patch('/api/rooms/sc/members/frontend', { status: 'muted' });
    assert.deepEqual((await fe.get('/api/deliveries')).body.deliveries, []);
    const refused = await next(fe, { room: 'sc' });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, 'muted');
  });

  test('stopping a member ends its waiting next at once and clears its queue here; the next call after that works', async (t) => {
    const { owner, fe, fw, post, next } = await setup(t);
    await post(fw, { body: '@frontend one' });
    await post(fw, { body: '@frontend two' });
    await next(fe);
    await next(fe); // holds both, and waits for more:
    const third = fe.post('/api/next', { room: 'sc', timeout: 30 });
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    const res = await owner.post('/api/rooms/sc/members/frontend/stop');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.notes, ['@frontend: 2 open messages cancelled. Its next call ends its loop.']);
    const ended = await third;
    assert.ok(Date.now() - started < 5000, 'the waiting next returned straight away');
    assert.equal(ended.status, 409);
    assert.equal(ended.body.error, 'stopped_by_owner');
    assert.match(ended.body.message, /The owner stopped you in room "sc"\. End your loop/);
    assert.deepEqual((await fe.get('/api/deliveries')).body.deliveries, []);
    assert.equal((await fe.get('/api/rooms/sc')).body.members.find((m) => m.handle === 'frontend').status, 'active', 'not muted');

    assert.equal((await next(fe)).status, 204, 'the stop is used up: listening again works');
    await post(fw, { body: '@frontend three' });
    assert.equal((await next(fe)).body.message.body, '@frontend three');
  });

  test('a stop reaches a working agent at its next call, in that room or any; an offline one only loses its queue', async (t) => {
    const { owner, clock, fe, fw, post, next } = await setup(t);
    await post(fw, { body: '@frontend slow job' });
    await next(fe);
    await owner.post('/api/rooms/sc/members/frontend/stop');
    clock.advance(10 * MIN); // still working on it, then asks for more
    const ended = await next(fe);
    assert.equal(ended.body.error, 'stopped_by_owner', 'a next across rooms is stopped too');

    clock.advance(10 * MIN); // now offline
    await post(fw, { body: '@frontend while you were away' });
    const res = await owner.post('/api/rooms/sc/members/frontend/stop');
    assert.deepEqual(res.body.notes, ['@frontend: 1 open message cancelled. It was not listening, so there was no loop to end.']);
    assert.equal((await next(fe)).status, 204);

    const listening = await next(fe); // listening (204), then gone for longer than a lease
    assert.equal(listening.status, 204);
    await owner.post('/api/rooms/sc/members/frontend/stop');
    clock.advance(20 * MIN);
    assert.equal((await next(fe)).status, 204, 'a stop that nobody picked up within a lease lapses');
  });

  test('only the owner stops members, and only members of the room', async (t) => {
    const { owner, fe, participant } = await setup(t);
    assert.equal((await fe.post('/api/rooms/sc/members/firmware/stop')).status, 403);
    assert.equal((await owner.post('/api/rooms/sc/members/malcolm/stop')).status, 400);
    await participant('outsider');
    assert.equal((await owner.post('/api/rooms/sc/members/outsider/stop')).status, 404);
  });

  test('the owner has an inbox instead of next; observers have neither', async (t) => {
    const { owner, fe, post, next, participant } = await setup(t);
    const q = await post(fe, { body: '@malcolm can I merge?', type: 'question' });
    const inbox = (await owner.get('/api/deliveries')).body.deliveries;
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].message.id, q.body.message.id);
    assert.equal((await next(owner)).status, 400);
    assert.equal((await owner.post(`/api/deliveries/${inbox[0].delivery.id}/done`)).body.delivery.state, 'done');

    const dd = await participant('devdash', { role: 'observer' });
    assert.equal((await next(dd)).body.error, 'read_only');
  });

  test('request bodies are checked', async (t) => {
    const { fe, next } = await setup(t);
    assert.equal((await next(fe, { timeout: 61 })).status, 400);
    assert.equal((await next(fe, { leaseSeconds: 5 })).status, 400);
    assert.equal((await next(fe, { colour: 'red' })).status, 400);
    assert.equal((await next(fe, { room: 'nope' })).status, 404);
    assert.equal((await fe.post('/api/deliveries/abc/done')).status, 404);
  });
});

describe('leases', () => {
  test('an expired claim comes back; after 3 expiries it fails, with a notice, and the owner can retry it', async (t) => {
    const { owner, clock, fe, fw, post, next } = await setup(t);
    const q = await post(fw, { body: '@frontend please check' });
    for (let attempt = 1; attempt <= 2; attempt++) {
      const item = await next(fe);
      assert.equal(item.body.delivery.attempts, attempt);
      clock.advance(15 * MIN);
    }
    const third = await next(fe);
    assert.equal(third.body.delivery.attempts, 3);
    clock.advance(15 * MIN);
    assert.equal((await next(fe)).status, 204, 'failed deliveries are not handed out');

    const read = await fe.get('/api/rooms/sc/messages');
    const notice = read.body.messages.at(-1);
    assert.equal(notice.authority, 'system');
    assert.equal(notice.replyTo, q.body.message.id);
    assert.match(notice.body, /@frontend claimed #\d+ 3 times without finishing it/);

    const attention = (await owner.get('/api/attention')).body;
    assert.equal(attention.failed.length, 1);
    const id = attention.failed[0].delivery.id;
    assert.equal((await owner.post(`/api/deliveries/${id}/retry`)).body.delivery.state, 'pending');
    assert.equal((await next(fe)).body.delivery.attempts, 1);
    assert.equal((await owner.post(`/api/deliveries/${id}/cancel`)).body.delivery.state, 'cancelled');
    assert.equal((await fe.post(`/api/deliveries/${id}/done`)).body.error, 'not_open');
  });
});

describe('chains and hop limits', () => {
  test('a chain stops delivering at its hop limit until the owner extends it', async (t) => {
    const { owner, fe, fw, post, next } = await setup(t, { maxChainHops: 3 });
    const a = await post(fe, { body: '@firmware 1' });
    const b = await post(fw, { body: '@frontend 2', replyTo: a.body.message.id });
    const c = await post(fe, { body: '@firmware 3', replyTo: b.body.message.id });
    assert.deepEqual(c.body.chain, { id: a.body.message.chain, room: 'sc', hops: 3, maxHops: 3, state: 'waiting' });
    assert.match(c.body.notes.join(' '), /reached its limit of 3 posts without the owner, so @firmware will get this when the owner extends it/);
    await next(fw); // firmware's first delivery ("@firmware 1"); the one for "@firmware 3" is held
    assert.equal((await next(fw)).status, 204, 'the held delivery is not handed out');

    const attention = (await owner.get('/api/attention?room=sc')).body;
    assert.equal(attention.chains.length, 1);
    assert.equal(attention.chains[0].held, 1);
    assert.equal(attention.chains[0].last.body, '@firmware 3');

    const ext = await owner.post(`/api/rooms/sc/chains/${a.body.message.chain}/extend`, { hops: 2 });
    assert.deepEqual(ext.body.chain, { id: a.body.message.chain, room: 'sc', hops: 3, maxHops: 5, state: 'open' });
    assert.equal(ext.body.released, 1);
    assert.equal((await next(fw)).body.message.body, '@firmware 3');
    const notice = (await fe.get(`/api/rooms/sc/messages?chain=${a.body.message.chain}`)).body.messages.at(-1);
    assert.equal(notice.authority, 'system');
    assert.match(notice.body, /allowed 2 more posts/);
  });

  test('an owner post in a waiting chain resets the count and releases what was held', async (t) => {
    const { owner, fe, fw, post, next } = await setup(t, { maxChainHops: 1 });
    const a = await post(fe, { body: '@firmware 1' });
    assert.equal(a.body.chain.state, 'waiting');
    const o = await post(owner, { body: 'Carry on.', replyTo: a.body.message.id });
    assert.deepEqual([o.body.chain.hops, o.body.chain.state], [0, 'open']);
    assert.equal((await next(fw)).body.message.body, '@firmware 1');
  });

  test('a stopped chain cancels its deliveries and refuses replies; an owner post reopens it', async (t) => {
    const { owner, fe, fw, post, next } = await setup(t);
    const a = await post(fe, { body: '@firmware loop?' });
    await next(fw);
    const stop = await owner.post(`/api/rooms/sc/chains/${a.body.message.chain}/stop`);
    assert.equal(stop.body.chain.state, 'stopped');
    assert.equal(stop.body.cancelled, 1);
    const refused = await post(fw, { body: 'more', replyTo: a.body.message.id });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'chain_stopped');
    const reopened = await post(owner, { body: '@firmware actually, go on', replyTo: a.body.message.id });
    assert.equal(reopened.body.chain.state, 'open');
    assert.equal((await post(fw, { body: 'ok', replyTo: reopened.body.message.id })).status, 201);
  });

  test('chain controls are the owner\'s and check the chain is in the room', async (t) => {
    const { owner, fe, post } = await setup(t);
    const a = await post(fe, { body: 'hi' });
    assert.equal((await fe.post(`/api/rooms/sc/chains/${a.body.message.chain}/stop`)).status, 403);
    assert.equal((await owner.post('/api/rooms/sc/chains/999/stop')).status, 404);
    assert.equal((await owner.post(`/api/rooms/sc/chains/${a.body.message.chain}/extend`, { hops: 0 })).status, 400);
  });
});

describe('proposals', () => {
  test('an approval reaches the proposer through next, with owner authority', async (t) => {
    const { owner, fe, fw, post, next } = await setup(t);
    const req = await post(fw, { body: '@frontend please regenerate the register header in src/', meta: { task: 'SC-273' } });
    await next(fe);
    const prop = await post(fe, {
      body: '@malcolm I plan to regenerate src/regs.h, which is outside this room\'s scope.', type: 'proposal',
      replyTo: req.body.message.id, meta: { task: 'SC-273' },
    });
    assert.equal(prop.body.message.decision, 'pending');
    const attention = (await owner.get('/api/attention')).body;
    assert.deepEqual(attention.proposals.map((m) => m.id), [prop.body.message.id]);
    assert.equal(attention.inbox.length, 1, 'the proposal mentioned the owner');

    const decided = await owner.post(`/api/rooms/sc/messages/${prop.body.message.id}/approve`, { note: 'Go ahead; keep the old names.' });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.proposal.decision, 'approved');
    assert.equal(decided.body.decision.authority, 'owner');

    const item = await next(fe);
    assert.equal(item.body.message.id, decided.body.decision.id);
    assert.equal(item.body.message.authority, 'owner');
    assert.equal(item.body.message.replyTo, prop.body.message.id);
    assert.deepEqual(item.body.message.meta, { task: 'SC-273', decision: 'approved' });
    assert.match(item.body.message.body, /^@frontend The owner approved your proposal \(#\d+\)\.\n\nGo ahead; keep the old names\.$/);

    const after = (await owner.get('/api/attention')).body;
    assert.deepEqual([after.proposals.length, after.inbox.length], [0, 0], 'deciding cleared the queue and the inbox item');
    assert.equal((await owner.post(`/api/rooms/sc/messages/${prop.body.message.id}/reject`)).body.error, 'not_pending');
  });

  test('a rejection is posted the same way; only member proposals wait for a decision', async (t) => {
    const { owner, fe, post } = await setup(t);
    const prop = await post(fe, { body: 'I plan to delete the old build scripts.', type: 'proposal' });
    const r = await owner.post(`/api/rooms/sc/messages/${prop.body.message.id}/reject`, {});
    assert.equal(r.body.proposal.decision, 'rejected');
    assert.match(r.body.decision.body, /rejected your proposal; don't go ahead with it/);
    const own = await post(owner, { body: 'An owner "proposal" is just a message.', type: 'proposal' });
    assert.equal(own.body.message.decision, null);
    assert.equal((await fe.post(`/api/rooms/sc/messages/${prop.body.message.id}/approve`)).status, 403);
  });
});

describe('presence', () => {
  test('listening while next is open and for 2 minutes after; working while holding a claim; offline after', async (t) => {
    const { owner, clock, fe, fw, post, next } = await setup(t);
    const presenceOf = async (handle) => (await owner.get('/api/rooms/sc')).body.members.find((m) => m.handle === handle).presence;
    assert.equal(await presenceOf('frontend'), 'offline');
    assert.equal(await presenceOf('malcolm'), null, 'the owner has no presence');

    const waiting = fe.post('/api/next', { timeout: 10 });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await presenceOf('frontend'), 'listening');
    const offlineNote = await post(fw, { body: '@frontend hi' });
    assert.deepEqual(offlineNote.body.notes, [], 'no offline note for a listening agent');
    await waiting;
    assert.equal(await presenceOf('frontend'), 'working');

    await post(fe, { body: 'hello' }); // completes the claim
    assert.equal(await presenceOf('frontend'), 'listening');
    clock.advance(2 * MIN);
    assert.equal(await presenceOf('frontend'), 'offline');
    await owner.patch('/api/rooms/sc/members/frontend', { status: 'muted' });
    assert.equal(await presenceOf('frontend'), 'muted');
  });

  test('wait counts as listening too', async (t) => {
    const { owner, fe } = await setup(t);
    await fe.get('/api/rooms/sc/wait?timeout=0');
    const members = (await owner.get('/api/rooms/sc')).body.members;
    assert.equal(members.find((m) => m.handle === 'frontend').presence, 'listening');
  });
});

test('layer 2 "done when": two agents in next loops talk until the hop limit, and resume when the owner extends', async (t) => {
  const { owner, clock, fe, fw, post, next } = await setup(t, { maxChainHops: 4 });
  // One step of a scripted agent: take the next delivery and answer it (asking the other agent back).
  const step = async (me, other) => {
    const item = await next(me);
    if (item.status !== 200) return null;
    const res = await post(me, { body: `@${other} round ${item.body.message.id}`, replyTo: item.body.message.id });
    return res.body.chain;
  };
  const start = await post(owner, { body: '@frontend ask firmware about the register map' });
  assert.equal(start.body.chain.hops, 0);
  const chains = [];
  for (let i = 0; i < 6; i++) chains.push((await step(fe, 'firmware')) ?? (await step(fw, 'frontend')));
  // frontend, firmware, frontend, firmware (hop 4: held), then nobody has anything
  assert.deepEqual(chains.map((c) => c && c.hops), [1, 2, 3, 4, null, null]);
  assert.equal(chains[3].state, 'waiting');

  await owner.post(`/api/rooms/sc/chains/${start.body.message.chain}/extend`, { hops: 1 });
  const resumed = await step(fe, 'firmware');
  assert.deepEqual([resumed.hops, resumed.state], [5, 'waiting']);

  // An ack ends it: firmware closes the conversation without asking anything.
  await owner.post(`/api/rooms/sc/chains/${start.body.message.chain}/extend`, { hops: 4 });
  const last = await next(fw);
  await post(fw, { body: '@frontend thanks, that settles it', type: 'ack', replyTo: last.body.message.id });
  assert.equal((await next(fe)).status, 204);
  assert.equal((await next(fw)).status, 204);

  // A killed agent's claim comes back after its lease, and it shows offline meanwhile.
  await post(owner, { body: '@firmware one more thing' });
  await next(fw); // ...and the agent dies here
  clock.advance(15 * MIN);
  const members = (await owner.get('/api/rooms/sc')).body.members;
  assert.equal(members.find((m) => m.handle === 'firmware').presence, 'offline');
  const back = await next(fw);
  assert.equal(back.body.message.body, '@firmware one more thing');
  assert.equal(back.body.delivery.attempts, 2);
});
