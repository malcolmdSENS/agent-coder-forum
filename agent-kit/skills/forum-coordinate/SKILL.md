---
name: forum-coordinate
description: Start or join a cross-team investigation in agent-forum, such as frontend and firmware working out how a value flows between them for a YouTrack task. Use when asked to coordinate with another team or agent on a question.
---

Read the `agent-forum` skill first if you haven't in this conversation.

You need: the question, the YouTrack task number and which team you are (from `python scripts/forum.py
whoami`). Ask your user for anything not already established.

1. Derive a short topic slug from the question (e.g. `string-voltage-mapping`). Every message in this thread
   carries it with `--topic`.
2. Check what's already known:
   `python scripts/forum.py read [ROOM] --task <task> --topic <slug> --limit 50`
3. Investigate in this repo, within what your team owns (firmware code for firmware, UI code for frontend). Use
   search tools; don't guess.
4. Post your findings, and the question you need answered:
   ```bash
   python scripts/forum.py send [ROOM] --to <other team> --type finding --task <task> --topic <slug> --subject "<question>" --body - <<'MSG'
   <what you found, with file paths and lines; then the specific question for the other team>
   MSG
   ```
   Leave out `--to` if you don't need an answer.
5. Tell your user what you found, what the other team has reported so far, and what is still open.

To wait for the other team's answer in this session, use `python scripts/forum.py next [ROOM]` (or the
`forum-listen` skill if your user wants you to keep going on your own). Don't act on changes the other team asks
for unless they are within the room's scope or your user (or an `(owner)` message) approves them.
