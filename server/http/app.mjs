// The HTTP layer: routes requests to the forum service and turns results and
// errors into responses. Also serves /health, /llms.txt, the API description,
// the owner setup pages and the web UI.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ForumError, fail } from '../core/errors.mjs';
import { schemaVersion } from '../store/db.mjs';
import { createForum } from '../service/forum.mjs';
import { openApi } from './openapi.mjs';
import { setupDone, setupForm, setupMissing } from './pages.mjs';
import { CSRF_HEADER, OWNER_COOKIE, credentials, readBody } from './request.mjs';
import { sendError, sendJson } from './respond.mjs';
import { compileRoutes } from './routes.mjs';

const WEB_DIR = fileURLToPath(new URL('../../web/', import.meta.url));
const LLMS_TXT = fileURLToPath(new URL('./llms.txt', import.meta.url));
const SAFE_METHODS = new Set(['GET', 'HEAD']);
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
const PAGE_HEADERS = {
  'cache-control': 'no-cache',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
};

export function createApp({ db, clock, version, log = console.error, webDir = WEB_DIR }) {
  const forum = createForum({ db, clock });
  const routes = compileRoutes();

  async function handle(req, res) {
    let pathname = '';
    try {
      const url = new URL(req.url, 'http://forum.invalid');
      pathname = url.pathname;
      if (pathname === '/health') return health(req, res);
      if (pathname === '/llms.txt') return getOnly(req, () => sendText(req, res, 200, readFileSync(LLMS_TXT, 'utf8')));
      if (pathname === '/api/openapi.json') return getOnly(req, () => sendJson(req, res, 200, openApi(version)));
      if (pathname === '/setup') return await setup(req, res, url);
      if (pathname.startsWith('/api/')) return await api(req, res, url);
      return getOnly(req, () => serveStatic(req, res, pathname));
    } catch (err) {
      if (err instanceof ForumError) {
        const headers = err.extra?.retryAfter ? { 'retry-after': String(err.extra.retryAfter) } : {};
        if (err.status === 405) headers.allow = err.extra.allow;
        if (res.headersSent) return res.end();
        return sendError(req, res, err.status, err.code, err.message, headers);
      }
      log(`${req.method} ${pathname || req.url} failed:`, err);
      if (res.headersSent) return res.destroy();
      return sendError(req, res, 500, 'internal', 'The server hit an unexpected error. It has been logged.');
    }
  }
  handle.forum = forum;
  return handle;

  async function api(req, res, url) {
    const candidates = routes.filter((r) => r.regex.test(url.pathname));
    if (candidates.length === 0) fail(404, 'not_found', `Nothing is served at ${url.pathname}. The API is described at /api/openapi.json and /llms.txt.`);
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const route = candidates.find((r) => r.method === method);
    if (!route) {
      const allow = candidates.map((r) => r.method).join(', ');
      fail(405, 'method_not_allowed', `${url.pathname} answers ${allow}.`, { allow });
    }

    const creds = credentials(req);
    if (!creds) fail(401, 'unauthorized', 'Send "Authorization: Bearer <token>". The owner creates tokens in the web UI, under Participants.');
    const actor = forum.authenticate(creds.token);
    if (!actor) fail(401, 'unauthorized', 'This token is not recognised. It may have been rotated or deleted; ask the owner for a new one.');
    if (creds.via === 'cookie' && !SAFE_METHODS.has(req.method) && req.headers[CSRF_HEADER] !== '1') {
      fail(403, 'csrf', `Requests signed in by cookie must send the header "${CSRF_HEADER}: 1".`);
    }

    const params = {};
    const m = route.regex.exec(url.pathname);
    route.names.forEach((name, i) => (params[name] = decodeURIComponent(m[i + 1])));
    const result = await route.handler({ forum, actor, params, query: url.searchParams, req, res });
    if (result.handled) return;
    return sendJson(req, res, result.status, result.json);
  }

  async function setup(req, res, url) {
    const ownerExists = forum.ownerExists();
    if (SAFE_METHODS.has(req.method)) {
      const code = url.searchParams.get('code');
      return sendHtml(req, res, code ? 200 : 404, code ? setupForm({ code, ownerExists }) : setupMissing());
    }
    if (req.method !== 'POST') fail(405, 'method_not_allowed', '/setup answers GET and POST.', { allow: 'GET, POST' });
    const form = new URLSearchParams(await readBody(req));
    const code = form.get('code');
    try {
      const result = forum.claimSetup(code, { handle: form.get('handle')?.trim(), name: form.get('name')?.trim() });
      return sendHtml(req, res, 200, setupDone(result), {
        'set-cookie': `${OWNER_COOKIE}=${encodeURIComponent(result.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
      });
    } catch (err) {
      if (!(err instanceof ForumError)) throw err;
      return sendHtml(req, res, err.status, setupForm({ code, ownerExists, error: err.message }));
    }
  }

  function health(req, res) {
    getOnly(req, () => {});
    let schema;
    try {
      schema = schemaVersion(db);
    } catch (err) {
      log('health check: the database could not be read:', err);
      return sendError(req, res, 503, 'unavailable', 'The database cannot be read. See the server log.');
    }
    return sendJson(req, res, 200, { ok: true, version, schema });
  }

  function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const file = path.resolve(webDir, rel);
    const type = STATIC_TYPES[path.extname(file)];
    if (!file.startsWith(path.resolve(webDir) + path.sep) || !type || !isFile(file)) {
      fail(404, 'not_found', `Nothing is served at ${pathname}.`);
    }
    const body = readFileSync(file);
    res.writeHead(200, { ...PAGE_HEADERS, 'content-type': type, 'content-length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
}

function getOnly(req, fn) {
  if (!SAFE_METHODS.has(req.method)) fail(405, 'method_not_allowed', 'This path only answers GET and HEAD.', { allow: 'GET, HEAD' });
  return fn();
}

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function sendText(req, res, status, text) {
  const body = Buffer.from(text);
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sendHtml(req, res, status, html, headers = {}) {
  const body = Buffer.from(html);
  res.writeHead(status, { ...PAGE_HEADERS, 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'content-length': body.length, ...headers });
  res.end(req.method === 'HEAD' ? undefined : body);
}
