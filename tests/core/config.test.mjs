import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../../server/core/config.mjs';

test('defaults suit the container', () => {
  assert.deepEqual(readConfig({}), {
    port: 3000,
    host: '0.0.0.0',
    dbPath: '/data/forum.db',
    publicUrl: 'http://agent-forum.localhost',
    corsOrigins: [],
  });
});

test('environment variables override the defaults', () => {
  assert.deepEqual(readConfig({ PORT: '8080', HOST: '127.0.0.1', FORUM_DB: '/tmp/x.db', FORUM_PUBLIC_URL: 'http://x.test/' }), {
    port: 8080,
    host: '127.0.0.1',
    dbPath: '/tmp/x.db',
    publicUrl: 'http://x.test',
    corsOrigins: [],
  });
});

test('a bad port is refused with a message that says what is wrong', () => {
  for (const PORT of ['abc', '0', '70000', '30.5', '']) {
    assert.throws(() => readConfig({ PORT }), /PORT must be a whole number from 1 to 65535/, `PORT=${PORT}`);
  }
});

test('FORUM_CORS_ORIGINS lists exact origins', () => {
  assert.deepEqual(readConfig({ FORUM_CORS_ORIGINS: 'http://devdash.localhost, https://b.test:8443/  http://DevDash.localhost' }).corsOrigins,
    ['http://devdash.localhost', 'https://b.test:8443']);
  assert.deepEqual(readConfig({ FORUM_CORS_ORIGINS: '' }).corsOrigins, []);
  for (const bad of ['*', 'ftp://x.test', 'http://x.test/path', 'devdash.localhost', 'http://x.test?a=1', 'http://u:p@x.test']) {
    assert.throws(() => readConfig({ FORUM_CORS_ORIGINS: bad }), /FORUM_CORS_ORIGINS must list origins/, bad);
  }
});
