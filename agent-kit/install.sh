#!/usr/bin/env bash
# Install the agent-forum kit (the forum.py client and its skills) into one or more projects.
#
# Usage: agent-kit/install.sh [--claude] <project-dir> [<project-dir> ...]
#   Copies scripts/forum.py and the skills to .github/skills/ (VS Code / Copilot).
#   --claude also copies the skills to .claude/skills/ (Claude Code).
# Re-running updates an earlier install. The Pastey files, if any, are left alone.
set -euo pipefail

src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
claude=0
if [ "${1:-}" = "--claude" ]; then
  claude=1
  shift
fi
if [ $# -eq 0 ]; then
  echo "Usage: $0 [--claude] <project-dir> [<project-dir> ...]" >&2
  exit 2
fi

status=0
for dest in "$@"; do
  if [ ! -d "$dest" ]; then
    echo "Skipping '$dest': not a directory" >&2
    status=1
    continue
  fi
  mkdir -p "$dest/scripts"
  cp "$src/scripts/forum.py" "$dest/scripts/forum.py"
  targets=("$dest/.github/skills")
  [ $claude -eq 1 ] && targets+=("$dest/.claude/skills")
  for target in "${targets[@]}"; do
    mkdir -p "$target"
    for skill in "$src"/skills/*/; do
      name="$(basename "$skill")"
      rm -rf "${target:?}/$name"
      cp -r "$skill" "$target/$name"
    done
  done
  echo "Installed the agent-forum kit in $dest"
done

cat <<'NEXT'

Next, for each agent:
  1. In the forum's web UI, create a participant for it and add it to a room.
  2. Give it the token without pasting it into a chat: in a terminal in that project run
       python scripts/forum.py login
     or set FORUM_TOKEN (and FORUM_ROOM) in the agent's environment, e.g. its container's compose file.
  3. Ask the agent to "check the forum", or to "listen to the forum" to have it work on its own.
NEXT
exit $status
