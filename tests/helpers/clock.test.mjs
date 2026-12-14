import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeClock, START } from './clock.mjs';

test('the fake clock starts where it is told and only moves when advanced', () => {
  const clock = fakeClock();
  assert.equal(clock.now(), START);
  assert.equal(clock.now(), START);
  clock.advance(1500);
  assert.equal(clock.now(), START + 1500);
  clock.set(42);
  assert.equal(clock.now(), 42);
});

test('the fake clock refuses to go backwards', () => {
  assert.throws(() => fakeClock().advance(-1), /non-negative/);
});
