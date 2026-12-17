// A room: live transcript, composer, members and the owner's controls.
import { del, get, patch, post } from './api.js';
import { bodyNodes, clear, h, time, toast } from './dom.js';
import { renderMarkdown } from './markdown.js';

export function roomView({ view }, roomId, threadParam = null, messageParam = null) {
  const base = `/api/rooms/${encodeURIComponent(roomId)}`;
  let room = null;
  let members = [];
  let source = null;
  let replyTo = null;
  let attention = { inbox: [], chains: [], proposals: [], failed: [] };
  let attentionTimer = null;
  let threads = [];
  let current = null; // the thread on screen
  let switching = 0; // bumps on each thread switch, so a slow load can't draw over a newer one
  const seen = new Set();
  const decisionChips = new Map(); // proposal id -> its decision chip, to update in place
  const authors = new Map(); // message id -> author handle, to show who a reply answers
  const shown = new Map(); // message id -> [message, its body element], to redraw bodies when Markdown is toggled
  let markdown = localStorage.getItem('forum.markdown') !== 'off'; // per browser (ADR-012)

  const transcript = h('div', { class: 'transcript', 'aria-live': 'polite' });
  const panel = h('aside', { class: 'panel' });
  const title = h('h1', {});
  const stateBadge = h('span', { class: 'badge' });
  const markdownToggle = h('label', { class: 'toggle small', title: 'Show message bodies as formatted Markdown, or as the raw text' },
    h('input', { type: 'checkbox', checked: markdown, onchange: (e) => setMarkdown(e.target.checked) }), ' Markdown');
  const composer = buildComposer();
  const threadBar = h('nav', { class: 'thread-bar', 'aria-label': 'Threads' });
  const threadHead = h('div', { class: 'thread-head' });

  clear(view, h('section', { class: 'room' },
    h('div', { class: 'room-main' },
      h('div', { class: 'room-head' }, h('a', { href: '#/', class: 'muted small' }, '← Rooms'), h('div', { class: 'title-row' }, title, stateBadge, h('span', { class: 'spacer' }), markdownToggle)),
      threadBar,
      threadHead,
      transcript,
      composer.el),
    panel));

  // The panel is in parts that redraw separately, so a busy room doesn't wipe what the owner is typing.
  const needsBox = h('div', { class: 'panel-part' });
  const roomBox = h('div', { class: 'panel-part' });
  const membersBox = h('div', { class: 'panel-part' });
  const editBox = h('div', { class: 'panel-part' });
  const noteDrafts = new Map(); // proposal id -> note being typed
  let editedFrom = '';
  panel.append(needsBox, roomBox, membersBox, editBox);

  load();
  // Presence turns "offline" by time passing, which sends no event: refresh members now and then.
  const refresh = setInterval(() => get(base).then((r) => setMembers(r.members)).catch(() => {}), 30_000);
  return () => {
    source?.close();
    clearInterval(refresh);
    clearTimeout(attentionTimer);
  };

  async function load() {
    try {
      const r = await get(base);
      setRoom(r);
      setMembers(r.members);
      threads = r.threads;
      loadAttention();
      connect(r.lastMessageId);
      const known = threads.some((t) => t.id === threadParam);
      await selectThread(known ? threadParam : threads.find((t) => t.general).id, known ? messageParam : null);
    } catch (err) {
      clear(view, h('section', { class: 'notice' }, h('h1', {}, 'Cannot open this room'), h('p', {}, err.message), h('a', { href: '#/' }, 'Back to rooms')));
    }
  }

  function connect(after) {
    source = new EventSource(`${base}/stream?after=${after}`);
    source.addEventListener('message', (e) => onMessage(JSON.parse(e.data)));
    source.addEventListener('removed', (e) => onRemoved(JSON.parse(e.data)));
    source.addEventListener('threads', (e) => setThreads(JSON.parse(e.data)));
    source.addEventListener('room', (e) => setRoom({ ...room, ...JSON.parse(e.data) }));
    source.addEventListener('members', (e) => setMembers(JSON.parse(e.data)));
    source.addEventListener('attention', () => {
      clearTimeout(attentionTimer);
      attentionTimer = setTimeout(loadAttention, 150);
    });
    source.addEventListener('closed', (e) => {
      toast(JSON.parse(e.data).reason, 'error');
      source.close();
    });
  }

  // ---- Threads ----------------------------------------------------------------

  function thread(id) {
    return threads.find((t) => t.id === id);
  }

  function seenKey(id) {
    return `forum.seen.${roomId}.${id}`;
  }

  function unread(t) {
    return t.lastMessageId > Number(localStorage.getItem(seenKey(t.id)) ?? 0);
  }

  function markSeen(t) {
    if (t) localStorage.setItem(seenKey(t.id), String(t.lastMessageId));
  }

  /** Shows thread `id`: its transcript, its head, and the composer posting into it. */
  async function selectThread(id, flashId = null) {
    const mine = ++switching;
    current = id;
    history.replaceState(null, '', `#/room/${encodeURIComponent(roomId)}/thread/${id}`);
    setReply(null);
    renderThreads();
    seen.clear();
    shown.clear();
    clear(transcript, h('p', { class: 'muted center' }, 'Loading…'));
    try {
      const page = await get(`${base}/messages?thread=${id}&limit=200`);
      if (mine !== switching) return;
      clear(transcript);
      if (page.hasMore) transcript.append(h('p', { class: 'muted small center' }, 'Older messages are not shown.'));
      if (!page.messages.length) transcript.append(h('p', { class: 'muted center empty' }, 'No messages in this thread yet.'));
      page.messages.forEach((m) => addMessage(m, false));
      markSeen(thread(id));
      renderThreads();
      scrollToEnd(true);
      if (flashId) flash(flashId);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function onMessage(m) {
    const t = thread(m.thread);
    if (t && m.id > t.lastMessageId) {
      t.messages += 1;
      t.lastMessageId = m.id;
    }
    if (m.thread === current) {
      addMessage(m, true);
      markSeen(t);
    }
    renderThreads();
  }

  function setThreads(list) {
    threads = list;
    if (!thread(current)) return selectThread(threads.find((t) => t.general).id);
    renderThreads();
  }

  function renderThreads() {
    const open = threads.filter((t) => t.state === 'open');
    const closed = threads.filter((t) => t.state === 'closed');
    const tab = (t) => h('button', {
      type: 'button', class: `thread-tab${t.id === current ? ' active' : ''}${t.state === 'closed' ? ' closed' : ''}`,
      title: `${t.title}${t.task ? ` · task ${t.task}` : ''} · ${t.messages} message${t.messages === 1 ? '' : 's'}`,
      onclick: () => t.id !== current && selectThread(t.id),
    }, unread(t) && t.id !== current ? h('span', { class: 'unread-dot', title: 'New messages' }) : null, t.title,
    t.task ? h('span', { class: 'chip meta' }, t.task) : null);
    const closedPicker = closed.length ? h('select', {
      class: 'small', title: 'Closed threads',
      onchange: (e) => e.target.value && selectThread(Number(e.target.value)),
    }, h('option', { value: '' }, `Closed (${closed.length})…`), closed.map((t) => h('option', { value: t.id, selected: t.id === current }, t.title))) : null;
    clear(threadBar, open.map(tab), closed.some((t) => t.id === current) ? tab(thread(current)) : null, closedPicker,
      h('button', { type: 'button', class: 'small', onclick: newThread }, '+ New thread'));

    const t = thread(current);
    if (!t) return clear(threadHead);
    clear(threadHead,
      h('strong', {}, t.title), t.task ? h('span', { class: 'chip meta', title: 'Messages here get this meta.task' }, `task: ${t.task}`) : null,
      t.state === 'closed' ? h('span', { class: 'badge archived' }, 'closed') : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'link small', onclick: () => editThread(t, 'title') }, 'Rename'),
      h('button', { class: 'link small', onclick: () => editThread(t, 'task') }, t.task ? 'Change task' : 'Set task'),
      t.general ? null : t.state === 'open'
        ? h('button', { class: 'link small danger', onclick: () => confirm(`Close "${t.title}"? Nobody can post in it, and what is queued in it is cancelled. You can reopen it.`) && patchThread(t, { state: 'closed' }, 'Thread closed') }, 'Close')
        : h('button', { class: 'link small', onclick: () => patchThread(t, { state: 'open' }, 'Thread reopened') }, 'Reopen'));
    setComposerState();
  }

  async function newThread() {
    const name = prompt('New thread: what is it about?');
    if (!name?.trim()) return;
    const task = prompt('Task for this thread (optional, e.g. SC-273). Messages in it get it as meta.task.') ?? '';
    try {
      const { thread: t } = await post(`${base}/threads`, { title: name.trim(), task: task.trim() || undefined });
      if (!thread(t.id)) threads.push(t);
      selectThread(t.id);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function editThread(t, field) {
    const value = prompt(field === 'title' ? 'Thread title' : 'Task (empty for none)', (field === 'title' ? t.title : t.task) ?? '');
    if (value === null) return;
    if (field === 'title' && !value.trim()) return;
    patchThread(t, field === 'title' ? { title: value.trim() } : { task: value.trim() || null }, 'Thread updated');
  }

  async function patchThread(t, changes, message) {
    try {
      const res = await patch(`${base}/threads/${t.id}`, changes);
      Object.assign(t, res.thread);
      renderThreads();
      toast(res.cancelled ? `${message}: ${res.cancelled} queued message${res.cancelled === 1 ? '' : 's'} cancelled` : message);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function setComposerState() {
    const t = thread(current);
    const closed = t?.state === 'closed';
    composer.text.disabled = closed;
    composer.text.placeholder = closed ? 'This thread is closed. Reopen it to post here.' : 'Message… (@handle to mention, Ctrl+Enter to send)';
    if (!room) return;
    const required = room.settings.requiredMeta.filter((k) => !(k === 'task' && t?.task));
    composer.meta.placeholder = [
      required.length ? `meta (required: ${required.map((k) => `${k}=…`).join(', ')})` : 'meta: key=value, …',
      t?.task ? `task ${t.task} comes from the thread` : null,
    ].filter(Boolean).join(' · ');
  }

  // ---- Transcript -------------------------------------------------------------

  function addMessage(m, live) {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    authors.set(m.id, m.author);
    transcript.querySelector('.empty')?.remove();
    const atEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
    transcript.append(messageElement(m));
    if (live && atEnd) scrollToEnd();
  }

  /** A message the owner removed (here or in another tab): redraw it in place as a placeholder. */
  function onRemoved(m) {
    const old = shown.get(m.id);
    if (!old) return;
    const el = document.getElementById(`m${m.id}`);
    if (el) el.replaceWith(messageElement(m));
  }

  async function removeMessage(m) {
    if (!confirm(`Remove message #${m.id}? Its text is deleted for everyone and can't be brought back. A placeholder stays, and work it queued that nobody has picked up is cancelled.`)) return;
    try {
      const r = await del(`${base}/messages/${m.id}`);
      onRemoved(r.message);
      toast(r.cancelled ? `Message removed; ${r.cancelled} queued ${r.cancelled === 1 ? 'delivery' : 'deliveries'} cancelled` : 'Message removed');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function messageElement(m) {
    const handles = new Set(members.map((x) => x.handle));
    let decision = null;
    if (m.decision) {
      decision = h('span', {});
      setDecision(decision, m.decision);
      decisionChips.set(m.id, decision);
    }
    const body = renderBody(m, handles);
    shown.set(m.id, [m, body]);
    return h('article', { class: `msg authority-${m.authority}${m.type === 'notice' ? ' notice-msg' : ''}${m.removed ? ' removed' : ''}`, id: `m${m.id}` },
      h('header', {},
        h('strong', { class: 'author' }, m.author ? `@${m.author}` : 'system'),
        m.authority !== 'member' ? h('span', { class: `badge ${m.authority}` }, m.authority) : null,
        m.type && m.type !== 'notice' ? h('span', { class: 'chip type' }, m.type) : null,
        decision,
        Object.entries(m.meta).map(([k, v]) => h('span', { class: 'chip meta', title: `meta.${k}` }, `${k}: ${v}`)),
        addressees(m).length ? h('span', { class: 'to small', title: 'Mentioned: it is in their queue' }, `→ ${addressees(m).map((x) => `@${x}`).join(' ')}`) : null,
        m.replyTo ? h('a', { class: 'reply-link small', href: `#/room/${encodeURIComponent(roomId)}`, title: 'Show the message this answers', onclick: (e) => { e.preventDefault(); flash(m.replyTo); } },
          authors.get(m.replyTo) ? `↩ @${authors.get(m.replyTo)} #${m.replyTo}` : `↩ #${m.replyTo}`) : null,
        h('span', { class: 'spacer' }),
        h('span', { class: 'muted small', title: `${m.createdAt} · chain ${m.chain}` }, `#${m.id} · ${time(m.createdAt)}`),
        m.authority === 'system' || m.removed ? null : h('button', { class: 'link small', type: 'button', onclick: () => setReply(m) }, 'Reply'),
        m.removed ? null : h('button', { class: 'link small danger', type: 'button', title: 'Remove this message for everyone', onclick: () => removeMessage(m) }, 'Remove')),
      body);
  }

  /** The handles a message mentions that its body doesn't already show (a mention sent as a field, not written in). */
  function addressees(m) {
    if (m.removed) return [];
    return (m.mentions ?? []).filter((x) => !new RegExp(`@${x}(?![\\w-])`, 'i').test(m.body));
  }

  function renderBody(m, handles = new Set(members.map((x) => x.handle))) {
    if (m.removed) return h('div', { class: 'body removed-note' }, `Removed by the owner · ${time(m.removed)}`);
    return markdown
      ? h('div', { class: 'body markdown' }, renderMarkdown(m.body, handles))
      : h('div', { class: 'body' }, bodyNodes(m.body, handles));
  }

  /** Markdown on or off, for this browser: redraws the bodies on screen. */
  function setMarkdown(on) {
    markdown = on;
    localStorage.setItem('forum.markdown', on ? 'on' : 'off');
    for (const [id, [m, old]] of shown) {
      const body = renderBody(m);
      old.replaceWith(body);
      shown.set(id, [m, body]);
    }
  }

  function setDecision(chip, decision) {
    chip.className = `chip decision ${decision}`;
    chip.textContent = decision === 'pending' ? 'waiting for your decision' : decision;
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
            body: text.value, type: type.value || undefined, replyTo: replyTo?.id, thread: replyTo ? undefined : current, meta: metaObj,
          });
          res.notes.forEach((n) => toast(n));
          onMessage(res.message);
          if (res.message.thread !== current) toast(`Posted in "${thread(res.message.thread)?.title ?? 'another thread'}"`);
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

    return { el: form, replyBar, meta, text };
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
    setComposerState();
    renderRoom();
    const editable = JSON.stringify([r.brief, r.scope, r.settings]);
    if (editable !== editedFrom) {
      editedFrom = editable;
      renderEdit();
    }
    renderNeeds();
  }

  function setMembers(list) {
    members = list;
    renderMembers();
  }

  function renderRoom() {
    const s = room.state;
    clear(roomBox, h('section', {},
      h('h3', {}, 'Room'),
      h('p', { class: 'muted small' }, room.id),
      h('div', { class: 'button-row' },
        s === 'open' ? h('button', { onclick: () => update({ state: 'paused' }) }, 'Pause') : null,
        s === 'paused' ? h('button', { class: 'primary', onclick: () => update({ state: 'open' }) }, 'Resume') : null,
        s !== 'archived' ? h('button', { class: 'danger', onclick: () => confirm('Archive this room? Nobody can post until it is reopened.') && update({ state: 'archived' }) }, 'Archive') : null,
        s === 'archived' ? h('button', { onclick: () => update({ state: 'open' }) }, 'Reopen') : null),
      s === 'paused' ? h('p', { class: 'warn small' }, 'Paused: agents cannot post or claim messages. You can post.') : null));
  }

  function renderMembers() {
    clear(membersBox, h('section', {},
      h('h3', {}, `Members (${members.length})`),
      h('ul', { class: 'members' }, members.map((m) => h('li', { class: `member status-${m.status}` },
        h('div', {},
          m.presence ? h('span', { class: `presence ${m.presence}`, title: PRESENCE[m.presence] }) : null,
          h('strong', {}, `@${m.handle}`), ' ',
          h('span', { class: 'muted small' }, m.role === 'member' ? m.kind : m.role, m.presence && m.presence !== 'muted' ? ` · ${m.presence}` : '')),
        m.role === 'owner' ? null : h('div', { class: 'button-row' },
          m.status === 'muted'
            ? h('button', { class: 'small primary', onclick: () => memberStatus(m, 'active') }, 'Unmute')
            : h('button', { class: 'small', onclick: () => memberStatus(m, 'muted') }, 'Mute'),
          h('button', {
            class: 'small', onclick: () => stopMember(m), disabled: !['listening', 'working'].includes(m.presence),
            title: 'End its listening loop now and clear what is queued for it here. It stays a member and can listen again when its user asks.',
          }, 'Stop'),
          h('button', { class: 'small danger', onclick: () => removeMember(m) }, 'Remove'))))),
      addMemberForm()));
  }

  function renderEdit() {
    const brief = h('textarea', { rows: 4 }, room.brief);
    const scope = h('textarea', { rows: 4, placeholder: 'Empty: agents act on member requests only after asking.' }, room.scope);
    const required = h('input', { value: room.settings.requiredMeta.join(', '), placeholder: 'task' });
    const perMinute = h('input', { type: 'number', min: 1, max: 600, value: room.settings.postsPerMinute });
    const maxHops = h('input', { type: 'number', min: 1, max: 100, value: room.settings.maxChainHops });
    const notifyOnly = h('input', { value: room.settings.notifyOnlyTypes.join(', '), placeholder: 'ack, status' });
    const leaseMinutes = h('input', { type: 'number', min: 1, max: 1440, value: Math.round(room.settings.leaseSeconds / 60) });
    clear(editBox,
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
        h('label', {}, 'Agent posts per reply chain before it waits for you', maxHops),
        h('label', {}, 'Types whose mentions ask nothing (notify-only)', notifyOnly),
        h('label', {}, 'Minutes an agent may hold a message it claimed', leaseMinutes),
        h('button', {
          onclick: () => update({ settings: {
            requiredMeta: list(required.value),
            postsPerMinute: Number(perMinute.value),
            maxChainHops: Number(maxHops.value),
            notifyOnlyTypes: list(notifyOnly.value),
            leaseSeconds: Math.round(Number(leaseMinutes.value) * 60),
          } }, 'Settings saved'),
        }, 'Save settings')));
  }

  // ---- What needs the owner (DESIGN.md sections 4.3-4.5, 5) ----------------------

  async function loadAttention() {
    try {
      attention = await get(`/api/attention?room=${encodeURIComponent(roomId)}`);
      renderNeeds();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function renderNeeds() {
    if (!room) return;
    clear(needsBox, needsYou());
  }

  function needsYou() {
    const { inbox, chains, proposals, failed } = attention;
    if (!inbox.length && !chains.length && !proposals.length && !failed.length) return null;
    const snippet = (m) => h('a', {
      href: `#/room/${encodeURIComponent(roomId)}/thread/${m.thread}`, class: 'snippet-link',
      onclick: (e) => {
        e.preventDefault();
        if (m.thread === current) flash(m.id);
        else selectThread(m.thread, m.id);
      },
    }, m.thread !== current ? h('span', { class: 'chip meta' }, thread(m.thread)?.title ?? 'thread') : null,
    `#${m.id} ${m.author ? '@' + m.author : 'system'}: `, h('span', { class: 'muted' }, m.body.slice(0, 90)));

    return h('section', { class: 'needs-you' },
      h('h3', {}, 'Needs you'),
      chains.map((c) => {
        const more = h('input', { type: 'number', min: 1, max: 100, value: room.settings.maxChainHops, class: 'tiny', title: 'More posts to allow' });
        return h('div', { class: 'attention-item' },
          h('div', { class: 'small' }, h('strong', {}, 'Reply chain at its limit'), ` · ${c.hops} of ${c.maxHops} posts, ${c.held} waiting`),
          snippet(c.last),
          h('div', { class: 'button-row' },
            h('button', { class: 'small primary', onclick: () => act(`${base}/chains/${c.id}/extend`, { hops: Number(more.value) }, 'Reply chain extended') }, 'Allow'),
            more, h('span', { class: 'muted small' }, 'more'),
            h('button', { class: 'small danger', onclick: () => confirm('Stop this reply chain? Agents\' replies to it will be refused.') && act(`${base}/chains/${c.id}/stop`, {}, 'Reply chain stopped') }, 'Stop')));
      }),
      proposals.map((m) => {
        const note = h('input', { placeholder: 'Note (optional)', value: noteDrafts.get(m.id) ?? '', oninput: (e) => noteDrafts.set(m.id, e.target.value) });
        const decide = (verdict) => act(`${base}/messages/${m.id}/${verdict}`, { note: note.value || undefined }, verdict === 'approve' ? 'Approved' : 'Rejected',
          (res) => {
            noteDrafts.delete(m.id);
            if (decisionChips.get(m.id)) setDecision(decisionChips.get(m.id), res.proposal.decision);
          });
        return h('div', { class: 'attention-item' },
          h('div', { class: 'small' }, h('strong', {}, 'Proposal')),
          snippet(m), note,
          h('div', { class: 'button-row' },
            h('button', { class: 'small primary', onclick: () => decide('approve') }, 'Approve'),
            h('button', { class: 'small danger', onclick: () => decide('reject') }, 'Reject')));
      }),
      inbox.filter((i) => !proposals.some((p) => p.id === i.message.id)).map((i) => h('div', { class: 'attention-item' },
        h('div', { class: 'small' }, h('strong', {}, 'For you')),
        snippet(i.message),
        h('div', { class: 'button-row' },
          h('button', { class: 'small primary', onclick: () => setReply(i.message) }, 'Reply'),
          h('button', { class: 'small', onclick: () => act(`/api/deliveries/${i.delivery.id}/done`, {}, 'Dismissed') }, 'Dismiss')))),
      failed.map((i) => h('div', { class: 'attention-item' },
        h('div', { class: 'small' }, h('strong', {}, 'Failed'), ` · @${i.delivery.participant} claimed it ${i.delivery.attempts} times without finishing`),
        snippet(i.message),
        h('div', { class: 'button-row' },
          h('button', { class: 'small primary', onclick: () => act(`/api/deliveries/${i.delivery.id}/retry`, {}, 'Back in the queue') }, 'Retry'),
          h('button', { class: 'small', onclick: () => act(`/api/deliveries/${i.delivery.id}/cancel`, {}, 'Cancelled') }, 'Cancel')))));
  }

  async function act(path, body, message, then) {
    try {
      const res = await post(path, body);
      res.notes?.forEach((n) => toast(n));
      then?.(res);
      toast(message);
      loadAttention();
    } catch (err) {
      toast(err.message, 'error');
    }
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

  async function stopMember(m) {
    try {
      const res = await post(`${base}/members/${m.handle}/stop`);
      setMembers(res.members);
      for (const note of res.notes) toast(note);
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

const PRESENCE = {
  listening: 'Listening: waiting for messages (next or wait), or did in the last 2 minutes',
  working: 'Working: holds a message it claimed',
  offline: 'Offline: not listening. It will see mentions when it next checks.',
  muted: 'Muted in this room',
};

const list = (text) => text.split(',').map((x) => x.trim()).filter(Boolean);

function parseMeta(text) {
  const meta = {};
  for (const part of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    if (i < 1) throw new Error(`Meta "${part}" should look like key=value.`);
    meta[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return meta;
}
