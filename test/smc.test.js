import test from 'node:test';
import assert from 'node:assert/strict';
import { mandatoryConditions } from '../lib/smc.js';

test('incomplete setup reports two of three mandatory conditions passed', () => {
  const conditions = mandatoryConditions(1, true, 99, 100);

  assert.equal(conditions.length, 3);
  assert.equal(conditions.every((condition) => condition.mandatory), true);
  assert.deepEqual(conditions.map((condition) => condition.ok), [true, true, false]);
  assert.equal(conditions.filter((condition) => condition.mandatory && condition.ok).length, 2);
  assert.equal(conditions[2].requirement, 'must close above the last leg high');
  assert.equal(conditions[2].price, 100);
});

test('completed setup reports all three mandatory conditions passed', () => {
  const conditions = mandatoryConditions(-1, true, 99, 100);

  assert.deepEqual(conditions.map((condition) => condition.ok), [true, true, true]);
  assert.equal(conditions[2].requirement, 'must close below the last leg low');
  assert.equal(conditions[2].price, 100);
});

test('confirmation progress follows each new candle close against the level', () => {
  const pending = mandatoryConditions(1, true, 100, 100);
  const confirmed = mandatoryConditions(1, true, 100.01, 100);
  const pendingAgain = mandatoryConditions(1, true, 99.99, 100);

  assert.equal(pending[2].ok, false);
  assert.equal(confirmed[2].ok, true);
  assert.equal(pendingAgain[2].ok, false);
  assert.equal(pendingAgain[2].price, 100);
});
