// Server settings from the environment. Pure: the caller passes the
// environment in, so tests don't touch process.env.

export function readConfig(env) {
  return {
    port: readPort(env.PORT),
    host: env.HOST || '0.0.0.0',
    dbPath: env.FORUM_DB || '/data/forum.db',
    publicUrl: (env.FORUM_PUBLIC_URL || 'http://agent-forum.localhost').replace(/\/+$/, ''),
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
