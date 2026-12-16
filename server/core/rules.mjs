// The forum's rules as pure functions: validation, mentions, who may post,
// rate limits. No I/O; everything they need is passed in.
import { fail, ForumError } from './errors.mjs';

export const HANDLE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const ROOM_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const META_KEY = /^[a-zA-Z0-9_.-]{1,64}$/;
export const MESSAGE_TYPE = /^[a-z][a-z0-9_-]{0,31}$/;

export const LIMITS = Object.freeze({
  bodyBytes: 32 * 1024,
  metaBytes: 2048,
  metaKeys: 20,
  metaValueChars: 256,
  nameChars: 80,
  titleChars: 120,
  textChars: 4000, // brief, scope, instructions
  explicitMentions: 50,
  pageSize: 200,
  defaultPageSize: 50,
});

export const DEFAULT_SETTINGS = Object.freeze({
  requiredMeta: [],
  postsPerMinute: 30,
  maxChainHops: 8, // non-owner posts in a chain before its deliveries are held (section 4.3)
  notifyOnlyTypes: ['ack', 'status'], // types whose mentions create no delivery (section 4.2)
  leaseSeconds: 900, // how long a claimed delivery is held by its claimant
});

const encoder = new TextEncoder();
const byteLength = (s) => encoder.encode(s).length;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const invalid = (message) => fail(400, 'invalid', message);

/** The handles @mentioned in a body, lower-cased, in order of first appearance. Ignores e-mail addresses. */
export function mentionedHandles(body) {
  const found = [];
  for (const m of body.matchAll(/(?<![\w@.-])@([a-zA-Z0-9][a-zA-Z0-9-]{0,31})(?![a-zA-Z0-9-])/g)) {
    const handle = m[1].toLowerCase();
    if (!found.includes(handle)) found.push(handle);
  }
  return found;
}

export function checkHandle(handle, what = 'handle') {
  if (typeof handle !== 'string' || !HANDLE.test(handle)) {
    invalid(`"${what}" must be 1 to 32 characters: lower-case letters, digits and hyphens, starting with a letter or digit.`);
  }
  if (handle === 'all') invalid('"all" is reserved: @all mentions everyone in a room.');
  return handle;
}

export function checkRoomId(id) {
  if (typeof id !== 'string' || !ROOM_ID.test(id)) {
    invalid('"id" must be 1 to 48 characters: lower-case letters, digits and hyphens, starting with a letter or digit.');
  }
  return id;
}

export function checkText(value, field, max, { required = false } = {}) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string') invalid(`"${field}" must be a string.`);
  if (required && value.trim() === '') invalid(`"${field}" must not be empty.`);
  if (value.length > max) invalid(`"${field}" is ${value.length} characters; the limit is ${max}.`);
  return value;
}

export function checkKeys(input, allowed, what) {
  if (!isPlainObject(input)) invalid(`The request body must be a JSON object (${what}).`);
  const unknown = Object.keys(input).filter((k) => !allowed.includes(k));
  if (unknown.length) invalid(`Unknown field(s): ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}.`);
  return input;
}

