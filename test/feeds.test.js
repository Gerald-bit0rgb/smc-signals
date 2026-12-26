import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateWeekly, TF } from '../lib/feeds.js';

test('aggregates daily candles into Monday-start weekly OHLC candles', () => {
  const monday = Date.parse('2026-12-21T00:00:00Z') / 1000;
  const candles = [
    { time: monday, open: 100, high: 105, low: 98, close: 103 },
    { time: monday + 86400, open: 103, high: 108, low: 101, close: 106 },
    { time: monday + 6 * 86400, open: 106, high: 110, low: 104, close: 109 },
    { time: monday + 7 * 86400, open: 109, high: 112, low: 107, close: 111 },
  ];

  assert.equal(TF['1w'], 604800);
  assert.deepEqual(aggregateWeekly(candles), [
    { time: monday, open: 100, high: 110, low: 98, close: 109 },
    { time: monday + 7 * 86400, open: 109, high: 112, low: 107, close: 111 },
  ]);
});
