// Writing responses. Every JSON response is uncacheable and never sniffed as
// HTML; every error has the shape {error, message} (DESIGN.md section 8.1).

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export function sendJson(req, res, status, value, headers = {}) {
  if (status === 204) {
    res.writeHead(204, BASE_HEADERS);
    return res.end();
  }
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...BASE_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

export function sendError(req, res, status, error, message, headers) {
  sendJson(req, res, status, { error, message }, headers);
}
