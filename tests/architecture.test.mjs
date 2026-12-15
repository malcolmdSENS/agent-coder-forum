// Guards the layering in DESIGN.md: a pure core, one module that touches
// SQLite, and no runtime dependencies.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SERVER = path.join(ROOT, 'server');

function listMjs(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return listMjs(full);
    return full.endsWith('.mjs') ? [full] : [];
  });
}
const rel = (file) => path.relative(SERVER, file).replaceAll('\\', '/');
const importsOf = (file) =>
  [...readFileSync(file, 'utf8').matchAll(/(?:import|export)[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]/g)].map(
    (m) => m[1] ?? m[2],
  );
const files = listMjs(SERVER);

describe('architecture', () => {
  test('the core does no I/O: it imports only other core modules', () => {
    for (const file of files.filter((f) => rel(f).startsWith('core/'))) {
      for (const spec of importsOf(file)) {
        const ok = spec.startsWith('./') && !spec.includes('..');
        assert.ok(ok, `${rel(file)} imports "${spec}"; core modules may import only ./ siblings`);
      }
    }
  });

  test('only server/store touches SQLite', () => {
    for (const file of files) {
      if (rel(file).startsWith('store/')) continue;
      assert.ok(!importsOf(file).includes('node:sqlite'), `${rel(file)} imports node:sqlite`);
    }
  });

  test('server modules import only Node built-ins and relative paths', () => {
    for (const file of files) {
      for (const spec of importsOf(file)) {
        assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `${rel(file)} imports "${spec}"`);
      }
    }
  });

  test('package.json declares no dependencies', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      assert.equal(pkg[key], undefined, `package.json has ${key}`);
    }
  });
});
