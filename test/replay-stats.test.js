import test from 'node:test';
import assert from 'node:assert/strict';
import { replayMetrics } from '../public/replay-stats.js';

test('replay metrics calculate target rate from target and stop outcomes only', () => {
  assert.deepEqual(replayMetrics({ wins: 3, losses: 1, expired: 2 }), {
    wins: 3,
    losses: 1,
    expired: 2,
    resolved: 4,
    targetRate: 0.75,
  });
});

test('replay metrics leave target rate unavailable without resolved outcomes', () => {
  assert.deepEqual(replayMetrics({ wins: 0, losses: 0, expired: 2 }), {
    wins: 0,
    losses: 0,
    expired: 2,
    resolved: 0,
    targetRate: null,
  });
});
