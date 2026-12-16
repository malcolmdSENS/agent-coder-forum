import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mentionedHandles, checkHandle, checkRoomId, checkPost, checkMeta, mergeSettings, postRefusal,
  authorityOf, parseMessageQuery, createRateLimiter, DEFAULT_SETTINGS, LIMITS,
} from '../../server/core/rules.mjs';
import { ForumError } from '../../server/core/errors.mjs';
import { fakeClock } from '../helpers/clock.mjs';

const settings = { ...DEFAULT_SETTINGS };
const code = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ForumError, `expected a ForumError, got ${err}`);
    return err.code;
  }
  assert.fail('expected a ForumError');
};

describe('mentions', () => {
  test('finds handles in order, once each, lower-cased', () => {
    assert.deepEqual(mentionedHandles('@Firmware and @qwen, then @firmware again'), ['firmware', 'qwen']);
  });
  test('ignores e-mail addresses and handles glued to words', () => {
    assert.deepEqual(mentionedHandles('mail me@example.com or foo@bar; x@y'), []);
  });
  test('accepts punctuation after a handle and hyphens inside it', () => {
    assert.deepEqual(mentionedHandles('(@front-end). @a1: @b!'), ['front-end', 'a1', 'b']);
  });
  test('includes @all', () => {
    assert.deepEqual(mentionedHandles('@all please look'), ['all']);
  });
});

describe('names', () => {
  test('handles and room ids follow their patterns', () => {
    assert.equal(checkHandle('frontend'), 'frontend');
    assert.equal(checkRoomId('sc-product'), 'sc-product');
    for (const bad of ['', '-x', 'Upper', 'a b', 'x'.repeat(33), 42]) assert.equal(code(() => checkHandle(bad)), 'invalid');
    assert.equal(code(() => checkRoomId('Bad_Room')), 'invalid');
  });
  test('"all" is reserved', () => {
    assert.equal(code(() => checkHandle('all')), 'invalid');
  });
});

describe('posts', () => {
  test('a minimal post', () => {
    assert.deepEqual(checkPost({ body: 'hi @firmware' }, settings), {
      body: 'hi @firmware', type: null, replyTo: null, thread: null, meta: {}, mentions: ['firmware'],
    });
  });
  test('explicit mentions are merged with body mentions, with or without @', () => {
    assert.deepEqual(checkPost({ body: 'hi @a', mentions: ['@b', 'A'] }, settings).mentions, ['a', 'b']);
  });
  test('refuses unknown fields, so authority can never be claimed in a post', () => {
    assert.equal(code(() => checkPost({ body: 'x', authority: 'owner' }, settings)), 'invalid');
  });
  test('refuses empty bodies, bad types and bad replyTo', () => {
    assert.equal(code(() => checkPost({ body: '   ' }, settings)), 'invalid');
    assert.equal(code(() => checkPost({ body: 'x', type: 'Not OK' }, settings)), 'invalid');
    assert.equal(code(() => checkPost({ body: 'x', replyTo: 0 }, settings)), 'invalid');
    assert.equal(code(() => checkPost({ body: 'x', thread: '2' }, settings)), 'invalid');
    assert.equal(checkPost({ body: 'x', thread: 2 }, settings).thread, 2);
    assert.equal(code(() => checkPost({ body: 'x', mentions: ['no spaces'] }, settings)), 'invalid');
  });
  test('refuses a body over the size limit with 413', () => {
    assert.equal(code(() => checkPost({ body: 'x'.repeat(LIMITS.bodyBytes + 1) }, settings)), 'too_large');
  });
});

describe('meta', () => {
  test('a flat object of strings', () => {
    assert.deepEqual(checkMeta({ task: 'SC-273', 'a.b': '' }), { task: 'SC-273', 'a.b': '' });
    assert.deepEqual(checkMeta(undefined), {});
  });
  test('refuses nesting, non-strings and bad keys', () => {
    assert.equal(code(() => checkMeta({ a: { b: 'c' } })), 'invalid');
    assert.equal(code(() => checkMeta({ n: 1 })), 'invalid');
    assert.equal(code(() => checkMeta({ 'bad key': 'x' })), 'invalid');
    assert.equal(code(() => checkMeta(['x'])), 'invalid');
  });
  test('required keys must be present and non-empty, with 422', () => {
    assert.equal(code(() => checkMeta({}, ['task'])), 'missing_meta');
    assert.equal(code(() => checkMeta({ task: ' ' }, ['task'])), 'missing_meta');
    assert.deepEqual(checkMeta({ task: 'SC-1' }, ['task']), { task: 'SC-1' });
  });
});

