// The HTTP layer: turns requests into calls on the store and core, and their
// results into responses. Layer 0 serves only /health.
import { schemaVersion } from '../store/db.mjs';
import { sendError, sendJson } from './respond.mjs';

export function createApp({ db, version, log = console.error }) {
  return function handle(req, res) {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://forum.invalid').pathname;
      if (pathname === '/health') return health(req, res);
      return sendError(req, res, 404, 'not_found', `Nothing is served at ${pathname}.`);
    } catch (err) {
      log(`${req.method} ${pathname || req.url} failed:`, err);
      if (res.headersSent) return res.destroy();
      return sendError(req, res, 500, 'internal', 'The server hit an unexpected error. It has been logged.');
    }
  };

  function health(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendError(req, res, 405, 'method_not_allowed', '/health only answers GET and HEAD.', {
        allow: 'GET, HEAD',
      });
    }
    let schema;
    try {
      schema = schemaVersion(db);
    } catch (err) {
      log('health check: the database could not be read:', err);
      return sendError(req, res, 503, 'unavailable', 'The database cannot be read. See the server log.');
    }
    return sendJson(req, res, 200, { ok: true, version, schema });
  }
}
