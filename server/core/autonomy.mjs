// Layer 2's rules as pure functions: chains and hop limits, who gets a
// delivery, leases and presence (DESIGN.md sections 4.2-4.5).
import { fail } from './errors.mjs';

export const AUTONOMY = Object.freeze({
  maxAttempts: 3, // lease expiries before a delivery fails
  presenceWindowMs: 2 * 60 * 1000, // "listening" this long after the last next/wait call
  maxWaitSeconds: 60, // longest single next/wait call
  minLeaseSeconds: 60,
  maxLeaseSeconds: 24 * 60 * 60,
  chainContext: 6, // messages of the chain shown with a next item
});

const CHAIN_STOPPED = 'The owner stopped this conversation (chain), so replies to it are refused. Start a new message if you need to.';

/**
 * A chain after a post with the given authority: the new hop count and state, whether the post's deliveries are
 * held, and whether held deliveries already in the chain are released.
 */
export function chainAfterPost(chain, authority) {
  if (chain.state === 'stopped') {
    if (authority !== 'owner') fail(409, 'chain_stopped', CHAIN_STOPPED);
    return { hops: 0, maxHops: chain.maxHops, state: 'open', hold: false, released: false };
  }
  if (authority === 'owner') {
    return { hops: 0, maxHops: chain.maxHops, state: 'open', hold: false, released: chain.state === 'waiting' };
  }
  if (authority === 'system') return { ...pick(chain), hold: false, released: false };
  const hops = chain.hops + 1;
  const waiting = chain.state === 'waiting' || hops >= chain.maxHops;
  return { hops, maxHops: chain.maxHops, state: waiting ? 'waiting' : 'open', hold: waiting, released: false };
}

/** A chain the owner extends by `more` hops: it opens, with room for `more` posts from where it is. */
export function chainAfterExtend(chain, more) {
  if (chain.state === 'stopped') fail(409, 'chain_stopped', 'This chain is stopped. Post in it to reopen it.');
  if (!Number.isInteger(more) || more < 1 || more > 100) fail(400, 'invalid', '"hops" must be a whole number from 1 to 100.');
  return { hops: chain.hops, maxHops: chain.hops + more, state: 'open' };
}

const pick = ({ hops, maxHops, state }) => ({ hops, maxHops, state });

/**
 * The state of the delivery a mention creates for a member, or null for none. `member` is {role, status}; the
 * owner's deliveries are its inbox and are never held.
 */
export function deliveryStateFor(member, { type, hold, settings }) {
  if (member.role === 'observer' || member.status !== 'active') return null;
  if (type !== null && settings.notifyOnlyTypes.includes(type)) return null;
  if (member.role === 'owner') return 'pending';
  return hold ? 'held' : 'pending';
}

export function checkLeaseSeconds(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < AUTONOMY.minLeaseSeconds || value > AUTONOMY.maxLeaseSeconds) {
    fail(400, 'invalid', `"leaseSeconds" must be a whole number from ${AUTONOMY.minLeaseSeconds} to ${AUTONOMY.maxLeaseSeconds}.`);
  }
  return value;
}

/** What an expired claim becomes: back in the queue, or failed after too many attempts. */
export const leaseExpiry = ({ attempts }) => (attempts >= AUTONOMY.maxAttempts ? 'failed' : 'pending');

/**
 * Presence of a member: `muted`, `working` (holds a claim), `listening` (a next/wait call is open, or ended less
 * than the presence window ago) or `offline`.
 */
export function presenceOf({ status, polls, lastPollAt, claimed, now }) {
  if (status === 'muted') return 'muted';
  if (claimed > 0) return 'working';
  if (polls > 0) return 'listening';
  if (lastPollAt !== null && now - lastPollAt < AUTONOMY.presenceWindowMs) return 'listening';
  return 'offline';
}
