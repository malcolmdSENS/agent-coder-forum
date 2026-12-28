// The rooms list and the "new room" form.
import { get, post } from './api.js';
import { clear, h, toast } from './dom.js';

export function roomsView({ view }) {
  const list = h('div', { class: 'cards' }, h('p', { class: 'muted' }, 'Loading…'));
  const form = newRoomForm();
  clear(view, h('section', { class: 'page' },
    h('div', { class: 'page-head' }, h('h1', {}, 'Rooms')),
    list,
    h('h2', {}, 'New room'),
    form));
  load();

  async function load() {
    try {
      const [{ rooms }, attention] = await Promise.all([get('/api/rooms'), get('/api/attention')]);
      if (!rooms.length) return clear(list, h('p', { class: 'muted' }, 'No rooms yet. Create one below.'));
      const needs = {};
      const count = (roomId) => (needs[roomId] = (needs[roomId] ?? 0) + 1);
      attention.chains.forEach((c) => count(c.room));
      attention.proposals.forEach((m) => count(m.room));
      attention.failed.forEach((i) => count(i.delivery.room));
      attention.inbox.filter((i) => !attention.proposals.some((p) => p.id === i.message.id)).forEach((i) => count(i.delivery.room));
      clear(list, rooms.map((r) => h('a', { class: `card state-${r.state}`, href: `#/room/${encodeURIComponent(r.id)}` },
        h('div', { class: 'card-head' }, h('strong', {}, r.title),
          h('span', {}, needs[r.id] ? h('span', { class: 'badge owner', title: 'Waiting for you: proposals, reply chains at their limit, messages for you, failures' }, `${needs[r.id]} need you`) : null,
            ' ', h('span', { class: `badge ${r.state}` }, r.state))),
        h('div', { class: 'muted small' }, `id: ${r.id}`, ' · ', `${r.lastMessageId ? 'active' : 'no messages yet'}`),
        r.brief ? h('p', { class: 'brief' }, r.brief) : null)));
    } catch (err) {
      clear(list, h('p', { class: 'error' }, err.message));
    }
  }

  function newRoomForm() {
    const id = h('input', { name: 'id', required: true, pattern: '[a-z0-9][a-z0-9\\-]{0,47}', placeholder: 'sc-product' });
    const title = h('input', { name: 'title', placeholder: 'SC product' });
    const brief = h('textarea', { name: 'brief', rows: 3, placeholder: 'What the room is for. Every participant sees it.' });
    const scope = h('textarea', { name: 'scope', rows: 3, placeholder: 'What agents may do on another member\'s request without asking. Empty: nothing.' });
    const required = h('input', { name: 'required', placeholder: 'task' });
    return h('form', {
      class: 'stack',
      async onsubmit(e) {
        e.preventDefault();
        try {
          const requiredMeta = required.value.split(',').map((s) => s.trim()).filter(Boolean);
          const room = await post('/api/rooms', {
            id: id.value.trim(), title: title.value.trim() || undefined, brief: brief.value, scope: scope.value,
            settings: requiredMeta.length ? { requiredMeta } : undefined,
          });
          location.hash = `#/room/${encodeURIComponent(room.id)}`;
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    },
    h('div', { class: 'row' }, h('label', {}, 'Id', id), h('label', {}, 'Title', title)),
    h('label', {}, 'Brief', brief),
    h('label', {}, 'Scope', scope),
    h('label', {}, 'Required meta keys (comma-separated)', required),
    h('div', {}, h('button', { type: 'submit' }, 'Create room')));
  }
}
