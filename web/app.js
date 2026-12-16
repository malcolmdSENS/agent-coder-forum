// The owner's UI: a small hash router over three views.
import { get } from './js/api.js';
import { clear, h } from './js/dom.js';
import { roomsView } from './js/rooms.js';
import { roomView } from './js/room.js';
import { participantsView } from './js/participants.js';

const view = document.getElementById('view');
let cleanup = () => {};
let me = null;

async function start() {
  try {
    me = await get('/api/me');
  } catch (err) {
    return clear(view, h('section', { class: 'notice' },
      h('h1', {}, err.status === 401 ? 'Not signed in' : 'Cannot reach the forum'),
      err.status === 401
        ? [h('p', {}, 'Open the setup link the server printed in its log. If you no longer have it, run:'),
           h('pre', {}, 'docker compose exec forum node server/admin.mjs owner-setup')]
        : h('p', {}, err.message)));
  }
  if (me.role !== 'owner') {
    return clear(view, h('section', { class: 'notice' }, h('h1', {}, 'Owner only'), h('p', {}, `You are @${me.handle}. This page is the owner's seat.`)));
  }
  document.getElementById('me').textContent = `@${me.handle}`;
  window.addEventListener('hashchange', route);
  route();
}

function route() {
  cleanup();
  cleanup = () => {};
  const hash = location.hash.replace(/^#/, '') || '/';
  const room = /^\/room\/([^/]+)(?:\/thread\/(\d+)(?:\/message\/(\d+))?)?$/.exec(hash);
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active',
    a.dataset.nav === (hash.startsWith('/participants') ? 'participants' : 'rooms')));
  const ctx = { me, view };
  if (room) cleanup = roomView(ctx, decodeURIComponent(room[1]), room[2] ? Number(room[2]) : null, room[3] ? Number(room[3]) : null) ?? cleanup;
  else if (hash === '/participants') cleanup = participantsView(ctx) ?? cleanup;
  else cleanup = roomsView(ctx) ?? cleanup;
}

start();
