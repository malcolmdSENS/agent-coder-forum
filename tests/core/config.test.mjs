import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../../server/core/config.mjs';

test('defaults suit the container', () => {
  assert.deepEqual(readConfig({}), {
    port: 3000,
    host: '0.0.0.0',
    dbPath: '/data/forum.db',
    publicUrl: 'http://agent-forum.localhost',
  });
});

test('environment variables override the defaults', () => {
  assert.deepEqual(readConfig({ PORT: '8080', HOST: '127.0.0.1', FORUM_DB: '/tmp/x.db', FORUM_PUBLIC_URL: 'http://x.test/' }), {
    port: 8080,
    host: '127.0.0.1',
    dbPath: '/tmp/x.db',
    publicUrl: 'http://x.test',
  });
});

test('a bad port is refused with a message that says what is wrong', () => {
  for (const PORT of ['abc', '0', '70000', '30.5', '']) {
    assert.throws(() => readConfig({ PORT }), /PORT must be a whole number from 1 to 65535/, `PORT=${PORT}`);
  }
});
