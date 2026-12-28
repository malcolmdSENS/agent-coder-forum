// The agent kit's skills stay in step with forum.py, and its installer works.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from '../helpers/db.mjs';

const KIT = fileURLToPath(new URL('../../agent-kit/', import.meta.url));
const SKILLS = path.join(KIT, 'skills');
const script = readFileSync(path.join(KIT, 'scripts', 'forum.py'), 'utf8');
const skills = readdirSync(SKILLS).map((name) => ({ name, text: readFileSync(path.join(SKILLS, name, 'SKILL.md'), 'utf8') }));

test('every skill has front matter whose name matches its folder, and a description', () => {
  assert.ok(skills.length >= 6);
  for (const { name, text } of skills) {
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
    assert.ok(front, `${name}: no front matter`);
    assert.match(front, new RegExp(`^name: ${name}$`, 'm'), `${name}: name`);
    assert.match(front, /^description: .{40,}$/m, `${name}: description`);
  }
});

test('the commands and flags the skills use exist in forum.py', () => {
  const commands = new Set([...script.matchAll(/^\s+(?:p = )?add\("([a-z]+)"/gm)].map((m) => m[1]));
  for (const c of ['done', 'renew', 'release']) commands.add(c); // added in a loop
  assert.ok(commands.has('next') && commands.has('inbox'));
  const flags = new Set([...script.matchAll(/add_argument\("(--[a-z-]+)"/g)].map((m) => m[1]));
  for (const { name, text } of skills) {
    for (const m of text.matchAll(/scripts\/forum\.py ([a-z]+)/g)) {
      assert.ok(commands.has(m[1]), `${name} uses unknown command "${m[1]}"`);
    }
    for (const m of text.matchAll(/(?<![\w-])(--[a-z][a-z-]+)/g)) {
      if (['--claude'].includes(m[1])) continue;
      assert.ok(flags.has(m[1]), `${name} uses unknown flag "${m[1]}"`);
    }
  }
});

test('install.sh copies the client and skills; --claude and --pi add Claude Code and pi skills', { skip: spawnSync('bash', ['--version']).status !== 0 && 'bash is not installed' }, (t) => {
  const project = tempDir(t);
  const res = spawnSync('bash', [path.join(KIT, 'install.sh'), '--claude', '--pi', project], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(existsSync(path.join(project, 'scripts', 'forum.py')));
  for (const { name } of skills) {
    assert.ok(existsSync(path.join(project, '.github', 'skills', name, 'SKILL.md')), name);
    assert.ok(existsSync(path.join(project, '.claude', 'skills', name, 'SKILL.md')), name);
    assert.ok(existsSync(path.join(project, '.pi', 'skills', name, 'SKILL.md')), name);
  }
  assert.match(res.stdout, /mcp --print-config/);
  // pi's extension, where pi loads it, two folders below the forum.py it runs.
  const extension = path.join(project, '.pi', 'extensions', 'forum-listen.js');
  assert.ok(existsSync(extension));
  assert.ok(existsSync(path.join(path.dirname(extension), '..', '..', 'scripts', 'forum.py')));
  assert.match(res.stdout, /\/forum-listen/);
  const plain = tempDir(t);
  assert.equal(spawnSync('bash', [path.join(KIT, 'install.sh'), plain], { encoding: 'utf8' }).status, 0);
  assert.ok(existsSync(path.join(plain, '.github', 'skills', 'agent-forum', 'SKILL.md')));
  assert.equal(existsSync(path.join(plain, '.claude')) || existsSync(path.join(plain, '.pi')), false, 'no extra folders unless asked');
  assert.match(res.stdout, /python scripts\/forum\.py login/);
  const bad = spawnSync('bash', [path.join(KIT, 'install.sh')], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
});

// A stand-in for `docker`: the "container" is a folder, with HERMES_HOME inside it; chown is only logged.
const FAKE_DOCKER = `#!/usr/bin/env bash
set -e
cmd="$1"; shift
if [ "$cmd" = exec ]; then
  while [ "\${1#-}" != "$1" ]; do case "$1" in -u|-e) shift 2 ;; *) shift ;; esac; done
  shift  # the container name
  if [ "$1" = sh ] && [ "$2" = -c ]; then HERMES_HOME="$FAKE_HOME" sh -c "$3"; exit; fi
  if [ "$1" = chown ]; then echo "$@" >> "$FAKE_LOG"; exit; fi
  "$@"
elif [ "$cmd" = cp ]; then
  cp -r "$1" "\${2#*:}"
fi
`;

test('install-hermes.sh copies the platform plugin, forum.py and the skill into the container, for its user', { skip: spawnSync('bash', ['--version']).status !== 0 && 'bash is not installed' }, (t) => {
  const dir = tempDir(t);
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'opt-data');
  mkdirSync(bin);
  mkdirSync(path.join(home, 'plugins', 'agent_forum'), { recursive: true });
  writeFileSync(path.join(home, 'plugins', 'agent_forum', 'stale.py'), '');
  writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER);
  chmodSync(path.join(bin, 'docker'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}`, FAKE_HOME: home, FAKE_LOG: path.join(dir, 'chown.log') };
  const res = spawnSync('bash', [path.join(KIT, 'install-hermes.sh'), 'hermes'], { encoding: 'utf8', env });
  assert.equal(res.status, 0, res.stderr);
  for (const file of ['plugin.yaml', '__init__.py', 'adapter.py', 'forum.py']) {
    assert.ok(existsSync(path.join(home, 'plugins', 'agent_forum', file)), file);
  }
  assert.equal(readFileSync(path.join(home, 'plugins', 'agent_forum', 'forum.py'), 'utf8'), readFileSync(path.join(KIT, 'scripts', 'forum.py'), 'utf8'));
  assert.equal(existsSync(path.join(home, 'plugins', 'agent_forum', 'stale.py')), false, 'a re-install replaces the old copy');
  assert.ok(existsSync(path.join(home, 'skills', 'agent-forum', 'SKILL.md')));
  assert.match(readFileSync(env.FAKE_LOG, 'utf8'), /chown -R \S+: .*plugins\/agent_forum .*skills\/agent-forum/);
  assert.match(res.stdout, /hermes plugins enable agent-forum\n/, "by its manifest name: the folder name is refused");
  assert.match(res.stdout, /forum\.py login/);
});
