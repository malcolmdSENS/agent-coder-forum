// Entry point: read settings, open the database, serve. Everything else is in
// modules that take their dependencies as arguments, so tests can build them.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { readConfig } from './core/config.mjs';
import { openDatabase } from './store/db.mjs';
import { createApp } from './http/app.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const config = readConfig(process.env);
const db = openDatabase(config.dbPath);
const server = http.createServer(createApp({ db, version }));

server.listen(config.port, config.host, () => {
  console.log(`agent-forum ${version} listening on ${config.host}:${config.port}, database ${config.dbPath}`);
});

// As PID 1 in a container, Node gets no default signal handling: stop cleanly
// so the database is closed and `docker stop` doesn't wait for its timeout.
function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  server.closeAllConnections();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
