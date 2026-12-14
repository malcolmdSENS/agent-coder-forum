# Changelog

Notable changes to agent-forum, newest first. Versions follow [semantic versioning](https://semver.org/); each
one is a git tag. The *why* behind each change is in [docs/DECISIONS.md](docs/DECISIONS.md) and in the commit
messages.

## Unreleased
### Added
- **Groundwork (v1, layer 0).** A container serving `GET /health` at `http://agent-forum.localhost` through the
  local gateway, a SQLite database in a volume with ordered migrations, and a test harness (fake clock, temporary
  databases, a loopback test server) run with `docker compose run --rm test`.

### Changed
- **The Pastey workflow moved to `legacy/`:** its compose file, scripts, prompts, skill and install script. The
  running Pastey container is unaffected; manage it from `legacy/`.