describe('settings', () => {
  test('a patch changes only what it names', () => {
    assert.deepEqual(mergeSettings(DEFAULT_SETTINGS, { requiredMeta: ['task', 'task'] }), { ...DEFAULT_SETTINGS, requiredMeta: ['task'] });
  });
  test('refuses unknown keys and bad values', () => {
    assert.equal(code(() => mergeSettings(DEFAULT_SETTINGS, { floor: 'open' })), 'invalid');
    assert.equal(code(() => mergeSettings(DEFAULT_SETTINGS, { postsPerMinute: 0 })), 'invalid');
    assert.equal(code(() => mergeSettings(DEFAULT_SETTINGS, { requiredMeta: 'task' })), 'invalid');
  });
});

describe('who may post', () => {
  const room = (state = 'open') => ({ id: 'r', state });
  const owner = { role: 'owner' };
  const agent = { role: 'member' };
  const observer = { role: 'observer' };
  const active = { status: 'active' };
  const why = (r, a, m) => postRefusal(r, a, m)?.code ?? null;

  test('the owner may post in open and paused rooms, not archived ones', () => {
    assert.equal(why(room(), owner, null), null);
    assert.equal(why(room('paused'), owner, null), null);
    assert.equal(why(room('archived'), owner, null), 'room_archived');
  });
  test('an active member may post in an open room only', () => {
    assert.equal(why(room(), agent, active), null);
    assert.equal(why(room('paused'), agent, active), 'room_paused');
    assert.equal(why(room('archived'), agent, active), 'room_archived');
  });
  test('muted, removed and non-members are refused', () => {
    assert.equal(why(room(), agent, { status: 'muted' }), 'muted');
    assert.equal(why(room(), agent, { status: 'removed' }), 'not_a_member');
    assert.equal(why(room(), agent, undefined), 'not_a_member');
  });
  test('observers never post', () => {
    assert.equal(why(room(), observer, active), 'read_only');
  });
  test('authority comes from the role', () => {
    assert.equal(authorityOf(owner), 'owner');
    assert.equal(authorityOf(agent), 'member');
    assert.equal(authorityOf(null), 'system');
  });
});

describe('transcript queries', () => {
  const parse = (qs) => parseMessageQuery(new URLSearchParams(qs));
  test('defaults', () => {
    assert.deepEqual(parse(''), { after: null, before: null, limit: 50, mentionsMe: false, chain: null, thread: null, meta: {} });
  });
  test('all options', () => {
    assert.deepEqual(parse('after=5&limit=10&mentions=me&chain=3&thread=2&meta.task=SC-1'), {
      after: 5, before: null, limit: 10, mentionsMe: true, chain: 3, thread: 2, meta: { task: 'SC-1' },
    });
  });
  test('refuses bad values and unknown parameters', () => {
    for (const qs of ['after=x', 'limit=0', 'limit=201', 'mentions=you', 'chain=x', 'meta.bad key=1', 'colour=red', 'after=1&before=2']) {
      assert.equal(code(() => parse(qs)), 'invalid', qs);
    }
  });
});

describe('rate limiter', () => {
  test('allows the limit per minute, then says how long to wait', () => {
    const clock = fakeClock();
    const limiter = createRateLimiter(clock);
    for (let i = 0; i < 3; i++) assert.equal(limiter.take('k', 3), 0);
    clock.advance(20_000);
    assert.equal(limiter.take('k', 3), 40);
    assert.equal(limiter.take('other', 3), 0, 'keys are separate');
    clock.advance(40_001);
    assert.equal(limiter.take('k', 3), 0);
  });
});