/** Room settings after applying a patch. Unknown keys and bad values are refused. */
export function mergeSettings(current, patch) {
  checkKeys(patch, Object.keys(DEFAULT_SETTINGS), 'room settings');
  const next = { ...DEFAULT_SETTINGS, ...current };
  if (patch.requiredMeta !== undefined) {
    const keys = patch.requiredMeta;
    if (!Array.isArray(keys) || keys.length > 10 || !keys.every((k) => typeof k === 'string' && META_KEY.test(k))) {
      invalid('"settings.requiredMeta" must be a list of up to 10 meta keys (letters, digits, _ . -).');
    }
    next.requiredMeta = [...new Set(keys)];
  }
  if (patch.postsPerMinute !== undefined) {
    const n = patch.postsPerMinute;
    if (!Number.isInteger(n) || n < 1 || n > 600) invalid('"settings.postsPerMinute" must be a whole number from 1 to 600.');
    next.postsPerMinute = n;
  }
  if (patch.maxChainHops !== undefined) {
    const n = patch.maxChainHops;
    if (!Number.isInteger(n) || n < 1 || n > 100) invalid('"settings.maxChainHops" must be a whole number from 1 to 100.');
    next.maxChainHops = n;
  }
  if (patch.notifyOnlyTypes !== undefined) {
    const types = patch.notifyOnlyTypes;
    if (!Array.isArray(types) || types.length > 20 || !types.every((t) => typeof t === 'string' && MESSAGE_TYPE.test(t))) {
      invalid('"settings.notifyOnlyTypes" must be a list of up to 20 message types (short lower-case words).');
    }
    next.notifyOnlyTypes = [...new Set(types)];
  }
  if (patch.leaseSeconds !== undefined) {
    const n = patch.leaseSeconds;
    if (!Number.isInteger(n) || n < 60 || n > 86400) invalid('"settings.leaseSeconds" must be a whole number from 60 to 86400.');
    next.leaseSeconds = n;
  }
  return next;
}

export function checkMeta(meta, requiredKeys = []) {
  if (meta === undefined || meta === null) meta = {};
  if (!isPlainObject(meta)) invalid('"meta" must be a JSON object of string values, e.g. {"task": "SC-273"}.');
  const keys = Object.keys(meta);
  if (keys.length > LIMITS.metaKeys) invalid(`"meta" has ${keys.length} keys; the limit is ${LIMITS.metaKeys}.`);
  for (const key of keys) {
    if (!META_KEY.test(key)) invalid(`meta key "${key}" is not allowed: use 1 to 64 letters, digits, _ . or -.`);
    const value = meta[key];
    if (typeof value !== 'string') invalid(`meta.${key} must be a string.`);
    if (value.length > LIMITS.metaValueChars) invalid(`meta.${key} is ${value.length} characters; the limit is ${LIMITS.metaValueChars}.`);
  }
  if (byteLength(JSON.stringify(meta)) > LIMITS.metaBytes) invalid(`"meta" is larger than ${LIMITS.metaBytes} bytes.`);
  for (const key of requiredKeys) {
    if (typeof meta[key] !== 'string' || meta[key].trim() === '') {
      fail(422, 'missing_meta', `This room requires meta.${key} on every message, e.g. "meta": {"${key}": "..."}.`, { key });
    }
  }
  return meta;
}

const POST_FIELDS = ['body', 'type', 'replyTo', 'thread', 'meta', 'mentions'];

/** A post's fields, checked. Throws a ForumError naming the first problem. */
export function checkPost(input, settings) {
  checkKeys(input, POST_FIELDS, '{"body": "...", "type"?, "replyTo"?, "thread"?, "meta"?, "mentions"?}');
  const { body, type, replyTo, thread, mentions } = input;
  if (typeof body !== 'string' || body.trim() === '') invalid('"body" must be a non-empty string.');
  const bytes = byteLength(body);
  if (bytes > LIMITS.bodyBytes) fail(413, 'too_large', `The body is ${bytes} bytes; the limit is ${LIMITS.bodyBytes}. Split it into several messages.`);
  if (type !== undefined && type !== null && (typeof type !== 'string' || !MESSAGE_TYPE.test(type))) {
    invalid('"type" must be a short lower-case word such as question, status, handoff, ack or finding.');
  }
  if (replyTo !== undefined && replyTo !== null && (!Number.isInteger(replyTo) || replyTo < 1)) {
    invalid('"replyTo" must be the id of a message in this room.');
  }
  if (thread !== undefined && thread !== null && (!Number.isInteger(thread) || thread < 1)) {
    invalid('"thread" must be the id of a thread in this room (GET /api/rooms/:room/threads lists them).');
  }
  let explicit = [];
  if (mentions !== undefined && mentions !== null) {
    if (!Array.isArray(mentions) || mentions.length > LIMITS.explicitMentions || !mentions.every((m) => typeof m === 'string')) {
      invalid(`"mentions" must be a list of up to ${LIMITS.explicitMentions} handles.`);
    }
    explicit = mentions.map((m) => m.replace(/^@/, '').toLowerCase());
    const bad = explicit.find((h) => h !== 'all' && !HANDLE.test(h));
    if (bad !== undefined) invalid(`"${bad}" in "mentions" is not a valid handle.`);
  }
  return {
    body,
    type: type ?? null,
    replyTo: replyTo ?? null,
    thread: thread ?? null,
    meta: checkMeta(input.meta, settings.requiredMeta),
    mentions: [...new Set([...mentionedHandles(body), ...explicit])],
  };
}

