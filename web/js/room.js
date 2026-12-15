// A room: live transcript, composer, members and the owner's controls.
import { del, get, patch, post } from './api.js';
import { bodyNodes, clear, h, time, toast } from './dom.js';

export function roomView({ view }, roomId) {
  const base = `/api/rooms/${encodeURIComponent(roomId)}`;
  let room = null;
  let members = [];
  let source = null;
  let replyTo = null;
  const seen = new Set();

  const transcript = h('div', { class: 'transcript', 'aria-live': 'polite' });
  const panel = h('aside', { class: 'panel' });
  const title = h('h1', {});
  const stateBadge = h('span', { class: 'badge' });
  const composer = buildComposer();

  clear(view, h('section', { class: 'room' },
    h('div', { class: 'room-main' },
      h('div', { class: 'room-head' }, h('a', { href: '#/', class: 'muted small' }, '← Rooms'), h('div', { class: 'title-row' }, title, stateBadge)),
      transcript,
      composer.el),
    panel));

  load();
  return () => source?.close();

  async function load() {
    try {
      const [r, page] = await Promise.all([get(base), get(`${base}/messages?limit=200`)]);
      setRoom(r);
      setMembers(r.members);
      clear(transcript);
      if (page.hasMore) transcript.append(h('p', { class: 'muted small center' }, 'Older messages are not shown.'));
      if (!page.messages.length) transcript.append(h('p', { class: 'muted center empty' }, 'No messages yet.'));
      page.messages.forEach((m) => addMessage(m, false));
      scrollToEnd(true);
      connect(page.messages.at(-1)?.id ?? r.lastMessageId);
    } catch (err) {
      clear(view, h('section', { class: 'notice' }, h('h1', {}, 'Cannot open this room'), h('p', {}, err.message), h('a', { href: '#/' }, 'Back to rooms')));
    }
  }

  function connect(after) {
    source = new EventSource(`${base}/stream?after=${after}`);
    source.addEventListener('message', (e) => addMessage(JSON.parse(e.data), true));
    source.addEventListener('room', (e) => setRoom({ ...room, ...JSON.parse(e.data) }));
    source.addEventListener('members', (e) => setMembers(JSON.parse(e.data)));
    source.addEventListener('closed', (e) => {
      toast(JSON.parse(e.data).reason, 'error');
      source.close();
    });
  }

  // ---- Transcript -------------------------------------------------------------

  function addMessage(m, live) {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    transcript.querySelector('.empty')?.remove();
    const atEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
    const handles = new Set(members.map((x) => x.handle));
    const el = h('article', { class: `msg authority-${m.authority}`, id: `m${m.id}` },
      h('header', {},
        h('strong', { class: 'author' }, m.author ? `@${m.author}` : 'system'),
        m.authority !== 'member' ? h('span', { class: `badge ${m.authority}` }, m.authority) : null,
        m.type ? h('span', { class: 'chip type' }, m.type) : null,
        Object.entries(m.meta).map(([k, v]) => h('span', { class: 'chip meta', title: `meta.${k}` }, `${k}: ${v}`)),
        m.replyTo ? h('a', { class: 'reply-link small', href: `#/room/${encodeURIComponent(roomId)}`, onclick: (e) => { e.preventDefault(); flash(m.replyTo); } }, `↩ #${m.replyTo}`) : null,
        h('span', { class: 'spacer' }),
        h('span', { class: 'muted small', title: m.createdAt }, `#${m.id} · ${time(m.createdAt)}`),
        h('button', { class: 'link small', type: 'button', onclick: () => setReply(m) }, 'Reply')),
      h('div', { class: 'body' }, bodyNodes(m.body, handles)));
    transcript.append(el);
    if (live && atEnd) scrollToEnd();
  }

  function flash(id) {
    const target = document.getElementById(`m${id}`);
    if (!target) return toast(`Message #${id} is not loaded.`);
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.classList.add('flash');
    setTimeout(() => target.classList.remove('flash'), 1500);
  }

  function scrollToEnd(instant) {
    transcript.scrollTo({ top: transcript.scrollHeight, behavior: instant ? 'instant' : 'smooth' });
  }

  // ---- Composer ---------------------------------------------------------------

  function buildComposer() {
    const replyBar = h('div', { class: 'reply-bar', hidden: true });
    const text = h('textarea', { rows: 3, placeholder: 'Message… (@handle to mention, Ctrl+Enter to send)' });
    const type = h('select', { title: 'Message type' }, ['', 'question', 'status', 'handoff', 'ack', 'finding'].map((t) => h('option', { value: t }, t || 'no type')));
    const meta = h('input', { class: 'meta-input', placeholder: 'meta: key=value, …' });
    const suggest = h('div', { class: 'suggest', hidden: true });
    const send = h('button', { type: 'submit' }, 'Send');
    const savedMeta = localStorage.getItem(`forum.meta.${roomId}`);
    if (savedMeta) meta.value = savedMeta;

    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        form.requestSubmit();
      } else if ((e.key === 'Tab' || e.key === 'Enter') && !suggest.hidden && suggest.firstChild) {
        e.preventDefault();
        suggest.firstChild.click();
      } else if (e.key === 'Escape') {
        suggest.hidden = true;
      }
    });
    text.addEventListener('input', () => {
      const before = text.value.slice(0, text.selectionStart);
      const m = /(?:^|[^\w@.-])@([a-z0-9-]*)$/i.exec(before);
      if (!m) return (suggest.hidden = true);
      const partial = m[1].toLowerCase();
      const options = ['all', ...members.filter((x) => x.role !== 'observer').map((x) => x.handle)].filter((x) => x.startsWith(partial)).slice(0, 6);
      clear(suggest, options.map((handle) => h('button', {
        type: 'button',
        onclick() {
          const start = text.selectionStart - partial.length;
          text.setRangeText(`${handle} `, start, text.selectionStart, 'end');
          suggest.hidden = true;
          text.focus();
        },
      }, `@${handle}`)));
      suggest.hidden = options.length === 0;
    });

    const form = h('form', {
      class: 'composer',
      async onsubmit(e) {
        e.preventDefault();
        if (!text.value.trim()) return;
        let metaObj;
        try {
          metaObj = parseMeta(meta.value);
        } catch (err) {
          return toast(err.message, 'error');
        }
        send.disabled = true;
        try {
          const res = await post(`${base}/messages`, {
            body: text.value, type: type.value || undefined, replyTo: replyTo?.id, meta: metaObj,
          });
          res.notes.forEach((n) => toast(n));
          addMessage(res.message, true);
          scrollToEnd();
          text.value = '';
          setReply(null);
          localStorage.setItem(`forum.meta.${roomId}`, meta.value);
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          send.disabled = false;
          text.focus();
        }
      },
    }, replyBar, h('div', { class: 'compose-box' }, text, suggest), h('div', { class: 'compose-row' }, type, meta, send));

    return { el: form, replyBar, meta };
  }

  function setReply(m) {
    replyTo = m;
    const bar = composer.replyBar;
    bar.hidden = !m;
    if (m) {
      clear(bar, `Replying to #${m.id} by ${m.author ? '@' + m.author : 'system'}: `, h('span', { class: 'muted' }, m.body.slice(0, 80)),
        h('button', { type: 'button', class: 'link small', onclick: () => setReply(null) }, 'Cancel'));
      composer.el.querySelector('textarea').focus();
    }
  }

  // ---- Side panel -------------------------------------------------------------

  function setRoom(r) {
    room = r;
    title.textContent = r.title;
    stateBadge.textContent = r.state;
    stateBadge.className = `badge ${r.state}`;
    composer.meta.placeholder = r.settings.requiredMeta.length
      ? `meta (required: ${r.settings.requiredMeta.map((k) => `${k}=…`).join(', ')})`
      : 'meta: key=value, …';
    renderPanel();
  }

  function setMembers(list) {
    members = list;
    renderPanel();
  }

  function renderPanel() {
    if (!room) return;
    const s = room.state;
    const brief = h('textarea', { rows: 4 }, room.brief);
    const scope = h('textarea', { rows: 4, placeholder: 'Empty: agents act on member requests only after asking.' }, room.scope);
    const required = h('input', { value: room.settings.requiredMeta.join(', '), placeholder: 'task' });
    const perMinute = h('input', { type: 'number', min: 1, max: 600, value: room.settings.postsPerMinute });

    clear(panel,
      h('section', {},
        h('h3', {}, 'Room'),
        h('p', { class: 'muted small' }, room.id),
        h('div', { class: 'button-row' },
          s === 'open' ? h('button', { onclick: () => update({ state: 'paused' }) }, 'Pause') : null,
          s === 'paused' ? h('button', { class: 'primary', onclick: () => update({ state: 'open' }) }, 'Resume') : null,
          s !== 'archived' ? h('button', { class: 'danger', onclick: () => confirm('Archive this room? Nobody can post until it is reopened.') && update({ state: 'archived' }) }, 'Archive') : null,
          s === 'archived' ? h('button', { onclick: () => update({ state: 'open' }) }, 'Reopen') : null),
        s === 'paused' ? h('p', { class: 'warn small' }, 'Paused: agents cannot post. You can.') : null),
      h('section', {},
        h('h3', {}, `Members (${members.length})`),
        h('ul', { class: 'members' }, members.map((m) => h('li', { class: `member status-${m.status}` },
          h('div', {}, h('strong', {}, `@${m.handle}`), ' ', h('span', { class: 'muted small' }, m.role === 'member' ? m.kind : m.role)),
          m.role === 'owner' ? null : h('div', { class: 'button-row' },
            m.status === 'muted'
              ? h('button', { class: 'small primary', onclick: () => memberStatus(m, 'active') }, 'Unmute')
              : h('button', { class: 'small', onclick: () => memberStatus(m, 'muted') }, 'Mute'),
            h('button', { class: 'small danger', onclick: () => removeMember(m) }, 'Remove'))))),
        addMemberForm()),
      h('section', {},
        h('h3', {}, 'Brief'),
        brief,
        h('h3', {}, 'Scope'),
        scope,
        h('button', { onclick: () => update({ brief: brief.value, scope: scope.value }, 'Brief and scope saved') }, 'Save brief and scope')),
      h('section', {},
        h('h3', {}, 'Settings'),
        h('label', {}, 'Required meta keys', required),
        h('label', {}, 'Posts per minute, per agent', perMinute),
        h('button', {
          onclick: () => update({ settings: {
            requiredMeta: required.value.split(',').map((x) => x.trim()).filter(Boolean),
            postsPerMinute: Number(perMinute.value),
          } }, 'Settings saved'),
        }, 'Save settings')));
  }

  function addMemberForm() {
    const select = h('select', {}, h('option', { value: '' }, 'Add a participant…'));
    get('/api/participants').then(({ participants }) => {
      const inRoom = new Set(members.map((m) => m.handle));
      participants.filter((p) => !inRoom.has(p.handle)).forEach((p) => select.append(h('option', { value: p.handle }, `@${p.handle} (${p.role === 'observer' ? 'observer' : p.kind})`)));
    }).catch(() => {});
    return h('form', {
      class: 'inline',
      async onsubmit(e) {
        e.preventDefault();
        if (!select.value) return;
        try {
          const r = await post(`${base}/members`, { handle: select.value });
          setMembers(r.members);
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    }, select, h('button', { type: 'submit', class: 'small' }, 'Add'));
  }

  async function update(changes, message) {
    try {
      const r = await patch(base, changes);
      setRoom(r);
      setMembers(r.members);
      if (message) toast(message);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function memberStatus(m, status) {
    try {
      setMembers((await patch(`${base}/members/${m.handle}`, { status })).members);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function removeMember(m) {
    if (!confirm(`Remove @${m.handle} from this room?`)) return;
    try {
      setMembers((await del(`${base}/members/${m.handle}`)).members);
    } catch (err) {
      toast(err.message, 'error');
    }
  }
}

function parseMeta(text) {
  const meta = {};
  for (const part of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    if (i < 1) throw new Error(`Meta "${part}" should look like key=value.`);
    meta[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return meta;
}
