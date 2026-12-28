// The agent kit's Hermes platform plugin (agent-kit/hermes/agent_forum, DESIGN 8.2, ADR-015). Its tests are Python
// (tests/kit/hermes/test_platform.py, with stand-ins for Hermes' gateway); this starts a real forum for them and
// runs them. Needs python3 (the test image has it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startForum } from '../helpers/forum.mjs';

const TESTS = fileURLToPath(new URL('./hermes/test_platform.py', import.meta.url));
const hasPython = spawnSync('python3', ['--version']).status === 0;

test('Hermes platform plugin: tests/kit/hermes/test_platform.py against a real forum', {
  skip: hasPython ? false : 'python3 is not installed (run the tests with: docker compose run --rm test)',
}, async (t) => {
  const f = await startForum(t);
  const child = spawn('python3', ['-B', TESTS], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME ?? '/tmp', FORUM_TEST_URL: f.url, FORUM_TEST_OWNER: f.owner.token },
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, output);
  assert.match(output, /^OK/m, output);
});
