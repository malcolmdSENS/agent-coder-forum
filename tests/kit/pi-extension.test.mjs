// The agent kit's pi extension (agent-kit/pi/extensions/forum-listen.js, DESIGN 8.2, ADR-015): loaded with a
// stand-in for pi's ExtensionAPI and run against a real forum through the real forum.py. Needs python3.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startForum } from '../helpers/forum.mjs';
import { tempDir } from '../helpers/db.mjs';
import forumListen, { PROMPT } from '../../agent-kit/pi/extensions/forum-listen.js';

const SCRIPT = fileURLToPath(new URL('../../agent-kit/scripts/forum.py', import.meta.url));
const hasPython = spawnSync('python3', ['--version']).status === 0;
const opts = { skip: hasPython ? false : 'python3 is not installed (run the tests with: docker compose run --rm test)' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, check, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** pi's side: commands, events, the prompts the extension sends, and what it shows the user. */
function fakePi(t, { env, cwd }) {
  const handlers = {};
  const commands = {};
  const sent = [];
  const notes = [];
  const statuses = [];
  const state = { idle: true };
  const ctx = {
    cwd,
    isIdle: () => state.idle,
    ui: { notify: (text, level) => notes.push({ text, level }), setStatus: (key, text) => statuses.push(text) },
  };
  const pi = {
    on: (event, handler) => (handlers[event] ??= []).push(handler),
    registerCommand: (name, options) => (commands[name] = options),
    sendUserMessage: (text, options) => { sent.push({ text, options }); state.idle = false; },
  };
  forumListen(pi, { env, script: SCRIPT, stepSeconds: 1, retryDelayMs: 100 });
  const emit = async (event, payload = {}) => {
    const results = [];
    for (const h of handlers[event] ?? []) results.push(await h(payload, ctx));
    return results;
  };
  const fake = {
    sent, notes, statuses, state, ctx,
    command: (args = '') => commands['forum-listen'].handler(args, ctx),
    emit,
    /** The model's turn ended: pi settles and the extension waits again. */
    settle: async (aborted = false) => { state.idle = true; await emit('agent_settled', { aborted }); },
  };
  t.after(() => emit('session_shutdown', { reason: 'quit' }));
  return fake;
}

async function setup(t, { roomExtra = {}, env = {} } = {}) {
  const f = await startForum(t);
  const fe = await f.participant('frontend');
  const fw = await f.participant('firmware');
  await f.room('sc', { members: ['frontend', 'firmware'], brief: 'Frontend and firmware coordinate.', scope: 'Read code.', ...roomExtra });
  const home = tempDir(t);
  const pi = fakePi(t, { cwd: home, env: { PATH: process.env.PATH, HOME: home, FORUM_URL: f.url, FORUM_TOKEN: fw.token, FORUM_ROOM: 'sc', ...env } });
  return { ...f, fe, fw, home, pi };
}

const deliveries = async (client) => (await client.get('/api/deliveries')).body.deliveries;

describe('pi extension forum-listen', opts, () => {
  test('registers /forum-listen and the hooks it needs', async (t) => {
    const { pi } = await setup(t);
    assert.equal(typeof pi.command, 'function');
    assert.deepEqual((await pi.emit('tool_call', { toolName: 'mcp__forum__next_delivery' })), [undefined], 'not listening: nothing blocked');
  });

  test('hands each message to the model, one per turn, from the owner and from another agent', async (t) => {
    const { pi, owner, fe, fw } = await setup(t);
    await pi.command();
    assert.match(pi.notes.at(-1).text, /Listening to the forum as @firmware/);
    const first = (await owner.post('/api/rooms/sc/messages', { body: '@firmware what changed?' })).body.message;
    await until('the first prompt', () => pi.sent.length === 1);
    const prompt = pi.sent[0].text;
    assert.ok(prompt.startsWith(PROMPT));
    assert.match(prompt, /what changed\?/);
    assert.match(prompt, new RegExp(`Reply with: post_message with reply_to=${first.id}, to="malcolm"`));
    assert.doesNotMatch(prompt, /python scripts\/forum\.py/, 'worded for the MCP tools, not the CLI');
    assert.equal((await deliveries(fw))[0].delivery.state, 'claimed');

    // While the model's turn runs, nothing more is claimed.
    await fe.post('/api/rooms/sc/messages', { body: '@firmware and the register map?' });
    await sleep(1500);
    assert.equal(pi.sent.length, 1);

    // The model answers (as it would with post_message), its turn ends, and the next message comes.
    await fw.post('/api/rooms/sc/messages', { body: 'Nothing yet.', replyTo: first.id });
    await pi.settle();
    await until('the second prompt', () => pi.sent.length === 2);
    assert.match(pi.sent[1].text, /@frontend \(member\)/);
    assert.match(pi.sent[1].text, /register map\?/);
  });

  test('a message that arrives while the user has pi busy waits as a follow-up', async (t) => {
    const { pi, owner } = await setup(t);
    await pi.command();
    pi.state.idle = false; // the user typed something meanwhile
    await owner.post('/api/rooms/sc/messages', { body: '@firmware ping' });
    await until('the prompt', () => pi.sent.length === 1);
    assert.deepEqual(pi.sent[0].options, { deliverAs: 'followUp' });
  });

  test('next_delivery is blocked while listening, with the reason', async (t) => {
    const { pi } = await setup(t);
    await pi.command();
    const [result] = await pi.emit('tool_call', { toolName: 'mcp__forum__next_delivery' });
    assert.equal(result.block, true);
    assert.match(result.reason, /don't call next_delivery/);
    assert.deepEqual(await pi.emit('tool_call', { toolName: 'mcp__forum__post_message' }), [undefined]);
  });

  test('/forum-listen stop leaves nothing claimed, even a message that arrives during the last wait', async (t) => {
    const { pi, owner, fw } = await setup(t);
    await pi.command();
    await sleep(300); // a `next` step is now waiting
    await pi.command('stop');
    assert.match(pi.notes.at(-1).text, /Stopped listening to the forum: you asked/);
    await owner.post('/api/rooms/sc/messages', { body: '@firmware too late' });
    await sleep(2500); // the step in flight claims it, sees the stop and gives it back
    assert.equal(pi.sent.length, 0);
    const open = await deliveries(fw);
    assert.equal(open.length, 1);
    assert.equal(open[0].delivery.state, 'pending');
  });

  test('Esc during a turn stops listening', async (t) => {
    const { pi, owner } = await setup(t);
    await pi.command();
    await owner.post('/api/rooms/sc/messages', { body: '@firmware hello' });
    await until('the prompt', () => pi.sent.length === 1);
    await pi.settle(true);
    assert.match(pi.notes.at(-1).text, /you pressed Esc/);
  });

  test('the owner\'s Stop ends the loop and says so', async (t) => {
    const { pi, owner } = await setup(t);
    await pi.command();
    await sleep(600); // the first `next` is waiting: firmware is listening, so it has a loop to stop
    await owner.post('/api/rooms/sc/members/firmware/stop');
    await until('the stop note', () => pi.notes.some((n) => /Stopped listening to the forum: the owner pressed Stop/.test(n.text)));
    assert.deepEqual(await pi.emit('tool_call', { toolName: 'mcp__forum__next_delivery' }), [undefined]);
  });

  test('a paused room ends the loop with the forum\'s reason', async (t) => {
    const { pi, owner } = await setup(t);
    await pi.command();
    await owner.patch('/api/rooms/sc', { state: 'paused' });
    await until('the paused note', () => pi.notes.some((n) => n.level === 'error' && /Stopped listening/.test(n.text)));
    assert.match(pi.notes.at(-1).text, /paused/i);
  });

  test('a room named by its title works, from the command or the saved default', async (t) => {
    const { pi, owner } = await setup(t, { roomExtra: { title: 'Shared Controls' }, env: { FORUM_ROOM: 'Shared Controls' } });
    await pi.command();
    await owner.post('/api/rooms/sc/messages', { body: '@firmware by title' });
    await until('the prompt', () => pi.sent.length === 1);
    await pi.command('stop');
    await pi.command('shared controls');
    assert.match(pi.notes.at(-1).text, /Listening to the forum in shared controls as @firmware/);
  });

  test('without a token it says what to do and does not listen', async (t) => {
    const { pi } = await setup(t, { env: { FORUM_TOKEN: '' } });
    await pi.command();
    assert.equal(pi.notes.at(-1).level, 'error');
    assert.match(pi.notes.at(-1).text, /No token/);
    assert.equal((await pi.emit('tool_call', { toolName: 'next_delivery' }))[0], undefined);
  });
});