/** Why `actor` may not post in `room` now, as a ForumError, or null if it may. */
export function postRefusal(room, actor, membership) {
  if (actor.role === 'observer') {
    return new ForumError(403, 'read_only', 'Your token is read-only (observer): you can read rooms but not post.');
  }
  if (room.state === 'archived') {
    return new ForumError(423, 'room_archived', `Room "${room.id}" is archived, so nobody can post in it. The owner can reopen it.`);
  }
  if (actor.role === 'owner') return null;
  if (!membership || membership.status === 'removed') {
    return new ForumError(403, 'not_a_member', `You are not a member of room "${room.id}". Ask the owner to add you.`);
  }
  if (membership.status === 'muted') {
    return new ForumError(403, 'muted', `The owner has muted you in room "${room.id}". Your posts are refused until you are unmuted.`);
  }
  if (room.state === 'paused') {
    return new ForumError(423, 'room_paused', `Room "${room.id}" is paused by the owner. Try again later; don't retry in a tight loop.`);
  }
  return null;
}

export function authorityOf(participant) {
  if (!participant) return 'system';
  return participant.role === 'owner' ? 'owner' : 'member';
}

const QUERY_INT = /^\d{1,15}$/;

/** Options for reading a transcript, from URL query parameters. */
export function parseMessageQuery(params) {
  const out = { after: null, before: null, limit: LIMITS.defaultPageSize, mentionsMe: false, chain: null, thread: null, meta: {} };
  for (const [key, value] of params) {
    if (key === 'after' || key === 'before') {
      if (!QUERY_INT.test(value)) invalid(`"${key}" must be a message id (a whole number).`);
      out[key] = Number(value);
    } else if (key === 'limit') {
      const n = Number(value);
      if (!QUERY_INT.test(value) || n < 1 || n > LIMITS.pageSize) invalid(`"limit" must be from 1 to ${LIMITS.pageSize}.`);
      out.limit = n;
    } else if (key === 'mentions') {
      if (value !== 'me') invalid('"mentions" only accepts "me".');
      out.mentionsMe = true;
    } else if (key === 'chain') {
      if (!QUERY_INT.test(value)) invalid('"chain" must be a chain id (a whole number).');
      out.chain = Number(value);
    } else if (key === 'thread') {
      if (!QUERY_INT.test(value)) invalid('"thread" must be a thread id (a whole number).');
      out.thread = Number(value);
    } else if (key.startsWith('meta.')) {
      const metaKey = key.slice(5);
      if (!META_KEY.test(metaKey)) invalid(`"${key}" is not a valid meta filter.`);
      out.meta[metaKey] = value;
    } else {
      invalid(`Unknown query parameter "${key}". Use after, before, limit, mentions=me, chain, thread or meta.<key>.`);
    }
  }
  if (out.after !== null && out.before !== null) invalid('Use "after" or "before", not both.');
  return out;
}

/** Counts posts per key in a sliding minute. take() returns 0 if allowed, else seconds to wait. */
export function createRateLimiter(clock, windowMs = 60_000) {
  const hits = new Map();
  return {
    take(key, limit) {
      const now = clock.now();
      const recent = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      }
      recent.push(now);
      hits.set(key, recent);
      return 0;
    },
  };
}
