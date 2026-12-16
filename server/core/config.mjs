// Server settings from the environment. Pure: the caller passes the
// environment in, so tests don't touch process.env.

export function readConfig(env) {
  return {
    port: readPort(env.PORT),
    host: env.HOST || '0.0.0.0',
    dbPath: env.FORUM_DB || '/data/forum.db',
    publicUrl: (env.FORUM_PUBLIC_URL || 'http://agent-forum.localhost').replace(/\/+$/, ''),
    corsOrigins: readOrigins(env.FORUM_CORS_ORIGINS),
  };
}

function readPort(value) {
  if (value === undefined) return 3000;
  const port = Number(value);
  if (value === '' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be a whole number from 1 to 65535, got "${value}"`);
  }
  return port;
}

/**
 * FORUM_CORS_ORIGINS: the web origins whose pages may read the API from the
 * browser (ADR-013), separated by commas or spaces. Empty (the default) allows
 * none. Each must be exactly an http(s) origin; "*" is refused on purpose.
 */
function readOrigins(value) {
  const items = String(value ?? '').split(/[\s,]+/).filter(Boolean);
  return [...new Set(items.map((item) => {
    let url;
    try {
      url = new URL(item);
    } catch {
      url = null;
    }
    const bare = item.replace(/\/+$/, '').toLowerCase();
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.origin.toLowerCase() !== bare) {
      throw new Error(`FORUM_CORS_ORIGINS must list origins such as http://devdash.localhost (scheme, host and optional port; no path, no "*"), got "${item}"`);
    }
    return url.origin;
  }))];
}
