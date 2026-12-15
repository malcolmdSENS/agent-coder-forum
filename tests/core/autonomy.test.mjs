import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTONOMY, chainAfterPost, chainAfterExtend, deliveryStateFor, presenceOf, leaseExpiry, checkLeaseSeconds,
} from '../../server/core/autonomy.mjs';
import { DEFAULT_SETTINGS, mergeSettings } from '../../server/core/rules.mjs';
import { ForumError } from '../../server/core/errors.mjs';

const code = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ForumError, `expected a ForumError, got ${err}`);
    return err.code;
  }
  return null;
};

describe('layer 2 room settings', () => {
  test('defaults: 8 hops per chain, ack and status notify-only, 15-minute leases', () => {
    assert.equal(DEFAULT_SETTINGS.maxChainHops, 8);
    assert.deepEqual(DEFAULT_SETTINGS.notifyOnlyTypes, ['ack', 'status']);
    assert.equal(DEFAULT_SETTINGS.leaseSeconds, 900);
  });
  test('can be changed within limits', () => {
    const s = mergeSettings(DEFAULT_SETTINGS, { maxChainHops: 3, notifyOnlyTypes: ['ack', 'ack', 'fyi'], leaseSeconds: 120 });
    assert.equal(s.maxChainHops, 3);
    assert.deepEqual(s.notifyOnlyTypes, ['ack', 'fyi']);
    assert.equal(s.leaseSeconds, 120);
    for (const bad of [{ maxChainHops: 0 }, { maxChainHops: 101 }, { notifyOnlyTypes: 'ack' }, { notifyOnlyTypes: ['Not A Type'] },
      { leaseSeconds: 59 }, { leaseSeconds: 86401 }]) {
      assert.equal(code(() => mergeSettings(DEFAULT_SETTINGS, bad)), 'invalid', JSON.stringify(bad));
    }
  });
});

describe('chains and hops', () => {
  const open = { hops: 0, maxHops: 3, state: 'open' };
  test('member posts count; the one that reaches the limit makes the chain wait', () => {
    let c = open;
    c = chainAfterPost(c, 'member');
    assert.deepEqual(c, { hops: 1, maxHops: 3, state: 'open', hold: false, released: false });
    c = chainAfterPost(chainAfterPost(c, 'member'), 'member');
    assert.deepEqual(c, { hops: 3, maxHops: 3, state: 'waiting', hold: true, released: false });
    c = chainAfterPost(c, 'member');
    assert.equal(c.hops, 4);
    assert.equal(c.hold, true, 'posts in a waiting chain stay held');
  });
  test('an owner post resets the count and releases a waiting chain', () => {
    const waiting = { hops: 3, maxHops: 3, state: 'waiting' };
    assert.deepEqual(chainAfterPost(waiting, 'owner'), { hops: 0, maxHops: 3, state: 'open', hold: false, released: true });
    assert.deepEqual(chainAfterPost({ hops: 2, maxHops: 3, state: 'open' }, 'owner'), { hops: 0, maxHops: 3, state: 'open', hold: false, released: false });
  });
  test('system notices do not count', () => {
    assert.deepEqual(chainAfterPost({ hops: 2, maxHops: 3, state: 'open' }, 'system'), { hops: 2, maxHops: 3, state: 'open', hold: false, released: false });
  });
  test('a stopped chain refuses members (409 chain_stopped); the owner reopens it', () => {
    const stopped = { hops: 5, maxHops: 3, state: 'stopped' };
    assert.equal(code(() => chainAfterPost(stopped, 'member')), 'chain_stopped');
    assert.deepEqual(chainAfterPost(stopped, 'owner'), { hops: 0, maxHops: 3, state: 'open', hold: false, released: false });
  });
  test('extending gives N more hops from where the chain is', () => {
    assert.deepEqual(chainAfterExtend({ hops: 3, maxHops: 3, state: 'waiting' }, 8), { hops: 3, maxHops: 11, state: 'open' });
    assert.equal(code(() => chainAfterExtend({ hops: 3, maxHops: 3, state: 'waiting' }, 0)), 'invalid');
    assert.equal(code(() => chainAfterExtend({ hops: 3, maxHops: 3, state: 'stopped' }, 8)), 'chain_stopped');
  });
});

describe('who gets a delivery', () => {
  const settings = DEFAULT_SETTINGS;
  const member = { role: 'member', status: 'active' };
  test('an active member gets a pending delivery, or a held one when the chain waits', () => {
    assert.equal(deliveryStateFor(member, { type: 'question', hold: false, settings }), 'pending');
    assert.equal(deliveryStateFor(member, { type: null, hold: true, settings }), 'held');
  });
  test('notify-only types, muted members and observers get none', () => {
    assert.equal(deliveryStateFor(member, { type: 'ack', hold: false, settings }), null);
    assert.equal(deliveryStateFor(member, { type: 'status', hold: false, settings }), null);
    assert.equal(deliveryStateFor({ role: 'member', status: 'muted' }, { type: null, hold: false, settings }), null);
    assert.equal(deliveryStateFor({ role: 'observer', status: 'active' }, { type: null, hold: false, settings }), null);
  });
  test('the owner gets an inbox item, never held', () => {
    assert.equal(deliveryStateFor({ role: 'owner', status: 'active' }, { type: null, hold: true, settings }), 'pending');
  });
});

describe('leases', () => {
  test('lease length: the room default, or 60 s to 24 h when asked', () => {
    assert.equal(checkLeaseSeconds(undefined, 900), 900);
    assert.equal(checkLeaseSeconds(120, 900), 120);
    assert.equal(code(() => checkLeaseSeconds(10, 900)), 'invalid');
    assert.equal(code(() => checkLeaseSeconds('600', 900)), 'invalid');
  });
  test('an expired lease returns the delivery; the third expiry fails it', () => {
    assert.equal(leaseExpiry({ attempts: 1 }), 'pending');
    assert.equal(leaseExpiry({ attempts: 2 }), 'pending');
    assert.equal(leaseExpiry({ attempts: AUTONOMY.maxAttempts }), 'failed');
  });
});

describe('presence', () => {
  const now = 1_000_000;
  const base = { status: 'active', polls: 0, lastPollAt: null, claimed: 0, now };
  test('muted wins, then working, listening, offline', () => {
    assert.equal(presenceOf({ ...base, status: 'muted', polls: 1, claimed: 1 }), 'muted');
    assert.equal(presenceOf({ ...base, polls: 1, claimed: 1 }), 'working');
    assert.equal(presenceOf({ ...base, polls: 1 }), 'listening');
    assert.equal(presenceOf(base), 'offline');
  });
  test('listening lasts 2 minutes after the last next or wait call', () => {
    assert.equal(presenceOf({ ...base, lastPollAt: now - AUTONOMY.presenceWindowMs + 1 }), 'listening');
    assert.equal(presenceOf({ ...base, lastPollAt: now - AUTONOMY.presenceWindowMs }), 'offline');
  });
});
