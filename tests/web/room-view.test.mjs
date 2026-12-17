// The room view declares its state, then returns its cleanup function, then defines its helpers as function
// declarations (which are hoisted). A const or let placed after that return never runs, so using it throws
// "Cannot access ... before initialization" the moment a room opens. That has happened twice; this keeps it out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../../web/js/room.js', import.meta.url), 'utf8').split('\n');

test('room.js declares no const or let after the room view returns', () => {
  const start = source.findIndex((l) => l.startsWith('export function roomView('));
  const end = source.findIndex((l, i) => i > start && l === '}');
  const ret = source.findIndex((l, i) => i > start && i < end && /^ {2}return /.test(l));
  assert.ok(start >= 0 && ret > start && end > ret, 'roomView, its return and its end are where this test expects');
  const late = source.slice(ret, end).map((l, i) => [ret + i + 1, l]).filter(([, l]) => /^ {2}(const|let) /.test(l));
  assert.deepEqual(late, [], 'declare these before the return, or make them function declarations');
});

// ---- The room view, run against a fake browser and API -------------------------------------------------------

const { installFakeDom, settle } = await import('../helpers/fake-dom.mjs');

const settings = { requiredMeta: [], postsPerMinute: 30, maxChainHops: 8, notifyOnlyTypes: ['ack', 'status'], leaseSeconds: 900 };
const threadRow = (id, title, extra = {}) => ({
  id, room: 'sc', title, task: null, state: 'open', general: id === 1, messages: 1, lastMessageId: id * 10, createdAt: '2026-12-15T09:00:00.000Z', ...extra,
});
const message = (id, thread, body) => ({
  id, room: 'sc', author: 'frontend', authorName: 'Frontend', authority: 'member', body, type: null, mentions: [], replyTo: null,
  thread, chain: id, meta: {}, decision: null, createdAt: '2026-12-15T09:00:00.000Z',
});
const ROOM = {
  id: 'sc', title: 'SC', brief: '', scope: '', state: 'open', settings, lastMessageId: 20, createdAt: '2026-12-15T09:00:00.000Z',
  members: [{ handle: 'malcolm', name: 'M', kind: 'human', role: 'owner', status: 'active', presence: null }],
  threads: [threadRow(1, 'General'), threadRow(2, 'Register map', { task: 'SC-273' }), threadRow(3, 'Old', { state: 'closed' })],
};

function routes() {
  return {
    'GET /api/rooms/sc': ROOM,
    'GET /api/rooms/sc/messages?thread=1&limit=200': { messages: [message(10, 1, 'general chatter **bold**')], hasMore: false },
    'GET /api/rooms/sc/messages?thread=2&limit=200': { messages: [message(20, 2, 'about registers')], hasMore: false },
    'GET /api/attention?room=sc': { inbox: [], chains: [], proposals: [], failed: [] },
    'GET /api/participants': { participants: [] },
    'POST /api/rooms/sc/messages': (body) => ({ message: { ...message(21, body.thread, body.body) }, notes: [] }),
    'DELETE /api/rooms/sc/messages/10': { message: { ...message(10, 1, ''), meta: {}, removed: '2026-12-17T10:00:00.000Z' }, cancelled: 1 },
  };
}

const tag = (el, name) => (el.tagName === name ? [el] : []).concat(...(el.children ?? []).filter((c) => c.children).map((c) => tag(c, name)));

async function open(t, threadParam = null, messageParam = null) {
  const fake = installFakeDom(routes());
  const { roomView } = await import('../../web/js/room.js');
  const view = document.createElement('main');
  const cleanup = roomView({ view }, 'sc', threadParam, messageParam);
  t.after(() => {
    cleanup();
    fake.restore();
  });
  await settle();
  return { fake, view };
}

test('the room view opens on General, with tabs for the open threads and the closed ones in a picker', async (t) => {
  const { fake, view } = await open(t);
  assert.doesNotMatch(view.textContent, /Cannot open this room/, view.textContent);
  const tabs = view.findAll('thread-tab');
  assert.deepEqual(tabs.map((x) => x.textContent), ['General', 'Register mapSC-273']);
  assert.ok(tabs[0].classList.contains('active'));
  assert.equal(fake.location.hash, '#/room/sc/thread/1');
  assert.match(view.findAll('transcript')[0].textContent, /general chatter/);
  assert.match(view.findAll('thread-bar')[0].textContent, /Closed \(1\)…/);
  assert.equal(fake.sources[0].url, '/api/rooms/sc/stream?after=20');
});

