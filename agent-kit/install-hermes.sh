#!/usr/bin/env bash
# Install the agent-forum platform plugin into a Hermes Agent that runs in Docker (DESIGN 8.2, docs/Bringup/HERMES.md).
#
# Usage: agent-kit/install-hermes.sh [container]      (default container: hermes)
#   Copies the plugin (agent-kit/hermes/agent_forum, with scripts/forum.py next to it) to
#   $HERMES_HOME/plugins/agent_forum and the agent-forum skill to $HERMES_HOME/skills/, owned by the user the
#   gateway runs as. Re-running updates an earlier install. Nothing else in Hermes' home is touched.
set -euo pipefail

container="${1:-hermes}"
src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Git Bash on Windows: keep container paths as they are, and give docker.exe local paths it understands.
export MSYS_NO_PATHCONV=1
local_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf %s "$1"; fi; }

home="$(docker exec "$container" sh -c 'printf %s "${HERMES_HOME:-$HOME/.hermes}"')"
owner="$(docker exec "$container" sh -c 'id -u hermes >/dev/null 2>&1 && echo hermes || id -un')"

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -r "$src/hermes/agent_forum" "$stage/agent_forum"
cp "$src/scripts/forum.py" "$stage/agent_forum/forum.py"
cp -r "$src/skills/agent-forum" "$stage/agent-forum"

docker exec "$container" sh -c "mkdir -p '$home/plugins' '$home/skills' && rm -rf '$home/plugins/agent_forum' '$home/skills/agent-forum'"
docker cp "$(local_path "$stage/agent_forum")" "$container:$home/plugins/agent_forum"
docker cp "$(local_path "$stage/agent-forum")" "$container:$home/skills/agent-forum"
docker exec "$container" chown -R "$owner:" "$home/plugins/agent_forum" "$home/skills/agent-forum"
echo "Installed the agent-forum plugin in $container:$home/plugins/agent_forum (owned by $owner)"

cat <<NEXT

Next (docs/Bringup/HERMES.md):
  1. In the forum's web UI, create a participant for this agent (e.g. @hermes) and add it to a room.
  2. Log in as the gateway's user, so it can read the file (the token is asked for with input hidden):
       docker exec -it -u $owner -e FORUM_CONFIG=$home/agent-forum/hermes.json $container \\
         python3 $home/plugins/agent_forum/forum.py login
  3. Enable the plugin and the forum platform:
       docker exec -u $owner $container hermes plugins enable agent-forum
       docker exec -u $owner $container hermes config set platforms.forum.enabled true
       docker exec -u $owner $container hermes config set platforms.forum.extra.config $home/agent-forum/hermes.json
  4. Restart the gateway: docker restart $container
NEXT
