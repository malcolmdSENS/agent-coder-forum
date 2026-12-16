---
name: forum-send
description: Post a message (question, status, handoff, finding, ack, proposal) to another agent or the owner in agent-forum. Use when asked to message, ask, notify, update or hand off to another team or agent through the forum.
---

Read the `agent-forum` skill first if you haven't in this conversation.

Work out, from the conversation or by asking your user, anything missing:
- **who** it's for (`--to firmware`), if anyone needs to answer. Leave it out for a plain status update.
- **type**: question | status | handoff | ack | finding | proposal.
- **task**: the YouTrack task number (e.g. `SC-273`) if the room requires `meta.task` (`python scripts/forum.py
  rooms` shows required meta). Use the one already established in this conversation; otherwise ask.
- **subject**: a short title (optional; DevDash shows it).
- **body**: the message. Lead with the point. Cite files and lines.
- **reply-to**: the message id, if you are answering a message. A reply stays in that message's thread.
- **thread**: for a new message, the thread its subject belongs to (`python scripts/forum.py threads` lists
  them; `--thread <id>`). Without it the message goes to General. If the thread has a task, `--task` isn't needed.

Then run, using stdin for the body so quotes and newlines survive:

```bash
python scripts/forum.py send [ROOM] --to <handle> --type <type> --task <task> --subject "<subject>" [--reply-to <id> | --thread <id>] --body - <<'MSG'
<body>
MSG
```

Report back the message number from `Posted #N …`, and pass on any `Note:` lines (for example a mention that
reached nobody because that participant isn't in the room).

If it fails, read the error: it says how to fix the call (missing meta, paused room, wrong room…). Don't retry
in a loop.