test('the room view opens the thread in the URL; switching, live messages, unread dots and posting follow threads', async (t) => {
  const { fake, view } = await open(t, 2);
  const transcript = () => view.findAll('transcript')[0].textContent;
  assert.match(transcript(), /about registers/);
  assert.match(view.findAll('thread-head')[0].textContent, /Register map.*task: SC-273/);

  fake.sources[0].emit('message', message(30, 1, 'news in general'));
  await settle();
  assert.doesNotMatch(transcript(), /news in general/, 'another thread\'s message is not drawn here');
  assert.equal(view.findAll('thread-tab')[0].findAll('unread-dot').length, 1, 'General gets an unread dot');

  await view.findAll('thread-tab')[0].click();
  await settle();
  assert.equal(fake.location.hash, '#/room/sc/thread/1');
  assert.match(transcript(), /general chatter/);
  assert.equal(view.findAll('thread-tab')[0].findAll('unread-dot').length, 0, 'seen once opened');

  const [text] = tag(view, 'TEXTAREA');
  text.value = 'hello';
  await view.findAll('composer')[0].requestSubmit();
  await settle();
  assert.deepEqual(fake.calls.find((c) => c.key === 'POST /api/rooms/sc/messages').body.thread, 1, 'posts into the thread on screen');

  fake.sources[0].emit('threads', [...ROOM.threads, threadRow(4, 'Fresh', { messages: 0, lastMessageId: 0 })]);
  await settle();
  assert.deepEqual(view.findAll('thread-tab').map((x) => x.textContent), ['General', 'Register mapSC-273', 'Fresh']);
});

test('bodies show as Markdown by default; the toggle switches every body on screen and is remembered', async (t) => {
  const { fake, view } = await open(t);
  const body = () => view.findAll('transcript')[0].findAll('body')[0];
  assert.ok(body().classList.contains('markdown'));
  assert.equal(tag(body(), 'STRONG')[0]?.textContent, 'bold');

  const [box] = tag(view.findAll('toggle')[0], 'INPUT');
  box.checked = false;
  await box.dispatch('change');
  assert.ok(!body().classList.contains('markdown'));
  assert.equal(body().textContent, 'general chatter **bold**', 'raw text when off');
  assert.equal(fake.storage.get('forum.markdown'), 'off');

  fake.sources[0].emit('message', message(31, 1, 'live *one*'));
  await settle();
  assert.equal(view.findAll('transcript')[0].findAll('body')[1].textContent, 'live *one*', 'new messages follow the setting');
});

test('a link to one message opens its thread and shows the message', async (t) => {
  const { fake, view } = await open(t, 2, 20);
  assert.match(view.findAll('thread-head')[0].textContent, /Register map/);
  assert.equal(fake.location.hash, '#/room/sc/thread/2');
  assert.ok(document.getElementById('m20').classList.contains('flash'), 'message #20 is highlighted');
  assert.equal(document.getElementById('m20').tagName, 'ARTICLE');
  assert.doesNotMatch(fake.toasts().textContent, /not loaded/);
});

test('a link to a message in an unknown thread opens General and highlights nothing', async (t) => {
  const { view } = await open(t, 99, 20);
  assert.match(view.findAll('transcript')[0].textContent, /general chatter/);
  assert.equal(document.getElementById('m10').classList.contains('flash'), false);
});

test('the owner removes a message: it asks first, then a placeholder replaces it; another tab\'s removal arrives live', async (t) => {
  const { fake, view } = await open(t);
  const removedAt = '2026-12-17T10:00:00.000Z';
  const placeholder = (m) => ({ ...m, body: '', meta: {}, removed: removedAt });
  let asked = 0;
  globalThis.confirm = () => (asked += 1) > 1; // the first time, the owner says no
  const removeButton = () => document.getElementById('m10').children[0].children.find((c) => c.textContent === 'Remove');

  await removeButton().click();
  await settle();
  assert.equal(fake.calls.filter((c) => c.key.startsWith('DELETE')).length, 0, 'nothing removed when the owner says no');

  await removeButton().click();
  await settle();
  assert.deepEqual(fake.calls.filter((c) => c.key.startsWith('DELETE')).map((c) => c.key), ['DELETE /api/rooms/sc/messages/10']);
  const el = document.getElementById('m10');
  assert.ok(el.classList.contains('removed'));
  assert.match(el.textContent, /Removed by the owner/);
  assert.doesNotMatch(el.textContent, /general chatter/);
  assert.ok(!el.children[0].children.some((c) => c.textContent === 'Remove' || c.textContent === 'Reply'), 'no Reply or Remove on a placeholder');
  assert.match(fake.toasts().textContent, /1 queued delivery cancelled/);

  fake.sources[0].emit('message', message(11, 1, 'another'));
  fake.sources[0].emit('removed', placeholder(message(11, 1, 'another')));
  assert.match(document.getElementById('m11').textContent, /Removed by the owner/);
  assert.doesNotMatch(view.findAll('transcript')[0].textContent, /another/);
});
