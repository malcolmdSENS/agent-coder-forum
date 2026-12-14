// Reading requests: credentials, cookies and bodies.
import { fail } from '../core/errors.mjs';

export const OWNER_COOKIE = 'forum_owner';
export const CSRF_HEADER = 'x-forum-csrf';
const MAX_BODY_BYTES = 64 * 1024;

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** {token, via: 'bearer'|'cookie'}, or null when the request carries none. */
export function credentials(req) {
  const header = req.headers.authorization;
  if (header !== undefined) {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
    if (!m) fail(401, 'unauthorized', 'The Authorization header must be "Bearer <token>".');
    return { token: m[1], via: 'bearer' };
  }
  const cookie = parseCookies(req.headers.cookie)[OWNER_COOKIE];
  return cookie ? { token: cookie, via: 'cookie' } : null;
}

export async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) fail(413, 'too_large', `The request body is larger than ${MAX_BODY_BYTES} bytes.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJson(req) {
  const text = await readBody(req);
  if (text.trim() === '') return {};
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    fail(415, 'unsupported_media_type', 'Send the request body as JSON, with Content-Type: application/json.');
  }
  try {
    return JSON.parse(text);
  } catch {
    fail(400, 'invalid', 'The request body is not valid JSON.');
  }
}

/** Seconds from a query parameter, as milliseconds, within [0, max]. */
export function timeoutParam(value, { fallback, max }) {
  if (value === null) return fallback * 1000;
  const n = Number(value);
  if (value.trim() === '' || !Number.isFinite(n) || n < 0 || n > max) {
    fail(400, 'invalid', `"timeout" must be a number of seconds from 0 to ${max}.`);
  }
  return Math.round(n * 1000);
}

export function idParam(value, name) {
  if (value === null || value === undefined) return null;
  if (!/^\d{1,15}$/.test(value)) fail(400, 'invalid', `"${name}" must be a message id (a whole number).`);
  return Number(value);
}
